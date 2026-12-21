'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createLinks } = require('../electron/pcloud-links');

const key = 'demo-app-1', token = 'FAKE_TEST_BEARER_ONLY';
const redirect = 'http://127.0.0.1:48241/pcloud/callback';
const id = 'item/#123', content = 'sample text';
const digest = algorithm => crypto.createHash(algorithm).update(content).digest('hex');
const password = 'TEST-ONLY-password!';
const share = { ids: [id], type: 'share', days: 7, password };
const direct = { ids: [id], type: 'direct', days: 0 };
const link = 'https://e.pcloud.link/publink/show?code=fake';
const expiration = new Date(Date.now() + 600000).toUTCString();
const download = { hosts: ['c123.pcloud.com'], path: '/sample/example%20file.jpg', expires: expiration };
const fakeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: text => Buffer.from(text).reverse(),
  decryptString: bytes => Buffer.from(bytes).reverse().toString(),
};

function fixture(t, { connected = true, us = false, openExternal, fetchImpl } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-pcloud-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cloudRoot = path.join(home, 'Drive & backup');
  const cloud = path.join(cloudRoot, 'Folder', 'צילום 1.jpg');
  const local = path.join(home, 'media', 'images', 'local.jpg');
  for (const file of [local, cloud]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const vault = path.join(home, 'pcloud-links.bin');
  const hostname = us ? 'api.pcloud.com' : 'eapi.pcloud.com';
  if (connected) fs.writeFileSync(vault, fakeStorage.encryptString(JSON.stringify({ clientId: key, hostname, token })));
  const calls = [], locations = [], where = { local, cloud };
  const metadata = { fileid: 1234, isfolder: false, ismine: true, size: content.length, name: path.basename(cloud) };
  const replies = {
    checksumfile: { metadata, sha1: digest('sha1'), ...(!us && { sha256: digest('sha256') }) },
    getfilepublink: { code: 'fake', link, linkid: 22 },
    getfilelink: download,
  };
  const config = { cloudRoot };
  const options = {
    home, safeStorage: { ...fakeStorage }, settings: { read: () => config },
    shell: { openExternal: openExternal || (() => { throw Error('No external browser'); }) },
    get: async route => { locations.push(route); return where; },
    fetchImpl: fetchImpl || (async (url, opts) => {
      const method = new URL(url).pathname.slice(1);
      calls.push({ url, fields: Object.fromEntries(new URLSearchParams(opts.body)), opts });
      return Response.json({ result: 0, ...replies[method] });
    }),
  };
  return { home, vault, config, where, metadata, calls, locations, replies, options, ...createLinks(options) };
}

// The mock external browser talks only to the real loopback handler. No
// request is made to pCloud, and no account, GUI or personal files are used.
async function begin(t) {
  const opened = Promise.withResolvers();
  const f = fixture(t, { connected: false, openExternal: url => opened.resolve(url) });
  t.after(() => f.request('cancel'));
  const result = f.request('connect', { clientId: key });
  const url = await Promise.race([opened.promise, result.then(() => null)]);
  assert.ok(url, 'OAuth loopback server did not start');
  const auth = new URL(url);
  assert.equal(auth.origin + auth.pathname, 'https://my.pcloud.com/oauth2/authorize');
  assert.equal(auth.searchParams.get('response_type'), 'token');
  assert.equal(auth.searchParams.get('redirect_uri'), redirect);
  assert.equal(auth.searchParams.get('client_id'), key);
  const state = auth.searchParams.get('state');
  assert.match(state, /^[a-zA-Z0-9_-]{42,}$/);
  const post = (data = {}, origin = new URL(redirect).origin) => fetch(redirect, {
    method: 'POST', redirect: 'error',
    headers: { origin, 'Content-Type': 'application/x-www-form-urlencoded', 'X-WhatsBackUp': 'pcloud' },
    body: new URLSearchParams({ state, hostname: 'eapi.pcloud.com', locationid: 2, access_token: token, token_type: 'bearer', ...data }),
  });
  return { ...f, result, post, state };
}

test('pCloud connects only after state, origin and region checks and encrypts only the saved account', async t => {
  const f = await begin(t);
  assert.deepEqual(await f.request('state'), { connected: false, clientId: '', redirectUri: redirect });
  const page = await fetch(redirect);
  assert.match(page.headers.get('content-security-policy'), /script-src 'nonce-/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const html = await page.text();
  assert.ok(!html.includes(f.state) && !html.includes(token));
  assert.match(html, /history\.replaceState/);
  assert.equal((await f.post({ state: 'invalid' })).status, 400);
  assert.equal((await f.post({}, 'https://invalid.example')).status, 400);
  assert.match((await f.request('connect', { clientId: key })).error, /in progress/);
  assert.match((await f.request('create', share)).error, /in progress/);
  assert.equal(fs.existsSync(f.vault), false);
  assert.equal((await f.post()).status, 204);
  const state = { connected: true, clientId: key, redirectUri: redirect };
  assert.deepEqual(await f.result, state);
  assert.equal(fs.readFileSync(f.vault).includes(token), false);
  assert.deepEqual(await createLinks(f.options).request('state'), state);
  assert.equal((await f.request('disconnect')).connected, false);
  assert.equal(fs.existsSync(f.vault), false);
  assert.match((await f.request('create', share)).error, /Connect/);
  assert.equal(f.calls.length, 0);
});

test('pCloud rejects malicious callback hosts and cleans up cancelled sign-in', async t => {
  const f = await begin(t);
  assert.equal((await f.post({ hostname: 'api.pcloud.com.invalid' })).status, 400);
  assert.match((await f.result).error, /did not grant/);
  assert.ok(!fs.existsSync(f.vault));
  const second = await begin(t);
  await second.request('cancel');
  assert.match((await second.result).error, /cancelled/);
  assert.ok(!fs.existsSync(second.vault));
  second.options.safeStorage.isEncryptionAvailable = () => false;
  assert.match((await second.request('connect', { clientId: key })).error, /secure storage/);
  assert.match((await second.request('connect', { clientId: 'bad/key' })).error, /app key/);
});

test('pCloud keeps one encrypted account and permits recovery when its vault can no longer be decrypted', async t => {
  const f = fixture(t);
  assert.match((await f.request('connect', { clientId: 'another-key' })).error, /Disconnect/);
  fs.writeFileSync(f.vault, 'corrupted vault');
  assert.deepEqual(await f.request('state'), { connected: false, clientId: '', redirectUri: redirect });
  assert.match((await f.request('create', share)).error, /unlock/);
  await assert.rejects(f.verify(id), /unlock/);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.request('disconnect')).connected, false);
});

test('pCloud resolves only saved IDs, keeps the full drive subfolder and shares the checked file ID', async t => {
  const f = fixture(t);
  const before = Math.floor(Date.now() / 1000) + 7 * 86400;
  const reply = await f.request('create', { ...share, path: 'ignored', cloud: 'ignored' });
  assert.equal(reply.error, undefined);
  assert.deepEqual(f.locations, ['/api/media/' + encodeURIComponent(id) + '/where']);
  const [check, create] = f.calls;
  assert.equal(check.url, 'https://eapi.pcloud.com/checksumfile');
  assert.deepEqual(check.fields, { path: '/' + f.where.cloud.slice(path.parse(f.where.cloud).root.length).split(path.sep).join('/') });
  assert.equal(create.url, 'https://eapi.pcloud.com/getfilepublink');
  assert.deepEqual(Object.keys(create.fields).sort(), ['expire', 'fileid', 'linkpassword']);
  assert.equal(create.fields.fileid, '1234');
  assert.equal(create.fields.linkpassword, password);
  assert.ok(Number(create.fields.expire) >= before && Number(create.fields.expire) <= Math.floor(Date.now() / 1000) + 7 * 86400);
  for (const { opts } of f.calls) {
    assert.equal(opts.headers.Authorization, 'Bearer ' + token);
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.method, 'POST');
    assert.ok(!opts.body.includes(token));
  }
  assert.deepEqual(reply.links, [{ name: path.basename(f.where.cloud), url: link, expires: new Date(create.fields.expire * 1000).toISOString() }]);
  assert.deepEqual(await f.verify(id), f.where);
  assert.equal(f.calls.length, 3);
  assert.match((await f.request('verify', id)).error, /Unknown/);
});

test('pCloud verifies a cloud-only US file and creates an expiring direct download without publishing a share', async t => {
  const f = fixture(t, { us: true });
  f.where.local = null;
  const reply = await f.request('create', direct);
  assert.deepEqual(reply, { links: [{ name: path.basename(f.where.cloud), url: 'https://c123.pcloud.com' + download.path,
    expires: new Date(expiration).toISOString() }] });
  assert.deepEqual(f.calls.map(c => c.url), ['https://api.pcloud.com/checksumfile', 'https://api.pcloud.com/getfilelink']);
  assert.deepEqual(f.calls[1].fields, { fileid: '1234', forcedownload: '1' });
  fs.writeFileSync(f.where.cloud, content.toUpperCase());
  await assert.rejects(f.verify(id), /does not match/);
});

test('pCloud blocks mismatches, stale uploads, ownership errors, path escapes and invalid selections before sharing', async t => {
  const f = fixture(t);
  const { local, cloud } = f.where;
  for (const input of [{ ...share, ids: [] }, { ...share, ids: [id, id] }, { ...share, ids: ['..'] },
    { ...share, ids: Array.from({ length: 21 }, (_, i) => String(i)) }, { ...share, days: 2 }, { ...direct, password }]) {
    assert.ok((await f.request('create', input)).error);
  }
  for (const pair of [{ cloud: local }, { cloud: null }, { cloud: path.dirname(cloud) }, { cloud, local: cloud }]) {
    Object.assign(f.where, { local, cloud }, pair);
    assert.ok((await f.request('create', share)).error);
  }
  const junction = path.join(f.config.cloudRoot, 'junction');
  fs.symlinkSync(path.dirname(local), junction, 'junction');
  Object.assign(f.where, { local, cloud: path.join(junction, path.basename(local)) });
  assert.ok((await f.request('create', share)).error);
  assert.equal(f.calls.length, 0);
  f.where.cloud = cloud;
  f.metadata.ismine = false;
  assert.match((await f.request('create', share)).error, /own/);
  f.metadata.ismine = true;
  f.replies.checksumfile.sha256 = '0'.repeat(64);
  assert.match((await f.request('create', share)).error, /does not match/);
  f.replies.checksumfile.sha256 = digest('sha256');
  fs.writeFileSync(local, content.toUpperCase());
  await assert.rejects(f.verify(id), /does not match/);
  assert.match((await f.request('create', direct)).error, /does not match/);
  assert.ok(f.calls.every(c => c.url.endsWith('/checksumfile')));
});

test('pCloud rejects untrusted URLs, bad expiration and provider errors without leaking raw responses or credentials', async t => {
  const f = fixture(t);
  for (const unsafe of ['https://e.pcloud.link.invalid/path', 'http://my.pcloud.com/', 'https://user@my.pcloud.com/', 'javascript:alert(1)',
    link + '&access_token=123', link + token, link + '&linkpassword=' + encodeURIComponent(password)]) {
    f.replies.getfilepublink = { link: unsafe };
    const reply = await f.request('create', share);
    assert.ok(reply.error && !reply.links.length && !reply.error.includes(unsafe));
  }
  for (const invalid of [{ hosts: ['c1.pcloud.com.invalid'] }, { path: '//example.com/' }, { expires: 'yesterday' }]) {
    f.replies.getfilelink = { ...download, ...invalid };
    const reply = await f.request('create', direct);
    assert.ok(reply.error && !reply.links.length);
  }
  f.replies.getfilepublink = { result: 2014, error: [token, password, link].join(',') };
  const reply = await f.request('create', share);
  assert.match(reply.error, /Verify/);
  assert.ok(![token, password, link].some(secret => JSON.stringify(reply).includes(secret)));
  const broken = fixture(t, { fetchImpl: async () => { throw new Error(token + password); } });
  assert.ok(!(await broken.request('create', share)).error.includes(token));
});

test('pCloud prevents overlapping operations and returns already created links if a later file fails', async t => {
  const f = fixture(t);
  const first = f.request('create', share);
  assert.match((await f.request('disconnect')).error, /in progress/);
  await assert.rejects(f.verify(id), /in progress/);
  const reply = await first;
  assert.equal(reply.links.length, 1);
  const late = createLinks({ ...f.options, get: async route => route.includes('/missing/') ? null : f.where });
  const partial = await late.request('create', { ...share, ids: [id, 'missing'] });
  assert.equal(partial.links.length, 1);
  assert.equal(partial.links[0].url, link);
  assert.match(partial.error, /unavailable/);
});

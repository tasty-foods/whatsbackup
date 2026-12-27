'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createDrive } = require('../src/remote-drives');

const googleId = 'example.apps.googleusercontent.com';
const config = { gmailClientId: googleId, dropboxAppKey: 'example_app_key' };
const json = (data, status = 200) => Response.json(data, { status });
const collect = async rows => Array.fromAsync(rows);
const credentials = source => ({
  source, clientId: source === 'googledrive' ? googleId : config.dropboxAppKey,
  account: 'reader@example.com', accessToken: 'access-token', refreshToken: 'refresh-token', expiresAt: Date.now() + 3600000,
});
async function setup(t, source, fetchImpl, saved = credentials(source)) {
  const settings = { ...config };
  const linked = [];
  const drive = createDrive({
    source, settings: { read: () => settings }, fetchImpl, onLinked: name => linked.push(name), delay: async () => {},
  });
  const vault = {
    load: async () => saved, save: async value => { saved = value; }, clear: async () => { saved = null; },
  };
  drive.setVault(vault);
  drive.setClientSecret('google-secret');
  t.after(() => drive.shutdown());
  await drive.init();
  return { drive, settings, linked, vault };
}
async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-remote-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'new.part');
}

for (const source of ['googledrive', 'dropbox']) test(source + ' requests read-only offline access and verifies account before automatic import', async t => {
  const google = source === 'googledrive';
  const requests = [];
  const { drive, linked, vault } = await setup(t, source, async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith('/token')) return json({ access_token: 'access-token', refresh_token: 'refresh-token', expires_in: 3600 });
    return json(google ? { user: { emailAddress: 'Reader@example.com' } } : { email: 'reader@example.com' });
  }, null);
  assert.equal(drive.status().linked, false);
  const result = await drive.beginConnect();
  assert.equal(result.ok, true, result.error);
  const auth = new URL(result.authUrl);
  assert.equal(auth.origin, google ? 'https://accounts.google.com' : 'https://www.dropbox.com');
  assert.equal(auth.searchParams.get('scope'), google ? 'https://www.googleapis.com/auth/drive.readonly' : 'account_info.read files.metadata.read files.content.read');
  assert.equal(auth.searchParams.get(google ? 'access_type' : 'token_access_type'), 'offline');
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  assert.doesNotMatch(result.authUrl, /google-secret|code_verifier/);
  const callback = new URL(auth.searchParams.get('redirect_uri'));
  if (!google) assert.equal(callback.href, 'http://localhost:53683/oauth2callback');
  assert.equal(drive.status().busy, true);
  assert.equal((await drive.beginConnect()).ok, false);
  callback.searchParams.set('code', 'test');
  callback.searchParams.set('state', 'wrong');
  assert.equal((await fetch(callback)).status, 400);
  assert.equal(requests.length, 0);
  callback.searchParams.set('state', auth.searchParams.get('state'));
  assert.equal((await fetch(callback)).status, 200);
  assert.equal(requests.length, 2);
  const form = new URLSearchParams(requests[0].options.body);
  assert.equal(form.get('client_id'), credentials(source).clientId);
  assert.equal(form.get('client_secret'), google ? 'google-secret' : null);
  assert.equal(crypto.createHash('sha256').update(form.get('code_verifier')).digest('base64url'), auth.searchParams.get('code_challenge'));
  assert.equal(requests[1].options.headers.Authorization, 'Bearer access-token');
  assert.deepEqual(linked, [source]);
  assert.equal((await vault.load()).source, source);
  assert.equal(drive.status().linked, true);
  assert.equal(drive.status().account, 'reader@example.com');
  assert.doesNotMatch(JSON.stringify(drive.status()), /access-token|refresh-token|google-secret/);
  assert.equal((await drive.disconnect()).ok, true);
  assert.equal(await vault.load(), null);
  assert.equal(drive.status().linked, false);
});

test('cancelled sign-in, ungranted scope and rejected secure storage preserve the previous account', async t => {
  let scope = 'email';
  const { drive, linked, vault } = await setup(t, 'googledrive', async url => url.endsWith('/token')
    ? json({ access_token: 'new', refresh_token: 'fresh', scope }) : json({ user: { emailAddress: 'new@example.com' } }));
  const callback = async () => {
    const url = new URL((await drive.beginConnect()).authUrl);
    return url.searchParams.get('redirect_uri') + '?code=xyz&state=' + url.searchParams.get('state');
  };
  await callback();
  drive.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drive.status().busy, false);
  assert.equal((await fetch(await callback())).status, 400);
  assert.match(drive.status().lastError, /read-only/);
  scope = 'https://www.googleapis.com/auth/drive.readonly';
  vault.save = async () => ({ ok: false });
  assert.equal((await fetch(await callback())).status, 400);
  assert.match(drive.status().lastError, /save/);
  assert.equal(drive.status().account, 'reader@example.com');
  assert.deepEqual(linked, []);
});

test('Google Drive resolves nested paths and paged native exports without downloading until requested', async t => {
  const dest = await temp(t);
  const calls = [];
  const sha = crypto.createHash('sha256').update('jpeg').digest('hex');
  const { drive } = await setup(t, 'googledrive', async (url, options) => {
    calls.push({ url, options });
    const q = new URL(url).searchParams;
    if (q.has('alt')) return new Response('jpeg');
    if (url.includes('/export?')) return new Response('Export');
    if (q.get('q').includes('mimeType =')) return json({ files: [
      { id: 'sub', name: 'Invoices', parents: ['root'] }, { id: 'root', name: 'Archive' },
    ] });
    if (q.has('pageToken')) return json({ files: [
      ...['document', 'spreadsheet', 'presentation', 'drawing', 'shortcut', 'form'].map(type => ({
        id: type, name: 'Report', mimeType: 'application/vnd.google-apps.' + type, size: '90000', version: '9', parents: ['sub'],
      })),
      { id: 'restricted', name: 'Locked', capabilities: { canDownload: false } },
    ] });
    return json({ files: [{ id: 'a_b-1', name: 'Photo.jpg', mimeType: 'image/jpeg', sha256Checksum: sha,
      modifiedTime: '2025-06-16T11:03:00Z', size: '4' }], nextPageToken: 'another' });
  });
  const files = await collect(drive.list());
  assert.equal(calls.length, 3);
  assert.equal(files.length, 5);
  assert.equal(new URL(calls[2].url).searchParams.get('pageToken'), 'another');
  assert.ok(calls.every(c => new URL(c.url).searchParams.get('q').includes('trashed = false')));
  assert.ok(calls.every(c => c.options.headers.Authorization === 'Bearer access-token' && c.options.redirect === 'error'));
  assert.equal(files[0].revision, sha);
  assert.equal(files[0].size, 4);
  assert.equal(files[0].date, Date.parse('2025-06-16T11:03:00Z'));
  assert.deepEqual(files.slice(1).map(f => f.name), ['Report.docx', 'Report.xlsx', 'Report.pptx', 'Report.png']);
  assert.equal(files[1].path, '/Archive/Invoices/Report.docx');
  assert.equal(files[1].size, null);
  assert.equal(files[1].revision, '9');
  await drive.download(files[0], dest, { maxBytes: 4 });
  assert.match(calls[3].url, /files\/a_b-1\?alt=media/);
  assert.equal(await fs.readFile(dest, 'utf8'), 'jpeg');
  await drive.download(files[1], dest + '-export');
  assert.match(calls[4].url, /files\/document\/export\?mimeType=application%2Fvnd.openxmlformats-officedocument.wordprocessingml.document/);
  assert.equal(await fs.readFile(dest + '-export', 'utf8'), 'Export');
});

test('Dropbox recursively reads all pages including exportable files, only by ID', async t => {
  const dest = await temp(t);
  const calls = [];
  const { drive } = await setup(t, 'dropbox', async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('list_folder')) return json({ has_more: true, cursor: 'cursor', entries: [
      { '.tag': 'folder' }, { '.tag': 'deleted' },
      { '.tag': 'file', id: 'id:one', name: 'Photo.PNG', path_display: '/Photos/Photo.PNG', size: 5, rev: '3', client_modified: '2022-07-01T11:00:00Z' },
    ] });
    if (url.endsWith('continue')) return json({ has_more: false, entries: [
      { '.tag': 'file', id: 'id:two', name: 'Budget', is_downloadable: false, export_info: { export_as: 'xlsx' }, rev: '2' },
      { '.tag': 'file', id: 'id:three', name: 'Not available', is_downloadable: false },
    ] });
    if (url.endsWith('download')) return new Response('Image', { headers: { 'Dropbox-API-Result': JSON.stringify({ id: 'id:one', rev: '3' }) } });
    return new Response('Export');
  });
  const files = await collect(drive.list());
  assert.equal(files.length, 2);
  assert.equal(JSON.parse(calls[0].options.body).recursive, true);
  assert.deepEqual(JSON.parse(calls[1].options.body), { cursor: 'cursor' });
  assert.equal(files[0].path, '/Photos/Photo.PNG');
  assert.equal(files[0].mime, 'image/png');
  assert.equal(files[0].date, Date.parse('2022-07-01T11:00:00Z'));
  assert.equal(files[1].name, 'Budget.xlsx');
  await drive.download(files[0], dest);
  assert.equal(calls[2].url, 'https://content.dropboxapi.com/2/files/download');
  assert.deepEqual(JSON.parse(calls[2].options.headers['Dropbox-API-Arg']), { path: 'id:one' });
  await drive.download(files[1], dest + '-export');
  assert.equal(calls[3].url, 'https://content.dropboxapi.com/2/files/export');
  assert.equal(await fs.readFile(dest + '-export', 'utf8'), 'Export');
});

test('one 401 refresh keeps offline credentials, missing or revoked grant requires reconnection', async t => {
  let calls = 0, expired = false;
  const { drive, vault } = await setup(t, 'dropbox', async (url, options) => {
    if (url.endsWith('/token')) {
      calls++;
      assert.equal(new URLSearchParams(options.body).get('refresh_token'), 'refresh-token');
      assert.doesNotMatch(options.body, /google-secret/);
      return expired ? json({ error: 'invalid_grant', error_description: 'private' }, 400) : json({ access_token: 'renewed' });
    }
    if (options.headers.Authorization === 'Bearer access-token' || expired) return json({}, 401);
    return json({ entries: [], has_more: false });
  });
  assert.deepEqual(await collect(drive.list()), []);
  assert.equal(calls, 1);
  assert.equal((await vault.load()).refreshToken, 'refresh-token');
  expired = true;
  await assert.rejects(collect(drive.list()), { reconnect: true });
  assert.equal(calls, 2);
  assert.equal(drive.status().needsReconnect, true);
  assert.equal(drive.status().linked, false);
  assert.doesNotMatch(drive.status().lastError, /private/);
});

test('configuration changes invalidate old access and vault data is source-specific', async t => {
  let count = 0;
  const { drive, settings } = await setup(t, 'googledrive', async () => { count++; });
  settings.gmailClientId = 'updated.apps.googleusercontent.com';
  assert.equal(drive.status().needsReconnect, true);
  await assert.rejects(collect(drive.list()), { reconnect: true });
  const wrong = await setup(t, 'dropbox', async () => { count++; }, credentials('googledrive'));
  assert.equal(wrong.drive.status().linked, false);
  assert.equal(wrong.drive.status().needsReconnect, true);
  assert.equal(count, 0);
});

test('Google Drive retries rate limits but identifies a disabled API without exposing the response', async t => {
  let calls = 0;
  const { drive } = await setup(t, 'googledrive', async () => {
    calls++;
    return json({ error: { message: 'private', errors: [{ reason: calls === 1 ? 'rateLimitExceeded' : 'accessNotConfigured' }] } }, 403);
  });
  await assert.rejects(collect(drive.list()), error => error.status === 403 && error.message.includes('Enable Google Drive API') && !error.message.includes('private'));
  assert.equal(calls, 2);
});

test('retry transient responses and reject incomplete, repeated or cancelled pages', async t => {
  let calls = 0;
  const { drive } = await setup(t, 'googledrive', async () => {
    calls++;
    if (calls === 1) return json({}, 429);
    if (calls === 2) return json({ files: [], incompleteSearch: true });
    return json({ files: [], nextPageToken: 'again' });
  });
  await assert.rejects(collect(drive.list()), /Incomplete/);
  assert.equal(calls, 2);
  await assert.rejects(collect(drive.list()), /continue listing/);
  assert.equal(calls, 4);
  await assert.rejects(collect(drive.list({ signal: AbortSignal.abort() })), { name: 'AbortError' });
  assert.equal(calls, 4);
});

test('size, integrity and path checks reject bad downloads and remove partial files only', async t => {
  const dest = await temp(t);
  let calls = 0;
  const { drive } = await setup(t, 'googledrive', async () => { calls++; return new Response('hello'); });
  await assert.rejects(drive.download({ id: '../about' }, dest), /Invalid/);
  await assert.rejects(drive.download({ id: 'x', size: 11 }, dest, { maxBytes: 10 }), { code: 'ETOOBIG' });
  assert.equal(calls, 0);
  await assert.rejects(drive.download({ id: 'x' }, dest, { maxBytes: 3 }), { code: 'ETOOBIG' });
  await assert.rejects(drive.download({ id: 'x', size: 10 }, dest), /incomplete/);
  await assert.rejects(drive.download({ id: 'x', sha256: '0'.repeat(64) }, dest), /incomplete/);
  await assert.rejects(fs.stat(dest), { code: 'ENOENT' });
  await fs.writeFile(dest, 'old');
  await assert.rejects(drive.download({ id: 'x' }, dest), { code: 'EEXIST' });
  assert.equal(await fs.readFile(dest, 'utf8'), 'old');
});

for (const source of ['googledrive','dropbox']) test(source + ' probes the current identity and refuses a different account', async t => {
  let email = 'reader@example.com';
  const { drive } = await setup(t,source,async (url,options) => {
    assert.match(String(url), source === 'googledrive' ? /about\?fields=user/ : /get_current_account$/);
    assert.equal(options.headers.Authorization, 'Bearer access-token');
    return json(source === 'googledrive' ? {user:{emailAddress:email}} : {email});
  });
  assert.equal(await drive.checkLink(),true);
  email = 'other@example.com';
  await assert.rejects(drive.checkLink(), /account changed/);
  assert.equal(drive.status().needsReconnect,true);
  assert.equal(drive.status().linked,false);
});

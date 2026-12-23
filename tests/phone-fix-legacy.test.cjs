'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const auth = require('../src/google-photos/picker-auth');
const { createBooks } = require('../electron/contact-books');
const { createCenter } = require('../electron/contact-center');
const { createContacts } = require('../electron/phone-contacts');
const { createAutoCopy } = require('../electron/phone-auto-copy');

const CLIENT = 'desktop.apps.googleusercontent.com';
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const card = (Name, Address) => ({ Name, Address, Copies: 1 });

// The real account, copy and older link code. Only Windows, Google and the phone are synthetic.
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-phone-fix-legacy-'));
  t.after(() => {
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    fs.rmSync(home, { recursive: true, force: true });
  });
  const f = { home, user: 'main', posts: [], rows: [card('Known', '+12025550100')], file: path.join(home, 'phone-contacts.bin') };
  const safeStorage = {
    isEncryptionAvailable: () => f.locked !== true,
    encryptString: value => Buffer.from('sealed:' + Buffer.from(value).toString('base64')),
    decryptString: bytes => {
      const text = bytes.toString();
      if (f.locked || !text.startsWith('sealed:')) throw new Error('Error while decrypting the ciphertext');
      return Buffer.from(text.slice(7), 'base64').toString();
    },
  };
  f.seal = value => safeStorage.encryptString(JSON.stringify(value));
  const settings = { read: () => ({ gmailClientId: CLIENT }) };
  const signIn = async ({ clientId, onTokens }) => {
    const done = Promise.withResolvers();
    done.promise.catch(() => {});
    f.finish = () => f.denied ? done.reject(new Error('denied')) :
      onTokens({ clientId, accessToken: 'access-' + f.user, refreshToken: 'refresh-' + f.user, expiresAt: Date.now() + 3600000,
        scope: ['openid', 'email', auth.CONTACTS_SCOPE].join(' ') }).then(done.resolve, done.reject);
    return { authUrl: 'https://accounts.google.com/o/oauth2/v2/auth', result: done.promise, cancel() {} };
  };
  const fetchImpl = async (url, options) => {
    if (url.startsWith('https://openidconnect')) {
      const who = options.headers.Authorization.slice('Bearer access-'.length);
      return json({ sub: 'sub-' + who, email_verified: true, email: who + '@example.org' });
    }
    if (options.method === 'POST') { f.posts.push(JSON.parse(options.body).phoneNumbers[0].value); return json({ resourceName: 'people/new' }); }
    return json({ connections: [] });
  };
  const keyphone = { request: async (action, input) => action === 'devices' ? [{ id: 'a'.repeat(64), name: 'Phone' }] :
    action === 'contacts' ? f.rows.slice(input.offset, input.offset + 51) :
      { paired: true, deviceName: 'Phone', phonebook: true, contacts: f.rows.length, contactFormat: 2, contactsAt: f.at = action === 'syncContacts' ? new Date().toISOString() : f.at } };
  // Every start is a restart of the app.
  f.start = replace => {
    const shell = { openExternal: async () => f.finish() };
    const legacy = createContacts({ home, settings, safeStorage, shell, keyphone, fetchImpl });
    const books = createBooks({ home, settings, safeStorage, shell, fetchImpl, signIn, legacy });
    const automatic = { ...createAutoCopy({ home, safeStorage, keyphone, books }), ...replace };
    f.legacy = legacy;
    return createCenter({ home, safeStorage, shell, legacy, keyphone, books, automatic, post: async () => [] }).request;
  };
  f.aside = () => fs.readdirSync(home).filter(n => n.startsWith('phone-contacts.bin.unreadable-'));
  f.automatic = async () => {
    const request = f.start();
    const { accounts: [{ id }] } = await request('connect', {});
    assert.equal((await request('primary', { accountId: id })).primary, id);
    assert.equal((await request('auto', { accountId: id, enabled: true })).auto, true);
    return id;
  };
  return f;
}

test('connecting again also recovers from an unreadable older link, and stops automatic copying', async t => {
  const f = fixture(t);
  const id = await f.automatic();
  const lost = Buffer.alloc(300, 7);
  fs.writeFileSync(f.file, lost);
  f.rows = [...f.rows, card('New', '+12025550101')];
  let request = f.start();
  assert.match((await request('list', { refresh: true })).errors[0].error, /Connect Google Contacts again/);
  await request('scheduled');
  assert.ok((await request('disconnect', { accountId: 'legacy' })).error);
  // A sign-in that saves nothing, and Windows storage that is only unavailable, leave the file alone.
  f.denied = true;
  assert.ok((await request('connect', {})).error);
  f.denied = false;
  f.locked = true;
  assert.ok((await request('connect', {})).error);
  f.locked = false;
  assert.deepEqual([f.aside(), f.posts], [[], []]);
  assert.deepEqual(fs.readFileSync(f.file), lost);

  const result = await request('connect', {});
  assert.equal(result.error, undefined);
  assert.deepEqual([result.errors, result.accounts.map(a => a.id), result.primary, result.auto], [[], [id], id, false]);
  assert.equal(f.aside().length, 1);
  assert.deepEqual(fs.readFileSync(path.join(f.home, f.aside()[0])), lost);
  assert.equal(fs.existsSync(f.file), false);
  for (let start = 0; start < 2; start++) {
    assert.deepEqual((await request('list', { refresh: true })).errors, []);
    for (let pass = 0; pass < 2; pass++) await request('scheduled');
    await f.legacy.request('scheduled');
    assert.equal((await f.legacy.request('state')).auto, false);
    request = f.start();
  }
  assert.deepEqual(f.posts, []);

  // The owner can choose it again. That starts from the current phone, as always.
  assert.equal((await request('auto', { accountId: id, enabled: true })).auto, true);
  await request('scheduled');
  assert.deepEqual(f.posts, []);
  f.rows = [...f.rows, card('Later', '+12025550102')];
  await request('scheduled');
  assert.deepEqual(f.posts, ['+12025550102']);
});

test('a lost Windows key takes one new connection, whichever files it made unreadable', async t => {
  const f = fixture(t);
  await f.automatic();
  for (const name of ['phone-contacts.bin', 'contact-books.bin', 'contact-primary.bin', 'phone-auto-copy.bin'])
    fs.writeFileSync(path.join(f.home, name), Buffer.alloc(200, 7));
  const request = f.start();
  assert.equal((await request('state')).errors.length, 2);
  const result = await request('connect', {});
  assert.deepEqual([result.error, result.errors, result.auto, result.syncError], [undefined, [], false, '']);
  const [{ id }] = result.accounts;
  assert.equal((await request('primary', { accountId: id })).primary, id);
  assert.equal((await request('auto', { accountId: id, enabled: true })).auto, true);
  assert.deepEqual(f.posts, []);
});

test('the older link stays where it is while copying cannot be stopped or the file is only busy', async t => {
  const f = fixture(t);
  await f.automatic();
  fs.writeFileSync(f.file, Buffer.alloc(300, 7));
  let result = await f.start({ set: async () => ({ error: 'busy' }) })('connect', {});
  assert.deepEqual([result.error, result.errors.length, f.aside().length], [undefined, 1, 0]);
  const read = fs.readFileSync;
  const busy = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (file === f.file) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return read(file, ...rest);
  });
  result = await f.start()('connect', {});
  busy.mock.restore();
  assert.deepEqual([result.error, result.errors.length, result.auto, f.aside().length], [undefined, 1, true, 0]);
  const rename = fs.renameSync;
  const denied = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === f.file) throw Object.assign(new Error('denied'), { code: 'EPERM' });
    return rename(from, to);
  });
  result = await f.start()('connect', {});
  denied.mock.restore();
  assert.deepEqual([result.error, result.errors.length, result.auto, f.aside().length], [undefined, 1, false, 0]);
  assert.equal(fs.readFileSync(f.file).length, 300);
});

test('a readable older link and the automatic copy next to it are left alone', async t => {
  for (const clientId of [CLIENT, 'earlier.apps.googleusercontent.com']) {
    const f = fixture(t);
    await f.automatic();
    const bytes = f.seal({ clientId, accessToken: 'access-old', refreshToken: 'refresh-old', expiresAt: Date.now() + 3600000,
      linkId: 'link', auto: false, seen: [], attempted: [] });
    fs.writeFileSync(f.file, bytes);
    f.user = 'second';
    const result = await f.start()('connect', {});
    assert.deepEqual([result.error, result.errors, result.auto, f.aside()], [undefined, [], true, []]);
    assert.deepEqual(fs.readFileSync(f.file), bytes);
  }
});

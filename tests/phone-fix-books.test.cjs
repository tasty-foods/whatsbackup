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

const CLIENT = 'desktop.apps.googleusercontent.com', CHANGED = 'changed.apps.googleusercontent.com';
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-phone-fix-books-'));
  t.after(() => {
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    fs.rmSync(home, { recursive: true, force: true });
  });
  const f = { home, client: CLIENT, user: 'one', people: [], posts: [], post: () => json({ resourceName: 'people/new' }) };
  f.file = path.join(home, 'contact-books.bin');
  f.safeStorage = {
    isEncryptionAvailable: () => f.locked !== true,
    encryptString: value => Buffer.from('sealed:' + Buffer.from(value).toString('base64')),
    decryptString: bytes => {
      const text = bytes.toString();
      if (!text.startsWith('sealed:')) throw new Error('Error while decrypting the ciphertext');
      return Buffer.from(text.slice(7), 'base64').toString();
    },
  };
  // Sign-in finishes when the browser would open. No sockets and no browser.
  const signIn = async ({ clientId, onTokens }) => {
    const done = Promise.withResolvers();
    done.promise.catch(() => {});
    f.finish = () => onTokens({ clientId, accessToken: 'access-' + f.user, refreshToken: 'refresh-' + f.user, expiresAt: Date.now() + 3600000,
      scope: ['openid', 'email', auth.CONTACTS_SCOPE].join(' ') }).then(done.resolve, done.reject);
    return { authUrl: 'https://accounts.google.com/o/oauth2/v2/auth', result: done.promise, cancel() {} };
  };
  const fetchImpl = async (url, options) => {
    if (url.startsWith('https://openidconnect')) {
      const who = options.headers.Authorization.slice('Bearer access-'.length);
      return json({ sub: 'sub-' + who, email_verified: true, email: who + '@example.org' });
    }
    if (options.method === 'POST') { f.posts.push(JSON.parse(options.body)); return f.post(); }
    return json({ connections: f.people });
  };
  f.legacy = { request: async action => action === 'state' ? { connected: false } : { error: 'Unexpected' } };
  f.open = () => createBooks({ home, settings: { read: () => ({ gmailClientId: f.client }) }, safeStorage: f.safeStorage, fetchImpl, signIn,
    shell: { openExternal: async () => f.finish() }, legacy: f.legacy, pickClient: async () => ({ clientId: 'own.apps.googleusercontent.com', clientSecret: 's' }) });
  f.request = (action, input) => f.open().request(action, input);
  f.saved = () => JSON.parse(f.safeStorage.decryptString(fs.readFileSync(f.file))).books;
  return f;
}

test('a changed Google client does not lock out the account that was linked before', async t => {
  const f = fixture(t);
  const [first] = (await f.request('connect')).accounts;
  f.post = () => { throw new Error('lost reply'); };
  const details = { accountId: first.id, name: 'Example', numbers: ['+12025550123'], emails: [] };
  assert.ok((await f.request('add', details)).error);
  f.client = CHANGED;
  assert.deepEqual((await f.request('state')).accounts, []);
  const renewed = await f.request('connect');
  assert.equal(renewed.error, undefined);
  // The same verified Google account keeps its place, and its write journal.
  assert.deepEqual(renewed.accounts, [first]);
  assert.equal(f.saved().length, 1);
  assert.equal(f.saved()[0].clientId, CHANGED);
  assert.match((await f.request('add', details)).error, /Already submitted/);
  assert.equal(f.posts.length, 1);
  f.user = 'two';
  assert.equal((await f.request('connect')).accounts.length, 2);
});

test('an active link to the same account still blocks a second one', async t => {
  const f = fixture(t);
  await f.request('connect');
  assert.match((await f.request('connect', { separate: true })).error, /different linked/);
  f.client = CHANGED;
  // Hidden behind the changed client, the old link makes room for the owner's own client as well.
  const own = await f.request('connect', { separate: true });
  assert.equal(own.accounts.length, 1);
  assert.equal(f.saved().length, 1);
  f.client = CLIENT;
  assert.deepEqual((await f.request('state')).accounts, own.accounts);
  assert.match((await f.request('connect')).error, /different linked/);
});

function center(f) {
  const books = f.open();
  return createCenter({ home: f.home, safeStorage: f.safeStorage, shell: {}, legacy: f.legacy, books,
    keyphone: { request: async action => action === 'state' ? { paired: true, contactsAt: 1, contacts: 1 } :
      [{ Name: 'On the phone', Address: '+12025550111', Copies: 1 }] },
    post: async () => [{ is_my_contact: 1, id: '12025550112@c.us', name: 'On WhatsApp' }],
    automatic: { state: () => ({ auto: true, autoAccount: 'gone' }), run: async id => { f.ran = id; } } }).request;
}

test('an unreadable list of Google accounts leaves the other contacts visible and blocks copying', async t => {
  const f = fixture(t);
  const [account] = (await f.request('connect')).accounts;
  await center(f)('primary', { accountId: account.id });
  fs.writeFileSync(f.file, Buffer.alloc(300));
  f.legacy.request = async action => action === 'state' ? { connected: true, linkId: 'old', auto: false } :
    { cards: [{ id: 'people/1', name: 'In the old link', numbers: ['+12025550113'], emails: [] }] };
  const request = center(f);
  const list = await request('list');
  assert.equal(list.error, undefined);
  assert.deepEqual(list.people.map(p => p.name).sort(), ['In the old link', 'On WhatsApp', 'On the phone']);
  assert.equal(list.errors.length, 1);
  assert.match(list.errors[0].error, /saved Google accounts/);
  assert.equal(list.accounts.some(a => a.id === list.errors[0].accountId), false);
  assert.ok((await request('plan', { accountId: account.id })).error);
  await request('scheduled');
  assert.equal(f.ran, undefined);
  // Looking, reconnecting and a locked Windows account never touch the file.
  assert.ok((await f.request('reconnect', { loginHint: 'one@example.org' })).error);
  f.locked = true;
  assert.ok((await f.request('connect')).error);
  f.locked = false;
  assert.deepEqual(fs.readdirSync(f.home).filter(n => n.includes('unreadable')), []);
  assert.equal(fs.readFileSync(f.file).length, 300);
});

test('connecting again sets the unreadable list aside and keeps it', async t => {
  const f = fixture(t);
  await f.request('connect');
  for (const [size, user] of [[300, 'two'], [200, 'one']]) {
    fs.writeFileSync(f.file, Buffer.alloc(size));
    f.user = user;
    const result = await center(f)('connect', {});
    assert.equal(result.error, undefined);
    assert.deepEqual(result.accounts.map(a => a.email), [user + '@example.org']);
    assert.deepEqual(result.errors, []);
  }
  const aside = fs.readdirSync(f.home).filter(n => n.startsWith('contact-books.bin.unreadable-'));
  assert.deepEqual(aside.map(n => fs.statSync(path.join(f.home, n)).size).sort(), [200, 300]);
  // A list written by a newer version is not damage.
  fs.writeFileSync(f.file, f.safeStorage.encryptString(JSON.stringify({ version: 2, books: [] })));
  assert.ok((await f.request('connect')).error);
  assert.equal(JSON.parse(f.safeStorage.decryptString(fs.readFileSync(f.file))).version, 2);
});

test('an unreadable main account choice counts as no choice', async t => {
  const f = fixture(t);
  const [account] = (await f.request('connect')).accounts;
  const file = path.join(f.home, 'contact-primary.bin');
  fs.writeFileSync(file, Buffer.alloc(40));
  const request = center(f);
  const state = await request('state');
  assert.equal(state.error, undefined);
  assert.equal(state.primary, '');
  assert.equal(state.accounts.length, 1);
  const free = createCenter({ home: f.home, safeStorage: f.safeStorage, shell: {}, legacy: f.legacy, books: f.open(),
    automatic: { state: () => ({ auto: false, autoAccount: '' }) } }).request;
  assert.equal((await free('primary', { accountId: account.id })).primary, account.id);
  assert.deepEqual(fs.readdirSync(f.home).filter(n => n.startsWith('contact-primary.bin.unreadable-')).length, 1);
});

const REFUSED = [[400, /verify/], [401, /reconnecting/], [403, /reconnecting/], [429, /verify/]];
const UNKNOWN = [() => json({}, 500), () => json({}, 503), () => json({}, 408), () => json({}), () => { throw new Error('lost reply'); }];

test('a contact Google refused can be added again, an unknown outcome cannot', async t => {
  const f = fixture(t);
  const accountId = (await f.request('connect')).accounts[0].id;
  const details = i => ({ accountId, name: 'Example ' + i, numbers: ['+1202555010' + i], emails: ['e' + i + '@example.org'] });
  let i = 0;
  for (const [status, message] of REFUSED) {
    f.post = () => json({ error: 'private' }, status);
    const result = await f.request('add', details(i));
    assert.deepEqual(Object.keys(result), ['error']);
    assert.match(result.error, message);
    f.post = () => json({ resourceName: 'people/new' });
    assert.deepEqual(await f.request('add', details(i++)), { added: true });
  }
  assert.equal(f.posts.length, 2 * REFUSED.length);
  for (const post of UNKNOWN) {
    f.post = post;
    assert.match((await f.request('add', details(i))).error, /verify/);
    f.post = () => json({ resourceName: 'people/new' });
    assert.match((await f.request('add', details(i++))).error, /Already submitted/);
  }
  assert.equal(f.posts.length, 2 * REFUSED.length + UNKNOWN.length);
});

test('the older single-account link follows the same rule, and automatic copying never retries by itself', async t => {
  const f = fixture(t);
  const file = path.join(f.home, 'phone-contacts.bin');
  const phone = { rows: [] };
  fs.writeFileSync(file, f.safeStorage.encryptString(JSON.stringify({ clientId: CLIENT, accessToken: 'access-one', refreshToken: 'refresh-one',
    expiresAt: Date.now() + 3600000, linkId: 'link', auto: true, baseline: '2.1', seen: [], review: [], attempted: [] })));
  const request = (action, input) => createContacts({ home: f.home, settings: { read: () => ({ gmailClientId: CLIENT }) }, safeStorage: f.safeStorage, shell: {},
    keyphone: { request: async (action, input) => action === 'contacts' ? phone.rows.slice(input.offset, input.offset + 51) : { contactsAt: 1, contacts: phone.rows.length } },
    fetchImpl: async (url, options) => {
      if (options.method === 'POST') { f.posts.push(JSON.parse(options.body)); return f.post(); }
      return json({ connections: f.people });
    } }).request(action, input);
  let i = 0;
  for (const action of ['add', 'addCard']) {
    const details = n => action === 'add' ? { name: 'Example ' + n, number: '+120255501' + (10 + n) } :
      { name: 'Example ' + n, numbers: ['+120255501' + (10 + n)], emails: [] };
    for (const [status] of REFUSED) {
      f.post = () => json({}, status);
      const result = await request(action, details(i));
      assert.deepEqual(Object.keys(result), ['error']);
      f.post = () => json({ resourceName: 'people/new' });
      assert.deepEqual(await request(action, details(i++)), { added: true });
    }
    for (const post of UNKNOWN) {
      f.post = post;
      assert.ok((await request(action, details(i))).error);
      f.post = () => json({ resourceName: 'people/new' });
      assert.match((await request(action, details(i++))).error, /Already submitted/);
    }
  }
  f.posts.length = 0;
  phone.rows = [{ Name: 'A refused', Address: '+12025550190', Copies: 1 }, { Name: 'B next', Address: '+12025550191', Copies: 1 }];
  f.post = () => json({}, 400);
  assert.ok((await request('scheduled')).error);
  f.post = () => json({ resourceName: 'people/new' });
  assert.equal((await request('scheduled')).needsReview, true);
  assert.equal((await request('scheduled')).needsReview, true);
  assert.deepEqual(f.posts.map(p => p.names[0].givenName), ['A refused', 'B next']);
  assert.deepEqual(await request('add', { name: 'A refused', number: '+12025550190' }), { added: true });
});

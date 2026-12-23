'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const directory = require('../public/phone-directory');
const { createAutoCopy } = require('../electron/phone-auto-copy');
const { createContacts } = require('../electron/phone-contacts');

// The number rule released in 2.12.0, to prove exactly which inputs change.
function released(raw, belgian) {
  const input = String(raw || '').trim();
  if (!/^\+?[\d .()-]+$/.test(input)) return '';
  const n = input.replace(/^(\+32|0032)\s*\(0\)/, '$1').replace(/[\s.()-]/g, '').replace(/^00/, '+');
  if (/^\+[1-9]\d{7,14}$/.test(n)) return n;
  return belgian && /^0(?:4\d{8}|[1-9]\d{7})$/.test(n) ? '+32' + n.slice(1) : '';
}

test('only an impossible Belgian number with both the country code and the domestic 0 is rewritten', () => {
  for (const [raw, number] of [
    ['+320470123456', '+32470123456'], ['+32 0470 12 34 56', '+32470123456'], ['0032 0470 12 34 56', '+32470123456'],
    ['+32031234567', '+3231234567'], ['+32 09 123 45 67', '+3291234567'], ['+32-(0)470 123456', '+32470123456'], ['+32 04 701 23 45', '+3247012345'],
  ]) for (const belgian of [true, false]) assert.equal(directory.normalize(raw, belgian), number, raw);

  let changed = 0;
  const digits = '123456789012';
  const check = raw => {
    for (const belgian of [true, false]) {
      const before = released(raw, belgian), after = directory.normalize(raw, belgian);
      if (before === after) continue;
      changed++;
      assert.match(before, /^\+320(?:4\d{8}|[1-9]\d{7})$/, raw);
      assert.equal(after, '+32' + before.slice(4), raw);
    }
  };
  // Every country code, with and without a leading 0, at every length.
  for (let code = 1; code < 1000; code++) for (const start of ['', '0', '04', '00', '4', '9']) {
    for (let length = 5; length <= 12; length++) for (const plus of ['+', '00', '']) check(plus + code + start + digits.slice(0, length));
  }
  assert.ok(changed > 0);
  for (const raw of ['+32470123456', '0032470123456', '+32 470 12 34 56', '+3231234567', '+32 (0)470 12 34 56', '+32 9 123 45 67',
    '0470 12 34 56', '03 123 45 67', '+31612345678', '+33612345678', '+44 20 7946 0018', '+390612345678', '+39 06 698 1234',
    '+972541234567', '+2250712345678', '+12025550123', '+32000123456', '+3200', '+3204701234', '+3204701234567', '8850', '112', ''])
    for (const belgian of [true, false]) assert.equal(directory.normalize(raw, belgian), released(raw, belgian), raw);
});

const account = { id: 'main', email: 'main@example.org', legacy: false };
const card = (Name, Address, Copies = 1) => ({ Name, Address, Copies });

function vault(f) {
  const encrypted = new Map();
  return {
    isEncryptionAvailable: () => true,
    encryptString: value => {
      if (f.writeError) throw new Error('storage unavailable');
      const key = 'ciphertext-' + encrypted.size;
      encrypted.set(key, value);
      return Buffer.from(key);
    },
    decryptString: bytes => encrypted.get(bytes.toString()),
  };
}

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-phone-fix-'));
  t.after(() => {
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

// What 2.12.0 read from the phone, and what the corrected parser reads.
const before = [card('Wrong number', '+320470123456'), card('Unchanged', '+12025550100'), card('Local', '0479123456')];
const after = [card('Wrong number', '+32470123456'), card('Unchanged', '+12025550100'), card('Local', '0479123456'),
  card('Slashes', '+3231234567'), card('Copied spaces', '+12025550101')];

function autoCopy(t, saved) {
  const home = tempHome(t);
  const f = { home, rows: after, format: 2, cards: [], adds: [], writeError: false, listError: false };
  const safeStorage = vault(f);
  const file = path.join(home, 'phone-auto-copy.bin');
  fs.writeFileSync(file, safeStorage.encryptString(JSON.stringify(saved)));
  f.saved = () => JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
  const keyphone = { request: async (action, input) => {
    if (action === 'syncContacts') f.info = { paired: true, deviceName: 'Phone', contactsAt: new Date().toISOString(), contacts: f.rows.length, contactFormat: f.format };
    if (action === 'devices') return [{ name: 'Phone', id: 'a'.repeat(64) }];
    if (action === 'contacts') return f.rows.slice(input.offset, input.offset + 51);
    return f.info;
  } };
  const books = { request: async (action, input) => {
    if (action === 'add') { f.adds.push(input); return { added: true }; }
    return { accounts: [account], cards: f.cards, errors: f.listError ? [{ accountId: 'main', error: 'offline' }] : [] };
  } };
  // A new process for every pass.
  f.run = () => createAutoCopy({ home, safeStorage, keyphone, books }).run('main');
  f.set = enabled => createAutoCopy({ home, safeStorage, keyphone, books }).set('main', enabled);
  f.state = () => createAutoCopy({ home, safeStorage, keyphone, books }).state();
  return f;
}
const snapshot = rows => ({ version: 1, accountId: 'main', email: account.email, device: 'a'.repeat(64),
  seen: rows.map(r => r.Address), review: [], deferred: false });

test('corrected phone numbers wait for review after the update and only a later contact is copied', async t => {
  const f = autoCopy(t, snapshot(before));
  for (let pass = 0; pass < 4; pass++) {
    assert.deepEqual(await f.run(), {});
    assert.deepEqual(f.adds, []);
    assert.equal(f.state().needsReview, true);
  }
  const saved = f.saved();
  assert.deepEqual(saved.review.sort(), ['+12025550101', '+3231234567']);
  // 2.12.0 must still accept this list and must not see its own old numbers as new.
  assert.equal(saved.version, 1);
  for (const row of before) assert.ok(saved.seen.includes(row.Address) || saved.seen.includes(directory.normalize(row.Address, true)));
  assert.ok(saved.seen.includes('+320470123456'));

  f.rows = [...after, card('Genuinely new', '+12025550102')];
  assert.deepEqual(await f.run(), {});
  assert.deepEqual(f.adds, [{ accountId: 'main', name: 'Genuinely new', numbers: ['+12025550102'], emails: [] }]);
  await f.run();
  assert.equal(f.adds.length, 1);
  // Reviewing means the owner adds them, or removes them from the phone.
  f.cards = [{ accountId: 'main', id: 'a', name: 'Slashes', numbers: ['+3231234567'], emails: [] }];
  f.rows = f.rows.filter(r => r.Name !== 'Copied spaces');
  await f.run();
  assert.equal(f.state().needsReview, false);
  assert.equal(f.adds.length, 1);
});

test('nothing is copied while the corrected baseline cannot be saved', async t => {
  const f = autoCopy(t, snapshot(before));
  f.rows = [...after, card('Another', '+12025550103')];
  f.writeError = true;
  for (let pass = 0; pass < 3; pass++) {
    assert.ok((await f.run()).error);
    assert.deepEqual(f.adds, []);
  }
  f.writeError = false;
  // A saved baseline counts even when Google was unavailable in the same pass.
  f.listError = true;
  assert.ok((await f.run()).error);
  f.listError = false;
  for (let pass = 0; pass < 3; pass++) assert.deepEqual(await f.run(), {});
  assert.deepEqual(f.adds, []);
  assert.deepEqual(f.saved().review.sort(), ['+12025550101', '+12025550103', '+3231234567']);
});

test('a phone service that is replaced later than the app starts the review again', async t => {
  for (const [open, run, written] of [[autoCopy, f => f.run(), f => f.adds], [legacy, f => f.request('scheduled'), f => f.posts]]) {
    const f = open(t, open === legacy ? { seen: ['+320470123456', '+12025550100', '+32479123456'] } : snapshot(before));
    // The old service still reads the old numbers.
    f.rows = before;
    f.format = undefined;
    for (let pass = 0; pass < 2; pass++) assert.equal((await run(f)).error, undefined);
    f.rows = after;
    f.format = 2;
    for (let pass = 0; pass < 3; pass++) assert.equal((await run(f)).error, undefined);
    assert.deepEqual(written(f), []);
    assert.deepEqual(f.saved().review.sort(), ['+12025550101', '+3231234567']);
    f.rows = [...after, card('Genuinely new', '+12025550102')];
    await run(f);
    assert.equal(written(f).length, 1);
  }
});

test('entries already under review follow the corrected number', async t => {
  const f = autoCopy(t, { ...snapshot(before), review: ['+320470123456'], deferred: true });
  f.rows = after.slice(0, 3);
  await f.run();
  assert.deepEqual(f.adds, []);
  assert.deepEqual(f.saved().review, ['+32470123456']);
  assert.equal(f.saved().deferred, false);
});

test('choosing automatic copying again starts from the current phone with nothing to review', async t => {
  const f = autoCopy(t, snapshot(before));
  assert.deepEqual(await f.set(false), {});
  assert.deepEqual(await f.set(true), {});
  assert.deepEqual(f.saved().review, []);
  f.rows = [...after, card('Genuinely new', '+12025550102')];
  await f.run();
  assert.deepEqual(f.adds.map(a => a.numbers[0]), ['+12025550102']);
  assert.equal(f.state().needsReview, false);
});

function legacy(t, saved) {
  const home = tempHome(t);
  const f = { home, rows: after, format: 2, google: [], posts: [], writeError: false };
  const safeStorage = vault(f);
  const file = path.join(home, 'phone-contacts.bin');
  const CLIENT = 'synthetic.apps.googleusercontent.com';
  fs.writeFileSync(file, safeStorage.encryptString(JSON.stringify({ clientId: CLIENT, accessToken: 'token', refreshToken: 'refresh',
    expiresAt: Date.now() + 3600000, linkId: 'link', auto: true, attempted: [], ...saved })));
  f.saved = () => JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
  const keyphone = { request: async (action, input) => action === 'contacts' ?
    f.rows.slice(input.offset, input.offset + 51) : { contactsAt: 1, contacts: f.rows.length, contactFormat: f.format } };
  const fetchImpl = async (url, options) => {
    if (options.method === 'POST') { f.posts.push(JSON.parse(options.body)); return Response.json({ resourceName: 'people/new' }); }
    return Response.json({ connections: f.google });
  };
  f.request = (action, input) => createContacts({ home, settings: { read: () => ({ gmailClientId: CLIENT }) }, safeStorage, keyphone,
    fetchImpl, shell: { openExternal: async () => { throw new Error('No browser in tests'); } } }).request(action, input);
  return f;
}

test('the older single-account copy also waits for review once after the update', async t => {
  const seen = before.map(r => directory.normalize(r.Address, true));
  seen[0] = '+320470123456';
  const f = legacy(t, { seen });
  // 2.12.0 left out names with an invisible mark. Reading them now is no reason to copy them.
  f.rows = [...after, card('\u05e9\u05dc\u05d5\u05dd\u200f', '+12025550105')];
  f.writeError = true;
  assert.ok((await f.request('scheduled')).error);
  assert.deepEqual(f.posts, []);
  f.writeError = false;
  for (let pass = 0; pass < 4; pass++) {
    assert.equal((await f.request('scheduled')).needsReview, true);
    assert.deepEqual(f.posts, []);
  }
  assert.ok(f.saved().seen.includes('+320470123456'));
  assert.ok(f.saved().review.includes('+12025550105'));
  f.rows = [...after, card('Genuinely new', '+12025550102')];
  assert.equal((await f.request('scheduled')).needsReview, true);
  assert.deepEqual(f.posts.map(p => p.phoneNumbers[0].value), ['+12025550102']);
  f.google = after.slice(3).map(r => ({ names: [{ displayName: r.Name }], phoneNumbers: [{ canonicalForm: r.Address }] }));
  assert.equal((await f.request('scheduled')).needsReview, false);
  assert.equal(f.posts.length, 1);
  // Turning it off and on again starts from the current phone.
  await f.request('auto', { enabled: false });
  await f.request('auto', { enabled: true });
  assert.equal((await f.request('scheduled')).needsReview, false);
  assert.equal(f.posts.length, 1);
});

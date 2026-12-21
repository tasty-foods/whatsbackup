'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAutoCopy } = require('../electron/phone-auto-copy');
const { createService, launchMode } = require('../electron/keyphone-service');

const id = 'main';
const phone = (Name, Address, Copies = 1) => ({ Name, Address, Copies });
const number = i => '+1202555' + String(1000 + i);
const google = (accountId, name, i, other = false) => ({
  accountId, id: 'person-' + i, name, numbers: [number(i)], emails: ['person' + i + '@example.org'], other,
});

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-phone-auto-'));
  t.after(() => {
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    fs.rmSync(home, { recursive: true, force: true });
  });
  const f = {
    home, rows: [phone('Original', number(0))], cards: [], requests: [], adds: [], errors: [],
    device: { name: 'Example phone', id: 'a'.repeat(64) }, secure: true,
    accounts: [{ id, email: 'main@example.org', legacy: false }, { id: 'second', email: 'second@example.org', legacy: false }],
  };
  const encrypted = new Map();
  const safeStorage = {
    isEncryptionAvailable: () => f.secure,
    encryptString: value => {
      if (f.writeError) throw new Error('private storage detail');
      const key = 'ciphertext-' + encrypted.size;
      encrypted.set(key, value);
      return Buffer.from(key);
    },
    decryptString: bytes => encrypted.get(bytes.toString()),
  };
  const keyphone = { request: async (action, input) => {
    f.requests.push(action);
    if (action === 'syncContacts') {
      f.info = { paired: true, deviceName: f.device.name, contactsAt: new Date().toISOString(),
        contacts: f.rows.length, ...f.sync };
      return f.info;
    }
    if (action === 'state') return { ...f.info, ...f.after };
    if (action === 'devices') return f.devices || [f.device];
    if (action === 'contacts') return f.page ? f.page(input) : f.rows.slice(input.offset, input.offset + 51);
    throw new Error('Unexpected phone action');
  } };
  const books = { request: async (action, input) => {
    f.requests.push('google-' + action);
    if (action === 'state') return { accounts: f.accounts, errors: f.errors };
    if (action === 'list') {
      assert.deepEqual(input, { refresh: true });
      return { accounts: f.accounts, cards: f.cards, errors: f.errors };
    }
    if (action !== 'add') throw new Error('Unexpected Google operation');
    f.adds.push(input);
    return f.add ? f.add(input) : { added: true };
  } };
  f.open = (source = keyphone) => createAutoCopy({ home, safeStorage, keyphone: source, books });
  f.auto = f.open();
  f.enable = async () => assert.deepEqual(await f.auto.set(id, true), {});
  return f;
}

test('off by default, explicit opt-in stores only an encrypted baseline, off works offline', async t => {
  const f = fixture(t);
  const off = { auto: false, autoAccount: '', needsReview: false, syncError: '' };
  assert.deepEqual(f.auto.state(), off);
  assert.deepEqual(await f.auto.run(id), {});
  assert.deepEqual(f.requests, []);
  await f.enable();
  assert.deepEqual(f.requests, ['google-state', 'syncContacts', 'devices', 'contacts', 'state']);
  assert.deepEqual(f.adds, []);
  assert.deepEqual(fs.readdirSync(f.home), ['phone-auto-copy.bin']);
  assert.match(fs.readFileSync(path.join(f.home, 'phone-auto-copy.bin'), 'utf8'), /^ciphertext-\d+$/);
  f.auto = f.open();
  assert.deepEqual(f.auto.state(), { auto: true, autoAccount: id, needsReview: false, syncError: '' });
  f.accounts = [];
  f.secure = false;
  f.requests.length = 0;
  assert.deepEqual(await f.auto.set('', false), {});
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.open().state(), off);
});

test('no baseline from a stale, incomplete, empty, changing, ambiguous or untrusted source', async t => {
  const f = fixture(t);
  const baseline = f.rows;
  for (const value of [
    { rows: [] }, { rows: [{ Name: 'Missing number' }] }, { sync: { error: 'private details' } },
    { sync: { contactsAt: '2000-01-01T00:00:00.000Z' } }, { sync: { paired: false } },
    { sync: { contacts: 2 } }, { after: { contactsAt: 'different import' } }, { after: { contactBusy: true } },
    { devices: [] }, { devices: [f.device, { ...f.device, id: 'b'.repeat(64) }] },
    { secure: false }, { writeError: true }, { errors: [{ error: 'private' }] },
  ]) {
    Object.assign(f, { rows: baseline, sync: {}, after: {}, devices: null, secure: true, writeError: false, errors: [] }, value);
    const result = await f.auto.set(id, true);
    assert.ok(result.error);
    assert.doesNotMatch(result.error, /private/i);
    assert.equal(f.auto.state().auto, false);
  }
  f.errors = [];
  for (const wrong of ['second-missing', 'legacy', 'phone', '', undefined]) assert.ok((await f.auto.set(wrong, true)).error);
  assert.deepEqual(f.adds, []);
  assert.deepEqual(fs.readdirSync(f.home), []);
});

test('existing, renamed, unnamed and reappearing numbers never become additions', async t => {
  const f = fixture(t);
  f.rows = Array.from({ length: 110 }, (_, i) => phone('Existing ' + i, number(i)));
  f.rows.push(phone('', number(111)), phone('Old', '0479 12 34 56'));
  await f.enable();
  assert.equal(f.requests.filter(a => a === 'contacts').length, 3);
  f.rows = [phone('Renamed', '001 202 555 1000'), phone('Added name', number(111)), phone('Belgian', '+32479123456')];
  await f.auto.run(id);
  f.rows.push(phone('Reappears', number(109)), { ...phone('  New contact ', '00 1 202 555 1212'), emails: ['ignore@example.org'] });
  f.cards = [google('second', 'Unrelated', 888), google(id, 'Also unrelated', 777)];
  assert.deepEqual(await f.open().run(id), {});
  assert.deepEqual(f.adds, [{ accountId: id, name: 'New contact', numbers: [number(212)], emails: [] }]);
  f.rows.at(-1).Name = 'After copying';
  await f.open().run(id);
  assert.equal(f.adds.length, 1);
});

test('cross-account details, duplicate names or numbers, unsafe entries and suggestions stay out of the copy', async t => {
  const f = fixture(t);
  await f.enable();
  f.rows.push(phone('Main', number(1)), phone('Second', number(2)), phone('Phone label', number(3)),
    phone('Same name', number(4)), phone('Copies', number(5), 2), phone('One', number(6)),
    phone('Two', number(6)), phone('', number(7)), phone('A\u202e', number(8)), phone('Code', '8850'),
    phone('Suggestion', number(9)), phone('Original', number(10)), phone('Allowed', number(11)));
  f.cards = [google(id, 'Main', 1), google('second', 'Second', 2), google('second', 'Another label', 3),
    google('second', 'SAME NAME', 12), google(id, 'Suggestion', 9, true), google('second', 'Google only', 13)];
  assert.deepEqual(await f.auto.run(id), {});
  assert.deepEqual(f.adds, [{ accountId: id, name: 'Allowed', numbers: [number(11)], emails: [] }]);
  assert.equal(f.auto.state().needsReview, true);
  f.rows = [phone('Main returns with another name', number(1)), phone('New label', number(2))];
  f.cards = [];
  await f.open().run(id);
  assert.equal(f.adds.length, 1);
  assert.equal(f.auto.state().needsReview, true);
});

test('a regional alias in another book or a repeated phone card blocks an apparent new international entry', async t => {
  const f = fixture(t);
  await f.enable();
  f.rows.push(phone('Card one', '+32479123456'), phone('Card two', '+32479123457'), phone('Other', '0479 12 34 57'));
  f.cards.push({ ...google('second', 'Other book', 1), numbers: ['0479 12 34 56'] });
  assert.deepEqual(await f.auto.run(id), {});
  assert.deepEqual(f.adds, []);
  assert.equal(f.auto.state().needsReview, true);
});

test('stop before writing if the destination, phone, snapshot or availability changes', async t => {
  const f = fixture(t);
  await f.enable();
  f.rows.push(phone('New', number(1)));
  assert.ok((await f.auto.run('second')).error);
  f.device.id = 'b'.repeat(64);
  assert.ok((await f.auto.run(id)).error);
  f.device.id = 'a'.repeat(64);
  f.accounts[0].email = 'wrong@example.org';
  assert.ok((await f.auto.run(id)).error);
  f.accounts[0].email = 'main@example.org';
  f.errors = [{ accountId: 'second', error: 'Private account detail' }];
  assert.ok((await f.auto.run(id)).error);
  assert.doesNotMatch(f.auto.state().syncError, /private/i);
  f.errors = [];
  f.after = { contacts: 3 };
  assert.ok((await f.auto.run(id)).error);
  f.after = {};
  f.writeError = true;
  assert.ok((await f.auto.run(id)).error);
  f.writeError = false;
  assert.equal(f.adds.length, 0);
  assert.deepEqual(await f.auto.run(id), {});
  assert.equal(f.auto.state().syncError, '');
  assert.equal(f.adds.length, 1);
});

test('journal unconfirmed writes before submission, without repeating after restart', async t => {
  const f = fixture(t);
  await f.enable();
  f.rows.push(phone('New', number(1)));
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  f.add = () => { started.resolve(); return gate.promise; };
  const running = f.auto.run(id);
  await started.promise;
  assert.ok((await f.auto.run(id)).error);
  assert.equal(f.open().state().needsReview, true);
  gate.reject(new Error('private lost reply'));
  const result = await running;
  assert.ok(result.error);
  assert.doesNotMatch(result.error, /private/i);
  f.auto = f.open();
  f.rows.at(-1).Name = 'Renamed';
  assert.deepEqual(await f.auto.run(id), {});
  assert.equal(f.adds.length, 1);
  assert.equal(f.auto.state().needsReview, true);
  f.cards = [google(id, 'Confirmed by Google', 1)];
  await f.auto.run(id);
  assert.equal(f.auto.state().needsReview, false);
  assert.equal(f.adds.length, 1);
});

test('each scheduled pass is bounded and leaves untouched entries eligible on the next pass', async t => {
  const f = fixture(t);
  await f.enable();
  for (let i = 1; i <= 27; i++) f.rows.push(phone('New ' + i, number(i)));
  await f.auto.run(id);
  assert.equal(f.adds.length, 25);
  assert.equal(f.auto.state().needsReview, true);
  await f.open().run(id);
  assert.equal(f.adds.length, 27);
  assert.equal(new Set(f.adds.map(a => a.numbers[0])).size, 27);
  assert.equal(f.auto.state().needsReview, false);
});

const root = path.resolve(__dirname, '..');
test('the synthetic native Bluetooth host provides identity and a fresh phonebook with no visible window', {
  skip: process.platform !== 'win32' || !fs.existsSync(path.join(root, 'native', 'KeyphoneHost.exe')),
}, async t => {
  const f = fixture(t);
  const options = { root, platform: 'win32', packaged: false,
    env: { ...process.env, WB_KEYPHONE_TEST: '1', WB_NO_WHATSAPP: '1' } };
  assert.deepEqual(launchMode(options), ['--test-profile']);
  const service = createService(options);
  service.start();
  t.after(() => service.stop());
  f.auto = f.open(service);
  await f.enable();
  assert.deepEqual(await f.auto.run(id), {});
  assert.equal(f.auto.state().needsReview, false);
  assert.deepEqual(f.adds, []);
});

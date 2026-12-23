'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const directory = require('../public/phone-directory');
const contacts = require('../public/contact-list');
const { readPeople } = require('../electron/contact-books');
const { createAutoCopy } = require('../electron/phone-auto-copy');
const { createContacts } = require('../electron/phone-contacts');

const source = fs.readFileSync(require.resolve('../public/phone-threads'), 'utf8');
const [abroad, belgium] = ['en-US', 'nl-BE'].map(locale => {
  const window = {};
  vm.runInNewContext(source, { window, Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ locale, timeZone: 'UTC' }) }) } });
  return window.PhoneThreads;
});
const texts = addresses => addresses.map((Address, i) => ({ Id: 't' + i, Address, Name: '', Body: 'Text', Direction: 'inbox',
  Time: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() }));
const groups = chats => [...chats].map(c => [...c.sms].map(m => m.id.slice(4)).join()).sort();

test('the phone service, the contact lists and the text conversations read a number the same way', () => {
  // The C# tests of the phone service check the same file.
  const table = fs.readFileSync(path.join(__dirname, '../native/keyphone/tests/numbers.txt'), 'utf8').trim().split(/\r?\n/).map(row => row.split('='));
  assert.ok(table.length > 30);
  for (const [raw, number] of table) {
    for (const belgian of [true, false]) assert.equal(directory.normalize(raw, belgian), number, raw);
    for (const threads of [abroad, belgium]) assert.equal(threads.combine([], [], texts([raw]))[0].phoneNumber, number, raw);
    // Reading the result again, as the desktop does with the phone's contacts, changes nothing.
    assert.equal(directory.normalize(number, false), number, raw);
  }
});

test('for every country code only a literal (0) is dropped, and never where it is dialled from abroad', () => {
  const kept = ['39', '378', '379', '225', '242'], national = ['1234567', '201234567', '470123456'];
  for (let code = 1; code < 1000; code++) for (const n of national) for (const gap of ['', ' ', '-', '. ']) for (const plus of ['+', '00']) {
    const raw = plus + code + gap + '(0)' + n, zero = kept.some(k => String(code).startsWith(k)) ? '0' : '';
    assert.equal(directory.normalize(raw, false), directory.normalize('+' + code + zero + n, false), raw);
    if (code !== 32) assert.equal(directory.normalize(plus + code + gap + '0' + n, false), '+' + code + '0' + n, raw);
  }
});

test('a bracketed text joins the phone contact, and texts that shared a conversation stay together', () => {
  const book = directory.group([{ Name: 'London', Address: '+442079460123' }, { Name: 'Rome', Address: '+39066981234' }]);
  const forms = ['+44 (0)20 7946 0123', '+4402079460123', '4402079460123', '0044 (0)20 7946 0123', '+442079460123'];
  for (const threads of [abroad, belgium]) {
    const [only, ...rest] = threads.combine([], [], texts(forms), 'all', book);
    assert.deepEqual([rest.length, only.sms.length, only.chatName, only.phoneNumber], [0, forms.length, 'London', '+442079460123']);
    assert.ok(threads.matches(only, '+44 (0)20') && threads.matches(only, '44020'));
    // Without the bracketed form in the archive a plain 0 is not guessed away.
    const plain = threads.combine([], [], texts(['+4402079460123', '+442079460123']), 'all', book);
    assert.deepEqual([groups(plain), [...plain].map(c => c.phoneNumber).sort()], [['t0', 't1'], ['+4402079460123', '+442079460123']]);
    // Rome really dials the 0. The next number and another country are other people.
    const others = ['+39 (0)6 698 1234', '+3966981234', '+44 (0)20 7946 0124', '+31 (0)20 794 6012', '+4402079460125'];
    const result = threads.combine([], [], texts([...forms, ...others]), 'all', book);
    assert.deepEqual(groups(result), ['t0,t1,t2,t3,t4', 't5', 't6', 't7', 't8', 't9']);
    assert.equal([...result].find(c => c.sms[0].id === 'sms:t5').chatName, 'Rome');
    assert.equal([...result].find(c => c.sms[0].id === 'sms:t7').chatName, '+442079460124');
  }
});

const CLIENT = 'synthetic.apps.googleusercontent.com', person = (name, value) =>
  ({ resourceName: 'people/' + name.replace(/\W/g, ''), names: [{ displayName: name }], phoneNumbers: [{ value }] });

test('a contact Google stores with (0) is the same person as the phone contact, not a new one', async t => {
  const connections = [person('London', '+44 (0)20 7946 0123'), person('Rome', '+39 (0)6 698 1234')];
  const saved = await readPeople('fake', false, async () => Response.json({ connections }));
  assert.deepEqual(saved.map(c => c.numbers), [['+442079460123'], ['+39066981234']]);
  const cards = [...saved.map(c => ({ ...c, accountId: 'main' })),
    ...[['London', '+442079460123'], ['Rome', '+39066981234']].map(([name, number], id) => ({ accountId: 'phone', id, name, numbers: [number], emails: [] }))];
  const people = contacts.combine(cards, { primary: 'main' });
  assert.deepEqual(people.map(p => [p.name, p.accounts, p.conflict, p.duplicate]).sort(),
    [['London', ['main', 'phone'], false, false], ['Rome', ['main', 'phone'], false, false]]);
  assert.deepEqual(contacts.plan(people, 'main').ready, []);
});

// Lists as 2.12.0 saved them, and as they were saved just before this change.
const LISTS = [['2.12.0', { seen: ['+4402079460123', '+4402079460124', '+12025550100'] }],
  ['new list', { seen: ['+4402079460123', '+442079460123', '+442079460124', '+12025550100'], baseline: '2.2' }]];

test('a list saved before this change copies nothing to Google', async t => {
  for (const older of [false, true]) for (const [label, list] of LISTS) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-phone-fix-brackets-'));
    t.after(() => {
      assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
      fs.rmSync(home, { recursive: true, force: true });
    });
    const safeStorage = { isEncryptionAvailable: () => true, encryptString: s => Buffer.from('E' + s), decryptString: b => b.toString().slice(1) };
    // One contact Google stores with (0), one that is only on the phone, one without any change.
    let rows = [['London', '+442079460123'], ['Phone only', '+442079460124'], ['Unchanged', '+12025550100']];
    let google = [person('London', '+44 (0)20 7946 0123')];
    const posts = [], id = 'a'.repeat(64);
    let at;
    const keyphone = { request: async (action, input) => action === 'devices' ? [{ id, name: 'Phone' }] :
      action === 'contacts' ? rows.slice(input.offset, input.offset + 51).map(([Name, Address]) => ({ Name, Address, Copies: 1 })) :
        { paired: true, deviceName: 'Phone', contacts: rows.length, contactFormat: 2, contactsAt: at = action === 'syncContacts' ? new Date().toISOString() : at } };
    const fetchImpl = async (url, options) => {
      if (options.method === 'POST') { posts.push(JSON.parse(options.body).phoneNumbers[0].value); return Response.json({ resourceName: 'people/new' }); }
      return Response.json({ connections: google });
    };
    const books = { request: async (action, input) => {
      if (action === 'add') { posts.push(input.numbers[0]); return { added: true }; }
      return { accounts: [{ id: 'main', email: 'main@example.org', legacy: false }], errors: [],
        cards: (await readPeople('fake', false, fetchImpl)).map(c => ({ ...c, accountId: 'main' })) };
    } };
    const file = path.join(home, older ? 'phone-contacts.bin' : 'phone-auto-copy.bin');
    fs.writeFileSync(file, safeStorage.encryptString(JSON.stringify(older ?
      { clientId: CLIENT, accessToken: 'token', refreshToken: 'refresh', expiresAt: Date.now() + 3600000, linkId: 'link', auto: true, attempted: [], review: [], ...list } :
      { version: 1, accountId: 'main', email: 'main@example.org', device: id, review: [], deferred: false, ...list })));
    // A restart before every pass.
    const link = () => createContacts({ home, settings: { read: () => ({ gmailClientId: CLIENT }) }, safeStorage, keyphone, fetchImpl, shell: {} });
    const copy = () => createAutoCopy({ home, safeStorage, keyphone, books });
    const pass = () => older ? link().request('scheduled') : copy().run('main');
    const review = async () => (older ? await link().request('state') : copy().state()).needsReview;
    for (let i = 0; i < 4; i++) assert.equal((await pass()).error, undefined);
    assert.deepEqual(posts, [], label);
    // Only the contact Google does not have asks for a review, and only after the update from 2.12.0.
    assert.equal(await review(), label === '2.12.0');
    google = [...google, person('Phone only', '0044(0)20 7946 0124')];
    assert.equal((await pass()).error, undefined);
    assert.equal(await review(), false, label);
    // Added to the phone later: already in Google with (0), and one Google does not have.
    google = [...google, person('Leeds', '+44 (0)113 496 0123')];
    rows = [...rows, ['Leeds', '+441134960123'], ['Genuinely new', '+441134960124']];
    for (let i = 0; i < 2; i++) assert.equal((await pass()).error, undefined);
    assert.deepEqual(posts, ['+441134960124'], label);
  }
});

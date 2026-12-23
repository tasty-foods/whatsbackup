'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const directory = require('../public/phone-directory');

const source = fs.readFileSync(require.resolve('../public/phone-threads'), 'utf8');
const [abroad, belgium] = ['en-US', 'nl-BE'].map(locale => {
  const window = {};
  vm.runInNewContext(source, { window, Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ locale, timeZone: 'UTC' }) }) } });
  return window.PhoneThreads;
});
const start = Date.UTC(2026, 0, 1);
const texts = addresses => addresses.map((Address, i) => ({ Id: 't' + i, Address, Name: '', Body: 'Text', Direction: 'inbox',
  Time: new Date(start + i * 1000).toISOString() }));
const chat = (chatId, chatName) => ({ chatId, chatName, lastTs: start, cnt: 1, isGroup: false });
// Which texts share a conversation. The order of the conversations does not matter.
const groups = chats => [...chats].map(c => [...c.sms].map(m => m.id.slice(4)).join()).sort();

test('every way to write a Belgian number reaches the same conversation, contact and WhatsApp chat', () => {
  const forms = ['+320470123456', '+32 (0)470 12 34 56', '0032 (0) 470 123456', '00320470123456',
    '+32-(0)470-123456', '320470123456', '0470 12 34 56', '+32470123456'];
  const contacts = directory.group([{ Name: 'Contact', Address: '+320470123456' }]);
  assert.equal(contacts[0].number, '+32470123456');
  for (const threads of [abroad, belgium]) {
    const [only, ...rest] = threads.combine([chat('32470123456@c.us', 'On WhatsApp')], [], texts(forms), 'all', contacts);
    assert.deepEqual([rest.length, only.sms.length, only.chatId, only.chatName, only.phoneNumber],
      [0, forms.length, '32470123456@c.us', 'Contact', '+32470123456']);
    assert.ok(threads.matches(only, '+320470'));
  }
});

test('a text and a contact with the same full number always get the same number', () => {
  for (const address of ['+320470123456', '+32047012345', '+32021234567', '+32 (0)2 123 45 67', '0032 (0)470 123456', '+32470123456',
    '+3221234567', '+3204701234567', '+320470', '+32012345678', '+390612345678', '+39 0470 123456', '+2250470123456', '+44 (0)20 7946 0123',
    '+12025550123', '+31201234567', '+330470123456', '+3200470123456']) {
    const [{ phoneNumber }] = abroad.combine([], [], texts([address]));
    assert.equal(phoneNumber, directory.normalize(address, false) || address, address);
  }
});

test('people whose numbers are close keep their own conversation', () => {
  // A mobile number, a fixed number with the same first digits, the next mobile number, and Italy, where the 0 belongs to the number.
  const people = [['Mobile', '+320470123456', '32470123456'], ['Fixed', '+32047012345', '3247012345'], ['Next', '+320470123457', '32470123457'],
    ['Italy', '+390470123456', '390470123456'], ['Too long', '+3204701234567', '3204701234567']];
  const chats = people.map(([name, , id]) => chat(id + '@c.us', name));
  for (const threads of [abroad, belgium]) for (const known of [chats, []]) {
    const result = threads.combine(known, [], texts([...people, ...people].map(p => p[1])), 'sms');
    assert.deepEqual(groups(result), people.map((_, i) => ['t' + i, 't' + (i + people.length)].join()).sort());
    for (const c of known.length ? result : []) {
      const [name, , id] = people[c.sms[0].id.slice(5)];
      assert.deepEqual([c.chatId, c.chatName, c.phoneNumber], [id + '@c.us', name, '+' + id]);
    }
  }
});

test('texts that already shared a conversation stay together', () => {
  assert.deepEqual(groups(abroad.combine([], [], texts(['+320470123456', '320470123456']))), ['t0,t1']);
  // A hidden WhatsApp ID linked to a number that was saved with the extra 0.
  const chats = [chat('119000000000@lid', 'Hidden')];
  for (const number of ['320470123456', '+320470123456', '32470123456']) {
    const [only, ...rest] = abroad.combine(chats, [{ id: '119000000000@lid', number }], texts(['+320470123456', '+32470123456']));
    assert.deepEqual([rest.length, only.chatId, only.sms.length], [0, '119000000000@lid', 2]);
  }
  // Without any international form a bare number abroad is still nobody's.
  assert.equal(abroad.combine([], [], texts(['320470123456']))[0].phoneNumber, '320470123456');
});

test('the digits of a hidden WhatsApp ID never become a phone number', () => {
  const id = '320470123456@lid', contacts = [{ id, number: '320470123456', name: 'Hidden', is_my_contact: 1 }];
  for (const threads of [abroad, belgium]) {
    assert.deepEqual([...threads.recipients([chat(id, 'Hidden')], contacts)], []);
    const result = threads.combine([chat(id, 'Hidden')], contacts, texts(['+320470123456', '+32470123456']));
    assert.equal(result.find(c => c.sms).chatId, 'sms:t0');
    assert.equal(result.length, 2);
  }
});

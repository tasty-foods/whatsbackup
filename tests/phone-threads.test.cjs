'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { combine, matches, search, recipients } = require('../public/phone-threads');

const start = Date.UTC(2026, 0, 1);
const chat = (chatId, chatName, extra) => Object.freeze({
  chatId, chatName, lastTs: start, cnt: 2, lastBody: 'WhatsApp preview', lastType: 'chat',
  lastFromMe: 0, isGroup: false, ...extra,
});
const sms = (Id, Address, seconds, extra) => Object.freeze({
  Id, Address, Time: new Date(start + seconds * 1000).toISOString(),
  Body: 'Text ' + Id, Name: '', Direction: 'inbox', ...extra,
});

test('Belgian mobile, + and 00 formats share a thread in chronological order without changing WhatsApp', () => {
  const wa = chat('32479123456@c.us', 'Anne', { behind: true });
  const other = chat('12000000000@g.us', 'Anne', { isGroup: true });
  const chats = Object.freeze([other, wa]);
  const texts = Object.freeze([
    sms('3', '0479 12 34 56', 90, { Direction: 'sent', Body: 'שלום' }),
    sms('1', '+32 479 12 34 56', -7),
    sms('2', '003-247-9123456', 72),
  ]);
  const [first, second] = combine(chats, [], texts, 'all');
  assert.equal(second, other);
  assert.equal(first.chatId, wa.chatId);
  assert.equal(first.chatName, 'Anne');
  assert.equal(first.phoneNumber, '+32479123456');
  assert.equal(first.lastSms, true);
  assert.equal(first.smsOnly, false);
  assert.equal(first.behind, true);
  assert.equal(first.cnt, 5);
  assert.equal(first.lastBody, 'שלום');
  assert.equal(first.lastFromMe, true);
  assert.equal(first.lastTs, start + 90000);
  assert.deepEqual(first.sms.map(m => m.id), ['sms:1', 'sms:2', 'sms:3']);
  assert.deepEqual(first.sms[0], { id: 'sms:1', chatId: wa.chatId, chatName: 'Anne', ts: start - 7000,
    fromMe: false, body: 'Text 1', type: 'chat', sms: true });
  assert.equal(first.sms.at(-1).fromMe, true);
  assert.equal(combine(chats, [], texts, 'whatsapp'), chats);
  assert.equal(wa.sms, undefined);
  assert.deepEqual(combine(chats, [], [], 'sms'), []);
});

test('channel filters choose the right preview and preserve direct chat identity', () => {
  const wa = chat('13475550123@s.whatsapp.net', 'Mike');
  const other = chat('32479123455@c.us', 'Art');
  const messages = [sms('t', '001-347-5550123', -1)];
  const [combined] = combine([wa], [], messages);
  assert.equal(combined.lastSms, false);
  assert.equal(combined.lastBody, wa.lastBody);
  assert.equal(combined.lastTs, start);
  assert.equal(combined.cnt, 3);
  const filtered = combine([wa, other], [], messages, 'sms');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].smsOnly, true);
  assert.equal(filtered[0].lastSms, true);
  assert.equal(filtered[0].chatId, wa.chatId);
  assert.equal(filtered[0].cnt, 1);
  assert.equal(filtered[0].lastBody, 'Text t');
  assert.equal(filtered[0].lastTs, start - 1000);
  const [empty] = combine([chat(wa.chatId, wa.chatName, { empty: true, cnt: 0 })], [], messages);
  assert.equal(empty.empty, false);
  assert.equal(empty.lastSms, true);
  assert.equal(empty.lastBody, 'Text t');
});

test('an explicit hidden ID mapping resolves locally, including saved contacts with no chat', () => {
  const wa = chat('119000000000@lid', 'unknown');
  const phone = '32479123456';
  const texts = [sms('1', '0479 12 34 56', 41)];
  for (const contact of [
    { id: phone + '@c.us', lid: wa.chatId, name: 'Eve', short_name: 'Evie' },
    { id: wa.chatId, number: phone, name: 'Eve', short_name: 'Evie' },
  ]) {
    const [merged] = combine([wa], [contact], texts);
    assert.equal(merged.chatId, wa.chatId);
    assert.equal(merged.chatName, 'Eve');
    assert.ok(matches(merged, 'eViE'));
    assert.ok(matches(merged, '0032 479 123456'));
    const [standalone] = combine([], [contact], texts);
    assert.equal(standalone.chatName, 'Eve');
    assert.equal(standalone.smsOnly, true);
    assert.equal(standalone.chatId, 'sms:1');
  }
});

test('never join by group, self, display name, hidden ID digits, phone suffix or ambiguous aliases', () => {
  const p = '32479123456';
  const wa = chat(p + '@c.us', 'Ann');
  const hidden = chat(p + '@lid', 'Ann');
  const messages = [sms('a', '+' + p, 2)];
  for (const [chats, book] of [
    [[chat(p + '@g.us', 'Ann', { isGroup: true })], [{ id: p + '@g.us', is_group: 1, number: p }]],
    [[chat('44979123456@c.us', 'Ann')], []],
    [[wa], [{ id: wa.chatId, number: p, is_me: 1, name: 'Mine' }]],
    [[hidden], [{ id: hidden.chatId, number: p }]],
    [[chat('999999@lid', 'Ann')], [{ id: wa.chatId, lid: '999999@lid' }, { id: '32479123459@c.us', lid: '999999@lid' }]],
    [[wa, chat('999999@lid', 'Ann')], [{ id: wa.chatId, lid: '999999@lid' }]],
  ]) {
    const result = combine(chats, book, messages);
    assert.equal(result.length, chats.length + 1);
    assert.equal(result[0].smsOnly, true);
    assert.equal(result[0].chatId, 'sms:a');
    assert.equal(result[0].chatName, '+' + p);
    assert.ok(chats.every(c => result.includes(c)));
  }
});

test('service codes, nonnumeric senders, and missing addresses never absorb unrelated SMS', () => {
  const rows = combine([], [], [
    sms('c', '8850', 1), sms('d', '8850', 2), sms('a', 'Bank8850', 6),
    sms('b', '+32479008850', 4), sms('e', '', 5), sms('f', '', 7),
  ]);
  assert.equal(rows.length, 5);
  const code = rows.find(c => c.chatName === '8850');
  assert.equal(code.sms.length, 2);
  assert.equal(code.phoneNumber, '8850');
  assert.equal(code.chatId, 'sms:c');
  assert.ok(rows.every(r => !/8850/.test(r.chatId)));
  assert.equal(rows.filter(r => r.chatName === 'Unknown number').length, 2);
  assert.ok(rows.some(r => r.chatName === 'Bank8850' && r.sms.length === 1));
  assert.equal(combine([], [], [sms('g', '55512345', 1)])[0].phoneNumber, '55512345');
});

test('the newest useful phone name wins and name, number and body searches remain distinct', () => {
  const wa = chat('32479123456@c.us', 'Office');
  const rows = combine([wa], [{ id: wa.chatId, pushname: 'Old office' }], [
    sms('z', '+32479123456', 5, { Name: 'Office KP', Body: 'a blue bike' }),
    sms('a', '0479123456', 3, { Name: 'Prior name', Body: 'Blue Boat' }),
    sms('b', '0479123456', 7, { Name: '0479-123456' }),
  ]);
  assert.equal(rows[0].chatName, 'Office KP');
  for (const q of ['office kp', 'prior NAME', 'Old office', '0479 12', '+32-479', '0032479']) {
    assert.ok(matches(rows[0], q), q);
  }
  assert.equal(matches(rows[0], 'Blue'), false);
  assert.equal(matches(wa, 'Office'), false);
  assert.deepEqual(search(rows, ' BLUE ').map(m => m.id), ['sms:z', 'sms:a']);
  assert.deepEqual(search(rows, 'office kp'), []);
  assert.deepEqual(search(rows, ''), []);
});

test('IDs stay deterministic across a page overlap and equal timestamps, and search returns at most 200 hits', () => {
  const texts = Array.from({ length: 210 }, (_, i) => sms('m' + i, '8850', i));
  texts.push(sms('m0b', '8850', 0), texts[50], texts[0]);
  const rows = combine([], [], texts.reverse());
  assert.equal(rows[0].sms.length, 211);
  assert.equal(rows[0].chatId, 'sms:m0');
  const hits = search(rows, 'Text');
  assert.equal(hits.length, 200);
  assert.equal(hits[0].id, 'sms:m209');
  assert.equal(hits.at(-1).id, 'sms:m10');
});

test('browser global handles local numbers by region or exact archive evidence', () => {
  const source = fs.readFileSync(require.resolve('../public/phone-threads'), 'utf8');
  for (const locale of ['en-US', 'nl-BE']) {
    const window = {};
    const Intl = { DateTimeFormat: () => ({ resolvedOptions: () => ({ locale, timeZone: 'UTC' }) }) };
    vm.runInNewContext(source, { window, Intl });
    const { combine } = window.PhoneThreads;
    const local = sms('b', '03 555 12 34', 1);
    assert.equal(combine([], [], [local])[0].phoneNumber, locale === 'nl-BE' ? '+3235551234' : local.Address);
    const both = combine([], [], [local, sms('a', '0032-3-5551234', 0)]);
    assert.equal(both.length, 1);
    assert.equal(both[0].phoneNumber, '+3235551234');
    assert.equal(combine([], [], [local, sms('c', '+32 (0)3 555 12 34', 6)]).length, 1);
  }
});

test('recipient picker accepts saved numbers, direct chats and explicitly mapped hidden IDs', () => {
  const chats = [
    chat('32479123456@c.us', 'Old name'), chat('12425550123@s.whatsapp.net', 'Diane'),
    chat('123456789012345@lid', 'Charles'),
  ];
  const contacts = [
    { id: chats[0].chatId, name: 'Alice', number: '32479123456', is_my_contact: 1 },
    { id: '32479000000@c.us', name: 'Bob', is_my_contact: 1 },
    { id: '32479000001@c.us', lid: chats[2].chatId, is_my_contact: 0 },
    { id: '32479000002@c.us', name: 'Unsaved business', is_my_contact: 0 },
    { id: '32479000003@c.us', pushname: 'Stranger' },
  ];
  assert.deepEqual(recipients(chats, contacts), [
    { chatId: chats[0].chatId, name: 'Alice', number: '+32479123456' },
    { chatId: null, name: 'Bob', number: '+32479000000' },
    { chatId: chats[2].chatId, name: 'Charles', number: '+32479000001' },
    { chatId: chats[1].chatId, name: 'Diane', number: '+12425550123' },
  ]);
});

test('recipient picker refuses groups, self, malformed destinations and conflicting links', () => {
  const d = n => '3247900000' + n + '@c.us';
  const chats = [
    chat('32479000000@g.us', '+32479000000'), chat(d(0), 'Group', { isGroup: true }),
    chat('32479123456@lid', '+32479000900'), chat('8850@c.us', 'Short code'),
    chat('0479000000@c.us', 'Local'), chat('status@broadcast', '+32479123456'),
    chat(d(1), 'Self'), chat('3000@lid', 'Self alias'), chat('2000@lid', 'Conflicting'),
    chat(d(4), 'One'), chat('4000@lid', 'Duplicate'), chat(d(5), 'Inconsistent'),
  ];
  const contacts = [
    { id: d(0), is_group: 1, name: 'Group' },
    { id: d(1), is_me: 1, name: 'Me' },
    { id: '3000@lid', is_me: 1 },
    { id: d(8), lid: '3000@lid', name: 'Self alias' },
    { id: '32479123456@lid', number: '32479123456', name: 'No real number' },
    { id: '932479123456@lid', number: '32479123456-12', name: 'Extension' },
    { id: '0032479123456@lid', number: '0032479123456', name: 'Hidden' },
    { id: d(2), lid: '2000@lid', name: 'One' },
    { id: d(3), lid: '2000@lid', name: 'Another' },
    { id: d(4), lid: '4000@lid', name: 'Duplicate' },
    { id: d(5), number: '32479000006', name: 'Conflicting fields' },
    { id: d(7), name: 'Same number used twice' },
    { id: '7000@lid', number: '32479000007', name: 'Different name' },
  ];
  assert.deepEqual(recipients(chats, contacts), []);
});

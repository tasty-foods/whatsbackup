'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { combine, plan, email } = require('../public/contact-list');

const one = '+32479123456', two = '+12025550123';
const personal = 'id-1', work = 'id-2';
const card = (accountId, id, name, numbers = [], emails = [], extra = {}) =>
  ({ accountId, id, name, numbers, emails, ...extra });

test('email identity is normalized without dropping tags, dots or international addresses', () => {
  assert.equal(email("  O'Neil.S+Shop@EXAMPLE.ORG "), "o'neil.s+shop@example.org");
  assert.equal(email('בלגיה@דוגמה.org'), 'בלגיה@דוגמה.org');
  for (const bad of [42, null, undefined, 'ab@lid', 'hidden@s.whatsapp.net', 'a@-example.org',
    'a@x..org', 'a@x-.org', '.a@x.org', 'a.@x.org', 'a\0b@example.org', 'a'.repeat(65) + '@b.org']) {
    assert.equal(email(bad), '');
  }
});

test('one saved person can cover several phones, emails and books without duplicate warnings', () => {
  const cards = [
    card('phone', '1', 'Anna Chen', ['0479 12 34 56']),
    card('whatsapp', '1', 'ANNA CHEN', [two]),
    card(personal, 'p', 'anna  chen', [], [' A.Chen+shop@EXAMPLE.org ']),
    card(work, 'p', ' Anna Chen ', [two, '+32 (0)479 12 34 56', '0032479123456'],
      ['a.chen+shop@example.org', 'another@example.org']),
    card(personal, 'other', 'Anna Chen', [], ['another@example.org'], { other: true }),
  ];
  const settings = { primary: work, belgian: true };
  const people = combine(cards, settings);
  assert.equal(people.length, 1);
  const [person] = people;
  assert.deepEqual(person.names, ['Anna Chen']);
  assert.equal(person.cards[0], cards[3]);
  assert.equal(person.cards.length, cards.length);
  assert.equal(person.accounts[0], work);
  assert.equal(person.accounts.length, 4);
  assert.deepEqual(person.numbers, [two, one]);
  assert.deepEqual(person.emails, ['a.chen+shop@example.org', 'another@example.org']);
  assert.equal(person.duplicate || person.conflict || person.other, false);
  assert.deepEqual(combine([...cards].reverse(), settings), people);
  const [alternate] = combine(cards, { ...settings, primary: personal });
  assert.equal(alternate.name, 'anna  chen');
  assert.equal(alternate.key, person.key);
  assert.doesNotMatch(person.key, /@|32479|chen/i);
});

test('matching addresses are exact, without Gmail alias guessing or name-only matches', () => {
  const people = combine([
    card(work, '1', 'Jamie', [], ['j.smith@example.org']),
    card(work, '2', 'Jamie', [], ['jsmith@example.org']),
    card(personal, '3', 'Jamie', [], ['jsmith+work@example.org']),
  ]);
  assert.equal(people.length, 3);
  assert.ok(people.every(person => person.conflict && !person.duplicate));
  assert.deepEqual(plan(people, 'third').review, people);
});

test('do not blend a family mailbox, shared phone or transitively linked contacts', () => {
  for (const cards of [
    [card(work, 'a', 'A', [one]), card(personal, 'b', 'B', [one])],
    [card(work, 'a', 'A', [], ['family@example.org']), card(personal, 'b', 'B', [], ['FAMILY@example.org'])],
    [card(work, 'a', 'Team', [one], ['team@example.org']), card(personal, 'b', 'Team', [two], ['team@example.org'])],
    [card(work, 'a', 'Team', [one], ['a@example.org']), card(personal, 'b', 'Team', [one], ['b@example.org'])],
    [card(work, 'a', 'A', [one]), card('legacy', 'b', '', [one, two]), card(personal, 'c', 'B', [two])],
    [card(work, 'a', 'A', [one]), card('legacy', 'b', '', [one, two]), card(personal, 'c', 'A', [two])],
  ]) {
    const people = combine(cards);
    assert.equal(people.length, cards.length);
    assert.ok(people.every(person => person.cards.length === 1 && person.conflict));
    assert.deepEqual(plan(people, 'third').ready, []);
    assert.deepEqual(people, combine([...cards].reverse()));
  }
});

test('duplicates require repeated saved details in the same account, not a repeated API page', () => {
  const row = card(work, 'a', 'A', [one, one]);
  const [clean] = combine([row, { ...row }, { ...row, accountId: personal }, { ...row, other: true }]);
  assert.equal(clean.duplicate, false);
  assert.equal(clean.cards.length, 3);
  const people = combine([row, { ...row, id: 'b' }, card('phone', 'c', 'B', [two], [], { copies: 3 })]);
  assert.equal(people.length, 2);
  assert.ok(people.every(person => person.duplicate && !person.conflict));
  assert.deepEqual(plan(people, personal).review, people);
  const changed = combine([row, { ...row, name: 'B', numbers: [two] }]);
  assert.equal(changed.length, 2);
  assert.ok(changed.every(person => person.conflict));
});

test('only offer missing named contacts, never infer a saved entry from Gmail suggestions', () => {
  const people = combine([
    card(personal, '1', 'Here', [one]),
    card(work, '2', 'Email', [], ['email@example.org']),
    card(personal, '3', 'EMAIL', [], [' EMAIL@EXAMPLE.ORG '], { other: true }),
    card(work, '4', '', [two]),
    card(work, '5', 'Guess', [two], [], { other: true }),
    card(personal, '6', 'Only suggestion', [], ['suggestion@example.org'], { other: true }),
    card('whatsapp', '7', 'Ben', ['+12025550124']),
  ]);
  assert.equal(people.length, 5);
  const names = rows => rows.map(row => row.name);
  const { ready, present, review } = plan(people, personal);
  assert.deepEqual(names(ready), ['Ben', 'Email']);
  assert.deepEqual(names(present), ['Here']);
  assert.deepEqual(names(review), [two]);
  assert.equal(people.find(row => row.name === 'Only suggestion').other, true);
  assert.deepEqual(names(plan(people, 'phone').ready), ['Ben', 'Here']);
  assert.deepEqual(plan(people, 'whatsapp').ready, []);
  assert.deepEqual(plan(people, '').ready, []);
});

test('a suggestion cannot supply additional details to a saved contact', () => {
  const people = combine([
    card('phone', '1', 'Beth', [one]),
    card(work, '2', 'Beth', [one], ['private@example.org'], { other: true }),
  ]);
  assert.equal(people.length, 2);
  assert.deepEqual(people.find(person => !person.other).emails, []);
  assert.deepEqual(plan(people, personal).ready, []);
});

test('a large Google card remains whole for review rather than being partially copied', () => {
  const emails = Array.from({ length: 51 }, (_, i) => 'list' + i + '@example.org');
  const people = combine([card(work, 'big', 'Many fields', [], emails)]);
  assert.equal(people.length, 1);
  assert.deepEqual(people[0].emails, emails);
  assert.deepEqual(plan(people, personal).review, people);
});

test('unsupported fields remain available for review and are never silently copied', () => {
  const cards = [
    card('phone', '1', 'Local', ['0479123456']),
    card('phone', '2', 'Short', ['8850']),
    card('whatsapp', '3', 'Hidden', ['123456789@lid']),
    card(work, '4', 'Mixed', ['+12025550125', '123'], ['test@example.org']),
    card(work, '5', 'Unsafe\u202e', [one]),
    card(work, '6', two, [two]),
    card(work, '7', 'Missing'),
    card(work, '8', 'Email label@example.org', [], ['valid@example.org']),
    ...['x@y', 'a..b@example.org', 'x@example.o rg', 'ab@c.us', 'a@b@c.org', 'a\u200b@b.org']
      .map((address, i) => card(work, 'bad' + i, 'Bad ' + i, [], [address])),
  ];
  const people = combine(cards, { belgian: false });
  assert.equal(people.length, cards.length);
  assert.deepEqual(plan(people, personal), { ready: [], review: people, present: [] });
  assert.equal(people.find(p => p.name === 'Local').cards[0], cards[0]);
  assert.deepEqual(people.find(p => p.name === 'Local').numbers, []);
  assert.deepEqual(people.find(p => p.name === one).names, []);
  assert.equal(new Set(people.map(p => p.key)).size, cards.length);
});

test('browser and desktop use the same logic without mutating cards', () => {
  const context = vm.createContext({ window: {} });
  for (const script of ['phone-directory', 'contact-list']) {
    vm.runInContext(fs.readFileSync(require.resolve('../public/' + script), 'utf8'), context);
  }
  const cards = Object.freeze([
    Object.freeze(card(work, '1', ' שלום ', Object.freeze([one]), Object.freeze([]))),
  ]);
  const browser = context.window.ContactList;
  assert.equal(JSON.stringify(browser.combine(cards)), JSON.stringify(combine(cards)));
  assert.equal(browser.plan(browser.combine(cards), personal).ready[0].name, 'שלום');
  assert.equal(cards[0].name, ' שלום ');
});

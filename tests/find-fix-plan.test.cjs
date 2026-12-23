// Dates that were read wrongly, and what the local reader understood staying
// when the AI leaves it out.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const planner = require('../src/find/plan');

const NOW = new Date(2026, 11, 23, 12).getTime();                                 // a Wednesday
const day = (y, m, d) => new Date(y, m - 1, d).getTime();
const isChat = (name) => ['van dam', 'lotte'].includes(name);
const read = (q, now = NOW) => planner.localPlan(q, now, { isChat });
const span = (q, now) => { const p = read(q, now); return [p.from, p.to]; };
const words = (p) => p.groups.map((g) => g[0]);
const on = (y, m, d) => [day(y, m, d), day(y, m, d + 1)];
const month = (y, m) => [day(y, m, 1), day(y, m + 1, 1)];

test('I8: a date in figures is never rolled over into another month', () => {
  assert.deepEqual(span('invoice 12/25/2025'), on(2025, 12, 25));                 // only one reading is possible
  assert.deepEqual(span('invoice 25/12/2025'), on(2025, 12, 25));
  assert.deepEqual(span('invoice 05/04/2025'), on(2025, 4, 5));                   // both are: the day comes first, as before
  assert.deepEqual(span('invoice 2025-12-25'), on(2025, 12, 25));
  for (const wrong of ['31/11/2025', '30/02/2025', '13/13/2025', '2025-02-30', '2025-13-01']) {
    const p = read('pictures of ' + wrong);
    assert.deepEqual([p.from, p.to], [0, 0], wrong);
    assert.equal(p.exact.length, 1, wrong + ' is looked for as it was typed');
  }
});

test('I8: a day still to come this year is the one that has been', () => {
  assert.deepEqual(span('photos from 25 december'), on(2025, 12, 25));
  assert.deepEqual(span('photos from 23 december'), on(2026, 12, 23));            // today
  assert.deepEqual(span('photos from 25 december 2026'), on(2026, 12, 25));       // the year was given
  assert.deepEqual(span('photos from december'), month(2026, 12));
  assert.deepEqual(span('foto van 29 februari'), on(2024, 2, 29));                // the last one there was
  assert.deepEqual(span('photos 31 november 2025'), month(2025, 11));             // no such day: that month
  assert.deepEqual(words(read('photos 31 november 2025')), []);
});

test('I8: a day number makes a short month name a month', () => {
  for (const [q, want] of [['photos 24 dec', on(2025, 12, 24)], ['photos 2 may', on(2026, 5, 2)], ['foto 3 mei', on(2026, 5, 3)], ['photos 24 dec 2024', on(2024, 12, 24)]]) {
    const p = read(q);
    assert.deepEqual([p.from, p.to], want, q);
    assert.deepEqual(words(p), [], q);
  }
  assert.deepEqual(span('may contract'), [0, 0]);
  assert.deepEqual(span('jan bakker'), [0, 0]);
});

test('I8: "last december" and "last sunday"', () => {
  for (const q of ['photos from last december', 'fotos vorige december', 'photos last dec']) {
    const p = read(q);
    assert.deepEqual([p.from, p.to], month(2025, 12), q);
    assert.deepEqual(words(p), [], q);
  }
  assert.deepEqual(span('photos last march'), month(2026, 3));
  assert.deepEqual(span('photos last december', day(2026, 3, 5)), month(2025, 12));
  for (const q of ['photos last sunday', 'fotos afgelopen zondag', 'photos dimanche dernier', 'bilder letzten sonntag', 'fotos domingo pasado']) {
    const p = read(q);
    assert.deepEqual([p.from, p.to], on(2026, 12, 20), q);
    assert.deepEqual(words(p), [], q);
  }
  assert.deepEqual(span('photos last wednesday'), on(2026, 12, 16));              // not today
  assert.deepEqual(span('sunday market'), [0, 0]);
  assert.deepEqual(words(read('sunday market')), ['sunday', 'market']);
});

const blank = { intent: 'find', language: 'en', concepts: [['boxes']], exclude: [], exact: [], kinds: [], doc_type: '', person: '', person_spellings: [], direction: '', date_from: '', date_to: '', sort: 'relevance', meaning: 'boxes', isolate: false };
const ai = (q, patch = {}) => planner.fromAi({ ...blank, ...patch }, q, NOW, { isChat });

test('I9: a date nobody can mistake is kept when the AI leaves it out, and nothing else is', () => {
  const p = ai('photos I sent about the boxes last month');
  assert.equal(p.ai, true);
  assert.deepEqual([p.from, p.to], month(2026, 11));
  assert.deepEqual(words(p), ['boxes']);
  // What it leaves empty is its answer: a kind, a direction, a name.
  assert.deepEqual([p.kinds, p.dir, p.docType, p.person], [[], '', '', '']);
  const q = ai('invoices from Van Dam about boxes', { concepts: [['boxes'], ['van dam']] });
  assert.deepEqual([q.person, q.docType, words(q)], ['', '', ['boxes', 'van dam']]);
  for (const [text, want] of [['boxes 12/03/2026', on(2026, 3, 12)], ['boxes 3 june', on(2026, 6, 3)], ['boxes june 2025', month(2025, 6)], ['dozen gisteren', on(2026, 12, 22)],
    ['dozen van vorige december', month(2025, 12)], ['boxes last friday', on(2026, 12, 18)], ['photos of boxes from 24 dec', on(2025, 12, 24)], ['boxes in 2024', [day(2024, 1, 1), day(2025, 1, 1)]]]) {
    const r = ai(text);
    assert.deepEqual([r.from, r.to], want, text);
    // Without that date: what is searched when it finds nothing.
    assert.deepEqual([r.fallback.from, r.fallback.to, words(r.fallback)], [0, 0, ['boxes']], text);
  }
});

test('review 1: a date that can be read another way, or that the AI used for something else, is not filled in', () => {
  for (const [text, patch] of [['boxes in december', {}], ['boxes december', {}], ['boxes 2024', {}], ['boxes since 24 december', {}], ['dozen tot 3 juni', {}], ['boxes not from last december', {}],
    ['boxes 3 june and 9 july', {}], ['2 mars bars', { concepts: [['mars bars', 'mars']] }], ['photos from yesterday', { concepts: [['yesterday']] }], ['boxes 3 june', { exact: ['3'] }],
    ['boxes last december', { person: 'December' }], ['boxes last december', { exclude: [['december']] }]]) {
    const p = ai(text, patch);
    assert.deepEqual([p.from, p.to, p.fallback], [0, 0, undefined], text);
  }
});

test('review 1: a kind, a direction or a type the AI left empty stays empty', () => {
  for (const [text, patch] of [
    ['stretch film supplier', { concepts: [['stretch film'], ['supplier']] }], ['prijs van de film voor de machine', { concepts: [['film'], ['machine']] }],
    ['what has Lotte sent me about the boxes', { person: 'Lotte' }], ['wat heeft Lotte gestuurd over de dozen', { person: 'Lotte' }],
    ['did the bakery text me about the order', { person: 'bakery', concepts: [['order']] }], ['the project in Antwerp', { concepts: [['project'], ['antwerp']] }],
    ['contact form on the website', { concepts: [['contact form'], ['website']] }], ['money received from Moshe', { person: 'Moshe', concepts: [['money']] }],
    ['geld ontvangen van Moshe', { person: 'Moshe', concepts: [['geld']] }], ['when was the parcel sent', { concepts: [['parcel']] }], ['wanneer is het pakket verstuurd', { concepts: [['pakket']] }],
    ["foto's van Jan", { person: 'Jan', kinds: ['image'], concepts: [] }], ['recent price of 3 jan boxes', { person: 'jan' }]]) {
    const p = ai(text, patch);
    assert.deepEqual([p.kinds, p.docType, p.dir, p.from, p.to], [patch.kinds || [], '', '', 0, 0], text);
  }
});

test('I9: a value the AI does give still wins, and words are not added back', () => {
  const p = ai('photos I sent to Van Dam about the boxes last month', { kinds: ['video'], direction: 'in', date_from: '2026-10-01', person: 'Lotte', doc_type: 'quote', sort: 'newest' });
  assert.deepEqual(p.kinds, ['video']);
  assert.equal(p.dir, 'in');
  assert.deepEqual([p.from, p.to], [day(2026, 10, 1), 0], 'an open range is a value, not an empty one');
  assert.equal(p.person, 'Lotte');
  assert.equal(p.docType, 'quote');
  assert.equal(p.sort, 'newest');
  assert.deepEqual(words(ai('photos stuff boxes', {})), ['boxes']);
});

/* ---------- without the AI ---------- */
// As src/find/retrieve.js answers: a name begins with what was typed, and
// with `whole` it begins with that very word.
const people = (...chats) => (name, whole) => chats.some((c) => (whole ? c.startsWith(name) && /^(?: \D|$)/.test(c.slice(name.length)) : c.startsWith(name)));
const local = (q, ...chats) => planner.localPlan(q, NOW, { isChat: people(...chats) });

test('review 1: a month name that is also a word counts as a month only beside something that says so', () => {
  // As they were read before 2.12.0 knew "24 dec": things to look for.
  for (const [q, want] of [['2 mars bars', ['2', 'mars', 'bars']], ['2 mars repen', ['2', 'mars', 'repen']], ['12 mars bars', ['12', 'mars', 'bars']], ['4 mars and 2 twix', ['4', 'mars', '2', 'twix']],
    ['5 may boxes', ['5', 'boxes']], ['3 jan boxes', ['3', 'jan', 'boxes']], ['3 jan dozen', ['3', 'jan', 'dozen']], ['20 mar 8 boxes', ['20', 'mar', '8', 'boxes']], ['last mars bars', ['last', 'mars', 'bars']]]) {
    const p = local(q);
    assert.deepEqual([p.from, p.to], [0, 0], q);
    assert.deepEqual(words(p), want, q);
  }
  for (const [q, want] of [['2 mars', on(2026, 3, 2)], ['photos 3 mei', on(2026, 5, 3)], ['12 mai rechnung', on(2026, 5, 12)], ['3 may photos', on(2026, 5, 3)], ['boxes 3 jan from the shop', on(2026, 1, 3)],
    ['3 jan 2025 boxes', on(2025, 1, 3)], ['24 dec party', on(2025, 12, 24)], ['in mei', month(2026, 5)], ['since may', month(2026, 5)], ['last may', month(2026, 5)], ['fotos juni', month(2026, 6)], ['photos august', month(2026, 8)]]) {
    const p = local(q);
    assert.deepEqual([p.from, p.to], want, q);
  }
});

test('review 1: a month that is somebody\'s name is that person', () => {
  const chats = ['jan', 'may', 'june smith', 'maarten', 'april 2025 trip'];
  for (const [q, who] of [['photos from Jan', 'jan'], ["foto's van Jan", 'jan'], ['invoice from Jan', 'jan'], ['factuur van Jan', 'jan'], ['photos from May', 'may'], ['photos from june', 'june']]) {
    const p = local(q, ...chats);
    assert.deepEqual([p.person, p.from, p.to], [who, 0, 0], q);
  }
  assert.deepEqual(words(local('june boxes', ...chats)), ['june', 'boxes']);
  // Beside a year, a day or "in" it is still the month, and so is a word that only begins a name.
  for (const [q, want] of [['photos from jan 2025', month(2025, 1)], ['photos from 3 jan', on(2026, 1, 3)], ['photos in jan', month(2026, 1)], ['photos since june', month(2026, 6)], ['photos last may', month(2026, 5)],
    ['fotos van maart', month(2026, 3)], ['fotos maart', month(2026, 3)], ['photos april', month(2026, 4)]]) {
    const p = local(q, ...chats);
    assert.deepEqual([p.from, p.to, p.person], [...want, ''], q);
  }
  assert.deepEqual([local('photos from Jan').from, local('photos from Jan').to], month(2026, 1), 'no such chat: the month, as before');
});

test('review 1: sent and received say who only with somebody who did it', () => {
  for (const q of ['documents I sent', 'photos we have sent', 'the invoice I already sent to Lotte', 'fotos die ik gisteren naar Lotte heb gestuurd', 'wat heb ik verstuurd', 'was ich geschickt habe', 'התמונות ששלחתי', 'sent photos', 'he enviado las fotos'])
    assert.equal(local(q, 'lotte').dir, 'out', q);
  for (const q of ['received videos', 'latest received invoices', 'ontvangen facturen', 'money we received', 'what I got from Lotte', 'wat hebben we ontvangen van Lotte'])
    assert.equal(local(q, 'lotte').dir, 'in', q);
  for (const [q, want] of [['when was the parcel sent', ['parcel']], ['wanneer is het pakket verstuurd', ['pakket']], ['what has Lotte sent me about the boxes', ['lotte', 'boxes']], ['wat heeft Lotte gestuurd over de dozen', ['lotte', 'dozen']],
    ['money received from Moshe', ['money', 'moshe']], ['geld ontvangen van Moshe', ['geld', 'moshe']], ['the supplier sent photos of boxes', ['supplier', 'boxes']], ['he sent the boxes', ['boxes']]]) {
    const p = local(q);
    assert.equal(p.dir, '', q);
    assert.deepEqual(words(p), want, q);
  }
  // With nothing else to go by it is still what is asked for.
  assert.equal(local('sent').dir, 'out');
});

test('review 1: two days with everything between them', () => {
  for (const [q, want] of [['photos between 3 may and 5 june', [day(2026, 5, 3), day(2026, 6, 6)]], ['fotos tussen 3 mei en 5 juni', [day(2026, 5, 3), day(2026, 6, 6)]], ['photos from 3 march until 5 march', [day(2026, 3, 3), day(2026, 3, 6)]],
    ['fotos van 28 december tot 3 januari', [day(2025, 12, 28), day(2026, 1, 4)]], ['photos 3 may 2024 to 5 june 2025', [day(2024, 5, 3), day(2025, 6, 6)]]]) {
    const p = local(q);
    assert.deepEqual([p.from, p.to], want, q);
    assert.deepEqual(words(p), [], q);
  }
});

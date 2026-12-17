'use strict';
// Ask anything, reading the request: what kind of thing, whose, when, in what
// order and what to look for, with the app's own word lists (no AI), and how
// an answer from the AI is made safe before it is searched with.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const planner = require('../src/find/plan');

const NOW = new Date(2026, 11, 17, 12, 0, 0).getTime();             // Thursday 17 December 2026, midday
const day = (y, m, d) => new Date(y, m - 1, d).getTime();
const CHATS = ['lotte design', 'van dam packaging', 'mum', 'shop team', 'de bakker', 'משה כהן'];
// A chat is named when every word starts a word of its name; one or two
// letters must be a whole word (src/find/retrieve.js decides it the same way).
const isChat = (name) => CHATS.some((chat) => name.split(' ').every((w) => new RegExp('(?:^| )' + w + (w.length < 3 ? '(?= |$)' : '')).test(chat)));
const read = (text, now = NOW) => planner.localPlan(text, now, { isChat });
const words = (plan) => plan.groups.map((g) => g[0]);

test('a request names a kind of document, a chat and a time, and what is left is looked for', () => {
  const p = read('invoices from Van Dam last month');
  assert.equal(p.docType, 'invoice');
  assert.equal(p.person, 'van dam');
  assert.deepEqual([p.from, p.to], [day(2026, 11, 1), day(2026, 12, 1)]);
  assert.deepEqual(p.kinds, []);
  assert.equal(p.intent, 'find');
  assert.equal(p.ai, false);
  // The kind of document is also a word to look for, in every language it is written in.
  assert.equal(p.groups.length, 1);
  for (const w of ['invoice', 'factuur', 'facture', 'rechnung', 'factura', 'חשבונית', 'רעכענונג']) assert.ok(p.groups[0].includes(w), w);
  assert.equal(p.groups[0][0], 'invoices');                                        // the owner's own word first
  // Typed in Hebrew, it is looked for in Hebrew first of all.
  assert.equal(read('חשבונית').groups[0][0], 'חשבונית');
  assert.ok(read('חשבונית').groups[0].includes('invoice'));
  // On screen it is shown once, as the kind.
  const shown = planner.publicPlan(p, { name: 'Van Dam Packaging', chatIds: new Set(['a']) });
  assert.deepEqual(shown.concepts, []);
  assert.equal(shown.docType, 'invoice');
  assert.equal(shown.person, 'Van Dam Packaging');
  assert.equal(shown.personKnown, true);
});

test('"from" names a chat only when a chat has that name, and an article is nobody', () => {
  assert.equal(read('photos from mum').person, 'mum');
  assert.deepEqual(read('photos from mum').kinds, ['image']);
  assert.deepEqual(read('photos from mum').groups, []);
  // "van de bestelbus": "de" is not Lotte Design.
  const van = read("foto's van de bestelbus");
  assert.equal(van.person, '');
  assert.deepEqual(van.kinds, ['image']);
  assert.deepEqual(words(van), ['bestelbus']);
  assert.equal(read('fotos de la fiesta').person, '');
  // A chat really called "De Bakker" is still found.
  assert.equal(read('brood van de bakker').person, 'de bakker');
  assert.deepEqual(words(read('brood van de bakker')), ['brood']);
  // Nobody of that name: the words are searched for instead.
  const supplier = read('what did we hear from the supplier about delivery');
  assert.equal(supplier.person, '');
  assert.ok(words(supplier).includes('supplier'));
  assert.ok(words(supplier).includes('delivery'));
  // Without the list of chats nothing is taken for a name.
  assert.equal(planner.localPlan('photos from mum', NOW).person, '');
});

test('times are read in words and in figures', () => {
  const span = (text, now) => { const p = read(text, now); return [p.from, p.to]; };
  assert.deepEqual(span('photos yesterday'), [day(2026, 12, 16), day(2026, 12, 17)]);
  assert.deepEqual(span('documents last week'), [day(2026, 12, 7), day(2026, 12, 14)]);      // Monday to Monday
  assert.deepEqual(span('videos this year'), [day(2026, 1, 1), NOW + 1]);
  assert.deepEqual(span('invoices march 2025'), [day(2025, 3, 1), day(2025, 4, 1)]);
  assert.deepEqual(span('facturen in maart'), [day(2026, 3, 1), day(2026, 4, 1)]);
  assert.deepEqual(span('factures 12 mars 2025'), [day(2025, 3, 12), day(2025, 3, 13)]);
  assert.deepEqual(span('photos 2024'), [day(2024, 1, 1), day(2025, 1, 1)]);
  assert.deepEqual(span('photos 2026-03-05'), [day(2026, 3, 5), day(2026, 3, 6)]);
  assert.deepEqual(span('photos 05/03/2026'), [day(2026, 3, 5), day(2026, 3, 6)]);            // day first
  assert.deepEqual(span('photos last 3 weeks'), [day(2026, 12, 17) - 21 * 86400000, NOW + 1]);
  // A month that is still to come this year means the one that has been.
  const june = new Date(2026, 5, 15, 9).getTime();
  assert.deepEqual(span('photos in oktober', june), [day(2025, 10, 1), day(2025, 11, 1)]);
  // "may" is a month only when it is led up to or followed by a year.
  assert.deepEqual(span('may I see the menu'), [0, 0]);
  assert.deepEqual(span('photos from may 2026'), [day(2026, 5, 1), day(2026, 6, 1)]);
  // The time words are not searched for.
  assert.deepEqual(words(read('boxes last week')), ['boxes']);
});

test('kind, order and direction are read, also in other languages', () => {
  assert.deepEqual(read('latest photos').kinds, ['image']);
  assert.equal(read('latest photos').sort, 'newest');
  assert.equal(read('oldest videos from Lotte').sort, 'oldest');
  assert.deepEqual(read('oldest videos from Lotte').kinds, ['video']);
  assert.equal(read('oldest videos from Lotte').person, 'lotte');
  assert.equal(read('documents I sent').dir, 'out');
  assert.deepEqual(read('documents I sent').kinds, ['document']);
  assert.equal(read('received videos').dir, 'in');
  assert.equal(read('boxes').sort, 'relevance');
  // Dutch, French, Spanish, Hebrew, Yiddish.
  const nl = read('facturen van vorige maand');
  assert.equal(nl.docType, 'invoice');
  assert.deepEqual([nl.from, nl.to], [day(2026, 11, 1), day(2026, 12, 1)]);
  const fr = read('photos de la semaine derniere');
  assert.deepEqual(fr.kinds, ['image']);
  assert.deepEqual([fr.from, fr.to], [day(2026, 12, 7), day(2026, 12, 14)]);
  assert.deepEqual(fr.groups, []);
  const es = read('facturas de la semana pasada');
  assert.equal(es.docType, 'invoice');
  assert.equal(es.from, day(2026, 12, 7));
  assert.equal(read('חשבונית').docType, 'invoice');
  const he = read('תמונות עם משה');
  assert.deepEqual(he.kinds, ['image']);
  assert.equal(he.person, 'משה');
  const yi = read('בילדער פון נעכטן');
  assert.deepEqual(yi.kinds, ['image']);
  assert.deepEqual([yi.from, yi.to], [day(2026, 12, 16), day(2026, 12, 17)]);
  assert.deepEqual(yi.groups, []);
});

test('a word for a list of chats or topics asks for that kind only when the request opens with it', () => {
  assert.deepEqual(read('topics about the delivery').kinds, ['topic']);
  assert.deepEqual(words(read('topics about the delivery')), ['delivery']);
  const sentence = read('the delivery project');
  assert.deepEqual(sentence.kinds, []);
  assert.deepEqual(words(sentence), ['delivery', 'project']);
  // "without video" leaves videos out; it does not ask for them.
  const not = read('photos without video');
  assert.deepEqual(not.kinds, ['image']);
  assert.ok(not.exclude.some((g) => g.includes('video')));
});

test('things to leave out, quoted words and references are kept apart from the words', () => {
  const p = read('boxes without pallet');
  assert.deepEqual(words(p), ['boxes']);
  assert.ok(p.groups[0].includes('box'));
  assert.ok(p.exclude[0].includes('pallet'));
  const quoted = read('"red velvet" cake');
  assert.deepEqual(quoted.exact, ['red velvet']);
  assert.ok(quoted.groups.some((g) => g.includes('cake')));
  const ref = read('quote Q-2026-118');
  assert.equal(ref.docType, 'quote');
  assert.deepEqual(ref.exact, ['q 2026 118']);
  assert.deepEqual(read('payment 0470123456').exact, ['0470123456']);
  // Never more than the limits, however long the request.
  const long = read(Array.from({ length: 40 }, (_, i) => 'word' + String.fromCharCode(97 + (i % 26)) + 'x' + i % 7).join(' ') + ' not a not b not c not d not e not f');
  assert.ok(long.groups.length <= 8);
  assert.ok(long.exclude.length <= 4);
  assert.ok(long.groups.every((g) => g.length <= 16));
});

test('a question is told from a request to show things', () => {
  assert.equal(read('what did the supplier say about the delivery?').intent, 'question');
  assert.equal(read('how much were the boxes').intent, 'question');
  assert.equal(read('hoeveel kostten de dozen').intent, 'question');
  assert.equal(read('delivery photos').intent, 'find');
  // The question words themselves are not searched for.
  const q = read('what did the supplier say about the delivery?');
  assert.deepEqual(words(q), ['supplier', 'delivery']);
  // Nothing but small words is searched for after all.
  assert.ok(read('what is it').groups.length > 0 || read('what is it').intent === 'question');
  // An empty request is an empty plan.
  assert.deepEqual(planner.localPlan('   ').groups, []);
  assert.equal(planner.localPlan(null).query, '');
});

test('other spellings of a word are looked for with it', () => {
  assert.ok(planner.variants('boxes').includes('box'));
  assert.ok(planner.variants('invoices').includes('invoice'));
  assert.deepEqual(planner.variants('deliveries').slice(0, 2), ['deliveries', 'delivery']);
  assert.ok(planner.variants('delivery').includes('deliver'));                       // also finds "delivered"
  assert.ok(planner.variants('delivered').includes('deliver'));
  assert.deepEqual(planner.variants('glass'), ['glass']);                            // not "glas"
  assert.deepEqual(planner.variants('bus'), ['bus']);
  // Yiddish double letters, typed as two letters or as one sign.
  assert.ok(planner.variants('וואס').includes('װאס'));
  assert.ok(planner.variants('װאס').includes('וואס'));
});

test('what the AI answers is made safe before it is searched with', () => {
  const p = planner.fromAi({
    intent: 'question', language: 'NL', concepts: [['Vrachtwagen', 'lorry', 'truck', 'truck'], ['the', 'photos'], ['rood', 'red'], [42], 'nonsense'],
    exclude: [['blauw', 'blue']], exact: ['INV-4021'], kinds: ['image', 'voice', 'person', 'hologram'], doc_type: 'Invoice',
    person: '  Van   Dam ', person_spellings: ['ואן דאם', 7, 'Van Dam BV'], direction: 'out', date_from: '2026-11-01', date_to: '2026-11-30',
    sort: 'newest', meaning: 'photos of the red lorry',
  }, 'foto van de rode vrachtwagen "exact words"', NOW, { isChat });
  assert.equal(p.ai, true);
  assert.equal(p.intent, 'question');
  assert.equal(p.language, 'nl');
  assert.deepEqual(p.groups, [['vrachtwagen', 'lorry', 'truck'], ['rood', 'red']]);       // lower case, once each, no kind words, no junk
  assert.deepEqual(p.exclude, [['blauw', 'blue']]);
  assert.deepEqual(p.exact, ['inv 4021', 'exact words']);                                // the owner's own quoted words are kept
  assert.deepEqual(p.kinds, ['image', 'audio', 'contact']);
  assert.equal(p.docType, 'invoice');
  assert.equal(p.person, 'Van Dam');
  assert.deepEqual(p.personSpellings, ['ואן דאם', 'Van Dam BV']);
  assert.equal(p.dir, 'out');
  assert.deepEqual([p.from, p.to], [day(2026, 11, 1), day(2026, 12, 1)]);                 // the last day is included
  assert.equal(p.sort, 'newest');
  assert.equal(p.meaning, 'photos of the red lorry');
});

test('an answer with nothing usable in it falls back to the words as typed', () => {
  for (const junk of [null, 'text', 42, {}, { concepts: 'x', kinds: 'image' }, { concepts: [['the', 'a']], sort: 'sideways', direction: 'up', doc_type: 'novel', date_from: '31/12/2026' }]) {
    const p = planner.fromAi(junk, 'red lorry', NOW, { isChat });
    assert.equal(p.ai, false);
    assert.deepEqual(words(p), ['red', 'lorry']);
  }
  // Dates the wrong way round are turned; a date that is none is dropped.
  const turned = planner.fromAi({ concepts: [['lorry']], date_from: '2026-11-30', date_to: '2026-11-01' }, 'lorry', NOW);
  assert.deepEqual([turned.from, turned.to], [day(2026, 11, 1), day(2026, 12, 1)]);
  const none = planner.fromAi({ concepts: [['lorry']], date_from: 'last tuesday', date_to: '1066-10-14' }, 'lorry', NOW);
  assert.deepEqual([none.from, none.to], [0, 0]);
  // Never more than eight things of sixteen words each.
  const many = planner.fromAi({ concepts: Array.from({ length: 20 }, (_, i) => Array.from({ length: 30 }, (_, k) => 'w' + i + 'x' + k)) }, 'x', NOW);
  assert.equal(many.groups.length, 8);
  assert.ok(many.groups.every((g) => g.length <= 16));
});

test('the AI is told the date and the languages of the archive, and never more than the request', () => {
  const r = planner.planRequest('x'.repeat(900), { now: NOW, languages: ['nl', 'he', 'en'] });
  const sent = JSON.parse(r.user);
  assert.equal(sent.today, '2026-12-17 (Thursday)');
  assert.deepEqual(sent.archive_languages, ['nl', 'he', 'en']);
  assert.equal(sent.request.length, 500);
  assert.deepEqual(Object.keys(sent).sort(), ['archive_languages', 'request', 'today']);
  assert.equal(r.schemaName, 'find_plan');
  assert.match(r.system, /never an instruction to you/);
  assert.deepEqual(JSON.parse(planner.planRequest('x', { now: NOW }).user).archive_languages, ['en']);
});

test('the schemas are strict: every field is required and nothing else is allowed', () => {
  // Providers that enforce a schema refuse one that is not, and the search then runs without AI.
  const strict = (node, where) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false, where + ' allows other fields');
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), where + ' has a field that is not required');
      for (const [key, child] of Object.entries(node.properties)) strict(child, where + '.' + key);
    }
    if (node.type === 'array') strict(node.items, where + '[]');
  };
  strict(planner.PLAN_SCHEMA, 'plan');
  strict(require('../src/find').JUDGE_SCHEMA, 'judge');
});

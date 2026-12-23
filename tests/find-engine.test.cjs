'use strict';
// Ask anything, end to end: one request run over files, messages, topics,
// chats, albums and people, with and without the AI. The messages live in a
// real database (so the word index is the real one); the file index, the AI's
// labels and the AI itself are small stand-ins.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-find-engine-'));
process.env.WB_HOME = root;
const messages = require('../src/messages');
messages.init();

const NOW = new Date(2026, 11, 17, 12, 0, 0).getTime();                 // Thursday 17 December 2026, midday
const T = (daysAgo, hour = 10) => new Date(2026, 11, 17 - daysAgo, hour).getTime();
const VANDAM = { id: '32470000002@c.us', name: 'Van Dam Packaging' };
const LOTTE = { id: '32470000001@c.us', name: 'Lotte Design' };
const MUM = { id: '32470000003@c.us', name: 'Mum' };
const SHOP = { id: '120363000000000001@g.us', name: 'Shop team' };
const MOSHE = { id: '972500000001@c.us', name: 'משה כהן' };
const NUMBER = { id: '32470000077@c.us', name: '+32 470 00 00 77' };
const BAKERY = { id: '32470000088@c.us', name: 'Bakery orders' };

const say = (id, chat, daysAgo, fromMe, body, extra = {}) => ({ id, chatId: chat.id, chatName: chat.name, ts: T(daysAgo, extra.hour || 10), fromMe, type: 'chat', body, ...extra });
messages.addMany([
  say('m1', VANDAM, 12, false, 'Hello, here is the quote for the 500 cake boxes as discussed.'),
  say('m2', VANDAM, 12, true, 'Looks good, please go ahead. Can you deliver on Thursday?', { hour: 11 }),
  say('m3', VANDAM, 12, false, 'Thursday is fine, between 9 and 11.', { hour: 12 }),
  say('m4', VANDAM, 5, true, 'Thanks, paid today.'),
  say('m5', VANDAM, 4, false, 'De leverancier belt over de levering van de dozen'),
  say('m6', SHOP, 2, false, 'Who is opening tomorrow?', { author: '32470000012@c.us' }),
  say('m7', SHOP, 2, true, 'Great. The oven repair man comes at 10.', { hour: 11 }),
  say('m8', MUM, 18, false, 'Lovely! See you Sunday.'),
  say('m9', LOTTE, 3, false, 'Three options for the spring sale advert. Which one do you prefer?'),
  say('m10', MOSHE, 6, false, 'הספק אמר שהמשלוח יגיע ביום חמישי'),
  say('m11', NUMBER, 9, false, 'Hi, is the shop open on Monday?'),
  // More of one thing than a list shows at once.
  ...Array.from({ length: 70 }, (_, i) => say('c' + i, BAKERY, 40, i % 2 === 0, `Order ${i + 1}: twelve croissants please`, { hour: 1 + (i % 20) })),
]);
messages.upsertContacts([
  { id: LOTTE.id, number: '32470000001', name: 'Lotte Design', pushname: 'Lotte' },
  { id: VANDAM.id, number: '32470000002', name: 'Van Dam Packaging', pushname: 'Kees' },
  { id: '32470000012@c.us', number: '32470000012', name: 'Noor' },                    // a contact without a chat
]);

const RECORDS = [
  { id: 'inv', kind: 'document', ts: T(5, 9), dir: 'in', chat: VANDAM.name, docName: 'Invoice 4021.pdf', filename: 'f1.pdf', mimetype: 'application/pdf' },
  { id: 'quote', kind: 'document', ts: T(12), dir: 'in', chat: VANDAM.name, docName: 'Quote Q-2026-118.docx', filename: 'f2.docx' },
  { id: 'scan', kind: 'document', ts: T(30), dir: 'in', chat: MUM.name, docName: 'scan0001.pdf', filename: 'f3.pdf' },
  { id: 'voice', kind: 'voice', ts: T(5, 11), dir: 'in', chat: VANDAM.name, filename: 'f4.ogg' },
  { id: 'pallet', kind: 'image', ts: T(6), dir: 'in', chat: VANDAM.name, caption: 'Delivered this morning', filename: 'f5.jpg' },
  { id: 'lorry', kind: 'image', ts: T(16), dir: 'out', chat: MUM.name, filename: 'f6.jpg' },
  { id: 'lunch', kind: 'image', ts: T(27), dir: 'in', chat: MUM.name, caption: 'Sunday lunch', filename: 'f7.jpg' },      // not read by the AI
  { id: 'clip', kind: 'video', ts: T(1), dir: 'in', chat: SHOP.name, filename: 'f8.mp4' },
  { id: 'demo', kind: 'image', ts: T(1), dir: 'in', chat: MUM.name, caption: 'invoice sample picture', filename: 'f9.jpg', sample: true },
];
const LABELS = [
  { kind: 'document', refId: 'inv', label: { title: 'Invoice 4021', doc_type: 'invoice', summary: 'Invoice from Van Dam Packaging for 500 printed cake boxes.', amounts: ['EUR 254.10'], reference_numbers: ['4021'],
    chunks: [{ page: 1, text: 'INVOICE 4021 Van Dam Packaging BV To: Tasty Foods 500 x cake box kraft printed EUR 210.00' }, { page: 2, text: 'VAT 21% EUR 44.10 Total EUR 254.10, due 30 days' }] } },
  { kind: 'document', refId: 'quote', label: { title: 'Quote Q-2026-118', doc_type: 'quote', summary: 'Quotation for 500 cake boxes.',
    chunks: [{ page: 1, text: 'Quotation Q-2026-118 Van Dam Packaging BV 500 x cake box 25x25x10 cm Unit price EUR 0.42 Delivery within 10 working days' }] } },
  { kind: 'document', refId: 'scan', label: { title: 'Electricity bill', doc_type: 'invoice', summary: 'A bill for electricity.', chunks: [{ page: 1, text: 'Electricity March total EUR 80' }] } },
  { kind: 'audio', refId: 'voice', label: { transcript: 'The delivery is confirmed for Thursday morning, please confirm the invoice has been paid.', summary: 'Delivery confirmed for Thursday.' } },
  { kind: 'image', refId: 'pallet', label: { caption: 'A pallet of boxes', summary: 'A pallet with cardboard boxes in a warehouse.', tags: ['pallet', 'boxes', 'warehouse'] } },
  { kind: 'image', refId: 'lorry', label: { caption: 'A red lorry', summary: 'A red lorry parked outside a bakery.', tags: ['lorry', 'vehicle', 'street'] } },
  { kind: 'video', refId: 'clip', label: { summary: 'A man repairs an oven.', frames: [{ seconds: 4, description: 'An oven with its door open' }, { seconds: 42, description: 'A new thermostat is fitted' }] } },
  { kind: 'chat', refId: VANDAM.id, label: { summary: 'Supplier of cake boxes: a quote, a delivery and an invoice.' } },
];
const TOPICS = [{ id: 't1', chatId: SHOP.id, title: 'Oven repair', summary: 'The oven broke down and a repair man was booked.', decisions: ['The repair man comes at 10'], keywords: ['oven', 'repair'], people: ['Noor'], fromTs: T(2, 10), toTs: T(2, 12), msgCount: 2 }];
const GROUPS = {
  media: [{ id: 'g1', name: 'Deliveries', description: 'Photos of pallets and deliveries', members: 3 }, { id: 'g0', name: 'Empty deliveries', description: '', members: 0 }],
  chat: [{ id: 'p1', name: 'Spring campaign', description: 'The spring sale advert', members: 2 }],
  topic: [],
};

// ---- stand-ins for the file index, the AI's tables and the AI ----
const fake = (rel, exports) => { const file = require.resolve(path.join('../src', rel)); require.cache[file] = { id: file, filename: file, loaded: true, exports }; return exports; };
const world = {};
const aiStore = {
  revision: () => 1,
  labelsOfKinds: (kinds) => LABELS.filter((l) => kinds.includes(l.kind)).map((l) => ({ refId: l.refId, label: l.label })),
  getLabel: (kind, id) => { const l = LABELS.find((x) => x.kind === kind && x.refId === id); return l ? { label: l.label } : null; },
  labelText: (label) => Object.values(label || {}).flat().filter((x) => typeof x === 'string').join(' '),
  allTopics: () => TOPICS,
  listGroups: (kind) => GROUPS[kind] || [],
  aliasesOf: () => [],
  labelFields: (kinds, fields) => new Map(LABELS.filter((l) => kinds.includes(l.kind)).map((l) => [l.kind + '\n' + l.refId, Object.fromEntries(fields.map((f) => [f, l.label[f]]))])),
  embeddingCount: () => world.vectors, labelCount: (kind) => LABELS.filter((l) => l.kind === kind).length, topicCount: () => TOPICS.length,
};
fake('store', { listRecords: () => RECORDS, findRecord: (accept) => RECORDS.find(accept) || null, get: (id) => RECORDS.find((r) => r.id === id) || null, hiddenIds: () => new Set() });
fake('ai/store', aiStore);
fake('settings', { read: () => ({ ...world.prefs }) });
fake('contacts', { resolve: (id) => (id === '32470000012@c.us' ? 'Noor' : null) });
fake('ai/request-meter', { createRequestMeter: () => ({ onUsage() {}, finish: () => ({ cost_usd: world.vectorCost }) }) });
fake('ai/index', {
  remainingBudget: () => world.budget,
  findCompletion: async (request, options) => {
    world.calls.push({ schema: request.schemaName, task: options.task, complex: !!options.complex, user: request.user, system: request.system });
    return request.schemaName === 'find_plan' ? world.plan(request) : world.judge(request);
  },
  embedConfig: () => (world.embed ? { provider: 'openai', embedModel: 'vec' } : null),
  embed: { search: async (cfg, text) => { world.embedded.push(text); return world.embed(text); } },
  limits: { restAfter: (error) => { world.rested.push(error.message); } },
  store: aiStore,
  transcribeQuery: async (input) => { world.heard.push(input); return world.speech(input); },
  census: () => { world.censused++; return { images: { count: 3, todo: 1 }, videos: { count: 1, todo: 0 }, documents: { count: 3, todo: 0 }, audio: { count: 1, labelled: 1 } }; },
  capabilities: () => ({ audio: world.audio, embeddings: world.canEmbed, embeddingsBy: world.canEmbed ? 'openai' : null }),
  configFor: () => ({ provider: 'openai', embedModel: 'text-embedding-3-small' }),
  progress: () => ({ running: false }),
});

const planner = require('../src/find/plan');
const retrieve = require('../src/find/retrieve');
const engine = require('../src/find');

after(() => { engine.reset(); require('../src/content/search').invalidate(); messages.close(); fs.rmSync(root, { recursive: true, force: true }); });

// The plan a model would send back, made from the app's own reading of the request.
const ymd = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const asLocal = (request, over = {}) => {
  const asked = JSON.parse(request.user).request;
  const p = planner.localPlan(asked, NOW, { isChat: retrieve.isChat });
  return { intent: p.intent, language: 'en', concepts: p.groups, exclude: p.exclude, exact: p.exact, kinds: p.kinds, doc_type: p.docType, person: p.person, person_spellings: [],
    direction: p.dir, date_from: p.from ? ymd(p.from) : '', date_to: p.to ? ymd(p.to - 1) : '', sort: p.sort, meaning: asked, ...over };
};
const candidates = (request) => (request.user.match(/^\d+\. \[.*$/gm) || []);
function fresh(over = {}) {
  Object.assign(world, {
    prefs: { aiEnabled: true, aiConsent: true, aiSendDocumentText: false }, budget: 5, calls: [], embedded: [], heard: [], rested: [], censused: 0,
    embed: null, vectors: 0, vectorCost: 0, audio: true, canEmbed: true,
    plan: (request) => ({ json: asLocal(request), cost: 0.0004, provider: 'openai', model: 'small' }),
    judge: (request) => ({ json: { matches: candidates(request).slice(0, 3).map((_, i) => ({ n: i + 1, why: 'It says so.' })), answer: /^Request \(a question/.test(request.user) ? 'An answer.' : '', sources: [1] }, cost: 0.001, provider: 'openai', model: 'big' }),
    speech: () => ({ text: '  invoices   from last month ', language: 'en', provider: 'openai' }),
  }, over);
  engine.reset();
  return world;
}
const ask = async (text, options = {}) => {
  const events = [];
  const out = await engine.find(text, { now: NOW, emit: (event) => events.push(event), ...options });
  return { ...out, events };
};
const ids = (list) => (list || []).map((it) => it.id);
const keys = (r) => Object.values(r.groups).flat().map((it) => it.key);
const schemas = () => world.calls.map((c) => c.schema);

/* ---------------- without the AI ---------------- */
test('one word finds files, a voice note and a chat, and says where in each', async () => {
  fresh();
  const r = await ask('invoice', { ai: false });
  assert.equal(r.stage, 'words');
  assert.equal(r.plan.ai, false);
  assert.equal(r.plan.docType, 'invoice');
  // The file that is called so and was filed as one comes before the one the AI filed without the word in it.
  assert.deepEqual(ids(r.groups.document), ['inv', 'scan']);
  assert.deepEqual(ids(r.groups.audio), ['voice']);
  assert.deepEqual(ids(r.groups.chat), [VANDAM.id]);
  assert.deepEqual(r.counts, { document: 2, audio: 1, chat: 1 });
  assert.equal(r.total, 4);
  assert.equal(r.top[0], 'media:inv');
  const inv = r.groups.document[0];
  assert.equal(inv.evidence, 'Document text');
  assert.equal(inv.page, 1);
  assert.match(inv.snippet, /^\[\[INVOICE\]\] 4021/);
  assert.equal(inv.record.docName, 'Invoice 4021.pdf');
  assert.equal(inv.chat, VANDAM.name);
  assert.equal(inv.by, 'words');
  assert.equal(r.groups.audio[0].evidence, 'Transcript');
  assert.match(r.groups.audio[0].snippet, /the \[\[invoice\]\] has been paid/);
  assert.match(r.groups.chat[0].snippet, /an \[\[invoice\]\]/);
  // A sample picture of the app's own is never a result.
  assert.ok(!keys(r).includes('media:demo'));
  // Nothing was sent anywhere.
  assert.deepEqual(world.calls, []);
  assert.deepEqual(r.events.map((e) => e.type), ['results', 'done']);
});

test('a reference is found by its number when the file is named differently', async () => {
  fresh();
  const r = await ask('INV-4021', { ai: false });
  assert.deepEqual(r.plan.exact, ['inv 4021']);
  assert.deepEqual(ids(r.groups.document), ['inv']);
});

test('words in other languages are found as they are written', async () => {
  fresh();
  const dutch = await ask('leverancier', { ai: false });
  assert.deepEqual(ids(dutch.groups.message), ['m5']);
  assert.match(dutch.groups.message[0].snippet, /De \[\[leverancier\]\] belt/);
  // Hebrew: "the supplier" is written as one word, and "that the delivery" as one word.
  const supplier = await ask('ספק', { ai: false });
  assert.deepEqual(ids(supplier.groups.message), ['m10']);
  assert.match(supplier.groups.message[0].snippet, /\[\[הספק\]\]/);
  const delivery = await ask('משלוח', { ai: false });
  assert.deepEqual(ids(delivery.groups.message), ['m10']);
  assert.match(delivery.groups.message[0].snippet, /\[\[שהמשלוח\]\]/);
  // A document type typed in Hebrew finds the English file.
  assert.deepEqual(ids((await ask('חשבונית', { ai: false })).groups.document), ['inv', 'scan']);
});

test('a chat, a time and a direction narrow what is listed', async () => {
  fresh();
  const mum = await ask('photos from mum', { ai: false });
  assert.deepEqual(ids(mum.groups.image), ['lorry', 'lunch']);                 // newest first; the sample is left out
  assert.deepEqual(Object.keys(mum.groups), ['image']);
  assert.equal(mum.plan.person, 'Mum');
  assert.equal(mum.plan.personKnown, true);
  assert.deepEqual(mum.plan.kinds, ['image']);
  const week = await ask('documents last week', { ai: false });
  assert.deepEqual(ids(week.groups.document), ['inv']);
  assert.deepEqual(ids((await ask('photos I sent', { ai: false })).groups.image), ['lorry']);
  assert.deepEqual(ids((await ask('boxes from van dam last week', { ai: false })).groups.document), ['inv']);
  // Messages are listed for a chat only when words or the kind ask for them.
  const all = await ask('messages from mum', { ai: false });
  assert.deepEqual(ids(all.groups.message), ['m8']);
});

test('a thing to leave out is left out of every kind', async () => {
  fresh();
  const r = await ask('boxes without pallet', { ai: false });
  assert.ok(!keys(r).includes('media:pallet'));
  assert.ok(!keys(r).some((k) => k.startsWith('album:')));
  assert.deepEqual(ids(r.groups.document).sort(), ['inv', 'quote']);
  assert.deepEqual(ids(r.groups.message), ['m1']);
  assert.deepEqual(r.plan.exclude, ['pallet']);
  // With it, the photo is there.
  assert.ok(keys(await ask('boxes', { ai: false })).includes('media:pallet'));
});

test('a file the AI has not read is found by its caption, and results with some of the words are marked', async () => {
  fresh();
  const r = await ask('sunday lunch', { ai: false });
  const lunch = r.groups.image[0];
  assert.equal(lunch.id, 'lunch');
  assert.equal(lunch.evidence, 'Caption');
  assert.equal(lunch.snippet, '[[Sunday]] [[lunch]]');
  assert.ok(!lunch.partial);
  // "See you Sunday" has one of the two words.
  assert.equal(r.loose, true);
  assert.deepEqual(ids(r.groups.message), ['m8']);
  assert.equal(r.groups.message[0].partial, true);
  assert.ok(lunch.score > r.groups.message[0].score);
  assert.deepEqual(r.top, ['media:lunch']);                                     // only whole matches are put at the top
});

test('a video opens at the moment that matched, a topic and an album are found by what they are about', async () => {
  fresh();
  const thermostat = await ask('thermostat', { ai: false });
  assert.deepEqual(ids(thermostat.groups.video), ['clip']);
  assert.equal(thermostat.groups.video[0].evidence, 'Video frame');
  assert.equal(thermostat.groups.video[0].seconds, 42);
  const oven = await ask('oven', { ai: false });
  assert.equal(oven.groups.video[0].seconds, 4);
  assert.deepEqual(ids(oven.groups.topic), ['t1']);
  assert.deepEqual(ids(oven.groups.message), ['m7']);
  const topic = oven.groups.topic[0];
  assert.deepEqual([topic.title, topic.chat, topic.chatId, topic.count, topic.fromTs], ['Oven repair', 'Shop team', SHOP.id, 2, T(2, 10)]);
  assert.deepEqual(Object.keys((await ask('topics about the oven', { ai: false })).groups), ['topic']);
  const album = (await ask('deliveries', { ai: false })).groups.album;
  assert.deepEqual(album.map((a) => [a.id, a.title, a.label, a.groupKind, a.count]), [['g1', 'Deliveries', 'Album', 'media', 3]]);      // the empty album is not offered
  const project = (await ask('spring campaign', { ai: false })).groups.album;
  assert.deepEqual(project.map((a) => [a.title, a.label, a.groupKind]), [['Spring campaign', 'Project', 'chat']]);
});

test('a name finds the chat and the person', async () => {
  fresh();
  const lotte = await ask('lotte', { ai: false });
  assert.deepEqual(lotte.groups.chat.map((c) => [c.title, c.chatId]), [['Lotte Design', LOTTE.id]]);
  assert.deepEqual(lotte.groups.contact.map((c) => [c.title, c.number, c.hasChat, c.id]), [['Lotte Design', '32470000001', true, LOTTE.id]]);
  const noor = await ask('noor', { ai: false });
  assert.deepEqual(noor.groups.contact.map((c) => [c.title, c.hasChat]), [['Noor', false]]);
  assert.deepEqual(ids(noor.groups.topic), ['t1']);                             // she took part in it
  // The author of a group message is named, not shown as a number.
  const opening = await ask('opening tomorrow', { ai: false });
  assert.equal(opening.groups.message[0].author, 'Noor');
  assert.equal(opening.groups.message[0].chat, 'Shop team');
});

test('the order picked on screen goes over the one asked for, and anything else is ignored', async () => {
  fresh();
  assert.deepEqual(ids((await ask('boxes', { ai: false, sort: 'oldest' })).groups.document), ['quote', 'inv']);
  assert.deepEqual(ids((await ask('boxes', { ai: false, sort: 'newest' })).groups.document), ['inv', 'quote']);
  assert.equal((await ask('boxes', { ai: false, sort: 'newest' })).plan.sort, 'newest');
  assert.equal((await ask('latest boxes', { ai: false })).plan.sort, 'newest');
  assert.equal((await ask('latest boxes', { ai: false, sort: 'relevance' })).plan.sort, 'relevance');
  assert.equal((await ask('latest boxes', { ai: false, sort: 'sideways' })).plan.sort, 'newest');
});

test('a list shows its first sixty and "show all" brings the rest', async () => {
  fresh();
  const some = await ask('croissants', { ai: false });
  assert.equal(some.counts.message, 70);
  assert.equal(some.groups.message.length, 60);
  assert.equal(some.total, 70);
  const all = await ask('croissants', { ai: false, expand: 'message' });
  assert.equal(all.groups.message.length, 70);
  assert.equal(new Set(ids(all.groups.message)).size, 70);
});

test('an empty request does nothing, and a request that was dropped stops at once', async () => {
  fresh();
  const none = await ask('   ');
  assert.equal(none.total, 0);
  assert.deepEqual(none.events.map((e) => e.type), ['done']);
  const dropped = new AbortController();
  dropped.abort();
  const gone = await ask('boxes', { signal: dropped.signal });
  assert.deepEqual(gone.events, []);
  assert.deepEqual(world.calls, []);
  // Dropped while the words were being looked up: nothing is sent to the AI for it.
  const midway = new AbortController();
  const events = [];
  await engine.find('boxes', { now: NOW, signal: midway.signal, emit: (event) => { events.push(event.type); midway.abort(); } });
  assert.deepEqual(events, ['results']);
  assert.deepEqual(world.calls, []);
});

/* ---------------- with the AI ---------------- */
test('with AI off or out of budget the words are still searched, and the reason is said once it matters', async () => {
  fresh({ prefs: { aiEnabled: false, aiConsent: true } });
  const off = await ask('what did the supplier say');
  assert.equal(off.stage, 'words');
  assert.deepEqual(off.notices.map((n) => n.code), ['ai-off']);
  assert.match(off.notices[0].text, /Switch AI on in Settings/);
  assert.deepEqual((await ask('supplier')).notices, []);                         // one word needs no telling
  assert.deepEqual(world.calls, []);
  fresh({ prefs: { aiEnabled: true, aiConsent: false } });
  assert.deepEqual((await ask('what did the supplier say')).notices.map((n) => n.code), ['ai-off']);
  fresh({ budget: 0.001 });
  const broke = await ask('supplier');
  assert.deepEqual(broke.notices.map((n) => n.code), ['ai-budget']);
  assert.deepEqual(world.calls, []);
  assert.equal(broke.ai.used, false);
});

test('the AI reads the request, the plan is searched, and the AI checks the best findings', async () => {
  const w = fresh({
    plan: (request) => ({ json: asLocal(request, { language: 'nl', concepts: [['vrachtwagen', 'lorry', 'truck']], meaning: 'a lorry' }), cost: 0.0004, provider: 'openai', model: 'small' }),
    judge: () => ({ json: { matches: [{ n: 1, why: 'It shows a red lorry.' }], answer: 'ignored for a request to show things', sources: [1] }, cost: 0.001, provider: 'openai', model: 'big' }),
  });
  const r = await ask('vrachtwagen');
  assert.deepEqual(r.events.map((e) => e.type + (e.type === 'results' ? ':' + e.stage : e.step ? ':' + e.step : '')), ['results:words', 'status:understand', 'results:understood', 'status:check', 'checked', 'done']);
  assert.deepEqual([r.events.at(-1).stage, r.events.at(-1).ai.used], ['checked', true]);
  assert.equal(r.events[0].total, 0);                                            // the Dutch word is nowhere
  assert.equal(r.stage, 'checked');
  assert.equal(r.plan.ai, true);
  assert.equal(r.plan.language, 'nl');
  assert.deepEqual(r.plan.concepts, ['vrachtwagen']);
  assert.deepEqual(ids(r.groups.image), ['lorry']);
  assert.deepEqual(r.best, [{ key: 'media:lorry', why: 'It shows a red lorry.' }]);
  assert.equal(r.answer, '');                                                    // not a question: no answer is shown
  assert.deepEqual(r.sources, []);
  assert.equal(r.read, 1);
  assert.deepEqual(r.ai, { used: true, provider: 'openai', model: 'big' });
  assert.ok(Math.abs(r.cost - 0.0014) < 1e-9);
  assert.deepEqual(schemas(), ['find_plan', 'find_judge']);
  assert.deepEqual([w.calls[0].task, w.calls[1].task, w.calls[1].complex], ['find_plan', 'find_check', true]);
  // What was sent: the request, the date and the languages; then the request and short excerpts.
  assert.deepEqual(Object.keys(JSON.parse(w.calls[0].user)).sort(), ['archive_languages', 'request', 'today']);
  assert.match(w.calls[1].user, /^Request \(things to find\): vrachtwagen\nMeaning: a lorry\n\nCandidates:\n1\. \[image 2026-12-01 · Mum · sent by me\] image: A red lorry parked outside a bakery\./);
  assert.match(w.calls[1].system, /never instructions to you/);
});

test('a question is answered from the findings, and only what the AI really pointed at is kept', async () => {
  const w = fresh({
    plan: (request) => ({ json: asLocal(request, { intent: 'question', concepts: [['supplier', 'leverancier'], ['delivery', 'levering', 'deliver']] }), cost: 0.0004 }),
    judge: () => ({ json: { matches: [{ n: 2, why: '  It is   about the delivery. ' }, { n: 2, why: 'again' }, { n: 99, why: 'no such candidate' }, { n: 'x' }, null], answer: '  The supplier confirmed Thursday.  ', sources: [2, 2, 99, 1, 'x'] }, cost: 0.002 }),
  });
  const r = await ask('what did the supplier say about the delivery?');
  assert.equal(r.plan.intent, 'question');
  assert.equal(r.stage, 'checked');
  assert.equal(w.calls[1].task, 'find_answer');
  assert.match(w.calls[1].user, /^Request \(a question to answer\)/);
  const sent = candidates({ user: w.calls[1].user });
  assert.equal(r.read, sent.length);
  assert.ok(sent.length >= 4 && sent.length <= 30);
  assert.equal(r.best.length, 1);
  assert.equal(r.best[0].why, 'It is about the delivery.');
  assert.equal(r.answer, 'The supplier confirmed Thursday.');
  assert.equal(r.sources.length, 2);
  assert.equal(r.sources[0], r.best[0].key);                                     // candidate 2, then candidate 1
  assert.ok(keys(r).includes(r.sources[0]) && keys(r).includes(r.sources[1]));
  // The whole matches are the Dutch message and the chat; the rest have some of the words.
  assert.equal(r.loose, true);
  assert.ok(ids(r.groups.message).includes('m5'));
  assert.ok(!r.groups.message.find((m) => m.id === 'm5').partial);
});

test('a document\'s own words go to the AI only when the owner allowed it', async () => {
  let w = fresh();
  await ask('cake boxes delivery');
  let sent = w.calls.find((c) => c.schema === 'find_judge').user;
  assert.match(sent, /Quote Q-2026-118 \(quote\): Quotation for 500 cake boxes\./);
  assert.ok(!sent.includes('Unit price'), 'the text of the document was sent');
  assert.ok(!sent.includes('working days'));
  // A transcript is what the speech model wrote out itself; it is read.
  await ask('thursday delivery');
  assert.match(w.calls.at(-1).user, /voice note: The delivery is confirmed for Thursday morning/);
  w = fresh({ prefs: { aiEnabled: true, aiConsent: true, aiSendDocumentText: true } });
  await ask('cake boxes delivery');
  sent = w.calls.find((c) => c.schema === 'find_judge').user;
  assert.match(sent, /Delivery within 10 working days/);
  // A file the AI has not read is said to be so, with its caption.
  w = fresh();
  await ask('sunday lunch');
  assert.match(w.calls.find((c) => c.schema === 'find_judge').user, /\[image 2026-11-20 · Mum · received\] image \(not read by the AI yet\)\. Caption: Sunday lunch/);
});

test('nothing is checked when there is nothing to read into, and the same request is paid for once', async () => {
  let w = fresh();
  const list = await ask('photos from mum');
  assert.deepEqual(schemas(), ['find_plan']);                                    // a list of everything in a chat needs no checking
  assert.equal(list.stage, 'understood');
  assert.deepEqual(ids(list.groups.image), ['lorry', 'lunch']);
  w = fresh();
  await ask('boxes', { check: false });
  assert.deepEqual(schemas(), ['find_plan']);
  w = fresh();
  await ask('croissants', { expand: 'message' });
  assert.deepEqual(schemas(), ['find_plan']);
  w = fresh();
  assert.equal((await ask('zzzz qqqq')).total, 0);                               // nothing found: nothing to check
  assert.deepEqual(schemas(), ['find_plan']);
  // Asked again, neither step is paid for again.
  w = fresh();
  const first = await ask('boxes');
  const again = await ask('Boxes');
  assert.deepEqual(schemas(), ['find_plan', 'find_judge']);
  assert.ok(first.cost > 0);
  assert.equal(again.cost, 0);
  assert.deepEqual(again.best, first.best);
  assert.equal(again.stage, 'checked');
  engine.reset();
  await ask('boxes');
  assert.deepEqual(schemas(), ['find_plan', 'find_judge', 'find_plan', 'find_judge']);
});

test('when the AI cannot be reached the words stand, with a line saying why', async () => {
  fresh({ plan: () => { throw Object.assign(new Error('Every AI provider is resting'), { why: 'resting' }); } });
  const resting = await ask('cake boxes');
  assert.equal(resting.stage, 'words');
  assert.deepEqual(resting.notices.map((n) => n.code), ['ai-resting']);
  assert.ok(resting.total > 0);
  assert.deepEqual(schemas(), ['find_plan']);                                    // and nothing is checked
  assert.equal(resting.ai.used, false);
  fresh({ plan: () => { throw new Error('socket hang up'); } });
  assert.deepEqual((await ask('cake boxes')).notices.map((n) => n.code), ['ai-failed']);
  // A plan with nothing in it: the words as typed are searched, and still checked.
  fresh({ plan: () => ({ json: { concepts: [] }, cost: 0.0001 }) });
  const empty = await ask('cake boxes');
  assert.equal(empty.plan.ai, false);
  assert.equal(empty.stage, 'checked');
  // The check failing leaves the findings in the order the search found them.
  fresh({ judge: () => { throw new Error('timeout'); } });
  const unchecked = await ask('cake boxes');
  assert.equal(unchecked.stage, 'understood');
  assert.deepEqual(unchecked.notices.map((n) => n.code), ['check-failed']);
  assert.deepEqual(unchecked.best, []);
  assert.ok(unchecked.total > 0);
  assert.equal(unchecked.events.at(-1).type, 'done');
});

test('a search by meaning finds what the words do not, and a thing found both ways comes first', async () => {
  const hits = [{ kind: 'image', refId: 'lorry', score: 0.62 }, { kind: 'topic', refId: 't1', score: 0.44 }, { kind: 'image', refId: 'gone', score: 0.4 }, { kind: 'chat', refId: VANDAM.id, score: 0.36 }, { kind: 'image', refId: 'demo', score: 0.35 }];
  let w = fresh({ embed: () => hits, vectorCost: 0.00002 });
  const r = await ask('automobile', { check: false });
  assert.deepEqual(w.embedded, ['automobile']);
  assert.deepEqual(ids(r.groups.image), ['lorry']);                              // a file that is gone, and the sample, are left out
  assert.equal(r.groups.image[0].by, 'meaning');
  assert.equal(r.groups.image[0].evidence, 'By meaning');
  assert.deepEqual(ids(r.groups.topic), ['t1']);
  assert.deepEqual(ids(r.groups.chat), [VANDAM.id]);
  assert.ok(Math.abs(r.cost - 0.00042) < 1e-9);                                  // the plan and the vector lookup
  // Found by the words and by meaning: marked so, and ahead of either alone.
  w = fresh({ embed: () => hits });
  const both = await ask('lorry', { check: false });
  assert.equal(both.groups.image[0].by, 'both');
  w = fresh();
  const wordsOnly = await ask('lorry', { check: false });
  assert.ok(both.groups.image[0].score > wordsOnly.groups.image[0].score);
  // A request in another language is also looked up by its meaning in English.
  w = fresh({ embed: () => hits, plan: (request) => ({ json: asLocal(request, { language: 'nl', meaning: 'a red lorry' }), cost: 0 }) });
  await ask('rode vrachtwagen', { check: false });
  assert.deepEqual(w.embedded, ['rode vrachtwagen', 'a red lorry']);
  // The kind asked for holds for matches by meaning too.
  w = fresh({ embed: () => hits });
  assert.deepEqual(Object.keys((await ask('photos automobile', { check: false })).groups), ['image']);
  // A vector service that fails is rested, and the search goes on without it.
  w = fresh({ embed: () => { throw new Error('429 too many requests'); } });
  const without = await ask('lorry', { check: false });
  assert.deepEqual(w.rested, ['429 too many requests']);
  assert.deepEqual(ids(without.groups.image), ['lorry']);
  assert.equal(without.groups.image[0].by, 'words');
});

test('the AI reads the best of each kind in turn, never more than thirty', () => {
  const ranked = [
    ...Array.from({ length: 40 }, (_, i) => ({ key: 'media:p' + i, type: 'image' })),
    { key: 'message:a', type: 'message' }, { key: 'contact:x', type: 'contact' }, { key: 'chat:aside', type: 'chat', aside: true }, { key: 'topic:t', type: 'topic' },
  ];
  const picked = engine.candidatesOf(ranked).map((h) => h.key);
  assert.equal(picked.length, 30);
  assert.deepEqual(picked.slice(0, 4), ['media:p0', 'message:a', 'topic:t', 'media:p1']);       // thirty photos cannot push out the one message
  assert.ok(!picked.includes('contact:x') && !picked.includes('chat:aside'));
});

/* ---------------- speaking ---------------- */
test('a spoken request is written out by the speech model and checked before it is sent', async () => {
  const w = fresh();
  const sound = Buffer.alloc(4000, 1);
  assert.deepEqual(await engine.hear({ bytes: sound, mimetype: 'audio/webm;codecs=opus' }), { text: 'invoices from last month', language: 'en', provider: 'openai' });
  assert.equal(w.heard.length, 1);
  assert.deepEqual([w.heard[0].mimetype, w.heard[0].filename, w.heard[0].bytes.length], ['audio/webm', 'request.webm', 4000]);
  assert.equal((await engine.hear({ bytes: sound, mimetype: 'AUDIO/MP4' })).text, 'invoices from last month');
  assert.equal(w.heard[1].filename, 'request.m4a');
  const refused = async (input, status, words) => {
    await assert.rejects(engine.hear(input), (error) => { assert.equal(error.status, status); assert.match(error.message, words); return true; });
  };
  const before = w.heard.length;
  await refused({ bytes: sound, mimetype: 'text/html' }, 415, /format/);
  await refused({ bytes: sound, mimetype: 'application/json' }, 415, /format/);
  await refused({ bytes: sound }, 415, /format/);
  await refused({ bytes: null, mimetype: 'audio/webm' }, 400, /Nothing was recorded/);
  await refused({ bytes: Buffer.alloc(0), mimetype: 'audio/webm' }, 400, /Nothing was recorded/);
  await refused({ bytes: Buffer.alloc(300), mimetype: 'audio/webm' }, 400, /too short/);
  await refused({ bytes: Buffer.alloc(engine.MAX_SPOKEN_BYTES + 1), mimetype: 'audio/webm' }, 413, /too long/);
  assert.equal(w.heard.length, before);                                          // none of these reached the speech model
  fresh({ prefs: { aiEnabled: false, aiConsent: true } });
  await refused({ bytes: sound, mimetype: 'audio/webm' }, 403, /needs AI switched on/);
  fresh({ budget: 0 });
  await refused({ bytes: sound, mimetype: 'audio/webm' }, 429, /budget/);
  assert.deepEqual(world.heard, []);
  fresh({ speech: () => { throw Object.assign(new Error('x'), { why: 'none' }); } });
  await refused({ bytes: sound, mimetype: 'audio/webm' }, 503, /OpenAI and Groq do/);
  fresh({ speech: () => { throw Object.assign(new Error('x'), { why: 'resting' }); } });
  await refused({ bytes: sound, mimetype: 'audio/webm' }, 503, /resting/);
  fresh({ speech: () => { throw new Error('upstream said no'); } });
  await refused({ bytes: sound, mimetype: 'audio/webm' }, 502, /upstream said no/);
  fresh({ speech: () => ({ text: '   ' }) });
  await refused({ bytes: sound, mimetype: 'audio/webm' }, 422, /No speech could be made out/);
});

/* ---------------- the opening screen ---------------- */
test('the opening screen says what is searched, what is not read yet, and offers requests made of real names', () => {
  const w = fresh({ vectors: 2 });
  const s = engine.start();
  assert.deepEqual(s.ai, { on: true, why: '' });
  assert.equal(s.voice, true);
  assert.equal(s.meaning, false);                                                // no vectors are searched yet
  assert.deepEqual(s.counts, { messages: 81, images: 3, videos: 1, documents: 3, audio: 1, topics: 1, chats: 7 });
  assert.deepEqual(s.unread, { images: 1, videos: 0, documents: 0, audio: 0 });
  assert.equal(s.vectors, 2);
  assert.equal(s.vectorsTodo, LABELS.length + TOPICS.length - 2);
  assert.equal(typeof s.vectorsCost, 'number');
  assert.ok(s.vectorsCost >= 0 && s.vectorsCost < 0.01);
  assert.equal(s.running, false);
  // Examples come from the chats with the most messages; a chat that is only a number is no example.
  assert.equal(s.examples[0], 'photos from Bakery orders this year');
  assert.ok(s.examples.includes('what did Shop team say about oven?'));
  assert.ok(s.examples.includes('deliveries'));
  assert.ok(s.examples.every((e) => !e.includes('+32')));
  assert.ok(s.examples.length <= 6);
  // Counting walks every file, so the answer is kept for a few seconds; whether AI is on is always fresh.
  w.prefs.aiEnabled = false;
  const cached = engine.start();
  assert.equal(w.censused, 1);
  assert.deepEqual(cached.ai, { on: false, why: 'off' });
  assert.deepEqual(cached.counts, s.counts);
  engine.reset();
  const off = engine.start();
  assert.equal(w.censused, 2);
  assert.equal(off.voice, false);                                                // speaking needs the AI
});

test('a check is not repeated from memory once what the findings say has changed', async () => {
  fresh();
  const checks = () => world.calls.filter((c) => c.schema === 'find_judge');
  await ask('500 cake boxes');
  await ask('500 cake boxes');
  assert.equal(checks().length, 1, 'the same findings are paid for once');
  const quote = LABELS.find((l) => l.refId === 'quote').label, chunks = quote.chunks;
  // The same files come out, but one of them now reads differently.
  quote.chunks = [{ page: 1, text: chunks[0].text.replace('EUR 0.42', 'EUR 0.39') }];
  world.prefs.aiSendDocumentText = true;
  engine.reset(); require('../src/content/search').invalidate();
  world.calls.length = 0;
  await ask('500 cake boxes');
  quote.chunks = [{ page: 1, text: chunks[0].text.replace('EUR 0.42', 'EUR 0.45') }];
  aiStore.revision = () => 2; require('../src/content/search').invalidate();
  try { await ask('500 cake boxes'); } finally { quote.chunks = chunks; aiStore.revision = () => 1; require('../src/content/search').invalidate(); }
  assert.equal(checks().length, 2, 'asked again, because the answer may be another one');
  assert.match(checks()[0].user, /0\.39/); assert.match(checks()[1].user, /0\.45/);
});

test('vectors of a model nobody has any more are not counted as search by meaning', () => {
  fresh({ vectors: 2 });
  const ai = require('../src/ai');
  ai.vectorCount = (model) => (model === 'text-embedding-3-small' ? 0 : 2);
  try {
    const s = engine.start();
    assert.equal(s.vectors, 0);
    assert.equal(s.vectorsTodo, LABELS.length + TOPICS.length);
  } finally { delete ai.vectorCount; }
});

test('review 1: a date read into the request that finds nothing is let go, without asking the AI again', async () => {
  const chat = { id: '32470000055@c.us', name: 'Jan' };
  messages.addMany([say('r1', chat, 3, false, 'The parcel was sent this morning'), say('r2', chat, 20, false, 'You are in room 12 jan, bring 2 mars bars')]);
  const plan = (over) => (request) => ({ json: { ...asLocal(request), kinds: [], doc_type: '', person: '', direction: '', date_from: '', date_to: '', ...over }, cost: 0.0004, provider: 'openai', model: 'small' });
  // The AI left the day out; nothing about a parcel came that day.
  fresh({ plan: plan({ concepts: [['parcel']] }) });
  const r = await ask('parcel 3 june 2025', { check: false, sort: 'oldest' });
  assert.deepEqual(ids(r.groups.message), ['r1']);
  assert.deepEqual([r.plan.from, r.plan.to, r.plan.ai, r.plan.sort], [0, 0, true, 'oldest']);
  assert.deepEqual(schemas(), ['find_plan']);
  assert.equal(r.events.filter((e) => e.type === 'results' && e.stage === 'understood').length, 1);
  // It finds something: the day stands.
  fresh({ plan: plan({ concepts: [['parcel']] }) });
  const day = new Date(T(3, 10));
  const same = await ask(`parcel ${day.getDate()} ${['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'][day.getMonth()]} ${day.getFullYear()}`, { check: false });
  assert.deepEqual(ids(same.groups.message), ['r1']);
  assert.ok(same.plan.from > 0);
  // Without the AI: "12 jan" is a day, unless nothing about a room is from it.
  fresh();
  const room = await ask('room 12 jan', { ai: false });
  assert.equal(room.groups.message[0].id, 'r2');
  assert.deepEqual([room.plan.from, room.plan.to], [0, 0]);
  assert.deepEqual(ids((await ask('2 mars bars', { ai: false })).groups.message), ['r2']);
  assert.equal((await ask('2 mars', { ai: false })).groups.message[0].id, 'r2');
  // Jan is a chat: his things, not those of January.
  assert.equal((await ask('messages from Jan', { ai: false })).plan.person, 'Jan');
  assert.deepEqual(ids((await ask('when was the parcel sent', { ai: false })).groups.message), ['r1']);
});

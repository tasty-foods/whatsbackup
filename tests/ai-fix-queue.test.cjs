// The queue and the money: failed work is not bought again because messages
// keep arriving, a pause survives a narrow run, one bad item or one resting
// ability does not hold everything else, and the cap holds with several
// requests out at once.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const { AiError } = require('../src/ai/provider');
const limitsLib = require('../src/ai/limits');

const DAY = 24 * 3600 * 1000;
const load = (file, deps, extra = {}) => {
  const context = { module: { exports: {} }, require: (name) => { if (!(name in deps)) throw new Error('Unexpected dependency: ' + name); return deps[name]; }, console, setTimeout, clearTimeout, Buffer, AbortController, AbortSignal, ...extra };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/ai', file), 'utf8'), context);
  return context.module.exports;
};
const quiet = (t) => { const w = console.warn, l = console.log, e = console.error; console.warn = () => {}; console.log = () => {}; console.error = () => {}; t.after(() => { console.warn = w; console.log = l; console.error = e; }); };

// work(type, cfg, ref, opts) stands in for every labeller; it may call cfg.onUsage.
function harness(t, work, { records = [], chats = ['c1'], prefs: extraPrefs = {}, chain = [], deps: extraDeps = {}, embed = null, clock = null } = {}) {
  quiet(t);
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const ledger = load('store.js', { crypto: require('node:crypto'), '../messages': { handle: () => db } }, clock ? { Date: clock } : {});
  const limits = limitsLib.create({ file: null });
  const prefs = { aiEnabled: true, aiConsent: true, aiProvider: 'test', aiModel: 'first', aiChain: chain, aiChainEnabled: chain.length > 0, aiAnalyseImages: true, aiAnalyseVideos: true, aiAnalyseDocuments: true, aiAnalyseChats: true, aiTopics: true, aiTranscribeAudio: true, aiFinals: false, aiEmbeddings: false, aiMonthlyBudget: 0, aiMode: 'assist', aiPaused: false, performanceMode: 'balanced', ...extraPrefs };
  const calls = [], reports = [];
  const act = (type, idOf) => async (cfg, ref, opts) => { const id = idOf(ref); calls.push({ type, provider: cfg.provider, model: cfg.model, id, opts }); return work(type, cfg, id, opts, calls.length); };
  const media = (type) => act(type, (rec) => rec.id);
  const listChats = () => chats.map((c) => ({ chatId: c, chatName: c }));
  const deps = {
    '../settings': { read: () => ({ ...prefs }), write: (patch) => Object.assign(prefs, patch) },
    '../store': { get: (id) => records.find((r) => r.id === id), listRecords: () => records },
    '../messages': { chatsWithText: () => new Set(chats), listChats }, '../config': {}, './store': ledger,
    './label': { eachCandidate: (fn) => records.forEach((r) => fn(r, r.kind === 'voice' ? 'audio' : r.kind, r.unread || null)), currentLabel: () => false, census: () => ({}),
      skipReason: () => null, unreadReason: (r) => r.unread || null, kindOf: (r) => (r.kind === 'voice' ? 'audio' : r.kind),
      labelImage: media('image'), labelVideo: media('video'), labelDocument: media('document'), labelAudio: media('audio'), labelChat: act('chat', (c) => c.chatId) },
    './topics': { extractTopics: act('topics', (id) => id), pendingWindows: () => 1 },
    './embed': embed || {},
    './arrange': {}, './probe': {}, './provider': { AiError },
    './auto-router': require('../src/ai/auto-router'), './models': {},
    './request-meter': require('../src/ai/request-meter'),
    './presets': { PRESETS: {
      test: { keyRequired: false, defaultModel: 'first', embeddings: { model: 'emb', dims: 8 } },
      spare: { keyRequired: false, defaultModel: 'spare-model', embeddings: { model: 'emb-spare', dims: 8 } },
    }, costOf: () => 0, audioCapCostOf: () => 0 },
    '../content/documents': { status: () => ({ running: false }) },
    '../desktop-events': { report: (name, n) => reports.push([name, n]) },
    './limits': limits,
    ...extraDeps,
  };
  // A parentPort, as in the app: what the runner tells the shell is collected.
  return { deps, runner: load('index.js', deps, { process: { parentPort: {} }, ...(clock ? { Date: clock } : {}) }), prefs, calls, ledger, limits, db, records, reports };
}
const idle = async (runner, ms = 9000) => { const end = Date.now() + ms; await new Promise((r) => setTimeout(r, 5)); while (runner.progress().running) { if (Date.now() > end) throw new Error('Runner did not finish'); await new Promise((r) => setTimeout(r, 5)); } };
const jobs = (db) => Object.fromEntries(db.prepare('SELECT type, ref_id, state, attempts, error FROM ai_jobs').all().map((r) => [r.type + ' ' + r.ref_id, r]));
const age = (db, ms) => db.prepare('UPDATE ai_jobs SET updated_at = updated_at - ?').run(ms);
const paid = (cfg, cost = 0.01) => cfg.onUsage({ usage: { in: 100, out: 10 }, cost, costCap: cost });
const cutOff = (cfg) => { paid(cfg); throw new AiError('ran out of room mid-answer', { kind: 'length', retryable: false }); };

// The same SQLite ledger as the queue, with only the network boundary mocked.
async function screenFixture(t, overrides = {}) {
  const sharp = require('sharp'), crypto = require('node:crypto');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'wb-screen-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'private-mail-subject.part');
  const pixels = await sharp({ create: { width: 1500, height: 90, channels: 3, background: '#355568' } })
    .withExif({ IFD0: { Artist: 'private-artist' } }).png().toBuffer();
  fs.writeFileSync(file, pixels);
  const hash = crypto.createHash('sha256').update(pixels).digest('hex');
  const sent = [];
  const provider = { ...require('../src/ai/provider'), complete: async (cfg, request) => {
    await provider.paced?.(request, cfg);
    await cfg.beforeCall(provider.completionCap(cfg, request));
    sent.push({ model: cfg.model, provider: cfg.provider, request });
    if (provider.answer) return provider.answer(cfg, request);
    const receipt = { usage: { in: 1600, out: 300 }, cost: 0.001, costCap: 0.001 };
    cfg.onUsage(receipt);
    return { ...receipt, json: provider.json || { caption: 'A sales offer with a coupon', kind: 'design',
      details: ['Large lettering'], cleanupHint: 'promotion', cleanupConfidence: 0.99 } };
  } };
  const h = harness(t, async () => ({}), { prefs: { aiProvider: 'openai', aiModel: 'gpt-5-mini',
    aiMode: 'imports', aiMonthlyBudget: 1, importScreening: true, ...overrides },
    deps: { './presets': require('../src/ai/presets'), './provider': provider,
      './models': { getModels: async () => ({ ok: true, models: ['gpt-5-mini', 'gpt-6-luna'] }) } } });
  const label = load('label.js', { ...h.deps, fs, path, '../content/files': { extract: async () => ({ hash }) },
    '../content/label-data': require('../src/content/label-data') });
  Object.assign(h.deps['./label'], label);
  h.deps['./import-image'] = load('import-image.js', { sharp, 'node:fs/promises': fs.promises, 'node:crypto': crypto, './label': label,
    '../cleanup/import-review': require('../src/cleanup/import-review') });
  h.runner.setKey('test-key');
  return { ...h, file, hash, provider, label, sent, screen: options => h.runner.screenImportImage({ file, ...options }) };
}

test('screening reads temporary raster bytes once, strips metadata and reuses the same searchable label', async t => {
  const h = await screenFixture(t);
  const [r, copy] = await Promise.all([h.screen(), h.screen()]);
  assert.equal(h.sent.length, 1);
  assert.equal(r.hash, h.hash);
  assert.equal(copy.label.cleanupHint, 'promotion');
  assert.equal(r.label.cleanupConfidence, 0.99);
  assert.equal(r.label.details[0], 'Large lettering');
  const { request } = h.sent[0];
  assert.ok(request.schema.required.includes('cleanupConfidence'));
  assert.ok(request.schema.properties.cleanupHint.enum.includes('review'));
  assert.doesNotMatch(JSON.stringify(request), /private-mail|private-artist/);
  const image = await require('sharp')(Buffer.from(request.images[0].data, 'base64')).metadata();
  assert.equal(image.format, 'jpeg'); assert.equal(image.width, 1280); assert.equal(image.exif, undefined);
  const rec = { id: 'kept', source: 'gmail', kind: 'image', hash: h.hash, size: 2048 };
  assert.equal(h.ledger.getLabel('image', rec.id), null, 'preflight alone does not add a Library label');
  assert.equal(h.runner.rememberImportLabel({ ...rec, hash: 'unrelated' }, r), false);
  assert.equal(h.runner.rememberImportLabel(rec, r), true);
  h.runner.noteNewMedia(rec);
  assert.equal(h.ledger.jobCounts().queued, 0);
  assert.equal(h.label.currentLabel(h.ledger.getLabel('image', rec.id)), true);
  assert.equal((await h.label.labelImage({}, rec)).cached, true);
  assert.equal((await h.screen()).cached, true);
  assert.equal(h.sent.length, 1);
  assert.equal(h.ledger.spendCapSince(0), 0.001);
});

test('screening respects opt-in, image and mode controls, credential changes, and rejects disguised documents', async t => {
  const h = await screenFixture(t);
  for (const [key, value] of Object.entries({ importScreening:false, aiConsent:false, aiEnabled:false, aiPaused:true,
    aiMode:'manual', aiAnalyseImages:false, aiModel:'unpriced-model', aiMonthlyBudget:0.003 })) {
    const old = h.prefs[key]; h.prefs[key] = value;
    assert.equal(await h.screen(), null, key); h.prefs[key] = old;
  }
  h.provider.paced = () => { h.prefs.aiPaused = true; };
  assert.equal(await h.screen(), null);
  h.prefs.aiPaused = false;
  let allow = true;
  h.provider.paced = () => { allow = false; };
  assert.equal(await h.screen({ canSend: () => allow }), null);
  h.provider.paced = () => h.runner.setKey('replaced');
  assert.equal(await h.screen(), null);
  h.provider.paced = null;
  for (const bytes of ['%PDF-1.6\nprivate invoice', '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"></svg>']) {
    fs.writeFileSync(h.file, bytes); assert.equal(await h.screen(), null);
  }
  assert.equal(h.sent.length, 0); assert.equal(h.ledger.spendCapSince(0), 0);
});

test('a replaced Takeout file cannot use another digest or reach the vision provider', async t => {
  const h = await screenFixture(t);
  const original = fs.readFileSync(h.file);
  const other = await require('sharp')(original).flop().jpeg().toBuffer();
  fs.writeFileSync(h.file, other);
  assert.equal(await h.screen({ expectedHash: h.hash }), null);
  assert.equal(h.sent.length, 0);
  assert.equal(h.ledger.spendSince(0), 0);
  fs.writeFileSync(h.file, original);
  assert.equal((await h.screen({ expectedHash: h.hash })).hash, h.hash);
  assert.equal(await h.screen({ expectedHash: 'f'.repeat(64) }), null, 'cached results must match too');
  assert.equal(h.sent.length, 1);
});

test('screening uses Auto, preserves personal content, and reuses a held result only after release', async t => {
  const h = await screenFixture(t, { aiOpenaiModelMode:'auto' });
  h.provider.json = { caption:'Invoice number 7582', kind:'design', cleanupHint:'promotion', cleanupConfidence:1 };
  const result = await h.screen();
  assert.equal(result.model, 'gpt-6-luna');
  assert.equal(result.label.cleanupHint, 'keep');
  const rec = { id:'release', source:'googlephotos', kind:'image', contentHash:h.hash, size:4096 };
  h.deps['../store'].isImportHeld = () => true;
  assert.equal(h.runner.rememberImportLabel(rec, result), false);
  h.runner.noteNewMedia(rec);
  assert.equal(h.ledger.getLabel('image', rec.id), null);
  h.deps['../store'].isImportHeld = () => false;
  h.runner.noteNewMedia(rec);
  assert.equal(h.ledger.getLabel('image', rec.id).label.cleanupHint, 'keep');
  assert.equal(h.sent.length, 1);
});

test('stale media and embedding jobs skip held files, including a file held during provider pacing', async t => {
  const held = new Set(['held']);
  const sent = [], vectors = [];
  const records = ['held', 'late', 'kept'].map(id => ({ id, kind:'image', source:'gmail' }));
  const h = harness(t, async (type, cfg, id) => {
    if (id === 'late') held.add(id);
    await cfg.beforeCall(0.01);
    sent.push(id); paid(cfg); return {};
  }, { records, prefs:{ aiEmbeddings:true }, embed:vectorsOf({ embedBatch:async (cfg, list) => {
    await cfg.beforeCall(0);
    vectors.push(...list.map(j => j.ref_id));
    return { results:new Map(list.map(j => [j.id, {}])) };
  } }) });
  h.deps['../store'].isImportHeld = rec => held.has(rec?.id);
  h.ledger.putFinalSet({ setKey:'with-held', kind:'image', members:['kept','held'], status:'pending' });
  h.ledger.enqueue('finals_set', 'with-held');
  for (const { id } of records) {
    h.ledger.enqueue('label_image', id);
    h.ledger.enqueue('embed', 'image:' + id);
  }
  await h.runner.kick();
  assert.deepEqual(sent, ['kept']);
  assert.deepEqual(vectors, ['image:kept']);
  assert.equal(h.ledger.spendSince(0), 0.01);
  assert.equal(jobs(h.db)['label_image held'].state, 'skipped');
  assert.equal(jobs(h.db)['label_image late'].state, 'skipped');
  assert.equal(jobs(h.db)['embed image:held'].state, 'skipped');
  assert.equal(jobs(h.db)['finals_set with-held'].state, 'skipped');
});

test('paid invalid image responses are metered once without retry by another provider or automatic labelling', async t => {
  const h = await screenFixture(t, { aiChainEnabled:true, aiChain:['gemini'] });
  h.runner.setKeys({ openai: 'test-key', gemini: 'backup' });
  h.provider.answer = cfg => { paid(cfg); throw new AiError('Incomplete', { kind: 'length' }); };
  assert.equal(await h.screen(), null);
  assert.equal(await h.screen(), null);
  h.runner.noteNewMedia({ id:'failed', source:'gmail', kind:'image', hash:h.hash, size:2048 });
  assert.equal(h.ledger.jobCounts().queued, 0);
  assert.equal(h.sent.length, 1);
  assert.equal(h.ledger.spendCapSince(0), 0.01);
});

test('an unpaid refusal can fall back once, with review distinct from a confident skip and missing usage reserved', async t => {
  const h = await screenFixture(t, { aiChainEnabled:true, aiChain:['gemini'] });
  h.runner.setKeys({ openai: 'test-key', gemini: 'backup' });
  h.provider.answer = cfg => {
    if (cfg.provider === 'openai') throw new AiError('Access denied', { kind:'auth', status:401 });
    return { json:{ caption:'A stylized offer', kind:'design', cleanupHint:'review', cleanupConfidence:'1' },
      usage:{ in:0, out:0 }, cost:0, costCap:0 };
  };
  const result = await h.screen();
  assert.deepEqual(h.sent.map(s => s.provider), ['openai', 'gemini']);
  assert.equal(result.label.cleanupHint, 'review');
  assert.equal(result.label.cleanupConfidence, 0);
  assert.ok(h.ledger.spendCapSince(0) > 0);
  assert.equal(h.ledger.spendSince(0), 0);
});

test('cancelling a paced image request is immediate', async () => {
  const limits = limitsLib.create({ file: null }), controller = new AbortController();
  await limits.pace('test|vision', 30000);
  const waiting = limits.pace('test|vision', 30000, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
});

test('an active search and a screening request cannot both spend the same remaining budget', async t => {
  const h = await screenFixture(t, { aiMonthlyBudget:0.02 });
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  h.provider.answer = async cfg => { started.resolve(); await finish.promise; paid(cfg); return { json:{} }; };
  const work = h.runner.searchCompletion({ system:'Search', user:'Test', maxTokens:4500 });
  await started.promise;
  try { assert.equal(await h.screen(), null); }
  finally { finish.resolve(); await work; }
  assert.equal(h.sent.length, 1);
  assert.equal(h.ledger.spendCapSince(0), 0.01);
});

test('shutdown and pause abort screening in flight without changing settings during shutdown', async t => {
  for (const action of ['shutdown', 'cancel']) {
    const h = await screenFixture(t);
    const started = Promise.withResolvers();
    h.provider.answer = async (_, req) => new Promise((resolve, reject) => {
      req.signal.addEventListener('abort', () => reject(req.signal.reason), { once:true }); started.resolve();
    });
    const work = h.screen();
    await started.promise;
    await h.runner[action]();
    assert.equal(await work, null);
    assert.equal(h.prefs.aiPaused, action === 'cancel');
    assert.equal(await h.screen(), null);
    assert.equal(h.sent.length, 1);
  }
});

test('import-only analysis respects source, document sharing, chat and pause boundaries', async t => {
  const records = ['gmail','pcloud','googlephotos','googledrive','dropbox','whatsapp','chatgpt'].map(source => ({ id:source, kind:'image', source }));
  records.push({ id:'pdf', source:'gmail', kind:'document' }, { id:'recording', source:'pcloud', kind:'audio' });
  const h = harness(t, async () => ({ cached:true }), { records, prefs:{ aiMode:'imports', aiSendDocumentText:false } });
  h.runner.noteNewMessages('c1');
  for (const row of records) { h.runner.noteNewMedia(row); await idle(h.runner); }
  assert.deepEqual(h.calls.map(c=>c.id), ['gmail','pcloud','googlephotos','googledrive','dropbox']);
  h.prefs.aiPaused = true;
  h.runner.noteNewMedia({ id:'paused', kind:'image', source:'pcloud' });
  assert.equal(h.ledger.jobCounts().queued,0);
});

test('I1: a chat whose answer was paid for and failed is not bought again by the messages that follow', async (t) => {
  const h = harness(t, async (type, cfg) => (type === 'topics' ? cutOff(cfg) : { cached: true }));
  for (let i = 0; i < 6; i++) { h.runner.noteNewMessages('c1'); await idle(h.runner); }
  assert.equal(h.calls.filter((c) => c.type === 'topics').length, 1);
  assert.equal(jobs(h.db)['topics_chat c1'].state, 'error');
  assert.equal(h.ledger.spendCapSince(0), 0.01);
});

test('I1: a failed chat gets one more try a week later, and after three of those only the owner brings it back', async (t) => {
  const h = harness(t, async (type, cfg) => (type === 'topics' ? cutOff(cfg) : { cached: true }));
  const topics = () => h.calls.filter((c) => c.type === 'topics').length;
  const message = async () => { h.runner.noteNewMessages('c1'); await idle(h.runner); };
  await message();
  age(h.db, 6 * DAY); await message();
  assert.equal(topics(), 1, 'six days later it is still left alone');
  age(h.db, 2 * DAY); await message(); await message();
  assert.equal(topics(), 2, 'one try after a week, not one per message');
  for (let week = 0; week < 6; week++) { age(h.db, 8 * DAY); await message(); await message(); }
  assert.equal(topics(), 4, 'the first try and three later ones');
  h.runner.queueBacklog();
  await h.runner.kick();
  assert.equal(topics(), 5, 'Sort now still brings it back');
});

test('I1: a chat that works is read again when messages arrive, and a success wipes the count', async (t) => {
  let fail = true;
  const h = harness(t, async (type, cfg) => (type === 'topics' && fail ? cutOff(cfg) : {}));
  const message = async () => { h.runner.noteNewMessages('c1'); await idle(h.runner); };
  await message();
  fail = false; age(h.db, 8 * DAY); await message();
  assert.equal(jobs(h.db)['topics_chat c1'].state, 'done');
  await message(); await message();
  assert.equal(h.calls.filter((c) => c.type === 'topics').length, 4);
  assert.equal(jobs(h.db)['topics_chat c1'].attempts, 1);
});

test('I1: a try after a cut-off answer reads a shorter stretch', async (t) => {
  const h = harness(t, async (type, cfg) => (type === 'topics' ? cutOff(cfg) : { cached: true }));
  const message = async () => { h.runner.noteNewMessages('c1'); await idle(h.runner); };
  await message(); age(h.db, 8 * DAY); await message();
  assert.deepEqual(h.calls.filter((c) => c.type === 'topics').map((c) => c.opts.failures), [0, 1]);
  const asked = [];
  const rows = Array.from({ length: 100 }, (_, i) => ({ id: 'm' + String(i).padStart(3, '0'), ts: i + 1, body: 'message ' + i }));
  const cur = { last_ts: 0, last_id: '' }; let known = null;
  const topics = load('topics.js', { '../messages': { windowFrom: (id, ts, last, n) => rows.filter((m) => m.ts > ts).slice(0, n), listChats: () => [] },
    './store': { topicCursor: () => known, setTopicCursor: (id, ts, last) => { known = { ...cur, last_ts: ts, last_id: last }; }, setTopicFirst() {}, topicsOf: () => [], putTopics() {} },
    './provider': { complete: async (cfg, req) => { asked.push([(req.user.match(/^\d+\. /gm) || []).length, req.maxTokens]); return { json: { topics: [] }, usage: { in: 1, out: 1 }, cost: 0 }; } } });
  await topics.extractTopics({ model: 'm' }, 'c1', { chatName: 'c' });
  known = null;
  await topics.extractTopics({ model: 'm' }, 'c1', { chatName: 'c', failures: 1 });
  assert.equal(asked[0][0], 80, 'a normal reading is unchanged');
  assert.equal(asked[0][1], 600 + 80 * 18);
  const again = asked[2];
  assert.equal(again[0], 40);
  assert.ok(again[1] / again[0] > asked[0][1] / asked[0][0], 'with more room to answer for each message');
});

const vectors = { BATCH: 32, bestModel: () => null, pending: () => [], embedBatch: async (cfg, list) => ({ results: new Map(list.map((j) => [j.id, {}])) }) };

test('I4: building vectors or reading files leaves a paused queue paused; Sort now resumes it', async (t) => {
  const h = harness(t, async () => ({}), { prefs: { aiPaused: true, aiEmbeddings: true, aiTopics: false }, embed: vectors, records: [{ id: 'a', kind: 'image' }],
    deps: { './arrange': { arrange: async () => ({ groups: 0 }) }, './finals': { detectSets: async () => [] } } });
  h.ledger.enqueue('label_chat', 'c1');
  for (const options of [{ vectorsOnly: true }, { indexOnly: true }]) {
    assert.equal((await h.runner.run(options)).ok, true);
    await idle(h.runner);
    assert.equal(h.prefs.aiPaused, true, JSON.stringify(options));
    await h.runner.kick();
  }
  assert.deepEqual(h.calls.map((c) => c.type), ['image'], 'the paused chat was not sent');
  await h.runner.run({}); await idle(h.runner);
  assert.equal(h.prefs.aiPaused, false);
  assert.ok(h.calls.some((c) => c.type === 'chat'));
});

test('I7: a file that can never be read is not queued when it arrives, and raises no alert', async (t) => {
  const { unreadReason } = require('../src/ai/label');
  const doc = (name, size = 5000) => ({ id: name, kind: 'document', filename: name, docName: name, size });
  const records = [doc('a.zip'), doc('b.doc'), doc('c.apk'), doc('d.dwg'), { id: 'long', kind: 'voice', filename: 'x.ogg', size: 26 * 1024 * 1024 }, { id: 'dot', kind: 'image', filename: 'x.jpg', size: 200 },
    doc('ok.pdf'), { id: 'note', kind: 'voice', filename: 'y.ogg', size: 9000 }, { id: 'clip', kind: 'video', filename: 'z.mp4', size: 9e8 }, { id: 'pic', kind: 'image', filename: 'p.jpg', size: 90000 }];
  const h = harness(t, async () => ({}), { records });
  h.deps['./label'].unreadReason = unreadReason;
  for (const r of records) { h.runner.noteNewMedia(r); await idle(h.runner); }
  assert.deepEqual(Object.keys(jobs(h.db)).map((k) => k.split(' ')[1]).sort(), ['clip', 'note', 'ok.pdf', 'pic']);
  assert.deepEqual(h.reports.filter(([name]) => name === 'issueAI'), []);
});

test('I10: messages in a chat that is up to date leave no run behind and announce nothing', async (t) => {
  let fresh = true;
  const h = harness(t, async (type, cfg) => {
    if (type === 'image') return { cached: true };                                  // the same picture as one already read
    if (type === 'chat' && fresh) { paid(cfg); return {}; }
    return type === 'chat' ? { cached: true } : { skipped: 'too little new since last time' };
  }, { records: [{ id: 'pic', kind: 'image' }] });
  h.runner.noteNewMessages('c1'); await idle(h.runner);
  fresh = false;
  const runs = () => h.db.prepare('SELECT COUNT(*) c FROM ai_runs').get().c;
  const last = h.ledger.lastRun();
  assert.equal(runs(), 1); assert.equal(last.cost_usd, 0.01);
  assert.deepEqual(h.reports, [['indexed', 1]]);
  for (let i = 0; i < 5; i++) { h.runner.noteNewMessages('c1'); await idle(h.runner); }
  assert.equal(runs(), 1);
  assert.deepEqual(h.ledger.lastRun(), last, 'the last run is still the one that did something');
  assert.deepEqual(h.reports, [['indexed', 1]]);
  h.runner.noteNewMedia(h.records[0]); await idle(h.runner);
  assert.equal(runs(), 2, 'a new picture is an item, also when it needed no request');
  assert.deepEqual(h.reports.at(-1), ['indexed', 1]);
});

test('I13: messages that arrive while their chat is being read are read straight after it', async (t) => {
  let h, during = 0;
  const work = async (type, cfg, id) => {
    if (type !== 'topics') return { cached: true };
    if (during++ === 0) { h.runner.noteNewMessages(id); h.runner.noteNewMessages(id); }
    return {};
  };
  h = harness(t, work);
  h.runner.noteNewMessages('c1'); await idle(h.runner);
  assert.equal(h.calls.filter((c) => c.type === 'topics').length, 2, 'once more, not once per message');
  assert.equal(jobs(h.db)['topics_chat c1'].state, 'done');
});

test('I13: a chat that failed while messages arrived still waits its week', async (t) => {
  let h;
  h = harness(t, async (type, cfg, id) => { if (type !== 'topics') return { cached: true }; h.runner.noteNewMessages(id); return cutOff(cfg); });
  h.runner.noteNewMessages('c1'); await idle(h.runner);
  assert.equal(h.calls.filter((c) => c.type === 'topics').length, 1);
  assert.equal(jobs(h.db)['topics_chat c1'].state, 'error');
});

// A clock the test can move.
const clockAt = (start) => { let shift = start - Date.now(); class Clock extends Date { constructor(...a) { super(...(a.length ? a : [Date.now() + shift])); } static now() { return Date.now() + shift; } } Clock.move = (ms) => { shift += ms; }; return Clock; };

test('I14: what a run spends after midnight on the first belongs to the new month', async (t) => {
  const clock = clockAt(new Date(2026, 11, 31, 23, 50).getTime());
  const january = new Date(2027, 0, 1).getTime(), december = new Date(2026, 11, 1).getTime();
  let n = 0;
  const h = harness(t, async (type, cfg) => { n++; if (n === 3) clock.move(20 * 60 * 1000); paid(cfg, 0.4); return {}; },
    { records: ['a', 'b', 'c', 'd'].map((id) => ({ id, kind: 'image' })), clock, prefs: { aiMonthlyBudget: 1, performanceMode: 'quiet' } });
  await h.runner.run({ indexOnly: true }); await idle(h.runner);
  assert.equal(h.calls.length, 4, 'the new month has its own budget: the run goes on');
  const rows = h.db.prepare('SELECT kind, model, provider, items, ok, cost_cap_usd c, started_at, finished_at FROM ai_runs ORDER BY id').all();
  assert.deepEqual(rows.map((r) => [r.kind, r.model, r.provider, r.items, r.ok, r.c, r.finished_at > 0]), [['full', 'first', 'test', 2, 2, 0.8, true], ['full', 'first', 'test', 2, 2, 0.8, true]]);
  assert.equal(h.ledger.spendCapSince(january), 0.8);
  assert.equal(h.ledger.spendCapSince(december), 1.6);
});

test('I14: a run that spent nothing before midnight is one row, in the new month', async (t) => {
  const clock = clockAt(new Date(2026, 11, 31, 23, 50).getTime());
  const h = harness(t, async (type, cfg) => { clock.move(20 * 60 * 1000); paid(cfg, 0.4); return {}; }, { records: [{ id: 'a', kind: 'image' }], clock });
  h.runner.noteNewMedia(h.records[0]); await idle(h.runner);
  assert.equal(h.db.prepare('SELECT COUNT(*) c FROM ai_runs').get().c, 1);
  assert.equal(h.ledger.spendCapSince(new Date(2027, 0, 1).getTime()), 0.4);
});

const noLine = () => { throw new AiError('Could not reach the service: fetch failed', { kind: 'network', retryable: true }); };
// As in the app a lost connection rests the whole provider; here only for a moment.
const briefRests = (h, ms = 30) => { h.limits.restAfter = (e, cfg) => { if (e.kind !== 'network') return null; h.limits.rest(cfg.provider, null, ms, 'could not be reached'); return { ms, wide: true }; }; };
const until = async (what, ms = 4000) => { const end = Date.now() + ms; while (!what()) { if (Date.now() > end) throw new Error('It did not happen'); await new Promise((r) => setTimeout(r, 10)); } };

test('I2: one item that never gets an answer does not hold the others, nor the run', async (t) => {
  const h = harness(t, async (type, cfg, id) => (id === 'a' ? noLine() : {}), { records: ['a', 'b', 'c', 'd'].map((id) => ({ id, kind: 'image' })), prefs: { performanceMode: 'quiet' } });
  briefRests(h);
  await h.runner.run({ indexOnly: true }); await idle(h.runner);
  assert.deepEqual(h.calls.map((c) => c.id), ['a', 'b', 'c', 'd', 'a'], 'it goes behind the others, gets a second try, and the run ends');
  assert.equal(jobs(h.db)['label_image a'].state, 'queued');
  assert.equal(jobs(h.db)['label_image a'].attempts, 1);
  // The minute timer does not start a pass for it alone.
  await h.runner.kick();
  assert.equal(h.calls.length, 5);
  // Each time others were answered in between it costs one of its three tries.
  for (const id of ['e', 'f', 'g']) { h.records.push({ id, kind: 'image' }); h.runner.noteNewMedia(h.records.at(-1)); await idle(h.runner); }
  const end = jobs(h.db)['label_image a'];
  assert.equal(end.state, 'error'); assert.equal(end.attempts, 3); assert.match(end.error, /^Could not reach/);
  assert.equal(h.calls.filter((c) => c.id === 'a').length, 4);
});

test('I2: with the connection gone nothing costs a try, however long it lasts', async (t) => {
  let down = 12;
  const h = harness(t, async () => { if (down-- > 0) noLine(); return {}; }, { records: ['a', 'b', 'c'].map((id) => ({ id, kind: 'image' })), prefs: { performanceMode: 'quiet' } });
  briefRests(h, 5);
  await h.runner.run({ indexOnly: true }); await idle(h.runner);
  assert.equal(h.calls.length, 15);
  for (const id of ['a', 'b', 'c']) { const j = jobs(h.db)['label_image ' + id]; assert.equal(j.state, 'done'); assert.equal(j.attempts, 1, 'only the one that worked'); }
});

const vectorsOf = (over = {}) => ({ BATCH: 32, bestModel: () => null, pending: () => [], embedBatch: async (cfg, list) => ({ results: new Map(list.map((j) => [j.id, {}])) }), ...over });

test('I5: while vectors wait for their allowance, other work goes on and one file can still be asked for', async (t) => {
  const h = harness(t, async () => ({}), { prefs: { aiEmbeddings: true }, embed: vectorsOf(), records: [] });
  h.ledger.enqueue('embed', 'image:x'); h.ledger.enqueue('finals_set', 'gone');
  h.limits.rest('test', 'emb', 60000, "today's free allowance is used up");
  h.runner.kick();
  await until(() => h.runner.progress().phase === 'waiting');
  assert.match(h.runner.progress().message, /^Waiting for free AI quota/);
  assert.equal(jobs(h.db)['finals_set gone'].state, 'skipped', 'work after it in the order was done first');
  h.records.push({ id: 'new', kind: 'image' }); h.runner.noteNewMedia(h.records[0]);
  await until(() => jobs(h.db)['label_image new']?.state === 'done');
  await until(() => h.runner.progress().phase === 'waiting');
  h.records.push({ id: 'asked', kind: 'image' });
  const answer = await h.runner.run({ indexOnly: true, ids: ['asked'] });
  assert.equal(answer.ok, true, answer.message);
  await idle(h.runner);
  assert.equal(jobs(h.db)['label_image asked'].state, 'done');
  assert.equal(jobs(h.db)['embed image:x'].state, 'queued'); assert.equal(jobs(h.db)['embed image:x'].attempts, 0);
  assert.equal(h.prefs.aiPaused, false);
});

test('I5: a full run sorts the albums whatever vectors still wait, and leaves those to the minute timer', async (t) => {
  const sorted = [];
  const h = harness(t, async () => ({}), { prefs: { aiEmbeddings: true, aiTopics: false }, embed: vectorsOf({ pending: () => [{ kind: 'image', refId: 'a' }] }), records: [{ id: 'a', kind: 'image', ts: 1 }],
    deps: { './arrange': { arrange: async (cfg, kind) => { sorted.push(kind); return { groups: 1, coverage: 100 }; } } } });
  h.limits.rest('test', 'emb', 500, "today's free allowance is used up");
  await h.runner.run();
  await idle(h.runner, 400);
  assert.deepEqual(sorted, ['media', 'chat']);
  assert.match(h.runner.progress().message, /albums/);
  await h.runner.kick();
  assert.equal(jobs(h.db)['embed image:a'].state, 'done');
});

// Vectors of another model cannot be compared with the library's, so a new
// one made elsewhere is money spent on something no search finds.
const held = (h, model, ids) => ids.forEach((id) => h.ledger.putEmbedding({ kind: 'image', refId: id, model, contentHash: 'h' + id, vec: new Float32Array(8) }));
const embedder = (asked, over = {}) => vectorsOf({ embedBatch: async (cfg, list, opts) => { asked.push([cfg.provider, list.length, !(opts && opts.keep)]); return { results: new Map(list.map((j) => [j.id, {}])) }; }, ...over });

test('I6: vectors wait for the model the library is in, whoever else is free', async (t) => {
  const asked = [], h = harness(t, async () => ({}), { chain: ['spare'], prefs: { aiEmbeddings: true }, embed: embedder(asked) });
  held(h, 'emb', ['a', 'b']);
  h.ledger.enqueue('embed', 'image:new');
  h.limits.rest('test', 'emb', 250, 'too many requests this minute');
  h.runner.kick();
  await until(() => h.runner.progress().phase === 'waiting');
  assert.deepEqual(asked, []);
  await idle(h.runner);
  assert.deepEqual(asked, [['test', 1, false]]);
});

test('I6: a library made by the second provider in the chain goes on with that one', async (t) => {
  const asked = [], wanted = [], h = harness(t, async () => ({}), { chain: ['spare'], prefs: { aiEmbeddings: true }, embed: embedder(asked, { bestModel: () => 'emb-spare', pending: (model, opts) => { wanted.push([model, !(opts && opts.keep)]); return [{ kind: 'image', refId: 'new' }]; } }) });
  held(h, 'emb-spare', ['a', 'b']); held(h, 'emb', ['c']);
  assert.equal(h.runner.capabilities().embeddingsBy, 'spare');
  await h.runner.queueSecondPass(); await h.runner.kick();
  assert.deepEqual(wanted, [['emb-spare', false]]);
  assert.deepEqual(asked, [['spare', 1, false]]);
  assert.equal(h.runner.embedConfig().provider, 'spare');
  assert.equal(h.runner.vectorCount('emb-spare'), 2);
});

test('I6: when nobody in the chain has the library model any more, only the owner has it made again', async (t) => {
  const asked = [], wanted = [], h = harness(t, async () => ({}), { prefs: { aiEmbeddings: true }, embed: embedder(asked, { bestModel: () => 'emb-spare', pending: (model, opts) => { wanted.push([model, !(opts && opts.keep)]); return [{ kind: 'image', refId: 'a' }]; } }) });
  held(h, 'emb-spare', ['a', 'b']);
  assert.equal(h.runner.capabilities().embeddingsBy, 'test');
  assert.equal(h.runner.embedConfig(), null, 'nothing a search could compare with');
  await h.runner.queueSecondPass(); await h.runner.kick();
  await h.runner.run({ vectorsOnly: true }); await idle(h.runner);
  assert.deepEqual(wanted, [['emb', false], ['emb', true]]);
  assert.deepEqual(asked, [['test', 1, false], ['test', 1, true]]);
});

test('I6: a vector that is there and up to date is neither replaced nor paid for again', async (t) => {
  const h = harness(t, async () => ({}));
  const sent = [], labels = new Map([['a', 'red van'], ['b', 'blue door'], ['c', 'green hat']]);
  const embed = load('embed.js', { '../store': { get: (id) => ({ id, ts: 0, chat: 'x' }) }, '../messages': { listChats: () => [] }, '../settings': { read: () => ({}) },
    './store': { sha1: h.ledger.sha1, labelText: (l) => l.title, markKey: h.ledger.markKey, embeddingHashes: h.ledger.embeddingHashes, embeddingModels: h.ledger.embeddingModels, hasEmbedding: h.ledger.hasEmbedding, putEmbedding: h.ledger.putEmbedding,
      getLabel: (kind, id) => ({ label: { title: labels.get(id) } }), labelsOfKinds: ([kind]) => (kind === 'image' ? [...labels].map(([refId, title]) => ({ kind, refId, label: { title } })) : []), allTopics: () => [] },
    './provider': { embed: async (cfg, texts) => { sent.push([cfg.embedModel, texts.length]); return { vectors: texts.map(() => new Float32Array(8)), usage: {}, cost: 0, costCap: 0 }; } } });
  const job = (id, n) => ({ id: n, ref_id: 'image:' + id }), ids = (list) => list.map((p) => p.refId).join('');
  await embed.embedBatch({ embedModel: 'old' }, [job('a', 1), job('b', 2)]);
  assert.equal(ids(embed.pending('new', { keep: true })), 'c');
  assert.equal(ids(embed.pending('new')), 'abc');
  labels.set('b', 'yellow door');
  assert.equal(ids(embed.pending('new', { keep: true })), 'bc', 'what changed needs a new one anyway');
  const r = await embed.embedBatch({ embedModel: 'new' }, [job('a', 1), job('b', 2), job('c', 3)], { keep: true });
  assert.deepEqual([...r.results.values()].map((x) => !!x.cached), [true, false, false]);
  await embed.embedBatch({ embedModel: 'new' }, [job('a', 1), job('b', 2)]);
  assert.deepEqual(sent, [['old', 2], ['new', 2], ['new', 1]]);
});

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

test('I11: requests that are out together cannot pass the cap together', async (t) => {
  let out = 0, most = 0, sent = 0;
  const h = harness(t, async (type, cfg) => { await cfg.beforeCall(0.01); sent++; most = Math.max(most, ++out); await pause(30); out--; paid(cfg, 0.01); return {}; },
    { records: ['a', 'b', 'c', 'd'].map((id) => ({ id, kind: 'image' })), prefs: { performanceMode: 'fast', aiMonthlyBudget: 0.01 } });
  await h.runner.run({ indexOnly: true }); await idle(h.runner);
  assert.equal(sent, 1);
  assert.equal(h.ledger.spendCapSince(0), 0.01);
  assert.equal(h.runner.progress().outcome, 'budget');
  const left = Object.values(jobs(h.db)).filter((j) => j.state === 'queued');
  assert.equal(left.length, 3); assert.ok(left.every((j) => j.attempts === 0));
  // With room for all of them they go out side by side, as before.
  h.prefs.aiMonthlyBudget = 5;
  await h.runner.kick();
  assert.equal(sent, 4); assert.equal(most, 3);
});

test('I11: a request that failed no longer counts against the others', async (t) => {
  let n = 0;
  const h = harness(t, async (type, cfg) => { await cfg.beforeCall(1); if (n++ === 0) throw new AiError('bad picture', { kind: 'error' }); paid(cfg, 0.01); return {}; },
    { records: ['a', 'b', 'c'].map((id) => ({ id, kind: 'document' })), prefs: { performanceMode: 'fast', aiMonthlyBudget: 1 } });
  await h.runner.run({ indexOnly: true }); await idle(h.runner);
  assert.deepEqual(Object.values(jobs(h.db)).map((j) => j.state).sort(), ['done', 'done', 'error']);
});

const spoken = { PRESETS: { test: { keyRequired: false, defaultModel: 'first', audio: { model: 'ears' } } }, costOf: () => 0, audioCapCostOf: () => 0 };
test('I11: a spoken search does not go on to Yiddish Tools once the cap is reached or AI is switched off', async (t) => {
  const uploads = [];
  let after = () => {};
  const h = harness(t, async () => ({}), { prefs: { aiMonthlyBudget: 0.05 }, deps: { './presets': spoken,
    './provider': { AiError, transcribe: async (cfg) => { cfg.onUsage({ usage: {}, cost: 0.02, costCap: 0.02 }); after(); return { text: 'first pass', language: 'yi' }; } },
    './yiddish-detection': { isYiddish: () => true },
    './yiddish-tools': { transcribeYiddish: async (args) => { await args.beforeSend(); uploads.push(1); after = () => {}; h.prefs.aiMonthlyBudget = 0.001; await args.beforeSend(); return { text: 'better' }; } } } });
  h.runner.setYiddishToolsKey('fixture-key');
  const ask = () => h.runner.transcribeQuery({ bytes: Buffer.alloc(8000) });
  assert.equal((await ask()).text, 'better', 'what was uploaded is waited for');
  h.prefs.aiMonthlyBudget = 0.05;
  assert.equal((await ask()).text, 'better');
  h.prefs.aiMonthlyBudget = 0.05;
  assert.equal((await ask()).text, 'first pass', 'the third one reached the cap itself');
  h.prefs.aiMonthlyBudget = 0; after = () => { h.prefs.aiEnabled = false; };
  assert.equal((await ask()).text, 'first pass');
  assert.equal(uploads.length, 2);
});

test('I11: a search checks the switch and the cap again at the moment it is sent', async (t) => {
  let sent = 0;
  const h = harness(t, async () => ({}), { prefs: { aiMonthlyBudget: 1 }, deps: { './provider': { AiError, complete: async (cfg) => { h.prefs.aiEnabled = false; await cfg.beforeCall(0.01); sent++; return {}; } } } });
  await assert.rejects(h.runner.searchCompletion({ user: "x" }), /Enable AI/);
  assert.equal(sent, 0);
});

/* ---------- the independent review ---------- */
const HOUR = 3600 * 1000;
const gone = () => { throw Object.assign(new AiError("test doesn't know that model name.", { kind: 'model', status: 404 }), { endpoint: 'embed' }); };

test('review 2: the provider of the library stays the one for vectors while it refuses them for a while', async (t) => {
  let broken = true;
  const clock = clockAt(Date.now()), asked = [], wanted = [];
  const h = harness(t, async () => ({}), { clock, chain: ['spare'], prefs: { aiEmbeddings: true }, embed: embedder(asked, { bestModel: () => 'emb', pending: (model, opts) => { wanted.push([model, !(opts && opts.keep)]); return []; },
    embedBatch: async (cfg, list) => { asked.push(cfg.provider); if (broken) gone(); return { results: new Map(list.map((j) => [j.id, {}])) }; } }) });
  held(h, 'emb', ['a', 'b']);
  h.ledger.enqueue('embed', 'image:new');
  h.runner.kick();
  await until(() => h.runner.progress().phase === 'waiting');
  assert.deepEqual(asked, ['test'], 'and nobody else');
  assert.match(h.runner.progress().message, /^Waiting for the AI service - test is tried again/);
  assert.deepEqual([h.runner.capabilities().embeddings, h.runner.capabilities().embeddingsBy], [true, 'test']);
  assert.equal(h.runner.embedConfig(), null, 'a search does not wait for it');
  const none = { todo: 0, labelled: 0 };
  h.deps['./label'].census = () => ({ images: none, videos: none, documents: none, audio: none, chats: none });
  h.runner.estimate();
  assert.deepEqual(wanted.at(-1), ['emb', false], 'the estimate counts what would be made, not what is there');
  broken = false; clock.move(HOUR + 1000);
  await idle(h.runner);
  assert.deepEqual(asked, ['test', 'test']);
  assert.equal(jobs(h.db)['embed image:new'].state, 'done');
  assert.equal(h.runner.embedConfig().provider, 'test');
});

test('review 2: a vector model that stays unknown for hours has been withdrawn, and the next provider takes over', async (t) => {
  const clock = clockAt(Date.now()), asked = [];
  const h = harness(t, async () => ({}), { clock, chain: ['spare'], prefs: { aiEmbeddings: true }, embed: embedder(asked, { bestModel: () => 'emb',
    embedBatch: async (cfg, list) => { asked.push(cfg.provider); if (cfg.provider === 'test') gone(); return { results: new Map(list.map((j) => [j.id, {}])) }; } }) });
  held(h, 'emb', ['a', 'b']);
  h.ledger.enqueue('embed', 'image:new');
  h.runner.kick();
  for (const n of [1, 2]) { await until(() => asked.length === n && h.runner.progress().phase === 'waiting'); clock.move(HOUR + 1000); }
  await idle(h.runner);
  assert.deepEqual(asked, ['test', 'test', 'test', 'spare']);
  // What the rebuild is offered for: a model none of the library is in.
  assert.equal(h.runner.capabilities().embeddingsBy, 'spare');
  clock.move(2 * HOUR);
  assert.equal(h.runner.capabilities().embeddingsBy, 'spare', 'and it stays so');
  assert.equal(h.runner.embedConfig(), null);
});

test('review 2: a provider without its key, or taken out of the chain, is gone at once', (t) => {
  const h = harness(t, async () => ({}), { chain: ['spare'], prefs: { aiEmbeddings: true }, embed: vectorsOf({ bestModel: () => 'emb-spare' }) });
  held(h, 'emb-spare', ['a', 'b']);
  assert.equal(h.runner.capabilities().embeddingsBy, 'spare');
  h.prefs.aiChainEnabled = false;
  assert.equal(h.runner.capabilities().embeddingsBy, 'test');
  assert.equal(h.runner.embedConfig(), null);
});

test('review 3: vectors that are still queued are not sent once search by meaning is switched off', async (t) => {
  const sent = [];
  let before = () => {};
  const h = harness(t, async () => ({}), { prefs: { aiEmbeddings: false }, embed: vectorsOf({ embedBatch: async (cfg, list) => { before(); await cfg.beforeCall(0); sent.push(list.length); return { results: new Map(list.map((j) => [j.id, {}])) }; } }) });
  h.ledger.enqueue('embed', 'image:a'); h.ledger.enqueue('label_chat', 'c1');
  await h.runner.kick();
  assert.deepEqual(sent, []);
  assert.deepEqual([jobs(h.db)['embed image:a'].state, jobs(h.db)['embed image:a'].error], ['skipped', 'Search by meaning is switched off in AI settings.']);
  assert.equal(jobs(h.db)['label_chat c1'].state, 'done');
  // Switched off, or the consent withdrawn, while the request waits for its turn.
  for (const change of [{ aiEmbeddings: false }, { aiConsent: false }]) {
    Object.assign(h.prefs, { aiEmbeddings: true, aiConsent: true });
    before = () => Object.assign(h.prefs, change);
    h.ledger.enqueue('embed', 'image:a');
    await h.runner.kick();
    assert.deepEqual(sent, [], JSON.stringify(change));
    assert.deepEqual([jobs(h.db)['embed image:a'].state, jobs(h.db)['embed image:a'].attempts], change.aiConsent === false ? ['queued', 0] : ['skipped', 1]);
  }
  // The owner asks for them by name.
  before = () => {}; Object.assign(h.prefs, { aiEmbeddings: false, aiConsent: true });
  await h.runner.run({ vectorsOnly: true }); await idle(h.runner);
  assert.deepEqual(sent, [1]);
});

test('review 4: a paused queue is paused on disk too while one kind of work is done, and Pause still stops that', async (t) => {
  const seen = [], h = harness(t, async () => { seen.push([h.prefs.aiPaused, h.runner.progress().paused]); return {}; }, { prefs: { aiPaused: true, performanceMode: 'quiet' }, records: ['a', 'b', 'c'].map((id) => ({ id, kind: 'image' })) });
  const written = [], write = h.deps['../settings'].write;
  h.deps['../settings'].write = (patch) => { written.push(patch); return write(patch); };
  await h.runner.run({ indexOnly: true }); await idle(h.runner);
  assert.deepEqual(seen, [[true, false], [true, false], [true, false]], 'the setting is left alone, and the screen shows a run');
  assert.ok(!written.some((p) => 'aiPaused' in p));
  assert.equal(h.runner.progress().paused, true);
  // Pause pressed again during such a run.
  h.records.push({ id: 'd', kind: 'image' }, { id: 'e', kind: 'image' }); seen.length = 0;
  await h.runner.run({ indexOnly: true });
  await until(() => seen.length === 1);
  h.runner.cancel(); await idle(h.runner);
  assert.equal(h.prefs.aiPaused, true);
  assert.equal(seen.length, 1);
  assert.equal(h.runner.progress().outcome, 'paused');
  // Lifted and set again in the settings meanwhile: the same.
  seen.length = 0;
  await h.runner.run({ indexOnly: true });
  h.prefs.aiPaused = false; h.runner.progress(); await until(() => seen.length === 1); h.prefs.aiPaused = false; await until(() => seen.length === 2); h.prefs.aiPaused = true;
  await idle(h.runner);
  assert.equal(h.prefs.aiPaused, true);
  assert.ok(seen.length < 5);
});

// The service answers, whatever it does with one item; or nothing answers at all.
const line = (up) => ({ './provider': { AiError, reachable: async () => { line.asked++; return up(); } } });

test('review 5: an item that is cut off every time is set aside when it is the last one, or the only one', async (t) => {
  for (const ids of [['b', 'c', 'a'], ['a']]) {
    const h = harness(t, async (type, cfg, id) => (id === 'a' ? noLine() : {}), { records: ids.map((id) => ({ id, kind: 'image' })), prefs: { performanceMode: 'quiet' }, deps: line(() => true) });
    briefRests(h);
    await h.runner.run({ indexOnly: true, ids }); await idle(h.runner);
    assert.deepEqual(h.calls.map((c) => c.id), [...ids, 'a'], 'a second try, and the run ends');
    assert.deepEqual([jobs(h.db)['label_image a'].state, jobs(h.db)['label_image a'].attempts], ['queued', 1]);
    assert.equal(h.limits.restingUntil('test', 'first'), 0, 'the others do not wait for a service that is there');
    // The minute timer leaves it for a quarter of an hour; three of those, and it has failed.
    await h.runner.kick();
    assert.equal(h.calls.length, ids.length + 1);
  }
});

test('review 5: three set-aside tries are the end of it', async (t) => {
  const clock = clockAt(Date.now());
  const h = harness(t, async () => noLine(), { clock, records: [{ id: 'a', kind: 'image' }], deps: line(() => true) });
  briefRests(h);
  await h.runner.run({ indexOnly: true }); await idle(h.runner);
  for (let i = 0; i < 4; i++) { clock.move(16 * 60 * 1000); await h.runner.kick(); }
  const end = jobs(h.db)['label_image a'];
  assert.deepEqual([end.state, end.attempts], ['error', 3]);
  assert.equal(h.calls.length, 4);
});

test('review 5: with nothing answering, nothing is charged, and answers from before the outage do not count', async (t) => {
  let down = 14, first = true;
  const h = harness(t, async () => { if (first) { first = false; return {}; } if (down-- > 0) noLine(); return {}; }, { records: ['x', 'a', 'b', 'c'].map((id) => ({ id, kind: 'image' })), prefs: { performanceMode: 'quiet' }, deps: line(() => down <= 0) });
  briefRests(h, 5);
  await h.runner.run({ indexOnly: true }); await idle(h.runner);
  for (const id of ['a', 'b', 'c']) assert.deepEqual([jobs(h.db)['label_image ' + id].state, jobs(h.db)['label_image ' + id].attempts], ['done', 1], id);
});

// One text the vector service chokes on, among the others.
const choke = (sent, bad, how) => vectorsOf({ embedBatch: async (cfg, list) => {
  sent.push(list.map((j) => j.ref_id.split(':')[1]).join(''));
  if (list.some((j) => bad(j.ref_id.split(':')[1]))) how();
  return { results: new Map(list.map((j) => [j.id, {}])) };
} });
const serverError = () => { throw new AiError('test had a server error.', { kind: 'network', retryable: true, status: 500 }); };

test('review 6: one text that cuts the line or breaks the server does not hold the other vectors', async (t) => {
  for (const how of [noLine, serverError]) {
    const sent = [], h = harness(t, async () => ({}), { prefs: { aiEmbeddings: true }, embed: choke(sent, (id) => id === 'c', how), deps: line(() => true) });
    briefRests(h);
    for (const id of 'abcdefgh') h.ledger.enqueue('embed', 'image:' + id);
    await h.runner.run({ vectorsOnly: true }); await idle(h.runner);
    assert.match(h.runner.progress().message, /^Waiting for the AI service - test is tried again/);
    await h.runner.kick();
    assert.deepEqual(sent, ['abcdefgh', 'abcdefgh', 'abcd', 'ab', 'cd', 'c', 'd', 'efgh']);
    for (const id of 'abdefgh') assert.equal(jobs(h.db)['embed image:' + id].state, 'done', id);
    assert.deepEqual([jobs(h.db)['embed image:c'].state, jobs(h.db)['embed image:c'].attempts], ['queued', 1]);
    // It is not put in a batch with others again.
    h.ledger.enqueue('embed', 'image:z');
    await h.runner.kick();
    assert.equal(sent.at(-1), 'z');
  }
});

test('review 6: a service that is away or broken for everyone costs no vector a try', async (t) => {
  for (const how of [noLine, serverError]) {
    let broken = true;
    const sent = [], h = harness(t, async () => ({}), { prefs: { aiEmbeddings: true }, embed: choke(sent, () => broken, how), deps: line(() => !broken) });
    briefRests(h, 5);
    for (const id of 'abcdefgh') h.ledger.enqueue('embed', 'image:' + id);
    h.runner.kick();
    await until(() => sent.length > (how === noLine ? 5 : 20));
    broken = false;
    await idle(h.runner);
    for (const id of 'abcdefgh') assert.deepEqual([jobs(h.db)['embed image:' + id].state, jobs(h.db)['embed image:' + id].attempts], ['done', 1], id);
  }
});

const spent = "today's free allowance is used up";
test('review 7: a run with only waiting vectors left ends, says so, and the minute timer goes on with them', async (t) => {
  for (const options of [{}, { vectorsOnly: true }]) {
    const h = harness(t, async () => ({}), { prefs: { aiEmbeddings: true, aiTopics: false }, embed: vectorsOf({ pending: () => [{ kind: 'image', refId: 'a' }] }), records: [{ id: 'a', kind: 'image', ts: 1 }],
      deps: { './arrange': { arrange: async () => ({ groups: 1, coverage: 100 }) } } });
    h.limits.rest('test', 'emb', 400, spent);
    await h.runner.run(options); await idle(h.runner, 300);
    assert.equal(jobs(h.db)['embed image:a'].state, 'queued');
    assert.match(h.runner.progress().message, /Waiting for free AI quota — test is back around .*the queue resumes by itself\.$/);
    if (!options.vectorsOnly) assert.match(h.runner.progress().message, /^1 albums/);
    await h.runner.kick();
    assert.equal(jobs(h.db)['embed image:a'].state, 'done');
  }
});

test('review 7: with nothing to take the vectors up later, the run waits for them itself', async (t) => {
  for (const prefs of [{ aiMode: 'manual' }, { aiPaused: true }]) {
    const h = harness(t, async () => ({}), { prefs: { aiEmbeddings: true, ...prefs }, embed: vectorsOf() });
    h.ledger.enqueue('embed', 'image:a');
    h.limits.rest('test', 'emb', 300, spent);
    await h.runner.run({ vectorsOnly: true });
    await until(() => h.runner.progress().phase === 'waiting');
    await idle(h.runner);
    assert.equal(jobs(h.db)['embed image:a'].state, 'done');
  }
});

test('review 7: vectors the owner asked to have made again are made again when the timer takes them up', async (t) => {
  const asked = [], h = harness(t, async () => ({}), { prefs: { aiEmbeddings: true }, embed: embedder(asked) });
  h.ledger.enqueue('embed', 'image:a');
  h.limits.rest('test', 'emb', 200, spent);
  await h.runner.run({ vectorsOnly: true }); await idle(h.runner, 150);
  await h.runner.kick();
  h.ledger.enqueue('embed', 'image:b');
  await h.runner.kick();
  assert.deepEqual(asked, [['test', 1, true], ['test', 1, false]]);
});

test('review 7: a run that only waits is no reason to refuse another, and goes on after it', async (t) => {
  let out = 0, most = 0;
  const slowly = async (type, cfg, id) => { most = Math.max(most, ++out); await new Promise((r) => setTimeout(r, 15)); out--; return {}; };
  const h = harness(t, slowly, { prefs: { aiMode: 'manual', performanceMode: 'quiet' }, chats: [], records: [{ id: 'a', kind: 'image' }, { id: 'v', kind: 'voice' }],
    deps: { './arrange': { arrange: async () => ({ groups: 0 }) }, './finals': { detectSets: async () => [] } } });
  const nobody = (ms) => h.limits.rest('test', 'first', ms, spent);
  nobody(700);
  await h.runner.run({});
  await until(() => h.runner.progress().phase === 'waiting');
  // The chat model is free again for one file, asked for twice at once.
  h.limits.clear('test'); nobody(700);
  await until(() => h.runner.progress().phase === 'waiting');
  const answers = await Promise.all([h.runner.run({ ids: ['a'], indexOnly: true }), h.runner.run({ ids: ['a'], indexOnly: true })]);
  assert.deepEqual(answers.map((a) => a.ok).sort(), [false, true]);
  await until(() => jobs(h.db)['label_image a'].state === 'done', 6000);
  await idle(h.runner);
  assert.equal(most, 1, 'never two at once');
  assert.equal(h.db.prepare("SELECT COUNT(*) c FROM ai_runs WHERE finished_at IS NULL").get().c, 0);
  assert.match(h.runner.progress().message, /0 albums/, 'Sort now went on to its end');
});

test('review 7: Resume and new messages do not wait behind one file that waits', async (t) => {
  const h = harness(t, async () => ({}), { prefs: { aiTopics: false, aiAnalyseVideos: false }, chats: ['c1', 'c2'], records: [{ id: 'a', kind: 'video' }],
    deps: { './arrange': { arrange: async () => ({ groups: 0 }) }, './finals': { detectSets: async () => [] } } });
  // Nobody can look at pictures for a while; text is no problem.
  const eyes = h.deps['./presets'].PRESETS; eyes.test.fallbacks = { text: ['words'], vision: [] };
  h.limits.rest('test', 'first', 1500, spent);
  await h.runner.run({ ids: ['a'], indexOnly: true });
  await until(() => h.runner.progress().phase === 'waiting');
  h.runner.noteNewMessages('c1');
  await until(() => jobs(h.db)['label_chat c1']?.state === 'done');
  await until(() => h.runner.progress().phase === 'waiting');
  assert.equal(jobs(h.db)['label_video a'].state, 'queued', 'asked for by name: not skipped by the pass that came between');
  await idle(h.runner);
  assert.equal(jobs(h.db)['label_video a'].state, 'done');
  // A paused queue, one file waiting, and Resume.
  h.prefs.aiPaused = true; h.records.push({ id: 'b', kind: 'video' });
  h.ledger.enqueue('label_chat', 'c2');
  h.limits.rest('test', 'first', 1500, spent);
  await h.runner.run({ ids: ['b'], indexOnly: true });
  await until(() => h.runner.progress().phase === 'waiting');
  assert.equal((await h.runner.run({})).ok, true);
  await until(() => jobs(h.db)['label_chat c2'].state === 'done');
  assert.equal(h.prefs.aiPaused, false);
  h.runner.cancel(); await idle(h.runner);
});

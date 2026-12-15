// The AI runner when things go wrong: an outage walks the chain instead of
// failing the queue, one cut-off item does not bench the only model, a model
// that cannot read pictures does not leave the queue waiting, the model that
// refused the second step of a voice note is the one that rests, arranging
// survives a failed pass, a disconnected cloud drive parks its files, the
// background pass does not redo work when nothing changed, and searches stay
// on this PC unless AI is on.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const { AiError } = require('../src/ai/provider');
const limitsLib = require('../src/ai/limits');

const load = (file, deps, extra = {}) => {
  const context = { module: { exports: {} }, require: (name) => { if (!(name in deps)) throw new Error('Unexpected dependency: ' + name); return deps[name]; }, console, setTimeout, clearTimeout, Buffer, ...extra };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/ai', file), 'utf8'), context);
  return context.module.exports;
};
const quiet = (t) => { const w = console.warn, l = console.log; console.warn = () => {}; console.log = () => {}; t.after(() => { console.warn = w; console.log = l; }); };

// work(type, cfg, rec, opts) does the labelling; records are { id, kind }.
function harness(t, work, { records = [], prefs: extraPrefs = {}, chain = [], deps: extraDeps = {}, appConfig = {}, clock = null, currentLabel = () => false } = {}) {
  quiet(t);
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const ledger = load('store.js', { crypto: require('node:crypto'), '../messages': { handle: () => db } });
  const limits = limitsLib.create({ file: null });
  const prefs = { aiEnabled: true, aiConsent: true, aiProvider: 'test', aiModel: 'first', aiChain: chain, aiChainEnabled: chain.length > 0, aiAnalyseImages: true, aiAnalyseVideos: true, aiAnalyseDocuments: true, aiAnalyseChats: false, aiTopics: false, aiTranscribeAudio: true, aiMonthlyBudget: 0, aiMode: 'manual', aiPaused: false, aiResumeOnLaunch: true, performanceMode: 'quiet', ...extraPrefs };
  const calls = [];
  const labeller = (type) => async (cfg, rec, opts) => { calls.push({ type, provider: cfg.provider, model: cfg.model, id: rec.id, opts }); return work(type, cfg, rec, opts, calls.length); };
  const deps = {
    '../settings': { read: () => ({ ...prefs }), write: (patch) => Object.assign(prefs, patch) },
    '../store': { get: (id) => records.find((r) => r.id === id), listRecords: () => records },
    '../messages': { chatsWithText: () => new Set(), listChats: () => [] }, '../config': appConfig, './store': ledger,
    './label': { eachCandidate: (fn) => records.forEach((r) => fn(r, r.kind === 'voice' ? 'audio' : r.kind, null)), currentLabel, census: () => ({}), skipReason: () => null, kindOf: (r) => r.kind,
      labelImage: labeller('image'), labelVideo: labeller('video'), labelDocument: labeller('document'), labelAudio: labeller('audio') },
    './arrange': {}, './probe': {}, './provider': { AiError },
    './auto-router': require('../src/ai/auto-router'), './models': {},
    './presets': { PRESETS: {
      test: { keyRequired: false, defaultModel: 'first', fallbacks: { vision: ['second'] }, audio: { model: 'whisper' }, embeddings: { model: 'emb', dims: 8 } },
      spare: { keyRequired: false, defaultModel: 'spare-model' },
    }, costOf: () => 0, audioCapCostOf: () => 0 },
    '../content/documents': { status: () => ({ running: false }) },
    './limits': limits,
    ...extraDeps,
  };
  return { runner: load('index.js', deps, clock ? { Date: clock } : {}), prefs, calls, ledger, limits, db, records };
}
const idle = async (runner, ms = 8000) => { const end = Date.now() + ms; while (runner.status().running) { if (Date.now() > end) throw new Error('Runner did not finish'); await new Promise((r) => setTimeout(r, 10)); } };
const jobs = (db) => Object.fromEntries(db.prepare('SELECT ref_id, state, attempts, error FROM ai_jobs').all().map((r) => [r.ref_id, r]));

test('aicore-01: a provider that cannot be reached steps aside and the next one in the chain takes the work', async (t) => {
  const h = harness(t, async (type, cfg) => {
    if (cfg.provider === 'test') throw new AiError('Could not reach test: fetch failed', { kind: 'network', retryable: true });
    return {};
  }, { records: [{ id: 'a', kind: 'image' }, { id: 'b', kind: 'image' }], chain: ['spare'] });
  await h.runner.run({ indexOnly: true });
  await idle(h.runner);
  const j = jobs(h.db);
  assert.equal(j.a.state, 'done'); assert.equal(j.b.state, 'done');
  assert.equal(j.a.attempts, 1, 'finished at its first go: no retry was spent on the outage');
  assert.equal(j.a.error, null);
  assert.equal(h.calls.filter((c) => c.provider === 'test').length, 1, 'the unreachable provider was asked once, then rested');
  assert.ok(h.limits.restingUntil('test', 'first') > Date.now());
  assert.ok(h.limits.restingUntil('test', 'second') > Date.now(), 'the whole provider rests, not one model');
});

test('aicore-02: one cut-off item fails alone; the only model keeps working', async (t) => {
  const h = harness(t, async (type, cfg, rec) => {
    if (rec.id === 'a') throw new AiError('Anthropic ran out of room mid-answer', { kind: 'length', retryable: false });
    return {};
  }, { records: [{ id: 'a', kind: 'image' }, { id: 'b', kind: 'image' }], prefs: { aiProvider: 'spare', aiModel: '' } });
  await h.runner.run({ indexOnly: true });
  await idle(h.runner);
  const j = jobs(h.db);
  assert.equal(j.a.state, 'error'); assert.equal(h.calls.filter((c) => c.id === 'a').length, 1, 'asked once');
  assert.equal(j.b.state, 'done');
  assert.equal(h.limits.restingUntil('spare', 'spare-model'), 0, 'one cut-off answer does not bench the model');
});

test('aicore-03: with no model left that reads pictures, photos are skipped and documents are read for their words - nothing waits', async (t) => {
  const h = harness(t, async (type) => {
    if (type === 'image') throw new AiError('spare refused the request (400). This model does not support image input.', { kind: 'error', status: 400 });
    return {};
  }, { records: [{ id: 'img1', kind: 'image' }, { id: 'img2', kind: 'image' }], prefs: { aiProvider: 'spare', aiModel: '' } });
  await h.runner.run({ indexOnly: true });
  await idle(h.runner);
  let j = jobs(h.db);
  assert.equal(j.img1.state, 'error');
  assert.equal(j.img2.state, 'skipped');
  assert.match(j.img2.error, /no model in the chain can read images/);

  h.records.push({ id: 'doc1', kind: 'document' });
  const phases = new Set();
  await h.runner.run({ ids: ['doc1'] });
  while (h.runner.status().running) { phases.add(h.runner.status().phase); await new Promise((r) => setTimeout(r, 5)); }
  j = jobs(h.db);
  assert.equal(j.doc1.state, 'done');
  const doc = h.calls.find((c) => c.id === 'doc1');
  assert.deepEqual({ ...doc.opts }, { noScans: true }, 'read for its words only');
  assert.ok(!phases.has('waiting'), 'the queue never waits for a model that cannot come');
});

test('aifeat-06: one refused video does not mark the model blind', async (t) => {
  const h = harness(t, async (type) => {
    if (type === 'video') throw new AiError('spare refused the request (400). invalid image', { kind: 'error', status: 400 });
    return {};
  }, { records: [{ id: 'vid', kind: 'video' }, { id: 'img', kind: 'image' }], prefs: { aiProvider: 'spare', aiModel: '' } });
  await h.runner.run({ ids: ['vid'] });
  await idle(h.runner);
  await h.runner.run({ ids: ['img'] });
  await idle(h.runner);
  const j = jobs(h.db);
  assert.equal(j.vid.state, 'error');
  assert.equal(j.img.state, 'done', 'the next photo is still read');
  assert.equal(h.runner.capabilities().vision, true);
});

test('aicore-04: the chat model that refused a voice note summary rests, not the speech model', async (t) => {
  const h = harness(t, async (type, cfg) => {
    cfg.onUsage({ usage: { in: 0, out: 0 }, cost: 0.01, costCap: 0.01, seconds: 30 });     // the transcript was paid for
    const e = new AiError('test: too many requests this minute.', { kind: 'rate', status: 429, retryable: true });
    e.refusal = limitsLib.readRefusal(429, 'requests per minute (RPM)', {});
    e.model = 'first'; e.askedProvider = 'test';
    throw e;
  }, { records: [{ id: 'v1', kind: 'audio' }] });
  await h.runner.run({ indexOnly: true });
  await idle(h.runner);
  assert.equal(h.calls.length, 1, 'a paid job is not asked for again');
  assert.ok(h.limits.restingUntil('test', 'first') > Date.now(), 'the chat model that refused rests');
  assert.equal(h.limits.restingUntil('test', 'whisper'), 0, 'the speech model is not blamed');
});

test('aicore-04: a summary refused after a new transcript was kept rests the chat model, and the job ends well', async (t) => {
  const h = harness(t, async (type, cfg) => {
    const sumCfg = cfg.textCfg();
    const e = new AiError('test: too many requests this minute.', { kind: 'rate', status: 429, retryable: true });
    e.refusal = limitsLib.readRefusal(429, 'requests per minute (RPM)', {});
    e.model = sumCfg.model; e.askedProvider = sumCfg.provider;
    cfg.onSummaryError(e, sumCfg);
    return { partial: true };
  }, { records: [{ id: 'v1', kind: 'audio' }] });
  await h.runner.run({ indexOnly: true });
  await idle(h.runner);
  assert.equal(jobs(h.db).v1.state, 'done', 'the transcript is kept, the job is not failed');
  assert.ok(h.limits.restingUntil('test', 'first') > Date.now(), 'the chat model that refused the summary rests');
  assert.equal(h.limits.restingUntil('test', 'whisper'), 0, 'the speech model is not blamed');
});

test('WEB -> AICORE: forgetKey drops one provider key from memory and leaves the others', (t) => {
  const h = harness(t, async () => ({}), { chain: ['spare'] });
  h.runner.setKeys({ test: 'key-a', custom: 'key-b' });
  assert.equal(h.runner.hasKey('custom'), true);
  assert.equal(h.runner.forgetKey('custom'), true);
  assert.equal(h.runner.hasKey('custom'), false);
  assert.equal(h.runner.hasKey('test'), true, 'the other keys stay');
  assert.equal(h.runner.forgetKey('custom'), false, 'nothing left to forget');
});

// Use the real client up to its network boundary, with a synthetic recording.
function yiddishClient(requests) {
  const { transcribeYiddish } = require('../src/ai/yiddish-tools');
  return { transcribeYiddish: options => transcribeYiddish(options, {
    fetch: async (url, init) => {
      requests.push({ url, authorization: init.headers.Authorization });
      return Response.json({ data: { id: 'gen_1', status: 'completed', output: { text: 'אַ גוטן' } } }, { status: 201 });
    },
  }) };
}

test('asYiddish reopens only the chosen saved voice note, including an already indexed one', async (t) => {
  const requests = [], forced = [];
  const h = harness(t, async (type, cfg) => {
    forced.push(cfg.forceYiddish);
    return cfg.transcribeYiddish({ bytes: Buffer.from('OggS') });
  }, {
    records: [{ id: 'v1', kind: 'voice' }, { id: 'v2', kind: 'voice' }, { id: 'other', kind: 'image' }],
    currentLabel: mark => !!mark, prefs: { aiTranscribeAudio: false, aiPaused: true, performanceMode: 'fast' },
    deps: { './yiddish-tools': yiddishClient(requests) },
  });
  h.ledger.putLabel({ kind: 'audio', refId: 'v1', contentHash: 'fixture', label: { transcript: 'old' }, model: 'whisper', provider: 'test' });
  h.ledger.enqueue('transcribe_audio', 'v2');
  const request = { ids: ['v1'], asYiddish: true };
  assert.equal((await h.runner.run(request)).ok, false, 'a dedicated key is required');
  h.runner.setYiddishToolsKey(' fixture-yiddish-key ');
  h.runner.setKeys({ test: 'fixture-speech-key' });
  assert.equal(h.runner.hasYiddishToolsKey(), true);
  assert.equal(h.runner.config().apiKey, 'fixture-speech-key');
  assert.doesNotMatch(JSON.stringify([h.runner.status(), h.runner.config(), h.prefs]), /fixture-yiddish-key/);
  for (const ids of [null, [], ['missing'], ['other'], ['v1', 'v2']]) {
    assert.equal((await h.runner.run({ ids, asYiddish: true })).ok, false);
  }
  h.prefs.aiConsent = false;
  assert.equal((await h.runner.run(request)).ok, false);
  h.prefs.aiConsent = true;
  assert.equal((await h.runner.run(request)).ok, true);
  await idle(h.runner);
  assert.deepEqual(forced, [true]);
  assert.deepEqual(requests, [{ url: 'https://yiddish.tools/api/v1/transcriptions', authorization: 'Bearer fixture-yiddish-key' }]);
  assert.equal(jobs(h.db).v1.state, 'done');
  assert.equal(jobs(h.db).v2.state, 'queued');
  assert.equal(h.prefs.aiPaused, true, 'the one-off request leaves the background queue paused');
  assert.equal(h.prefs.aiTranscribeAudio, false);
});

test('automatic Yiddish routing rechecks consent, pause and the current key before sending', async (t) => {
  const requests = [], stopped = [], available = [];
  const h = harness(t, async (type, cfg) => {
    available.push(typeof cfg.transcribeYiddish);
    if (!cfg.transcribeYiddish) return {};
    for (const setting of ['aiConsent', 'aiEnabled', 'aiPaused', 'aiTranscribeAudio']) {
      h.prefs[setting] = !h.prefs[setting];
      try { await cfg.transcribeYiddish({ bytes: Buffer.from('OggS') }); }
      catch (err) { stopped.push([setting, err.kind]); }
      h.prefs[setting] = !h.prefs[setting];
    }
    h.runner.setYiddishToolsKey('');
    try { await cfg.transcribeYiddish({ bytes: Buffer.from('OggS') }); }
    catch (err) { stopped.push(['removed', err.kind]); }
    return {};
  }, {
    records: [{ id: 'v1', kind: 'voice' }, { id: 'v2', kind: 'voice' }],
    deps: { './yiddish-tools': yiddishClient(requests) },
  });
  h.runner.setYiddishToolsKey('fixture-yiddish-key');
  await h.runner.run({ indexOnly: true });
  await idle(h.runner);
  assert.deepEqual(stopped, ['aiConsent', 'aiEnabled', 'aiPaused', 'aiTranscribeAudio', 'removed'].map(key => [key, 'paused']));
  assert.deepEqual(available, ['function', 'undefined']);
  assert.equal(h.runner.hasYiddishToolsKey(), false);
  assert.deepEqual(requests, []);
});

test('when speech detection reaches the monthly cap, the Yiddish upload waits in the queue', async (t) => {
  const requests = [];
  const h = harness(t, async (type, cfg) => {
    cfg.onUsage({ cost: 0.01, costCap: 0.01 });
    return cfg.transcribeYiddish({ bytes: Buffer.from('OggS') });
  }, {
    records: [{ id: 'v1', kind: 'voice' }], prefs: { aiMonthlyBudget: 0.01 },
    deps: { './yiddish-tools': yiddishClient(requests) },
  });
  h.runner.setYiddishToolsKey('fixture-yiddish-key');
  await h.runner.run({ indexOnly: true });
  await idle(h.runner);
  assert.deepEqual(requests, []);
  assert.equal(h.runner.status().outcome, 'budget');
  assert.equal(jobs(h.db).v1.state, 'queued');
  assert.equal(jobs(h.db).v1.attempts, 0);
});

test('sec-05: Test connection with an old saved address for a keyed provider tests the address sorting uses, with its saved key', async (t) => {
  const seen = [];
  const h = harness(t, async () => ({}), {
    prefs: { aiProvider: 'gem', aiModel: 'g1', aiBaseUrl: 'https://old.example/v1' },
    deps: {
      './presets': { PRESETS: { gem: { keyRequired: true, defaultModel: 'g1', baseUrl: 'https://gem.example/v1' }, custom: {} }, costOf: () => 0, audioCapCostOf: () => 0 },
      './probe': { probe: async (cfg) => { seen.push(cfg); return { reachable: { ok: true }, json: { ok: true } }; } },
      './request-meter': { createRequestMeter: () => ({ onUsage() {}, finish() {} }) },
    },
  });
  h.runner.setKeys({ gem: 'saved-key' });
  await h.runner.probe({ provider: 'gem', model: 'g1', baseUrl: 'https://old.example/v1' });
  assert.equal(seen[0].baseUrl, 'https://gem.example/v1', 'the address the runner really uses');
  assert.equal(seen[0].apiKey, 'saved-key');
  await h.runner.probe({ provider: 'gem', model: 'g1', baseUrl: 'https://elsewhere.example/v1' });
  assert.equal(seen[1].apiKey, '', 'any other typed address still brings its own key');
});

test('aicore-08: one refused voice note fails alone; two different ones in a row switch transcription off', async (t) => {
  const bad = new Set(['A', 'C', 'D']);
  const h = harness(t, async (type, cfg, rec) => {
    if (bad.has(rec.id)) { const e = new AiError('api.test: refused the request (400). audio too short', { kind: 'error', status: 400 }); e.endpoint = 'audio'; throw e; }
    return {};
  }, { records: [{ id: 'A', kind: 'audio' }, { id: 'B', kind: 'audio' }] });
  await h.runner.run({ indexOnly: true });
  await idle(h.runner);
  let j = jobs(h.db);
  assert.equal(j.A.state, 'error'); assert.equal(j.B.state, 'done');
  assert.equal(h.runner.capabilities().audio, true, 'one bad file does not switch transcription off');

  h.records.push({ id: 'C', kind: 'audio' }, { id: 'D', kind: 'audio' });
  await h.runner.run({ ids: ['C', 'D'] });
  await idle(h.runner);
  assert.equal(h.runner.capabilities().audio, false, 'two different files refused in a row do');
});

test('aicore-05: a failed albums pass leaves projects and themes to run, and a resting model is passed over', async (t) => {
  const seen = [];
  const arrange = {
    arrange: async (cfg, kind) => { seen.push(kind + ':' + cfg.provider); if (kind === 'media') throw new Error('request too large'); return { groups: 1, coverage: 100 }; },
  };
  const h = harness(t, async () => ({}), { chain: ['spare'], prefs: { aiAnalyseChats: true, aiTopics: true }, deps: { './arrange': arrange, './topics': { entries: () => [], pendingWindows: () => 0 } } });
  h.limits.rest('test', null, 60000, 'out of quota');
  await h.runner.run({ arrangeOnly: true });
  await idle(h.runner);
  assert.deepEqual(seen, ['media:spare', 'chat:spare', 'topic:spare']);
  const st = h.runner.status();
  assert.match(st.error || '', /albums/);
  assert.doesNotMatch(st.error || '', /projects|themes/);
});

test('aicore-10: files on a disconnected cloud drive are parked, other work goes on, and they come back with the drive', async (t) => {
  const appConfig = { CLOUD_CONFIGURED: true, CLOUD_AVAILABLE: false };
  const h = harness(t, async (type, cfg, rec) => {
    if (rec.id === 'p') { const e = new Error('File is missing or its drive is disconnected.'); e.code = 'FILE_UNAVAILABLE'; throw e; }
    return {};
  }, { records: [{ id: 'p', kind: 'image' }, { id: 'q', kind: 'image' }], appConfig });
  await h.runner.run({ indexOnly: true });
  await idle(h.runner);
  let j = jobs(h.db);
  assert.equal(j.p.state, 'parked'); assert.equal(j.p.attempts, 0);
  assert.equal(h.calls.filter((c) => c.id === 'p').length, 1, 'tried once, not three times');
  assert.equal(j.q.state, 'done');
  appConfig.CLOUD_AVAILABLE = true;
  assert.equal(h.runner.unpark(), 1);
  j = jobs(h.db);
  assert.equal(j.p.state, 'queued');
});

test('aicore-13: the background pass does not look for versions again while nothing changed, and leaves no empty ledger row', async (t) => {
  let offset = 0;
  const RealDate = Date;
  class Clock extends RealDate { static now() { return RealDate.now() + offset; } }
  let detected = 0;
  const finals = { detectSets: async () => { detected++; return []; } };
  const h = harness(t, async () => ({}), { prefs: { aiMode: 'assist' }, deps: { './finals': finals }, clock: Clock });
  h.ledger.putLabel({ kind: 'image', refId: 'x1', contentHash: 'h1', label: { caption: 'a' }, model: 'first', provider: 'test' });
  await h.runner.kick();
  assert.equal(detected, 1);
  offset += 11 * 60 * 1000;
  await h.runner.kick();
  assert.equal(detected, 1, 'nothing changed, nothing to look for');
  assert.equal(h.db.prepare('SELECT COUNT(*) n FROM ai_runs').get().n, 0, 'no empty background rows');
  h.ledger.putLabel({ kind: 'image', refId: 'x2', contentHash: 'h2', label: { caption: 'b' }, model: 'first', provider: 'test' });
  offset += 11 * 60 * 1000;
  await h.runner.kick();
  assert.equal(detected, 2, 'a new photo label is looked at');
});

test('C5: a search reaches the embeddings provider only with AI on, the notice accepted, vectors stored and the provider free', async (t) => {
  let best = 'emb';
  const h = harness(t, async () => ({}), { prefs: { aiEnabled: false }, deps: { './embed': { bestModel: () => best } } });
  assert.equal(h.runner.embedConfig(), null, 'AI switched off');
  h.prefs.aiEnabled = true;
  const c = h.runner.embedConfig();
  assert.equal(c && c.provider, 'test');
  h.prefs.aiConsent = false;
  assert.equal(h.runner.embedConfig(), null, 'notice not accepted');
  h.prefs.aiConsent = true; h.prefs.aiEmbeddings = false;
  assert.equal(h.runner.embedConfig(), null, 'search by meaning switched off');
  h.prefs.aiEmbeddings = true; best = null;
  assert.equal(h.runner.embedConfig(), null, 'no vectors to compare with');
  best = 'emb';
  h.limits.rest('test', 'emb', 60000, 'out of quota');
  assert.equal(h.runner.embedConfig(), null, 'the provider is resting');
});

test('aicore-03: two refused photos only mark a model blind when it then fails the red-square test', async (t) => {
  for (const verdict of ['yes', 'no']) {
    let probed = 0;
    const probe = { probeVision: async () => { probed++; return { visionVerdict: verdict }; } };
    const h = harness(t, async (type, cfg, rec) => {
      if (rec.id !== 'ok') throw new AiError('spare refused the request (400). Could not process image', { kind: 'error', status: 400 });
      return {};
    }, { records: [{ id: 'p1', kind: 'image' }, { id: 'p2', kind: 'image' }, { id: 'ok', kind: 'image' }], prefs: { aiProvider: 'spare', aiModel: '' }, deps: { './probe': probe } });
    await h.runner.run({ indexOnly: true });
    await idle(h.runner);
    const j = jobs(h.db);
    assert.equal(probed, 1, 'checked once');
    assert.equal(j.p1.state, 'error'); assert.equal(j.p2.state, 'error');
    if (verdict === 'yes') { assert.equal(j.ok.state, 'done', 'two bad files do not stop the photos'); assert.equal(h.runner.capabilities().vision, true); }
    else { assert.equal(j.ok.state, 'skipped'); assert.equal(h.runner.capabilities().vision, false); }
  }
});

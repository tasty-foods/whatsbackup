// The AI feature slice: what is sent, what is kept when a call fails, and
// what the dashboard reads. Real SQLite in memory, fake providers, temp files.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const { AiError } = require('../src/ai/provider');

const load = (file, deps, dir = '../src/ai') => {
  const context = { module: { exports: {} }, require: (name) => { if (!(name in deps)) throw new Error('Unexpected dependency: ' + name); return deps[name]; }, console, setTimeout, clearTimeout, setImmediate, Buffer };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, dir, file), 'utf8'), context);
  return context.module.exports;
};

function world(t, { settings = {} } = {}) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const ledger = load('store.js', { crypto: require('node:crypto'), '../messages': { handle: () => db } });
  const prefs = { aiVideoFrames: 6, aiDocumentPages: 30, aiOcrPages: 0, aiSendDocumentText: false, ...settings };
  const records = [];
  const calls = { complete: [], transcribe: 0 };
  const provider = {
    complete: async (cfg, req) => { calls.complete.push(req); if (provider.onComplete) return provider.onComplete(cfg, req); return { json: {}, usage: { in: 1, out: 1 }, cost: 0 }; },
    transcribe: async (cfg, req) => { calls.transcribe++; if (provider.onTranscribe) return provider.onTranscribe(cfg, req); return { text: 'Hello, the delivery is on Thursday morning at nine.', seconds: 4, language: 'en', cost: 0.01 }; },
  };
  const files = { extract: async () => { throw new Error('no extract stub'); } };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aifeat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const chat = { count: 100 };
  const deps = {
    fs, path, '../config': {}, '../settings': { read: () => ({ ...prefs }) },
    '../store': { get: (id) => records.find((r) => r.id === id), listRecords: () => records, hiddenIds: () => new Set() },
    '../messages': { chatFingerprint: () => ({ count: chat.count }), digest: () => 'me: hello\nthem: the oven is fixed', listChats: () => [], chatsWithText: () => new Set() },
    './store': ledger, './provider': provider, '../content/files': files,
    './yiddish-detection': require('../src/ai/yiddish-detection'),
    '../content/label-data': require('../src/content/label-data'),
    '../backup': { pathsFor: (rec) => [path.join(root, rec.filename || 'x')] },
  };
  const label = load('label.js', deps);
  return { db, ledger, prefs, records, calls, provider, files, root, deps, label, chat };
}

test('imported photos get a review hint in the single existing call without mail headers', async t => {
  const w = world(t);
  w.files.extract = async () => ({ hash: 'imported', image: { mediaType: 'image/png', data: 'abcd' } });
  w.provider.onComplete = async () => ({ json: { caption: 'A printed advert', cleanupHint: 'promotion' }, cost: 0, usage: { in: 1, out: 1 } });
  const photo = { id:'import1', source:'gmail', kind:'image', chat:'private sender', caption:'private subject', ts:Date.now() };
  await w.label.labelImage({model:'fake', provider:'fake'}, photo);
  assert.equal(w.calls.complete.length, 1);
  assert.doesNotMatch(w.calls.complete[0].user, /private/);
  assert.ok(w.calls.complete[0].schema.required.includes('cleanupHint'));
  assert.equal(w.ledger.getLabel('image', photo.id).label.cleanupHint, 'promotion');
});

const textDoc = (w, id = 'doc1') => {
  w.records.push({ id, kind: 'document', filename: id + '.pdf', docName: 'Quote.pdf', chat: 'Supplier', ts: Date.UTC(2026, 9, 1), dir: 'in' });
  w.files.extract = async () => ({ hash: 'h-' + id, chunks: [{ page: 1, text: 'Quotation Q-118 for 500 cake boxes, total EUR 210.00, valid until November.' }], scans: [], truncated: false, totalPages: 1 });
  return w.records[w.records.length - 1];
};

test('aifeat-01: with the switch off a text document makes no AI call and its words stay out of the vector text', async (t) => {
  const w = world(t);
  const rec = textDoc(w);
  await w.label.labelDocument({ model: 'm', provider: 'p' }, rec);
  assert.equal(w.calls.complete.length, 0);
  const row = w.ledger.getLabel('document', rec.id);
  assert.equal(row.label.facts, 'off');
  assert.equal(w.label.currentLabel(row, w.prefs), true);
  const embed = load('embed.js', { '../store': w.deps['../store'], '../messages': w.deps['../messages'], './store': w.ledger, './provider': {}, '../settings': w.deps['../settings'] });
  const text = embed.textFor('document', rec.id);
  assert.match(text, /Quote\.pdf/);
  assert.doesNotMatch(text, /cake boxes/);
  // Switched on: the same document now has one text call to go, and no more.
  w.prefs.aiSendDocumentText = true;
  assert.equal(w.label.currentLabel(w.ledger.getLabel('document', rec.id), w.prefs), false);
  w.provider.onComplete = () => ({ json: { title: 'Quote Q-118', summary: 'A quote', doc_type: 'quote', parties: [], dates: [], amounts: ['EUR 210.00'], reference_numbers: ['Q-118'], tags: [], version_hint: '', language: 'en' }, usage: { in: 10, out: 5 }, cost: 0.001 });
  await w.label.labelDocument({ model: 'm', provider: 'p' }, rec);
  assert.equal(w.calls.complete.length, 1);
  assert.match(w.calls.complete[0].user, /cake boxes/);
  const after = w.ledger.getLabel('document', rec.id);
  assert.equal(after.label.facts, 'done');
  assert.equal(w.label.currentLabel(after, w.prefs), true);
  assert.match(embed.textFor('document', rec.id), /cake boxes/);
  assert.equal((await w.label.labelDocument({ model: 'm', provider: 'p' }, rec)).cached, true);
  assert.equal(w.calls.complete.length, 1);
});

test('aicore-04 / aifeat-04: a transcript survives a refused summary and is not paid for again', async (t) => {
  const w = world(t);
  fs.writeFileSync(path.join(w.root, 'v1.ogg'), Buffer.alloc(4000, 7));
  const rec = { id: 'v1', kind: 'voice', filename: 'v1.ogg', chat: 'Supplier', ts: Date.UTC(2026, 9, 1), dir: 'in', mimetype: 'audio/ogg' };
  w.records.push(rec);
  w.provider.onComplete = () => { throw new AiError('too many requests', { kind: 'rate', status: 429 }); };
  const cfg = { provider: 'p', model: 'chat', audioModel: 'whisper' };
  const first = await w.label.labelAudio(cfg, rec);
  assert.equal(first.partial, true);
  assert.equal(w.calls.transcribe, 1);
  const held = w.ledger.getLabel('audio', rec.id);
  assert.match(held.label.transcript, /delivery is on Thursday/);
  assert.equal(w.label.currentLabel(held, w.prefs), false);   // still to do: the summary
  // Next run: the model answers; nothing is transcribed again.
  w.provider.onComplete = () => ({ json: { summary: 'Delivery on Thursday.', topics: ['delivery'], action_items: [], category: 'update', language: 'en' }, usage: { in: 5, out: 5 }, cost: 0 });
  await w.label.labelAudio(cfg, rec);
  assert.equal(w.calls.transcribe, 1);
  assert.equal(w.calls.complete.length, 2);
  const done = w.ledger.getLabel('audio', rec.id);
  assert.equal(done.label.summary, 'Delivery on Thursday.');
  assert.equal(w.label.currentLabel(done, w.prefs), true);
  // The summary goes to the chat model the runner picks, when it offers one.
  fs.writeFileSync(path.join(w.root, 'v2.ogg'), Buffer.alloc(4000, 9));
  const rec2 = { ...rec, id: 'v2', filename: 'v2.ogg' };
  w.records.push(rec2);
  let used = null;
  w.provider.onComplete = (c) => { used = c.model; return { json: { summary: 'ok', topics: [], action_items: [], category: 'update' }, usage: { in: 1, out: 1 }, cost: 0 }; };
  await w.label.labelAudio({ ...cfg, textCfg: () => ({ provider: 'q', model: 'other-chat' }) }, rec2);
  assert.equal(used, 'other-chat');
});

// Exercise the real language detector, audio cache and SQLite checkpoints.
// The two speech providers receive only synthetic bytes.
function voiceNote(t, language = 'yi', text = 'First pass transcript.') {
  const w = world(t);
  const rec = { id: 'voice1', kind: 'voice', filename: 'private-name.ogg', chat: 'Supplier', ts: Date.UTC(2026, 9, 1), dir: 'in', mimetype: 'audio/ogg; codecs=opus' };
  const bytes = Buffer.alloc(4000, 7);
  fs.writeFileSync(path.join(w.root, rec.filename), bytes);
  w.records.push(rec);
  const read = () => w.ledger.getLabel('audio', rec.id);
  const specialist = { text: 'איך וועל דיר שיקן די פרייז מארגן.', seconds: 5, credits: 3 };
  w.provider.onTranscribe = (_, req) => {
    w.calls.primary = req;
    return { language, text, seconds: 4, cost: 0.01 };
  };
  w.calls.yiddish = [];
  const cfg = {
    provider: 'p', model: 'chat', audioModel: 'whisper',
    transcribeYiddish: async req => {
      w.calls.yiddish.push(req);
      return w.provider.onYiddish ? w.provider.onYiddish(req) : specialist;
    },
  };
  return { ...w, rec, bytes, cfg, read, specialist, text };
}

test('Yiddish voice notes and their concurrent forwards use each speech provider once', async t => {
  const w = voiceNote(t, 'Yiddish');
  const forward = { ...w.rec, id: 'forward', filename: 'copy.ogg' };
  fs.writeFileSync(path.join(w.root, forward.filename), w.bytes);
  w.records.push(forward);
  await Promise.all(w.records.map(rec => w.label.labelAudio(w.cfg, rec)));
  assert.equal(w.calls.transcribe, 1);
  assert.equal(w.calls.primary.prompt, '');
  assert.equal(w.calls.yiddish.length, 1);
  const req = w.calls.yiddish[0];
  assert.deepEqual(req.bytes, w.bytes);
  assert.equal(req.filename, 'voice.ogg');
  assert.equal(req.mimetype, 'audio/ogg');
  assert.equal(req.chat, undefined);
  assert.equal(w.calls.complete.length, 1);
  assert.ok(w.calls.complete[0].user.includes(w.specialist.text));
  for (const rec of w.records) {
    const { label } = w.ledger.getLabel('audio', rec.id);
    assert.equal(label.transcript, w.specialist.text);
    assert.equal(label.language, 'yi');
    assert.equal(label.transcriptionProvider, 'yiddish-tools');
    assert.equal(label.yiddishCredits, w.specialist.credits);
    assert.equal(label.seconds, w.specialist.seconds);
  }
});

test('a Hebrew language guess is corrected when the transcript has clear Yiddish wording', async t => {
  const w = voiceNote(t, 'he', 'וואס ווילסטו איך זאל טון היינט?');
  await w.label.labelAudio(w.cfg, w.rec);
  assert.equal(w.calls.yiddish.length, 1);
  assert.equal(w.read().label.transcript, w.specialist.text);
});

test('ordinary audio, demo mode, disabled integration and non-Yiddish notes stay with the primary provider', async t => {
  for (const [name, language, text, change] of [
    ['ordinary audio', 'yi', undefined, w => { w.rec.kind = 'audio'; w.cfg.forceYiddish = true; }],
    ['demo', 'yi', undefined, w => { w.cfg.provider = 'demo'; w.cfg.forceYiddish = true; }],
    ['disabled', 'yi', undefined, w => { delete w.cfg.transcribeYiddish; }],
    ['English', 'en', 'Please call tomorrow.'],
    ['Hebrew', 'he', 'איך אני יכול לשלם על זה?'],
  ]) {
    const w = voiceNote(t, language, text);
    if (change) change(w);
    await w.label.labelAudio(w.cfg, w.rec);
    assert.equal(w.calls.yiddish.length, 0, name);
    assert.equal(w.read().label.transcript, w.text, name);
  }
});

test('a pause before upload preserves the first pass and retries only the Yiddish step', async t => {
  const w = voiceNote(t);
  w.provider.onYiddish = () => { throw new AiError('paused', { kind: 'paused' }); };
  assert.equal((await w.label.labelAudio(w.cfg, w.rec)).partial, true);
  assert.equal(w.read().label.transcript, w.text);
  assert.equal(w.label.currentLabel(w.read(), w.prefs), false);
  assert.equal(w.calls.complete.length, 0);
  w.provider.onYiddish = null;
  await load('label.js', w.deps).labelAudio(w.cfg, w.rec);
  assert.equal(w.calls.transcribe, 1);
  assert.equal(w.calls.yiddish.length, 2);
  assert.equal(w.read().label.transcript, w.specialist.text);
  assert.equal(w.label.currentLabel(w.read(), w.prefs), true);
});

test('a saved Yiddish job resumes after restart, with explicit retry required after a service failure', async t => {
  for (const kind of ['paused', 'network']) {
    const w = voiceNote(t);
    w.provider.onYiddish = async req => {
      await req.onJob('job-42');
      throw new AiError('private service details', { kind });
    };
    await w.label.labelAudio(w.cfg, w.rec);
    assert.equal(w.read().label.transcript, w.text);
    assert.equal(w.read().label.yiddishJobId, 'job-42');
    assert.doesNotMatch(JSON.stringify(w.read()), /private service details/);
    w.provider.onYiddish = null;
    const restarted = load('label.js', w.deps);
    if (kind === 'network') {
      assert.equal(w.read().label.yiddishFallback, true);
      assert.equal((await restarted.labelAudio(w.cfg, w.rec)).cached, true);
      w.cfg.forceYiddish = true;
    }
    await restarted.labelAudio(w.cfg, w.rec);
    assert.equal(w.calls.transcribe, 1);
    assert.deepEqual(w.calls.yiddish.map(req => req.jobId), [undefined, 'job-42']);
    assert.equal(w.read().label.transcript, w.specialist.text);
    assert.equal(w.read().label.yiddishJobId, undefined);
    assert.equal(w.read().label.yiddishFallback, undefined);
  }
});

test('manual Yiddish correction reuses an old completed label and replaces its summary only once', async t => {
  const w = voiceNote(t, 'en');
  await w.label.labelAudio(w.cfg, w.rec);
  assert.equal(w.label.currentLabel(w.read(), w.prefs), true);
  assert.equal(w.calls.yiddish.length, 0);
  w.cfg.forceYiddish = true;
  await w.label.labelAudio(w.cfg, w.rec);
  assert.equal((await w.label.labelAudio(w.cfg, w.rec)).cached, true);
  assert.equal(w.calls.transcribe, 1);
  assert.equal(w.calls.yiddish.length, 1);
  assert.equal(w.calls.complete.length, 2);
  assert.ok(w.calls.complete[1].user.includes(w.specialist.text));
  assert.equal(w.read().label.transcript, w.specialist.text);
});

test('a failed manual correction preserves the existing summary without a second charge', async t => {
  const w = voiceNote(t, 'en');
  w.provider.onComplete = () => ({ json: { summary: 'Confirm delivery.', topics: ['orders'] }, usage: { in: 4, out: 2 }, cost: 0.01 });
  await w.label.labelAudio(w.cfg, w.rec);
  w.cfg.forceYiddish = true;
  w.provider.onYiddish = async req => {
    await req.onJob('empty-voice');
    return { text: '', credits: 0 };
  };
  await w.label.labelAudio(w.cfg, w.rec);
  const { label } = w.read();
  assert.equal(w.calls.transcribe, 1);
  assert.equal(w.calls.complete.length, 1);
  assert.equal(label.summary, 'Confirm delivery.');
  assert.equal(label.transcript, w.text);
  assert.equal(label.yiddishJobId, undefined);
  assert.equal(label.yiddishFallback, true);
});

test('a summary retry never replays an uncertain Yiddish Tools upload or a timed-out poll', async t => {
  for (const hasId of [true, false]) {
    const w = voiceNote(t);
    w.provider.onYiddish = async req => {
      if (hasId) await req.onJob('timed-out');
      throw new AiError('lost the response', { kind: 'timeout' });
    };
    w.provider.onComplete = () => { throw new AiError('busy', { kind: 'rate' }); };
    assert.equal((await w.label.labelAudio(w.cfg, w.rec)).partial, true);
    w.provider.onComplete = null;
    await load('label.js', w.deps).labelAudio(w.cfg, w.rec);
    assert.equal(w.calls.yiddish.length, 1);
    assert.equal(w.calls.transcribe, 1);
    assert.equal(w.read().label.transcript, w.text);
    assert.equal(w.read().label.yiddishFallback, true);
    assert.equal(w.read().label.yiddishJobId, hasId ? 'timed-out' : undefined);
  }
});

test('a Yiddish transcript survives summary retries and keeps its language when the summary is English', async t => {
  const w = voiceNote(t);
  w.provider.onComplete = () => { throw new AiError('busy', { kind: 'rate', status: 429 }); };
  assert.equal((await w.label.labelAudio(w.cfg, w.rec)).partial, true);
  assert.equal(w.read().label.transcript, w.specialist.text);
  assert.equal(w.label.currentLabel(w.read(), w.prefs), false);
  w.provider.onComplete = () => ({ json: { language: 'en', summary: 'Price tomorrow.' }, usage: { in: 4, out: 2 }, cost: 0 });
  await load('label.js', w.deps).labelAudio(w.cfg, w.rec);
  assert.equal(w.calls.transcribe, 1);
  assert.equal(w.calls.yiddish.length, 1);
  assert.equal(w.read().label.summary, 'Price tomorrow.');
  assert.equal(w.read().label.language, 'yi');
  assert.equal(w.read().label.transcript, w.specialist.text);
  assert.equal(w.label.currentLabel(w.read(), w.prefs), true);
});

test('a terminal Yiddish job failure keeps the primary transcript and never retries automatically', async t => {
  const w = voiceNote(t);
  w.provider.onYiddish = async req => {
    await req.onJob('failed-job');
    throw Object.assign(new Error('private service details'), { terminal: true });
  };
  await w.label.labelAudio(w.cfg, w.rec);
  assert.equal(w.read().label.yiddishJobId, undefined);
  assert.equal(w.read().label.yiddishFallback, true);
  assert.equal(w.read().label.transcript, w.text);
  assert.doesNotMatch(JSON.stringify(w.read()), /private service details/);
  assert.ok(w.calls.complete[0].user.includes(w.text));
  assert.equal((await w.label.labelAudio(w.cfg, w.rec)).cached, true);
  assert.equal(w.calls.yiddish.length, 1);
});

test('aifeat-13: a changed page limit leaves a short document current, a chat is not re-summarised within a week', async (t) => {
  const w = world(t);
  const mark = (extra) => ({ kind: 'document', label: { index_version: 2, index_profile: 'text:2:pages:30:ocr:0:facts:1', ...extra } });
  // LABEL_VERSION is read from a real label so the test follows it.
  const rec = textDoc(w);
  await w.label.labelDocument({ model: 'm', provider: 'p' }, rec);
  const v = w.ledger.getLabel('document', rec.id).label.index_version;
  const prefs = { ...w.prefs, aiDocumentPages: 40 };
  assert.equal(w.label.currentLabel({ kind: 'document', label: { ...mark({ totalPages: 1, unreadPages: 0, ocrPages: 0 }).label, index_version: v } }, prefs), true);
  assert.equal(w.label.currentLabel({ kind: 'document', label: { ...mark({ totalPages: 60, truncated: true, unreadPages: 0, ocrPages: 0 }).label, index_version: v } }, prefs), false);
  // The exact profile is still current.
  assert.equal(w.label.currentLabel({ kind: 'document', label: { ...mark({}).label, index_version: v } }, w.prefs), true);

  w.provider.onComplete = () => ({ json: { summary: 'Oven repairs', topics: ['oven'], category: 'work', is_project: false }, usage: { in: 1, out: 1 }, cost: 0 });
  await w.label.labelChat({ model: 'm', provider: 'p' }, { chatId: 'c1', chatName: 'Supplier' });
  assert.equal(w.calls.complete.length, 1);
  w.chat.count = 150;
  assert.equal((await w.label.labelChat({ model: 'm', provider: 'p' }, { chatId: 'c1', chatName: 'Supplier' })).cached, true);
  assert.equal(w.calls.complete.length, 1);
});

test('aifeat-14: rounded timestamps are matched, invented ones dropped, and a paid video reply is kept', async (t) => {
  const { frameLabels } = require('../src/content/label-data');
  assert.deepEqual(frameLabels([{ seconds: 2, description: 'a' }, { seconds: '4.6', description: 'b' }], [2.3, 4.6]),
    [{ seconds: 2.3, description: 'a' }, { seconds: 4.6, description: 'b' }]);
  assert.throws(() => frameLabels([{ seconds: 99, description: 'invented' }], [0]), /no descriptions/);
  const w = world(t);
  const rec = { id: 'vid', kind: 'video', filename: 'vid.mp4', chat: 'Shop', ts: Date.UTC(2026, 9, 1), dir: 'in' };
  w.records.push(rec);
  w.files.extract = async () => ({ hash: 'hv', duration: 8, frames: [{ seconds: 0.2, mediaType: 'image/jpeg', data: 'AA' }, { seconds: 7.6, mediaType: 'image/jpeg', data: 'AA' }] });
  w.provider.onComplete = () => ({ json: { caption: 'A shop floor', details: [], subjects: [], tags: [], text_in_image: '', scene: '', kind: 'photo', quality: 3, people: 0, version_hint: '', language: 'en', frames: [{ seconds: 50, description: 'x' }] }, usage: { in: 1, out: 1 }, cost: 0.01 });
  await w.label.labelVideo({ model: 'm', provider: 'p' }, rec);
  const row = w.ledger.getLabel('video', 'vid');
  assert.equal(row.label.caption, 'A shop floor');
  assert.equal(row.label.framesMissing, true);
  // The demo provider answers the video schema with frames.
  const demo = load('demo.js', { crypto: require('node:crypto') });
  const r = await demo.complete({}, { schemaName: 'video_label', schema: { properties: { caption: {}, frames: {} } }, user: 'Frames in order at seconds: 0.2, 7.6, from a video' });
  assert.deepEqual([...r.json.frames.map((f) => f.seconds)], [0.2, 7.6]);
});

test('C4 / perf-02: the dashboard list leaves document text out, skips a broken row and counts group changes', (t) => {
  const w = world(t);
  w.ledger.putLabel({ kind: 'document', refId: 'd', contentHash: 'h', label: { title: 'Quote', chunks: [{ text: 'secret words' }], text_excerpt: 'secret words' } });
  w.ledger.putLabel({ kind: 'image', refId: 'i', contentHash: 'h', label: { caption: 'oven' } });
  w.db.prepare(`INSERT INTO ai_labels (kind, ref_id, content_hash, label_json, created_at) VALUES ('document', 'broken', 'h', '{not json', 1)`).run();
  const rows = w.ledger.labelsWithGroups(['image', 'document'], 'media');
  assert.equal(rows.length, 2);
  const doc = rows.find((r) => r.refId === 'd');
  assert.equal(doc.label.title, 'Quote');
  assert.equal(doc.label.chunks, undefined);
  assert.equal(doc.label.text_excerpt, undefined);
  const r0 = w.ledger.groupsRevision();
  const g = w.ledger.createGroup({ kind: 'media', name: 'Kitchen' });
  w.ledger.setMember('image', 'i', g);
  assert.ok(w.ledger.groupsRevision() > r0);
  const r1 = w.ledger.groupsRevision();
  assert.equal(w.ledger.deleteGroup(g).name, 'Kitchen');
  assert.ok(w.ledger.groupsRevision() > r1);
  assert.equal(w.ledger.deleteGroup(g), null);
  assert.equal(w.ledger.groupOf('image', 'i'), null);
});

test('C15 / aifeat-12: deleting every label keeps this month\'s spending', (t) => {
  const w = world(t);
  const id = w.ledger.startRun('manual', 'm', 'p');
  w.ledger.updateRun(id, { cost_usd: 4.8, cost_cap_usd: 4.8 });
  w.ledger.putLabel({ kind: 'image', refId: 'i', contentHash: 'h', label: { caption: 'x' } });
  w.ledger.wipe();
  assert.equal(w.ledger.labelCount('image'), 0);
  assert.equal(w.ledger.spendCapSince(0), 4.8);
});

test('dash2-14: placing a file again removes a stray row filed under another kind', (t) => {
  const w = world(t);
  const g1 = w.ledger.createGroup({ kind: 'media', name: 'A' });
  const g2 = w.ledger.createGroup({ kind: 'media', name: 'B' });
  w.ledger.setMember('image', 'voice1', g1, 'user');
  w.ledger.setMember('audio', 'voice1', g2, 'user');
  const rows = w.db.prepare(`SELECT kind, group_id FROM ai_group_members WHERE ref_id = 'voice1'`).all();
  assert.deepEqual(rows.map((r) => [r.kind, r.group_id]), [['audio', g2]]);
});

test('aicore-03: with no model that reads pictures a scanned document is read for its words only', async (t) => {
  const w = world(t, { settings: { aiOcrPages: 4, aiSendDocumentText: true } });
  w.records.push({ id: 'scan', kind: 'document', filename: 'scan.pdf', docName: 'Scan.pdf', chat: 'Supplier', ts: Date.UTC(2026, 9, 1), dir: 'in' });
  let asked = null;
  w.files.extract = async (rec, opts) => { asked = opts; return { hash: 'hs', chunks: [{ page: 1, text: 'Delivery note 4471 for twenty pallets of cake boxes' }], scans: [], truncated: false, totalPages: 1 }; };
  w.provider.onComplete = () => ({ json: { title: 'Delivery note', summary: 's', doc_type: 'other' }, usage: { in: 1, out: 1 }, cost: 0 });
  await w.label.labelDocument({ model: 'm', provider: 'p' }, w.records[0], { noScans: true });
  assert.equal(asked.ocrPages, 0);
  assert.equal(w.calls.complete.length, 1);
  assert.equal(w.calls.complete[0].images, undefined);
  // Stored under a hash without scanned pages, so a later run that can read pictures reads it again.
  assert.match(w.ledger.getLabel('document', 'scan').content_hash, /:30:0:facts$/);
});

test('aifeat-04: reading a scanned document locally keeps the pages a model already transcribed', async (t) => {
  const w = world(t, { settings: { aiOcrPages: 4 } });
  w.records.push({ id: 'scan', kind: 'document', filename: 'scan.pdf', docName: 'Scan.pdf', chat: 'Supplier', ts: Date.UTC(2026, 9, 1), dir: 'in' });
  w.files.extract = async (rec, opts) => ({ hash: 'hs', chunks: [{ page: 1, text: '' }, { page: 2, text: '' }],
    scans: (opts && opts.ocrPages === 0) ? [] : [{ page: 1, mediaType: 'image/jpeg', data: 'x' }, { page: 2, mediaType: 'image/jpeg', data: 'y' }], truncated: false, totalPages: 2 });
  w.provider.onComplete = (cfg, req) => ({ json: { text: req.images[0].data === 'x' ? 'Invoice 5521 page one' : 'Total due EUR 90 page two' }, usage: { in: 1, out: 1 }, cost: 0.002 });
  await w.label.labelDocument({ model: 'm', provider: 'p' }, w.records[0]);
  assert.equal(w.calls.complete.length, 2);
  // The local scan ("Read documents locally") sends nothing and loses nothing.
  await w.label.labelDocument(null, w.records[0], { localOnly: true });
  const local = w.ledger.getLabel('document', 'scan').label;
  assert.equal(JSON.stringify(local.chunks.map((c) => c.text)), JSON.stringify(['Invoice 5521 page one', 'Total due EUR 90 page two']));
  // And the next AI run pays for no page again.
  await w.label.labelDocument({ model: 'm', provider: 'p' }, w.records[0]);
  assert.equal(w.calls.complete.length, 2);
});

test('aicore-09 / http-08: a search sends nothing when no vector is stored, and books the call when it does', async (t) => {
  const w = world(t);
  let sent = 0, booked = null;
  const embed = load('embed.js', { '../store': w.deps['../store'], '../messages': w.deps['../messages'], './store': w.ledger, '../settings': w.deps['../settings'],
    './provider': { embed: async (cfg, texts, opts) => { sent++; booked = { onUsage: cfg.onUsage, timeoutMs: opts.timeoutMs }; return { vectors: [new Float32Array([1, 0])] }; } } });
  const cfg = { embedModel: 'e1' };
  assert.equal((await embed.search(cfg, 'oven', { timeoutMs: 4000 })).length, 0);
  assert.equal(sent, 0);
  w.ledger.putEmbedding({ kind: 'image', refId: 'a', model: 'e1', contentHash: 'h', vec: [1, 0] });
  const meter = () => {};
  const hits = await embed.search(cfg, 'oven', { timeoutMs: 4000, onUsage: meter });
  assert.equal(sent, 1);
  assert.equal(booked.onUsage, meter);
  assert.equal(booked.timeoutMs, 4000);
  assert.equal(hits.length, 1);
});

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
    transcribe: async () => { calls.transcribe++; return { text: 'Hello, the delivery is on Thursday morning at nine.', seconds: 4, language: 'en', cost: 0.01 }; },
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
    '../content/label-data': require('../src/content/label-data'),
    '../backup': { pathsFor: (rec) => [path.join(root, rec.filename || 'x')] },
  };
  const label = load('label.js', deps);
  return { db, ledger, prefs, records, calls, provider, files, root, deps, label, chat };
}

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

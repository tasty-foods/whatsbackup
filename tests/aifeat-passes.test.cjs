// The AI passes over the whole library: arranging in parts, Ask's sources,
// the versions pass reading in bulk, and video frames that come back empty.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');

const load = (file, deps, dir = '../src/ai') => {
  const context = { module: { exports: {} }, require: (name) => { if (!(name in deps)) throw new Error('Unexpected dependency: ' + name); return deps[name]; }, console, setTimeout, clearTimeout, setImmediate, Buffer };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, dir, file), 'utf8'), context);
  return context.module.exports;
};
function ledgerOf(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  return { db, ai: load('store.js', { crypto: require('node:crypto'), '../messages': { handle: () => db } }) };
}
const demo = load('demo.js', { crypto: require('node:crypto') });
const TOPICS = ['oven repair fixed', 'pallet delivery boxes', 'invoice total eur', 'spring sale poster design', 'family garden lunch'];
const entriesOf = (n) => Array.from({ length: n }, (_, i) => ({ kind: 'image', refId: 'r' + i, label: { caption: `${TOPICS[i % TOPICS.length]} number ${i}`, tags: ['x'] }, chat: 'Shop', when: '2026-10' }));

test('aifeat-02 / aicore-05: a large library is arranged in parts, each request bounded, every item placed once', async (t) => {
  const { ai } = ledgerOf(t);
  const sizes = [];
  const arrange = load('arrange.js', { './store': ai, './provider': { complete: async (cfg, req) => { sizes.push((req.system.length + req.user.length) / 4); return demo.complete(cfg, req); } } });
  const entries = entriesOf(2500);
  const r = await arrange.arrange({ model: 'm' }, 'media', entries);
  assert.ok(sizes.length >= 5, 'several requests: ' + sizes.length);
  for (const s of sizes) assert.ok(s < arrange.BATCH_PROMPT_TOKENS, 'request of ' + s + ' tokens');
  assert.equal(r.placed, 2500);
  const rows = ai.db().prepare('SELECT ref_id, COUNT(*) c FROM ai_group_members GROUP BY ref_id').all();
  assert.equal(rows.length, 2500);
  assert.ok(rows.every((x) => x.c === 1));
  const names = ai.listGroups('media').map((g) => g.name).sort();
  assert.equal(new Set(names).size, names.length, 'no album twice');
});

test('aifeat-02: a part that fails leaves the albums exactly as they were', async (t) => {
  const { ai } = ledgerOf(t);
  const g = ai.createGroup({ kind: 'media', name: 'Kitchen' });
  for (let i = 0; i < 10; i++) ai.setMember('image', 'r' + i, g, 'ai');
  const snapshot = () => JSON.stringify([ai.db().prepare('SELECT * FROM ai_groups ORDER BY id').all(), ai.db().prepare('SELECT * FROM ai_group_members ORDER BY ref_id').all()]);
  const before = snapshot();
  let n = 0;
  const arrange = load('arrange.js', { './store': ai, './provider': { complete: async (cfg, req) => { if (++n === 3) throw new Error('refused'); return demo.complete(cfg, req); } } });
  await assert.rejects(arrange.arrange({ model: 'm' }, 'media', entriesOf(1500)), /refused/);
  assert.equal(snapshot(), before);
});

test('C7: arranging leaves a document\'s own words out unless the owner allowed them', async (t) => {
  const { ai } = ledgerOf(t);
  const sent = [];
  const deps = (sendText) => ({ './store': ai, '../settings': { read: () => ({ aiSendDocumentText: sendText }) },
    './provider': { complete: async (cfg, req) => { sent.push(req.user); return demo.complete(cfg, req); } } });
  const entries = [...entriesOf(5), { kind: 'document', refId: 'd1', label: { title: 'Quote.pdf', caption: 'secret contract wording', text_excerpt: 'secret contract wording' }, chat: 'Shop', when: '2026-10' }];
  await load('arrange.js', deps(false)).arrange({ model: 'm' }, 'media', entries);
  assert.match(sent[0], /Quote\.pdf/);
  assert.doesNotMatch(sent[0], /secret contract/);
  await load('arrange.js', deps(true)).arrange({ model: 'm' }, 'media', entries);
  assert.match(sent[1], /secret contract/);
});

test('dash2-14: a re-arrange keeps a voice note in the album the user chose under the wrong kind', async (t) => {
  const { ai } = ledgerOf(t);
  const mine = ai.createGroup({ kind: 'media', name: 'My recordings' });
  ai.db().prepare(`INSERT INTO ai_group_members (group_id, kind, ref_id, source) VALUES (?, 'image', 'v1', 'user')`).run(mine);
  const arrange = load('arrange.js', { './store': ai, './provider': { complete: async (cfg, req) => demo.complete(cfg, req) } });
  const entries = [...entriesOf(6), { kind: 'audio', refId: 'v1', label: { caption: 'oven repair fixed voice note' }, chat: 'Shop', when: '2026-10' }];
  await arrange.arrange({ model: 'm' }, 'media', entries);
  assert.deepEqual(ai.db().prepare(`SELECT group_id, kind, source FROM ai_group_members WHERE ref_id = 'v1'`).all().map((r) => ({ ...r })),
    [{ group_id: mine, kind: 'audio', source: 'user' }]);
  // The background placement leaves it alone too.
  const before = ai.db().prepare(`SELECT COUNT(*) c FROM ai_group_members`).get().c;
  const r = await arrange.placeNew({ model: 'm' }, 'media', [entries[entries.length - 1]]);
  assert.equal(r.note, 'nothing new to place');
  assert.equal(ai.db().prepare(`SELECT COUNT(*) c FROM ai_group_members`).get().c, before);
});

test('aifeat-03: Ask mixes kinds before the cut, keeps the chat filter soft and shows no sources it did not cite', async (t) => {
  const { ai } = ledgerOf(t);
  let opts = null;
  const messagesFound = Array.from({ length: 60 }, (_, i) => ({ id: 'm' + i, chatId: 'c', chatName: 'Supplier', ts: 1000 + i, snippet: 'message number ' + i }));
  ai.putLabel({ kind: 'document', refId: 'doc', contentHash: 'h', label: { title: 'Quote', summary: 'Quote for boxes', amounts: ['EUR 210'], text_excerpt: 'private words of the file' } });
  const search = { searchAll: async (q, o) => { opts = o; return { messages: messagesFound, topics: [], media: [{ id: 'doc', kind: 'document', chat: 'Supplier', ts: 5 }], chats: [], counts: {} }; } };
  const sent = [];
  const ask = load('ask.js', {
    '../messages': { getNewer: () => [] }, '../store': { get: () => null }, './store': ai, '../search': search,
    './provider': { complete: async (cfg, req) => { sent.push(req.user); return { json: { answer: 'Nothing settles it.', sources: [] }, usage: { in: 1, out: 1 }, cost: 0 }; } },
    './request-meter': { createRequestMeter: () => ({ onUsage: () => {}, finish: () => {} }) },
    '../settings': { read: () => ({ aiSendDocumentText: false }) },
  });
  const g = await ask.gather('what did we agree with the supplier about the price?', null);
  assert.equal(opts.softChat, true);
  assert.equal(g.items.length, 40);
  assert.ok(g.items.slice(0, 3).some((it) => it.kind === 'document'), 'the document is not pushed out by messages');
  const out = await ask.ask({ model: 'm', provider: 'p' }, 'what did we agree with the supplier about the price?');
  assert.equal(out.sources.length, 0);
  assert.doesNotMatch(sent[0], /private words/);
});

test('aifeat-05: the versions pass reads labels and fingerprints in bulk, not one query per picture', async (t) => {
  const { ai } = ledgerOf(t);
  const H = 3600000;
  const records = [
    { id: 'a', kind: 'image', ts: 0, caption: 'Spring sale advert, version 1', chat: 'Designer', filename: 'a.jpg', size: 2000 },
    { id: 'b', kind: 'image', ts: H, caption: 'Spring sale advert, version 2', chat: 'Designer', filename: 'b.jpg', size: 2000 },
    { id: 'c', kind: 'image', ts: 2 * H, caption: 'Lunch', chat: 'Designer', filename: 'c.jpg', size: 2000 },
  ];
  for (const r of records) ai.putLabel({ kind: 'image', refId: r.id, contentHash: 'h', label: { caption: r.caption, kind: 'design' } });
  let getLabel = 0, decoded = 0;
  const spy = new Proxy(ai, { get: (o, k) => (k === 'getLabel' ? (...a) => { getLabel++; return o.getLabel(...a); } : o[k]) });
  const finals = load('finals.js', {
    fs, path, '../config': {}, '../store': { listRecords: () => records, hiddenIds: () => new Set(), get: (id) => records.find((r) => r.id === id) },
    '../messages': {}, './store': spy, '../imaging': { fingerprint: async () => { decoded++; return null; }, hasShell: () => false, hasSharp: () => false, hammingHex: () => 64 },
    './label': { fileFor: () => null }, './provider': {}, './shrink': {},
  });
  const sets = await finals.detectSets();
  assert.equal(getLabel, 0);
  assert.equal(decoded, 0);                       // no file: nothing to decode
  assert.equal(sets.length, 1);
  assert.deepEqual([...sets[0].members], ['a', 'b']);
  // A missing file is remembered for a day, not tried on every pass.
  const fp = ai.db().prepare('SELECT * FROM ai_fingerprints').all();
  assert.equal(fp.length, 3);
});

test('aifeat-06: a video frame that comes back empty is retried earlier, then left out', async () => {
  let handler = null;
  const calls = [];
  const execFile = (bin, args, opts, cb) => {
    if (args.includes('-ss')) {
      const at = Number(args[args.indexOf('-ss') + 1]);
      calls.push(at);
      // The last seek (and the retry half a second earlier) give nothing.
      return cb(null, at > 9 ? Buffer.alloc(0) : Buffer.from('JPEGDATA'), Buffer.from(''));
    }
    return cb(new Error('exit 1'), '', 'Duration: 00:00:10.00, start');
  };
  const fsp = {
    stat: async () => ({ isFile: () => true, size: 1000, mtimeMs: 1 }),
  };
  load('worker.js', {
    'node:worker_threads': { parentPort: { on: (ev, fn) => { handler = fn; }, postMessage: (m) => { handler.out = m; } } },
    'node:fs/promises': fsp, 'node:path': path, 'node:crypto': require('node:crypto'), 'node:child_process': { execFile },
    sharp: Object.assign(() => ({}), { concurrency: () => {}, cache: () => {} }), '../../public/preview-format': {}, 'ffmpeg-static': 'ffmpeg', './formats': require('../src/content/formats'),
  }, '../src/content');
  await handler({ id: 1, kind: 'video', filename: 'v.mp4', dirs: ['C:/x'], frames: 6 });
  const out = handler.out;
  assert.equal(out.error, undefined);
  assert.ok(out.result.frames.length >= 4 && out.result.frames.length < 6, 'frames: ' + out.result.frames.length);
  assert.ok(out.result.frames.every((f) => f.data.length > 0));
});

test('aifeat-09 / dash3-10 / sec-10: two finals with one name get two shelf files, and un-keeping one leaves the other', async (t) => {
  const os = require('node:os');
  const { ai } = ledgerOf(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aifeat-finals-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'a.pdf'), 'version one');
  fs.writeFileSync(path.join(root, 'b.pdf'), 'version two!');
  const ts = new Date(2026, 9, 1, 10).getTime();
  const records = [
    { id: 'A', kind: 'document', filename: 'a.pdf', docName: 'Quote.pdf', chat: 'Supplier', ts },
    { id: 'B', kind: 'document', filename: 'b.pdf', docName: 'Quote.pdf', chat: 'Supplier', ts: ts + 1000 },
    { id: 'X', kind: 'document', filename: 'x.lnk', docName: 'Order.lnk', chat: 'Supplier', ts },
  ];
  const finals = load('finals.js', {
    fs, path, '../config': { MEDIA_ROOT: root, CLOUD_ROOT: null }, '../store': { get: (id) => records.find((r) => r.id === id) },
    '../messages': {}, './store': ai, '../imaging': {}, './label': { fileFor: (r) => path.join(root, r.filename) }, './provider': {}, './shrink': {},
  });
  const a = await finals.keep('A');
  const b = await finals.keep('B');
  assert.notEqual(a.local, b.local);
  assert.equal(fs.readFileSync(a.local, 'utf8'), 'version one');
  assert.equal(fs.readFileSync(b.local, 'utf8'), 'version two!');
  assert.match(path.basename(b.local), /Quote \(2\)\.pdf$/);
  finals.unkeep('A');
  assert.equal(fs.existsSync(a.local), false);
  assert.equal(fs.readFileSync(b.local, 'utf8'), 'version two!');
  assert.match(finals.finalName(records[2]), /Order\.lnk\.download$/);
  // Keeping B again reuses its own copy.
  assert.equal((await finals.keep('B')).local, b.local);
});

test('aifeat-10: a set that gains a version grows in place instead of adding an overlapping set', async (t) => {
  const { ai } = ledgerOf(t);
  const H = 3600000;
  const records = [];
  const add = (id, n) => { records.push({ id, kind: 'image', ts: n * H, caption: `Spring sale advert, version ${n}`, chat: 'Designer', filename: id + '.jpg', size: 2000 }); };
  const finals = load('finals.js', {
    fs, path, '../config': {}, '../store': { listRecords: () => records, hiddenIds: () => new Set(), get: (id) => records.find((r) => r.id === id) },
    '../messages': {}, './store': ai, '../imaging': { fingerprint: async () => null, hasShell: () => false, hasSharp: () => false, hammingHex: () => 64 },
    './label': { fileFor: () => null }, './provider': {}, './shrink': {},
  });
  // What the runner does with each pass's answer.
  const pass = async () => { for (const set of await finals.detectSets()) if (!ai.getFinalSet(set.setKey)) ai.putFinalSet({ ...set, status: 'pending' }); };
  add('a', 1); add('b', 2); await pass();
  add('c', 3); await pass();
  add('d', 4); await pass();
  const rows = ai.listFinalSets();
  assert.equal(rows.length, 1);
  assert.deepEqual([...rows[0].members].sort(), ['a', 'b', 'c', 'd']);
});

test('aifeat-08: files the reader cannot take text out of are skipped from their metadata, old Excel files are read', async () => {
  const { readableDocument } = require('../src/content/formats');
  assert.equal(readableDocument({ docName: 'photos.zip', mimetype: 'application/zip', size: 10 }), 'format cannot be read');
  assert.equal(readableDocument({ docName: 'big.docx', size: 60 * 1024 * 1024 }), 'too large to read');
  assert.equal(readableDocument({ docName: 'scan.pdf', size: 60 * 1024 * 1024 }), null);
  assert.equal(readableDocument({ docName: 'prices.xls', size: 1000 }), null);
  assert.equal(readableDocument({ docName: 'notes.txt', size: 1000 }), null);
  // An .xls workbook gives up its cells.
  const XLSX = require('xlsx');
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Item', 'Price'], ['Cake box', 210]]), 'Prices');
  const bytes = XLSX.write(wb, { bookType: 'biff8', type: 'buffer' });
  let handler = null;
  load('worker.js', {
    'node:worker_threads': { parentPort: { on: (ev, fn) => { handler = fn; }, postMessage: (m) => { handler.out = m; } } },
    'node:fs/promises': { stat: async () => ({ isFile: () => true, size: bytes.length, mtimeMs: 1 }), readFile: async () => bytes },
    'node:path': path, 'node:crypto': require('node:crypto'), 'node:child_process': {},
    sharp: Object.assign(() => ({}), { concurrency: () => {}, cache: () => {} }), '../../public/preview-format': require('../public/preview-format'),
    './formats': require('../src/content/formats'), './sheet-preview': require('../src/content/sheet-preview'),
  }, '../src/content');
  await handler({ id: 2, kind: 'document', filename: 'p.xls', docName: 'prices.xls', dirs: ['C:/x'] });
  assert.equal(handler.out.error, undefined, handler.out.error);
  assert.match(handler.out.result.chunks.map((c) => c.text).join('\n'), /Cake box \| 210/);
  // An unsupported file says why, with a code the queue can act on.
  await handler({ id: 3, kind: 'document', filename: 'a.zip', docName: 'a.zip', mimetype: 'application/zip', dirs: ['C:/x'] });
  assert.equal(handler.out.code, 'UNSUPPORTED');
});

// Passes over every AI label (the file search index, the "near-identical
// shots" of Clean up) used to hold the engine for seconds in a large archive.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const KINDS = ['image', 'video', 'document', 'audio'];
function open(t, count) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-fix-labels-'));
  fs.mkdirSync(path.join(root, 'data'));
  const records = Array.from({ length: count }, (_, i) => ({ id: 'r' + i, ts: 1700000000000 + i * 60000, kind: KINDS[i % 10 < 7 ? 0 : i % 10 - 6], chat: 'Chat ' + (i % 3), filename: 'f' + i + '.jpg', size: 20000 + i }));
  fs.writeFileSync(path.join(root, 'data', 'index.ndjson'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  process.env.WB_HOME = root; delete process.env.WA_CLOUD_DIR;
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/]/.test(k)) delete require.cache[k];
  const quiet = console.log; console.log = () => {};
  const store = require('../src/store'); store.ensureDirs(); store.loadAll();
  const ai = require('../src/ai/store'), db = ai.db();
  const put = db.prepare('INSERT INTO ai_labels (kind, ref_id, content_hash, label_json, provider, model, created_at) VALUES (?,?,?,?,?,?,?)');
  records.forEach((r, i) => {
    if (i % 11 === 0) return;                                               // not described yet
    const label = { caption: 'A red cake number ' + Math.floor(i / 4), subjects: ['cake', 'table'], tags: ['party'], ...(r.kind === 'document' ? { chunks: [{ page: 1, text: 'invoice ' + 'words '.repeat(400) }] } : {}), ...(r.kind === 'video' ? { frames: [{ seconds: 1, description: 'opening the box' }] } : {}) };
    put.run(r.kind, r.id, 'h' + i, i % 13 === 0 ? '{"caption": "cut sho' : JSON.stringify(label), 'p', 'm', 1);
  });
  t.after(() => { console.log = quiet; require('../src/content/search').invalidate(); require('../src/messages').close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { store, ai, db, search: require('../src/content/search'), cleanup: require('../src/cleanup') };
}
// Every label takes a millisecond to read; how often does anything else get a turn?
async function turnsDuring(db, run) {
  const real = db.prepare; let reads = 0, statements = 0, turns = 0, on = true;
  db.prepare = function (sql) {
    const statement = real.call(this, sql);
    if (!/label_json|\* FROM ai_labels/.test(sql)) return statement;
    statements++;
    return { get: (...a) => { reads++; const until = performance.now() + 1; while (performance.now() < until); return statement.get(...a); }, all: (...a) => statement.all(...a) };
  };
  const turn = () => { turns++; if (on) setImmediate(turn); };
  setImmediate(turn);
  try { const value = await run(); return { value, reads, statements, turns }; } finally { on = false; db.prepare = real; }
}

test('the file search index holds the same entries, and lets the engine work while it is built', async (t) => {
  const h = open(t, 300);
  const built = await turnsDuring(h.db, () => h.search.entries());
  assert.equal(built.value.length, 300);
  const stamps = new Map(h.ai.labelStamps(KINDS).map((r) => [r.ref_id, r.kind + ':' + r.content_hash + ':' + r.created_at]));
  for (const entry of built.value) {
    const rec = h.store.get(entry.id), label = (h.ai.getLabel(rec.kind, rec.id) || {}).label || null;
    assert.deepEqual(entry.passages, h.search.passages(rec, label));
    assert.equal(entry.stamp, stamps.get(rec.id) || '');
  }
  assert.ok(built.reads > 200);
  assert.equal(built.statements, 1);
  assert.ok(built.turns >= 5, built.turns + ' turns');
  // A label written while the index is in use is read again, and only that one.
  h.ai.putLabel({ kind: 'image', refId: 'r1', contentHash: 'new', label: { caption: 'A green boat' }, provider: 'p', model: 'm' });
  const again = await turnsDuring(h.db, () => h.search.entries());
  assert.equal(again.reads, 1);
  assert.match(again.value.find((e) => e.id === 'r1').passages[0].text, /green boat/);
});

test('Clean up suggests the same near-identical shots, and lets the engine work meanwhile', async (t) => {
  const h = open(t, 300);
  const { value, reads, statements, turns } = await turnsDuring(h.db, () => h.cleanup.suggest());
  const expected = [], by = new Map();
  for (const rec of h.store.listRecords({}).filter((r) => r.kind === 'image')) {
    const label = h.ai.getLabel('image', rec.id)?.label;
    if (label?.caption) by.set(rec.chat + label.caption, [...(by.get(rec.chat + label.caption) || []), rec]);
  }
  for (const list of by.values()) if (list.length > 1) { list.sort((a, b) => a.ts - b.ts); list.slice(1).forEach((r) => expected.push([r.id, list[0].id])); }
  assert.ok(expected.length > 5);
  assert.deepEqual(value.groups.find((g) => g.reason === 'burst').items.map((i) => [i.id, i.keep.id]).sort(), expected.sort());
  assert.ok(reads > 150);
  assert.equal(statements, 1);
  assert.ok(turns >= 5, turns + ' turns');
});

test('a database closed half way through a pass is opened again, as it was before', async (t) => {
  const h = open(t, 300);
  const building = h.search.entries();
  setImmediate(() => require('../src/messages').close());
  assert.equal((await building).length, 300);
});

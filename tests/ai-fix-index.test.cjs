// The word index of what the AI wrote: replacing one item's words finds its
// row directly, whatever wrote it, and never leaves two rows or an orphan.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');

function open(t, db = new DatabaseSync(':memory:')) {
  const sql = [], meta = new Map([['ai_fts_built', '2']]);
  const handle = new Proxy(db, { get: (o, k) => (k === 'prepare' ? (text) => { sql.push(text); return o.prepare(text); } : typeof o[k] === 'function' ? o[k].bind(o) : o[k]) });
  const deps = { crypto: require('node:crypto'), '../messages': { handle: () => handle, getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, v), ftsQuery: (q) => '"' + q + '"' } };
  const context = { module: { exports: {} }, require: (name) => { if (!(name in deps)) throw new Error('Unexpected dependency: ' + name); return deps[name]; }, console, setTimeout, clearTimeout, Buffer };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/ai/store.js'), 'utf8'), context);
  const ai = context.module.exports;
  ai.db();
  return { ai, db, sql, close: () => db.close() };
}
const put = (h, id, caption, kind = 'image') => h.ai.putLabel({ kind, refId: id, contentHash: id, label: { caption } });
const rows = (h) => h.db.prepare('SELECT kind, ref_id, text FROM ai_fts ORDER BY kind, ref_id').all().map((r) => `${r.kind}:${r.ref_id}=${r.text}`);
const found = (h, word) => h.ai.searchLabels(word).map((r) => r.refId).sort();

test('one item is replaced or taken out without reading the whole index', (t) => {
  const h = open(t);
  for (let i = 0; i < 20; i++) put(h, 'p' + i, 'red van ' + i);
  h.sql.length = 0;
  put(h, 'p3', 'blue door'); h.ai.forget('image', 'p4');
  const [topic] = h.ai.putTopics('c', [{ title: 'Oven', fromTs: 1, toTs: 2 }]); h.ai.deleteTopicsOf('c');
  const scans = h.sql.filter((s) => /\bai_fts\b/.test(s) && !/^\s*INSERT/.test(s))
    .filter((s) => h.db.prepare('EXPLAIN QUERY PLAN ' + s).all(...Array((s.match(/\?/g) || []).length).fill('1')).some((p) => /VIRTUAL TABLE INDEX 0:$/.test(p.detail)));
  assert.deepEqual(scans, []);
  assert.equal(rows(h).length, 19);
  assert.deepEqual(found(h, 'door'), ['p3']); assert.deepEqual(found(h, 'oven'), []); assert.ok(topic);
  h.close();
});

test('rows written, replaced and removed by the released version are found', (t) => {
  const h = open(t);
  put(h, 'a', 'one'); put(h, 'b', 'two'); put(h, 'c', 'three');
  // 2.12.0 on the same database: it deletes by kind and id, and adds at the end.
  const older = (id, text) => { h.db.prepare('DELETE FROM ai_fts WHERE kind = ? AND ref_id = ?').run('image', id); if (text) h.db.prepare('INSERT INTO ai_fts (kind, ref_id, text) VALUES (?,?,?)').run('image', id, text); };
  older('c', ''); older('d', 'four'); older('a', 'uno');       // d now sits where c was
  const again = open(t, h.db);
  put(again, 'a', 'eins'); put(again, 'c', 'drei'); put(again, 'd', 'vier');
  assert.deepEqual(rows(again), ['image:a=eins', 'image:b=two', 'image:c=drei', 'image:d=vier']);
  again.ai.forget('image', 'd');
  assert.deepEqual(rows(again), ['image:a=eins', 'image:b=two', 'image:c=drei']);
  assert.deepEqual(found(again, 'eins'), ['a']); assert.deepEqual(found(again, 'uno'), []);
  h.close();
});

test('a change that was rolled back, a second row and a wiped index are all put right', (t) => {
  const h = open(t);
  put(h, 'a', 'one'); put(h, 'b', 'two');
  h.db.exec('BEGIN'); put(h, 'a', 'lost'); put(h, 'n', 'never'); h.ai.forget('image', 'b'); h.db.exec('ROLLBACK');
  assert.deepEqual(rows(h), ['image:a=one', 'image:b=two']);
  put(h, 'b', 'zwei'); put(h, 'c', 'three'); put(h, 'a', 'eins'); put(h, 'n', 'now');
  assert.deepEqual(rows(h), ['image:a=eins', 'image:b=zwei', 'image:c=three', 'image:n=now']);
  // An index that already had two rows for one item keeps one.
  h.db.prepare('INSERT INTO ai_fts (kind, ref_id, text) VALUES (?,?,?)').run('image', 'c', 'double');
  const again = open(t, h.db);
  put(again, 'c', 'drei');
  assert.deepEqual(rows(again), ['image:a=eins', 'image:b=zwei', 'image:c=drei', 'image:n=now']);
  again.ai.wipe();
  put(again, 'a', 'fresh');
  assert.deepEqual(rows(again), ['image:a=fresh']);
  h.close();
});

test('many items taken out in one transaction do not make the index be read for each', (t) => {
  const h = open(t);
  for (let i = 0; i < 12; i++) put(h, 'p' + i, 'red van ' + i);
  h.sql.length = 0;
  h.db.exec('BEGIN'); for (let i = 0; i < 10; i++) h.ai.forget('image', 'p' + i); h.db.exec('COMMIT');
  assert.deepEqual(h.sql.filter((s) => /SELECT rowid/.test(s)), []);
  assert.deepEqual(rows(h), ['image:p10=red van 10', 'image:p11=red van 11']);
  put(h, 'p3', 'back again');
  assert.deepEqual(rows(h), ['image:p10=red van 10', 'image:p11=red van 11', 'image:p3=back again']);
  h.close();
});

test('a row another program wrote meanwhile is replaced, not doubled', (t) => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'whatsbackup-index-')), file = path.join(dir, 'm.db');
  const h = open(t, new DatabaseSync(file));
  put(h, 'a', 'one');
  const other = new DatabaseSync(file);
  other.prepare('INSERT INTO ai_fts (kind, ref_id, text) VALUES (?,?,?)').run('image', 'b', 'elsewhere');
  other.close();
  put(h, 'b', 'here');
  assert.deepEqual(rows(h), ['image:a=one', 'image:b=here']);
  h.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

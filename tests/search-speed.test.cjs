'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-search-speed-'));
process.env.WB_HOME = root;
const messages = require('../src/messages');
const ai = require('../src/ai/store');
const store = require('../src/store');
const content = require('../src/content/search');
const engine = require('../src/find');
const origins = require('../src/find/origin');
const photo = i => ({ id: 'p' + i, ts: 100000 - i, filename: 'p' + i + '.jpg', kind: 'image', caption: 'flowers', dir: 'in', chat: 'Bakery' });
const mark = (id, kind) => ai.putLabel({ kind: 'image', refId: id, contentHash: id, label: { caption: 'flowers', kind } });
after(() => {
  engine.reset();
  content.invalidate();
  messages.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('the Library matches literal whole words, phrases, partial requests and negatives in every scope', () => {
  const passage = (text, extra = {}) => ({ text, normalized: content.normalize(text), ...extra });
  const rows = [
    { id: 'one', passages: [passage('blue price lists', { page: 7 }), passage('blue price list', { page: 8 })] },
    { id: 'two', passages: [passage('blue prices'), passage('price list blauw', { metadata: true })] },
    { id: 'three', passages: [passage('blue price lists with stamps')] },
    { id: 'four', passages: [passage('blue without price lists')] },
    { id: 'five', passages: [passage('blueberry price list')] },
  ];
  const plan = { groups: [['blue', 'blauw'], ['price list']], exclude: [['stamp']] };
  const ids = options => content.rank(rows, plan, options).map(hit => hit.id);
  assert.deepEqual(ids({}), ['one', 'two']);
  assert.equal(content.rank(rows, plan)[0].page, 7);
  assert.deepEqual(ids({ scope: 'names' }), ['two']);
  assert.deepEqual(ids({ scope: 'content' }), ['one']);
  assert.deepEqual(ids({ partial: true, scope: 'content' }), ['one', 'two', 'five']);
  assert.equal(content.rank(rows, { groups: [['blue.*']], exclude: [] }).length, 0);
  assert.equal(content.rank([{ id: 'he', passages: [passage('מכתב לבית הספר')] }], content.localPlan('מכתב')).length, 1);
});

test('queries without searchable words do not load every file', async t => {
  const listing = t.mock.method(store, 'listRecords', () => []);
  assert.equal((await content.search({ query: 'my photos' })).total, 0);
  assert.equal(listing.mock.callCount(), 0);
});

test('photo origins reuse the index, ignore chat writes and invalidate after local or external image edits', async t => {
  const records = [photo(1), photo(2)];
  t.mock.method(store, 'listRecords', () => records);
  const db = ai.db();
  mark('p1', 'Chart');
  const prepare = db.prepare;
  let reads = 0;
  t.mock.method(db, 'prepare', function(sql) {
    if (sql.includes("json_extract(label_json, '$.kind')")) reads++;
    return prepare.call(this, sql);
  });
  const kinds = () => [...origins.originsOf(records).values()];
  const indexed = await content.entries();
  assert.deepEqual(kinds(), ['made', 'real']);
  ai.putLabel({ kind: 'chat', refId: 'chat', contentHash: 'chat', label: { summary: 'Bread' } });
  assert.equal(await content.entries(), indexed);
  assert.deepEqual(kinds(), ['made', 'real']);
  assert.equal(reads, 0, 'sorting the same pictures does not read label JSON again');
  mark('p1', 'photo');
  mark('p2', 'design');
  assert.deepEqual(kinds(), ['real', 'made']);
  assert.equal(reads, 1);
  const other = new DatabaseSync(db.location());
  try { other.exec("UPDATE ai_labels SET label_json = '{}' WHERE ref_id = 'p2'"); }
  finally { other.close(); }
  assert.deepEqual(kinds(), ['real', 'real']);
  assert.deepEqual(kinds(), ['real', 'real']);
  assert.equal(reads, 2);
  content.invalidate();
  assert.equal(content.imageKindCache(), null);
});

test('cancelled requests stop before scanning a shared index and give way during a scan', async t => {
  const entries = Array.from({ length: 1024 }, (_, i) => ({ id: 'p' + i, kind: 'image', passages: [] }));
  let stop = new AbortController(), reads = 0, waiting = true;
  t.mock.method(content, 'entries', async () => { if (waiting) stop.abort(); return entries; });
  t.mock.method(store, 'get', id => {
    if (++reads === 1) queueMicrotask(() => stop.abort());
    return photo(Number(id.slice(1)));
  });
  const events = [];
  const run = () => engine.find('photos', { signal: stop.signal, ai: false, emit: e => events.push(e) });
  assert.equal((await run()).stage, 'none');
  assert.equal(reads, 0);
  waiting = false;
  stop = new AbortController();
  assert.equal((await run()).stage, 'none');
  assert.ok(reads > 0 && reads < entries.length);
  assert.deepEqual(events, []);
});

test('a file hidden while search yields is omitted before results are presented', async t => {
  const records = Array.from({ length: 600 }, (_, i) => photo(i));
  const byId = new Map(records.map(r => [r.id, r]));
  let hidden = false;
  t.mock.method(content, 'entries', async () => records.map(({ id, kind }) => ({ id, kind, passages: [] })));
  t.mock.method(store, 'catalogRevision', () => String(hidden));
  t.mock.method(store, 'isHidden', id => hidden && id === 'p0');
  t.mock.method(store, 'get', id => {
    if (id === 'p0') queueMicrotask(() => { hidden = true; });
    return byId.get(id);
  });
  const result = await engine.find('photos', { ai: false, signal: new AbortController().signal });
  assert.equal(result.total, 599);
  assert.equal(result.groups.image[0].id, 'p1');
});

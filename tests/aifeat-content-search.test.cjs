// Search inside files keeps its index between searches, updates only what
// changed, and does not pay twice for the same AI check.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');

test('aifeat-11 / perf-04: a label write re-reads one file, a repeated AI search is paid once', async (t) => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const loadAi = () => { const c = { module: { exports: {} }, require: (n) => (n === 'crypto' ? require('node:crypto') : { handle: () => db }), console, Buffer, setTimeout }; vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/ai/store.js'), 'utf8'), c); return c.module.exports; };
  const real = loadAi();
  let reads = 0;
  const helpers = require('../src/content/label-data');
  const labelReader = (ai) => { const read = helpers.labelReader(ai); return (...a) => { reads++; return read(...a); }; };
  const ai = real;
  const records = [
    { id: 'a', kind: 'image', chat: 'Kitchen', filename: 'a.jpg' },
    { id: 'b', kind: 'image', chat: 'Kitchen', filename: 'b.jpg' },
  ];
  real.putLabel({ kind: 'image', refId: 'a', contentHash: 'h1', label: { caption: 'A closed wooden cupboard' } });
  real.putLabel({ kind: 'image', refId: 'b', contentHash: 'h1', label: { caption: 'An open fridge' } });
  let calls = 0;
  const mods = {
    '../store': { listRecords: () => records, catalogRevision: () => 's:1' },
    '../settings': { read: () => ({ aiSendDocumentText: false }) },
    '../ai/store': ai,
    './label-data': { ...helpers, labelReader },
    '../../public/content-names': require('../public/content-names'),
    '../ai': { searchCompletion: async (req) => { calls++; return req.schemaName === 'search_concepts' ? { json: { groups: [['cupboard']], exclude: [] } } : { json: { matches: [{ id: 'a', reason: 'it is a cupboard' }] } }; } },
  };
  const c = { module: { exports: {} }, require: (n) => mods[n], console, setTimeout, clearTimeout, setImmediate };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/content/search.js'), 'utf8'), c);
  const search = c.module.exports;
  const first = await search.search({ query: 'cupboard', understand: true });
  assert.deepEqual([...first.matches.map((m) => m.id)], ['a']);
  assert.equal(calls, 2);
  await search.search({ query: 'cupboard', understand: true });
  assert.equal(calls, 2, 'the same question is not checked again');
  const readsBefore = reads;
  real.putLabel({ kind: 'chat', refId: 'c1', contentHash: 'h', label: { summary: 'chat' } });
  await search.search({ query: 'fridge' });
  assert.equal(reads, readsBefore, 'a chat label does not re-read file labels');
  real.putLabel({ kind: 'image', refId: 'b', contentHash: 'h2', label: { caption: 'A closed cupboard beside a fridge' } });
  const after = await search.search({ query: 'cupboard' });
  assert.equal(reads, readsBefore + 1, 'only the changed label is read again');
  assert.deepEqual([...after.matches.map((m) => m.id)].sort(), ['a', 'b']);
  // The same results as a cold build.
  search.invalidate();
  const cold = await search.search({ query: 'cupboard' });
  assert.deepEqual(JSON.parse(JSON.stringify(cold.matches)), JSON.parse(JSON.stringify(after.matches)));
});

test('Interpret with AI keeps imported document matches local unless sharing is on', async t => {
  let share = false, revision = 1;
  const calls = [];
  const records = [
    { id: 'd', kind: 'document', filename: 'private.pdf', alsoFrom: { pcloud: 'first.pdf' } },
    { id: 'i', kind: 'image', filename: 'image.jpg' },
  ];
  const mods = {
    '../store': { listRecords: () => records, catalogRevision: () => revision },
    '../settings': { read: () => ({ aiSendDocumentText: share }) },
    '../ai/store': { revision: () => 1, labelsOfKinds: () => [
      { refId: 'd', label: { chunks: [{ text: 'cupboard confidential paperwork', page: 3, ocr: true }] } },
      { refId: 'i', label: { caption: 'wooden cupboard' } },
    ] },
    './label-data': require('../src/content/label-data'),
    '../../public/content-names': require('../public/content-names'),
    '../ai': { searchCompletion: async req => {
      calls.push(req.user);
      if (req.schemaName === 'search_concepts') return { json: { groups: [[req.user]] } };
      return { json: { matches: JSON.parse(req.user).candidates } };
    } },
  };
  const c = { module: { exports: {} }, require: n => mods[n], console, setTimeout, clearTimeout, setImmediate };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/content/search.js'), 'utf8'), c);
  const engine = c.module.exports;
  t.after(() => engine.invalidate());
  const ask = query => engine.search({ query, understand: true });
  const both = await ask('cupboard');
  assert.deepEqual([...both.matches.map(m => m.id)].sort(), ['d', 'i']);
  assert.equal(both.matches.find(m => m.id === 'd').page, 3);
  assert.equal((await ask('paperwork')).total, 1);
  assert.equal(calls.length, 3, 'no verification call when all results are private');
  assert.doesNotMatch(calls.join(' '), /confidential|private\.pdf|"id":"d"/);
  share = true;
  await ask('cupboard');
  assert.match(calls.at(-1), /confidential/);
  share = false;
  const numCalls = calls.length;
  assert.equal((await ask('cupboard')).total, 2);
  assert.equal(calls.length, numCalls);
  records[0].alsoFrom.gmail = 'additionalname.pdf';
  revision++;
  assert.equal((await engine.search({ query: 'additionalname', scope: 'names' })).total, 1);
});

test('perf-05 / data-13: a video poster that cannot be made is asked for once a day, not on every view', async () => {
  const posted = [];
  class FakeWorker {
    constructor() { this.handlers = {}; }
    on(ev, fn) { this.handlers[ev] = fn; return this; }
    once(ev, fn) { this.handlers[ev] = fn; return this; }
    ref() {} unref() {} terminate() { return Promise.resolve(); }
    postMessage(task) { posted.push(task); setImmediate(() => this.handlers.message({ id: task.id, error: 'This video could not be decoded.' })); }
  }
  const c = { module: { exports: {} }, console, setTimeout, clearTimeout, setImmediate, __dirname: path.join(__dirname, '../src/content'),
    require: (n) => ({ 'node:worker_threads': { Worker: FakeWorker }, 'node:path': path, 'node:fs/promises': { access: async () => { throw new Error('none'); }, rm: async () => {} },
      'node:crypto': require('node:crypto'), '../config': { DATA_DIR: 'C:/nowhere' }, '../settings': { read: () => ({}) }, '../../public/preview-format': require('../public/preview-format'),
      '../backup': { pathsFor: () => ['C:/nowhere/v.mp4'] } })[n] };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/content/files.js'), 'utf8'), c);
  const files = c.module.exports;
  const rec = { id: 'v', kind: 'video', filename: 'v.mp4', size: 10 };
  assert.equal(await files.thumbnail(rec), null);
  assert.equal(await files.thumbnail(rec), null);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].format, 'video');
  assert.equal(await files.dropThumbnails(rec), 15);
});

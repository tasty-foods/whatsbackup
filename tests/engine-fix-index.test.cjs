// The list of saved files gone or empty while the copy beside it is whole, a
// list locked for a moment at the start, and the same item listed twice.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const rec = (i, extra = {}) => ({ id: 'true_1@c.us_M' + i, ts: 1700000000000 + i, kind: 'image', chat: 'Mum', filename: i + '.jpg', size: 5, ...extra });
const text = (rows) => rows.map((r) => JSON.stringify(r) + '\n').join('');
const many = (n) => Array.from({ length: n }, (_, i) => rec(i));

function open(t, { index = null, bak = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-fix-index-')), data = path.join(root, 'data');
  fs.mkdirSync(data);
  const file = path.join(data, 'index.ndjson'), said = [];
  if (index != null) fs.writeFileSync(file, index);
  if (bak != null) fs.writeFileSync(file + '.bak', bak);
  const quiet = { warn: console.warn, error: console.error };
  console.warn = console.error = (...a) => said.push(a.join(' '));
  const closeMessages = () => { require.cache[require.resolve('../src/messages')]?.exports.close(); };
  const start = () => {
    closeMessages();
    process.env.WB_HOME = root; delete process.env.WA_CLOUD_DIR;
    for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/]/.test(k)) delete require.cache[k];
    const store = require('../src/store');
    store.ensureDirs(); store.loadAll();
    return store;
  };
  t.after(() => {
    Object.assign(console, quiet);
    closeMessages();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const rows = (f) => fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).length;
  return { root, data, file, said, start, onDisk: () => rows(file), kept: () => rows(file + '.bak') };
}
// Reading `file` fails `times` times, as it does while a virus scan has it open.
function locked(file, times, run) {
  const real = fs.readFileSync; let left = times;
  fs.readFileSync = (f, ...rest) => {
    if (path.resolve(String(f)) === path.resolve(file) && left-- > 0) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return real(f, ...rest);
  };
  try { return run(); } finally { fs.readFileSync = real; }
}
const oldCopy = (file) => { const t = new Date(Date.now() - 2 * 3600 * 1000); fs.utimesSync(file + '.bak', t, t); };

for (const [what, index] of [['missing', null], ['empty', '']]) {
  test(`a list that is ${what} comes back from the copy beside it, says so, and never costs that copy`, (t) => {
    const h = open(t, { index, bak: text(many(50)) });
    let store = h.start();
    assert.equal(store.counts().total, 50);
    assert.equal(h.onDisk(), 50);
    const health = store.health();
    assert.equal(health.ok, false);
    assert.equal(health.recovered.fromCopy, true);
    assert.match(health.message, /restored from an earlier copy/);
    assert.equal(h.said.filter((s) => /restored from the copy/.test(s)).length, 1);
    assert.equal(fs.readdirSync(h.data).some((f) => /^index\.bad-/.test(f)), false);      // nothing worth keeping of it
    // Life goes on: a capture and two rewrites an hour apart.
    store.addRecord(rec(900));
    store.updateRecords([{ id: rec(900).id, chat: 'Dad' }]);
    oldCopy(h.file);
    store.updateRecords([{ id: rec(900).id, chat: 'Sis' }]);
    assert.equal(h.kept(), 51);
    store = h.start();
    assert.equal(store.counts().total, 51);
    assert.equal(store.health().ok, true);                                                // said once
    assert.equal(h.said.filter((s) => /restored from the copy/.test(s)).length, 1);
  });
}

test('a first run and a list emptied on purpose stay empty', (t) => {
  const first = open(t).start();
  assert.equal(first.counts().total, 0);
  assert.equal(first.health().ok, true);
  const h = open(t, { index: text(many(3)) });
  let store = h.start();
  store.removeRecords(many(3).map((r) => r.id));
  assert.equal(h.kept(), 3);
  store = h.start();
  assert.equal(store.counts().total, 0);
  assert.equal(store.health().ok, true);
  assert.equal(store.health().recovered, null);
});

test('while neither the list nor its copy can be used, nothing is written that would hide the loss', (t) => {
  const h = open(t, { index: '', bak: text(many(20)) });
  let store;
  locked(h.file + '.bak', Infinity, () => {
    store = h.start();
    assert.equal(store.health().ok, false);
    assert.throws(() => store.addRecord(rec(900)), /could not be read/);
    assert.equal(store.has(rec(900).id), false);                                          // still to be saved
  });
  assert.equal(fs.readFileSync(h.file, 'utf8'), '');
  assert.equal(store.addRecord(rec(900)), true);                                          // the copy can be read again
  assert.equal(store.counts().total, 21);
  assert.equal(h.onDisk(), 21);
  assert.equal(h.kept(), 20);
});

test('a damaged list whose copy is locked is left alone until the copy can be read, and neither is lost', (t) => {
  const zeros = Buffer.alloc(3000), half = Buffer.from(text(many(3)) + 'torn\n'.repeat(5));
  for (const index of [zeros, half]) {
    const h = open(t, { index, bak: text(many(20)) });
    oldCopy(h.file);
    let store;
    locked(h.file + '.bak', Infinity, () => {
      store = h.start();
      assert.equal(store.health().ok, false);
      assert.match(store.health().message, /Nothing was changed/);
      assert.throws(() => store.addRecord(rec(900)), /could not be read/);
      assert.throws(() => store.updateRecords([{ id: rec(1).id, chat: 'Dad' }]) || store.retitleChats([['1@c.us', 'Dad']]) || store.removeRecords([rec(1).id]), /could not be read/);
    });
    assert.equal(fs.readFileSync(h.file).equals(index), true);
    assert.equal(h.kept(), 20);
    assert.equal(store.addRecord(rec(900)), true);                                        // the copy can be read again
    assert.equal(store.counts().total, 21);
    assert.equal(store.health().recovered.fromCopy, true);
    assert.equal(h.onDisk(), 21);
    assert.equal(h.kept(), 20);
    const bad = fs.readdirSync(h.data).filter((f) => /^index\.bad-/.test(f));
    assert.equal(bad.length, 1);
    assert.equal(fs.readFileSync(path.join(h.data, bad[0])).equals(index), true);
  }
});

for (const [what, index, readable] of [['damaged', text([rec(1), rec(2)]) + 'torn\n'.repeat(5), 2], ['empty', '', 0]]) {
  test(`a list that is ${what} with a copy that stays unreadable: captures are saved again after two minutes, and nothing is deleted`, async (t) => {
    const h = open(t, { index, bak: text(many(20)) }), bak = h.file + '.bak', now = Date.now, real = { read: fs.readFileSync, open: fs.openSync, rename: fs.renameSync };
    const no = (code) => { throw Object.assign(new Error(code + ': refused'), { code }); };
    let later = 0, held = true, reads = 0;
    fs.readFileSync = (f, ...rest) => { if (String(f) === bak && fs.existsSync(bak)) { reads++; no('EPERM'); } return real.read(f, ...rest); };
    fs.openSync = (f, ...rest) => { if (String(f) === bak && fs.existsSync(bak)) no('EPERM'); return real.open(f, ...rest); };
    fs.renameSync = (from, to) => { if (from === bak && held) no('EBUSY'); return real.rename(from, to); };
    Date.now = () => now() + later;
    try {
      let store = h.start();
      const waits = () => { assert.equal(store.health().ok, false); assert.match(store.health().message, /cannot be opened right now\. Nothing was changed\. WhatsBackUp keeps trying by itself/); };
      waits();
      const first = reads;
      for (let i = 0; i < 20; i++) assert.throws(() => store.addRecord(rec(900 + i)), /could not be read/);
      assert.equal(reads, first);                                                         // the copy is not read again for every capture
      later += 121000;
      assert.throws(() => store.addRecord(rec(900)), /could not be read/);                // a program holds it: still waiting
      waits();
      assert.equal(fs.readFileSync(h.file, 'utf8'), index);
      held = false;
      // Without a capture it goes on by itself as well.
      for (let i = 0; store.health().loadFailed && i < 100; i++) await new Promise((r) => setTimeout(r, 100));
      assert.equal(store.counts().total, readable);
      assert.match(store.health().message, /its backup copy could not be read.*Nothing was deleted/);
      assert.equal(store.addRecord(rec(900)), true);
      const aside = fs.readdirSync(h.data).filter((f) => /^index\.ndjson\.bak\.unreadable-/.test(f));
      assert.equal(aside.length, 1);
      assert.equal(real.read(path.join(h.data, aside[0]), 'utf8'), text(many(20)));
      assert.equal(fs.existsSync(bak), false);
      assert.equal(h.said.filter((s) => s.includes(aside[0])).length >= 1, true);
      assert.ok(h.said.length <= 5, h.said.join('\n'));
      store = h.start();
      assert.equal(store.counts().total, readable + 1);
    } finally { Date.now = now; fs.readFileSync = real.read; fs.openSync = real.open; fs.renameSync = real.rename; }
  });
}

test('a list restored in memory but not yet written back is written before anything is added', (t) => {
  const h = open(t, { index: '', bak: text(many(20)) });
  const real = fs.renameSync;
  fs.renameSync = (from, to) => { if (path.resolve(to) === path.resolve(h.file)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return real(from, to); };
  let store;
  try { store = h.start(); assert.equal(store.counts().total, 20); } finally { fs.renameSync = real; }
  assert.equal(store.addRecord(rec(900)), true);
  assert.equal(h.onDisk(), 21);
});

test('a list locked for a moment at the start is read all the same', (t) => {
  const h = open(t, { index: text(many(5)) });
  const store = locked(h.file, 3, h.start);
  assert.equal(store.counts().total, 5);
  assert.equal(store.health().ok, true);
  assert.equal(store.addRecord(rec(2)), false);
});

const linesOf = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('a copy much larger than the list is kept under a name of its own before it is replaced, and said once', (t) => {
  // 2.12.0 started on an emptied list and saved one photo into it.
  const h = open(t, { index: text([rec(900)]), bak: text(many(200)) }), larger = path.join(h.data, 'index.larger.ndjson');
  oldCopy(h.file);
  const store = h.start(), edit = (chat) => store.updateRecords([{ id: rec(900).id, chat }]);
  // It cannot be kept: then the copy stays what it is.
  const real = fs.renameSync;
  fs.renameSync = (from, to) => { if (path.resolve(to) === larger) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return real(from, to); };
  try { edit('A'); } finally { fs.renameSync = real; }
  assert.equal(h.kept(), 200);
  assert.equal(fs.existsSync(larger), false);
  edit('B');
  assert.deepEqual(linesOf(larger), many(200));
  assert.equal(h.kept(), 1);
  const told = () => h.said.filter((s) => /index\.larger\.ndjson/.test(s) && /200 entries/.test(s)).length;
  assert.equal(told(), 1);
  for (const chat of ['C', 'D']) { oldCopy(h.file); edit(chat); }
  assert.equal(told(), 1);
  // A second time: still one file, and it holds what both copies held.
  fs.writeFileSync(h.file + '.bak', text([...many(100), ...Array.from({ length: 50 }, (_, i) => rec(1000 + i))])); oldCopy(h.file);
  edit('E');
  assert.deepEqual(linesOf(larger), [...many(200), ...Array.from({ length: 50 }, (_, i) => rec(1000 + i))]);
  assert.equal(h.kept(), 1);
  assert.deepEqual(fs.readdirSync(h.data).filter((f) => /^index/.test(f)).sort(), ['index.larger.ndjson', 'index.ndjson', 'index.ndjson.bak']);
});

test('clearing the gallery or taking most of it out stays what it was: nothing comes back and nothing is refused', (t) => {
  const h = open(t, { index: text(many(200)) });
  let store = h.start();
  const maintenance = () => require('../src/maintenance');
  for (let round = 0; round < 2; round++) {
    assert.equal(maintenance().clearGallery({ all: true }).removed, round ? 2 : 200);
    store = h.start();
    assert.equal(store.counts().total, 0);
    for (const i of [900, 901]) store.addRecord(rec(i));
    for (const chat of ['Dad', 'Sis']) { if (fs.existsSync(h.file + '.bak')) oldCopy(h.file); store.updateRecords([{ id: rec(900).id, chat }]); }
    store = h.start();
    assert.equal(store.counts().total, 2);
    assert.deepEqual([store.health().ok, store.health().message], [true, '']);
    assert.equal(h.kept(), 2);
  }
  assert.equal(fs.readdirSync(h.data).filter((f) => /larger/.test(f)).length, 1);
  assert.equal(h.said.length, 1, h.said.join('\n'));
});

test('an item listed twice is shown, counted and deleted once, and a deleted one stays deleted', (t) => {
  const h = open(t, { index: text([rec(1), rec(2, { purged: 5 }), rec(3), rec(1, { chat: 'Mother' }), rec(2)]) });
  let store = h.start();
  assert.deepEqual(store.listRecords({}).map((r) => [r.id, r.chat]), [[rec(3).id, 'Mum'], [rec(1).id, 'Mother']]);
  assert.equal(store.counts().total, 2);
  assert.equal(store.get(rec(1).id).chat, 'Mother');
  assert.ok(store.get(rec(2).id).purged);
  assert.equal(store.markPurged([rec(1).id]), 1);
  assert.deepEqual(store.listRecords({}).map((r) => r.id), [rec(3).id]);
  assert.equal(h.onDisk(), 3);
  // The two lines that were not used are not thrown away.
  const aside = fs.readFileSync(path.join(h.data, 'index.damaged.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(aside, [rec(1), rec(2)]);
  assert.equal(store.health().damagedLines, 0);
  store = h.start();
  assert.equal(store.counts().total, 1);
  assert.equal(aside.length, fs.readFileSync(path.join(h.data, 'index.damaged.ndjson'), 'utf8').trim().split('\n').length);
});

test('one item saved under two file names keeps both lines and both files, whatever is done to it', async (t) => {
  const mum = rec(1, { filename: 'Mum_1.jpg', caption: 'first' }), mother = rec(1, { filename: 'Mother_1.jpg', chat: 'Mother' });
  const h = open(t, { index: text([mum, mother, rec(2), rec(3, { purged: 5, filename: 'old.jpg' }), rec(3, { filename: 'again.jpg' })]) });
  const images = path.join(h.root, 'media', 'images'), named = (name) => path.join(images, name);
  fs.mkdirSync(images, { recursive: true });
  for (const name of ['Mum_1.jpg', 'Mother_1.jpg', '2.jpg', 'again.jpg']) fs.writeFileSync(named(name), 'the file ' + name);
  let store = h.start();
  const names = () => store.listRecords({}).map((r) => r.filename).sort(), lines = () => fs.readFileSync(h.file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(names(), ['2.jpg', 'Mother_1.jpg', 'Mum_1.jpg', 'again.jpg']);
  assert.equal(store.counts().total, 4);
  assert.equal(store.get(mum.id).filename, 'Mother_1.jpg');                               // the later one, as before
  assert.equal(store.get(rec(3).id).filename, 'again.jpg');                               // the one there is a file of
  // An edit reaches the one that is looked up, and costs neither line.
  store.updateRecords([{ id: mum.id, chat: 'Mama' }]);
  assert.deepEqual(lines().filter((r) => r.id === mum.id), [mum, { ...mother, chat: 'Mama' }]);
  assert.equal(h.onDisk(), 5);
  assert.equal(store.renameFile(mum.id, 'Mama_1.jpg', images), true);
  assert.equal(fs.readFileSync(named('Mum_1.jpg'), 'utf8'), 'the file Mum_1.jpg');
  store = h.start();
  assert.deepEqual(names(), ['2.jpg', 'Mama_1.jpg', 'Mum_1.jpg', 'again.jpg']);
  // Setting it aside would hide both and move one: refused, and nothing changes.
  const cleanup = require('../src/cleanup'), refused = await cleanup.quarantine([mum.id, rec(2).id, rec(3).id], 'x');
  assert.equal(refused.moved, 2);                                                         // one of two deleted earlier is an item like any other
  assert.deepEqual(refused.failed.map((f) => f.id), [mum.id]);
  assert.match(refused.failed[0].error, /Two files were saved/);
  assert.deepEqual(fs.readdirSync(images).sort(), ['Mama_1.jpg', 'Mum_1.jpg']);
  assert.deepEqual(names(), ['Mama_1.jpg', 'Mum_1.jpg']);
  assert.equal(lines().filter((r) => r.id === mum.id).length, 2);
  store = h.start();
  assert.deepEqual(names(), ['Mama_1.jpg', 'Mum_1.jpg']);
});

test('documents of one item saved under two names are never renamed for each other', (t) => {
  const doc = (chat, end) => rec(1, { kind: 'document', filename: '20260101__in__' + chat + '__ABCDEFGHIJ.' + end, docName: 'Offer.pdf' });
  const h = open(t, { index: text([doc('Mum', 'x.sheet'), doc('Mother', 'pdf')]) }), files = path.join(h.root, 'media', 'files');
  fs.mkdirSync(files, { recursive: true });
  for (const name of ['20260101__in__Mum__ABCDEFGHIJ.x.sheet', '20260101__in__Mother__ABCDEFGHIJ.pdf']) fs.writeFileSync(path.join(files, name), name);
  h.start();
  require('../src/maintenance').fixDocNames();
  assert.deepEqual(fs.readdirSync(files).map((n) => [n, fs.readFileSync(path.join(files, n), 'utf8')]).filter(([a, b]) => a !== b), []);
});

for (const other of [[], ['0.jpg']]) test(`one item saved twice under two names is not offered as a duplicate of ${other.length ? 'another item' : 'itself'}`, async (t) => {
  const h = open(t, { index: text([...other.map(() => rec(0, { size: 4 })), rec(1, { filename: 'Mum_1.jpg', size: 4 }), rec(1, { filename: 'Mother_1.jpg', size: 4 })]) });
  const images = path.join(h.root, 'media', 'images'); fs.mkdirSync(images, { recursive: true });
  for (const name of [...other, 'Mum_1.jpg', 'Mother_1.jpg']) fs.writeFileSync(path.join(images, name), 'same');
  h.start();
  const cleanup = require('../src/cleanup');
  cleanup.scanExact();
  while (cleanup.exactStatus().running) await new Promise((r) => setTimeout(r, 5));
  assert.equal(cleanup.exactStatus().phase, 'complete');
  assert.deepEqual(cleanup.exactStatus().groups, []);
  assert.equal(cleanup.ready().count, 0);
});

test('lines without an id are not taken for each other', (t) => {
  const h = open(t, { index: '{"ts":1,"filename":"x.jpg"}\n{"ts":2,"filename":"y.jpg"}\n' });
  assert.equal(h.start().everyRecord().length, 2);
});

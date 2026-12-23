// Organizing the cloud folder, cut off in the middle of a file. Nothing half
// done may carry the new name, and what 2.12.0 left there that way (it copied
// straight to the new name) is replaced, but never a file that is anyone's.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes, randomUUID, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MB = 1024 * 1024, PART = '.whatsbackup-part', src = path.join(__dirname, '..', 'src').replace(/\\/g, '/');
const picture = (id, extra = {}) => ({ id, kind: 'image', source: 'whatsapp', filename: id + '.png', docName: id + '.png', ts: Date.UTC(2026, 9, 29), ...extra });
// The same start in this process and in one that is ended half way.
const SETUP = `(root, records, src) => {
  const path = require('node:path'), { DatabaseSync } = require('node:sqlite');
  const cfg = { CLOUD_ROOT: path.join(root, 'cloud'), DATA_DIR: path.join(root, 'data'), CLOUD_LAYOUT: 'flat' }, db = new DatabaseSync(path.join(root, 'catalog.db'));
  const catalog = { ...require(src + '/cloud-catalog').createCatalog(() => db), evidence: () => ({}) };
  const api = require(src + '/cloud-organizer').createOrganizer({ cfg, catalog, store: { listRecords: () => records }, backup: { statusBusy: () => false }, settings: { write() {} } });
  return { cfg, db, catalog, api };
}`;
function open(t, records) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-fix-organize-'));
  fs.mkdirSync(path.join(root, 'cloud')); fs.mkdirSync(path.join(root, 'data'));
  const f = { root, records, ...eval(SETUP)(root, records, src), journal: path.join(root, 'data', 'cloud-folder-moves.ndjson') };
  const { cloudRelative } = require('../src/storage-layout');
  f.file = (rec, layout) => path.join(f.cfg.CLOUD_ROOT, cloudRelative(rec, layout, {}));
  f.put = (rec, data, layout = 'flat') => { const file = f.file(rec, layout); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); return file; };
  f.finish = async () => { while (f.api.status().running) await new Promise((r) => setTimeout(r, 5)); return f.api.status(); };
  f.organize = async (layout = 'source-date') => { const p = await f.api.preview(layout); assert.equal(f.api.start(layout, p.previewId).ok, true); return { ...await f.finish(), count: p.count, conflicts: p.conflicts }; };
  f.undo = async () => { assert.equal(f.api.undo().ok, true); return f.finish(); };
  f.rows = () => fs.readFileSync(f.journal, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  // What 2.12.0 wrote before it began to copy a file.
  f.began = (rec, extra = {}) => {
    const from = f.file(rec, 'flat'), info = fs.statSync(from);
    fs.appendFileSync(f.journal, JSON.stringify({ from, to: f.file(rec, 'source-date'), ids: [rec.id], size: info.size, mtime: info.mtimeMs, hash: createHash('sha256').update(fs.readFileSync(from)).digest('hex'), moveId: randomUUID(), owned: false, ...extra }) + '\n');
  };
  f.all = () => fs.readdirSync(f.cfg.CLOUD_ROOT, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
  t.after(async () => { f.api.stop(); await f.finish(); f.db.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  return f;
}

test('a copy that was really cut off, then resumed, then undone', async (t) => {
  const rec = picture('big'), f = open(t, [rec]), old = f.file(rec, 'flat'), target = f.file(rec, 'source-date');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  const fd = fs.openSync(old, 'w'), chunk = randomBytes(MB); for (let i = 0; i < 200; i++) fs.writeSync(fd, chunk); fs.closeSync(fd);
  const when = new Date('2019-03-14T11:22:33.000Z'); fs.utimesSync(old, when, when);
  const whole = fs.readFileSync(old), child = spawn(process.execPath, ['--no-warnings', '-e',
    `const { api } = (${SETUP})(...JSON.parse(process.argv[1])); api.preview('source-date').then((p) => api.start('source-date', p.previewId)); setInterval(() => {}, 1000)`,
    JSON.stringify([f.root, [rec], src])], { stdio: 'ignore' });
  const ended = new Promise((r) => child.once('exit', r)), began = () => { try { return fs.readdirSync(path.dirname(target)).length > 0; } catch (_) { return false; } };
  for (let i = 0; i < 20000 && child.exitCode === null && !began(); i++) await new Promise((r) => setTimeout(r, 1));
  child.kill(); await ended;
  assert.equal(began(), true);
  assert.equal(fs.readFileSync(old).equals(whole), true);
  if (fs.existsSync(target)) assert.equal(fs.readFileSync(target).equals(whole), true, 'only a whole copy may carry the new name');
  else {
    assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target) + PART]);
    assert.equal(f.rows().at(-1).owned, false);
    const again = await f.organize();
    assert.deepEqual([again.count, again.conflicts, again.done, again.failed], [1, 0, 1, 0]);
    assert.deepEqual(f.all(), [target]);
    assert.equal(fs.readFileSync(target).equals(whole), true);
    assert.ok(Math.abs(fs.statSync(target).mtimeMs - when.getTime()) <= 2);
    const undone = await f.undo();
    assert.equal(undone.failed, 0); assert.equal(undone.canUndo, false);
    assert.deepEqual(f.all(), [old]);
    assert.equal(fs.readFileSync(old).equals(whole), true);
  }
});

for (const [what, cut] of [['nothing', (b) => b.subarray(0, 0)], ['its first part', (b) => b.subarray(0, 1.5 * MB)], ['its full length, ending in zeros', (b) => Buffer.concat([b.subarray(0, 1.5 * MB), Buffer.alloc(b.length - 1.5 * MB)])]]) {
  test(`a journal and a file of 2.12.0 that holds ${what} are resumed, and undone`, async (t) => {
    const rec = picture('a'), other = picture('b'), f = open(t, [rec, other]), whole = randomBytes(3 * MB);
    const old = f.put(rec, whole), old2 = f.put(other, 'something else'), target = f.file(rec, 'source-date');
    f.began(rec); f.put(rec, cut(whole), 'source-date');
    fs.appendFileSync(f.journal, '{"from":"cut off');
    const done = await f.organize();
    assert.deepEqual([done.count, done.conflicts, done.done, done.failed], [2, 0, 2, 0]);
    assert.equal(fs.readFileSync(target).equals(whole), true);
    assert.deepEqual(f.all().sort(), [target, f.file(other, 'source-date')].sort());
    const rows = f.rows();                                                  // the same lines as before, in the same order
    assert.deepEqual(rows.map((r) => r.owned), [false, false, true, false, true]);
    for (const row of rows) assert.deepEqual(Object.keys(row), ['from', 'to', 'ids', 'size', 'mtime', 'hash', 'moveId', 'owned']);
    assert.equal(fs.readdirSync(f.cfg.DATA_DIR).filter((n) => n.includes('.incomplete-')).length, 1);
    const undone = await f.undo();
    assert.equal(undone.failed, 0); assert.equal(undone.canUndo, false);
    assert.deepEqual(f.all().sort(), [old, old2].sort());
    assert.equal(fs.readFileSync(old).equals(whole), true);
  });
}

test('a file under the new name that could be anyone else\'s is never replaced', async (t) => {
  const whole = randomBytes(3 * MB), start = whole.subarray(0, MB);
  const cases = {
    'it holds something the source does not': (f, a) => { f.began(a); f.put(a, Buffer.concat([start, Buffer.from('x')]), 'source-date'); },
    'it is longer than the source': (f, a) => { f.began(a); f.put(a, Buffer.concat([whole, Buffer.alloc(1)]), 'source-date'); },
    'it is a whole copy already': (f, a) => { f.began(a); f.put(a, whole, 'source-date'); },
    'no move to it was ever begun': (f, a) => f.put(a, start, 'source-date'),
    'the move to it was confirmed': (f, a) => { f.began(a, { owned: true }); f.put(a, start, 'source-date'); },
    'the catalogue gives it to an item': (f, a) => { f.began(a); f.put(a, start, 'source-date'); f.catalog.remember(['someone'], path.relative(f.cfg.CLOUD_ROOT, f.file(a, 'source-date'))); },
    'a record gives it to an item': (f, a) => { f.began(a); f.put(a, start, 'source-date'); f.records.push(picture('z', { cloudFile: path.relative(f.cfg.CLOUD_ROOT, f.file(a, 'source-date')).toUpperCase() })); },
  };
  for (const [why, prepare] of Object.entries(cases)) {
    const a = picture('a'), f = open(t, [a]), old = f.put(a, whole);
    prepare(f, a);
    const before = fs.readFileSync(f.file(a, 'source-date'));
    const result = await f.organize();
    assert.deepEqual([why, result.count, result.conflicts > 0], [why, 0, true]);
    assert.equal(result.done, 0, why);
    assert.equal(fs.readFileSync(f.file(a, 'source-date')).equals(before), true, why);
    assert.equal(fs.readFileSync(old).equals(whole), true, why);
  }
});

test('nor is a file that belongs to an item only by the name it was saved under', async (t) => {
  const whole = randomBytes(2 * MB), a = picture('a'), z = picture('z', { filename: 'a.png', ts: Date.UTC(2025, 1, 1) }), f = open(t, [a, z]);
  const old = path.join(f.cfg.CLOUD_ROOT, 'Named', 'a cake.png'), target = f.put(z, whole.subarray(0, 1000));
  fs.mkdirSync(path.dirname(old)); fs.writeFileSync(old, whole);
  f.catalog.remember(['a'], path.relative(f.cfg.CLOUD_ROOT, old));
  f.began(a, { from: old, to: target });
  let result = await f.organize('flat');
  assert.deepEqual([result.count, result.conflicts, result.done], [0, 1, 0]);
  assert.equal(fs.statSync(target).size, 1000);
  f.records.pop();                                                          // nobody's any more
  result = await f.organize('flat');
  assert.deepEqual([result.count, result.conflicts, result.done], [1, 0, 1]);
  assert.equal(fs.readFileSync(target).equals(whole), true);
});

test('a leftover that is given an owner, or other contents, after the preview is left alone', async (t) => {
  const whole = randomBytes(2 * MB);
  for (const change of [(f, a) => f.catalog.remember(['someone'], path.relative(f.cfg.CLOUD_ROOT, f.file(a, 'source-date'))), (f, a) => fs.writeFileSync(f.file(a, 'source-date'), 'new contents')]) {
    const a = picture('a'), f = open(t, [a]); f.put(a, whole); f.began(a); f.put(a, whole.subarray(0, 1000), 'source-date');
    const p = await f.api.preview('source-date'); assert.equal(p.count, 1);
    change(f, a);
    const before = fs.readFileSync(f.file(a, 'source-date')), lines = f.rows().length;
    f.api.start('source-date', p.previewId); const result = await f.finish();
    assert.equal(result.done, 0); assert.equal(result.failed, 1); assert.match(result.message, /Destination already exists\. Both files were left in place\./);
    assert.equal(fs.readFileSync(f.file(a, 'source-date')).equals(before), true);
    assert.equal(f.rows().length, lines);
  }
});

test('an empty or matching file that appears during the move is not taken for a leftover', async (t) => {
  const a = picture('a'), f = open(t, [a]), old = f.put(a, 'original contents'), append = fs.promises.appendFile;
  for (const raced of ['', 'original']) {
    fs.promises.appendFile = async (...args) => { const r = await append.apply(fs.promises, args); if (args[0] === f.journal) f.put(a, raced, 'source-date'); return r; };
    try { const result = await f.organize(); assert.equal(result.done, 0); assert.equal(result.failed, 1); } finally { fs.promises.appendFile = append; }
    assert.equal(fs.readFileSync(f.file(a, 'source-date'), 'utf8'), raced);
    assert.equal(fs.readFileSync(old, 'utf8'), 'original contents');
    assert.deepEqual(f.all().filter((n) => n.endsWith(PART)), []);
    fs.unlinkSync(f.file(a, 'source-date')); fs.unlinkSync(f.journal);
  }
});

test('undo still refuses what an interrupted move of 2.12.0 left unconfirmed, and does nothing to files under the old name', async (t) => {
  const a = picture('a'), f = open(t, [a]), whole = randomBytes(2 * MB), old = f.put(a, whole);
  f.began(a); f.put(a, whole.subarray(0, 1000), 'source-date');
  let result = await f.undo();
  assert.equal(result.done, 0); assert.equal(result.failed, 1); assert.equal(f.rows().length, 1);
  assert.match(result.message, /could not verify ownership/);
  assert.equal(fs.statSync(f.file(a, 'source-date')).size, 1000);
  assert.equal((await f.organize()).done, 1);
  fs.mkdirSync(path.dirname(old), { recursive: true }); fs.writeFileSync(old, whole.subarray(0, 1000));
  result = await f.undo();
  assert.equal(result.done, 0); assert.equal(result.failed, 2);
  assert.equal(fs.statSync(old).size, 1000);
  assert.equal(fs.readFileSync(f.file(a, 'source-date')).equals(whole), true);
});

test('an undo that is cut off leaves nothing half done under the old name either', async (t) => {
  const a = picture('a'), f = open(t, [a]), whole = randomBytes(2 * MB), old = f.put(a, whole);
  await f.organize();
  const rename = fs.promises.rename, copyFile = fs.promises.copyFile, named = [];
  fs.promises.copyFile = async (from, to, ...rest) => { named.push(to); return copyFile.call(fs.promises, from, to, ...rest); };
  try { assert.equal((await f.undo()).done, 1); } finally { fs.promises.copyFile = copyFile; fs.promises.rename = rename; }
  assert.deepEqual(named, [old + PART]);
  assert.deepEqual(f.all(), [old]);
  assert.equal(fs.readFileSync(old).equals(whole), true);
});

test('on a drive where a rename cannot take the place of a file, files are organized, resumed and put back all the same', async (t) => {
  const recs = [picture('a'), picture('b'), picture('c')], f = open(t, recs), data = recs.map(() => randomBytes(5000)), real = { ...fs.promises };
  t.after(() => Object.assign(fs.promises, { rename: real.rename, unlink: real.unlink }));
  const refused = (code) => { throw Object.assign(new Error(code + ': refused'), { code }); }, inCloud = (file) => file.startsWith(f.cfg.CLOUD_ROOT);
  recs.forEach((rec, i) => f.put(rec, data[i]));
  f.began(recs[1]); f.put(recs[1], data[1].subarray(0, 900), 'source-date');            // cut short by 2.12.0
  fs.promises.rename = async (from, to) => (inCloud(to) && fs.existsSync(to) ? refused('EEXIST') : real.rename(from, to));
  // The empty file that holds the first name cannot be taken away either.
  const claim = f.file(recs[0], 'source-date');
  fs.promises.unlink = async (file) => (file === claim ? refused('EBUSY') : real.unlink(file));
  const first = await f.organize();
  assert.deepEqual([first.done, first.failed], [2, 1]);
  assert.equal(fs.statSync(claim).size, 0);
  assert.equal(fs.readFileSync(f.file(recs[0], 'flat')).equals(data[0]), true);
  fs.promises.unlink = real.unlink;
  const second = await f.organize();
  assert.deepEqual([second.done, second.failed], [1, 0], second.message);
  recs.forEach((rec, i) => assert.equal(fs.readFileSync(f.file(rec, 'source-date')).equals(data[i]), true));
  assert.equal(f.all().length, 3);
  const undone = await f.undo();
  assert.equal(undone.failed, 0, undone.message);
  recs.forEach((rec, i) => assert.equal(fs.readFileSync(f.file(rec, 'flat')).equals(data[i]), true));
  assert.equal(f.all().length, 3);
});

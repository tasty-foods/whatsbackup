// The backup check asks the cloud folder itself. These tests hold it to doing
// that without re-reading the whole library every two minutes, to telling
// "not checked yet" apart from "only on this PC", and to reporting how a sweep
// is getting on without walking the library.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

function fixture(t, { cloudThere = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cfg = { CLOUD_ROOT: path.join(root, 'cloud'), IMAGES_DIR: path.join(root, 'local'), LOCAL_VIDEO_DIR: path.join(root, 'local'), FILES_DIR: path.join(root, 'local') };
  cfg.VIDEO_DIR = path.join(cfg.CLOUD_ROOT, 'Videos');
  if (cloudThere) fs.mkdirSync(path.join(cfg.CLOUD_ROOT, 'Images'), { recursive: true });
  fs.mkdirSync(cfg.IMAGES_DIR);
  const records = [];
  let now = Date.now(), listed = 0;
  // Every stat of a record's file (local or cloud), counted; the drive root is not a record.
  const stats = [];
  let failStat = null;
  const promises = { ...fs.promises, stat: async (p) => {
    if (path.resolve(p) !== path.resolve(cfg.CLOUD_ROOT)) stats.push(p);
    if (failStat && failStat(p)) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    return fs.promises.stat(p);
  } };
  const fakeFs = { ...fs, promises };
  const store = { hiddenIds: () => new Set(), listRecords: () => { listed++; return records; }, get: (id) => records.find((r) => r.id === id) || null };
  const timers = [];
  const sandbox = {
    module: { exports: {} }, console: { log() {}, error() {}, warn() {} }, setImmediate, clearTimeout, setInterval,
    setTimeout: (fn) => { timers.push(fn); return { unref() {} }; },
    Date: class extends Date { static now() { return now; } },
    require: (name) => name === './config' ? cfg : name === './cloud-catalog' ? { pathFor: rec => rec.cloudFile || null } : name === './storage-layout' ? require('../src/storage-layout') : name === './cloud-io' ? require('../src/cloud-io') : name === './store' ? store : name === 'fs' ? fakeFs : require(name),
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/backup.js'), 'utf8'), sandbox);
  function add(id, contents = 'complete image') {
    const rec = { id, kind: 'image', filename: id + '.jpg', size: Buffer.byteLength(contents) };
    records.push(rec); fs.writeFileSync(path.join(cfg.IMAGES_DIR, rec.filename), contents);
    return rec;
  }
  return {
    api: sandbox.module.exports, cfg, records, add, stats, timers,
    listed: () => listed, failStats: (fn) => { failStat = fn; },
    advance: (ms) => { now += ms; },
    cloud: (rec) => path.join(cfg.CLOUD_ROOT, 'Images', rec.filename),
  };
}

test('after a sweep, a status read two minutes later stats no file, and later one stat per backed-up file', async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 50; i++) f.add('p' + i);
  await f.api.sweep();
  f.advance(121000);
  f.stats.length = 0;
  let s = await f.api.status();
  assert.equal(s.onCloud, 50);
  assert.equal(f.stats.length, 0);
  // Past the time a "yes" is trusted: one look at each verified copy, not three.
  f.advance(36 * 60 * 1000);
  s = await f.api.status();
  assert.equal(s.onCloud, 50);
  assert.equal(f.stats.length, 50);
});

test('a new item is checked on its own, without walking the library', async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 300; i++) f.add('p' + i);
  await f.api.sweep();
  const fresh = [f.add('n1'), f.add('n2'), f.add('n3')];
  const listedBefore = f.listed();
  f.stats.length = 0;
  for (const r of fresh) f.api.nudge(r);
  assert.equal(f.timers.length > 0, true);
  await f.timers.pop()();
  assert.equal(f.listed(), listedBefore);
  const touched = new Set(f.stats.map((p) => path.basename(p).split('.')[0]));
  assert.deepEqual([...touched].sort(), ['n1', 'n2', 'n3']);
  assert.equal(fs.existsSync(f.cloud(fresh[0])), true);
});

test('an import that does not say what it saved checks only records never checked', async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 20; i++) f.add('p' + i);
  await f.api.sweep();
  f.add('imported');
  f.stats.length = 0;
  f.api.nudge();
  await f.timers.pop()();
  assert.deepEqual([...new Set(f.stats.map((p) => path.basename(p).split('.')[0]))], ['imported']);
});

test('started with the cloud drive away: nothing is "only on this PC", everything is "not checked yet"', async (t) => {
  const f = fixture(t, { cloudThere: false });
  f.add('a'); f.add('b');
  const s = await f.api.status();
  assert.equal(s.available, false);
  assert.equal(s.onlyHere, 0);
  assert.equal(s.unknown, 2);
  assert.deepEqual([...s.onlyHereIds], []);
});

test('the drive leaving mid-sweep does not turn the rest into failures or "not backed up"', async (t) => {
  const f = fixture(t);
  const recs = [];
  for (let i = 0; i < 6; i++) recs.push(f.add('p' + i));
  await f.api.sweep();
  assert.equal((await f.api.status()).onCloud, 6);
  // A manual sweep: the drive answers for a moment, then disappears.
  let seen = 0;
  const parked = f.cfg.CLOUD_ROOT + '-away';
  f.failStats((p) => {
    if (!p.startsWith(f.cfg.CLOUD_ROOT + path.sep)) return false;
    if (++seen === 3 && fs.existsSync(f.cfg.CLOUD_ROOT)) fs.renameSync(f.cfg.CLOUD_ROOT, parked);
    return false;
  });
  const result = await f.api.sweep();
  assert.ok(result.failed <= 1, 'at most one item may fail before the sweep notices the drive is gone');
  f.failStats(null);
  const s = await f.api.status();
  assert.equal(s.available, false);
  assert.equal(s.onCloud, 6);
  assert.equal(s.onlyHere, 0);
});

test('a drive answering with errors keeps the last answer', async (t) => {
  const f = fixture(t);
  const rec = f.add('a');
  await f.api.sweep();
  f.advance(36 * 60 * 1000);
  f.failStats((p) => p.startsWith(f.cfg.CLOUD_ROOT + path.sep));
  assert.equal(await f.api.onCloud(rec), true);
});

test('progress reports a running sweep without walking the library', async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 5; i++) f.add('p' + i);
  assert.equal(f.api.progress().running, false);
  const running = f.api.sweep();
  const listedBefore = f.listed();
  const p = f.api.progress();
  assert.equal(p.running, true);
  assert.equal(f.listed(), listedBefore);
  await running;
  const done = f.api.progress();
  assert.deepEqual([done.running, done.done, done.total, done.copied, done.failed], [false, 5, 5, 5, 0]);
  assert.ok(done.startedAt > 0);
  assert.equal(done.lastError, null);
});

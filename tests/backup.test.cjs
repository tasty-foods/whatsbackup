const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-test-'));
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.ok(path.basename(root).startsWith('whatsbackup-test-'));
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const cfg = { CLOUD_ROOT: path.join(root, 'cloud'), IMAGES_DIR: path.join(root, 'local'), LOCAL_VIDEO_DIR: path.join(root, 'local'), FILES_DIR: path.join(root, 'local') };
  cfg.VIDEO_DIR = path.join(cfg.CLOUD_ROOT, 'Videos');
  fs.mkdirSync(path.join(cfg.CLOUD_ROOT, 'Images'), { recursive: true });
  fs.mkdirSync(cfg.IMAGES_DIR);
  const records = [], labels = new Map();
  const dbFile = path.join(root, 'paths.db');
  const { DatabaseSync } = require('node:sqlite');
  let db = new DatabaseSync(dbFile);
  const catalog = { ...require('../src/cloud-catalog').createCatalog(() => db), evidence: rec => labels.get(rec.id) || {} };
  function reopen() { db.close(); db = new DatabaseSync(dbFile); }
  // The parent fixture cleanup runs first, so close database handles there.

  let now = Date.now();
  const sandbox = { module: { exports: {} }, console, setTimeout, clearTimeout, setInterval, setImmediate, Date: class extends Date { static now() { return now; } }, require: name => name === './config' ? cfg : name === './cloud-catalog' ? catalog : name === './cloud-io' ? require('../src/cloud-io') : name === './storage-layout' ? require('../src/storage-layout') : name === './store' ? { hiddenIds: () => new Set(), listRecords: () => records, get: id => records.find(r => r.id === id) } : require(name) };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/backup.js'), 'utf8'), sandbox);
  function add(id, contents = 'complete image') {
    const rec = { id, kind: 'image', filename: id + '.jpg', size: Buffer.byteLength(contents) };
    records.push(rec); fs.writeFileSync(path.join(cfg.IMAGES_DIR, rec.filename), contents);
    return rec;
  }
  return { api: sandbox.module.exports, cfg, records, add, labels, catalog, reopen, advance: ms => { now += ms; }, cloud: rec => path.join(cfg.CLOUD_ROOT, 'Images', rec.filename) };
}

test('pCloud originals and matches from other sources are not uploaded again', async t => {
  const f = fixture(t);
  const photo = f.add('original'), alias = f.add('duplicate'), other = f.add('new');
  photo.source = 'pcloud';
  alias.alsoFrom = { pcloud: 'renamed.jpg' };
  assert.equal(f.api.cloudPathFor(photo), null);
  assert.equal((await f.api.sweep()).copied, 1);
  assert.equal(fs.existsSync(f.cloud(photo)), false);
  assert.equal(fs.existsSync(f.cloud(alias)), false);
  assert.equal(fs.existsSync(f.cloud(other)), true);
});

test('rejects a partial cloud copy and repairs it on demand', async t => {
  const f = fixture(t), rec = f.add('one');
  fs.writeFileSync(f.cloud(rec), 'part');
  assert.equal(await f.api.onCloud(rec), false);
  const result = await f.api.sweep();
  assert.equal(result.copied, 1);
  assert.equal(result.failed, 0);
  assert.equal(fs.readFileSync(f.cloud(rec), 'utf8'), 'complete image');
  assert.equal(fs.existsSync(f.cloud(rec) + '.whatsbackup-part'), false);
});

test('positive checks expire after the next full sweep is due and a manual sweep rechecks immediately', async t => {
  const f = fixture(t), rec = f.add('one');
  await f.api.sweep();
  fs.unlinkSync(f.cloud(rec));
  assert.equal(await f.api.onCloud(rec), true);
  f.advance(36 * 60 * 1000);                          // a "yes" is trusted until the next full sweep
  assert.equal(await f.api.onCloud(rec), false);
  await f.api.sweep();
  fs.unlinkSync(f.cloud(rec));
  assert.equal((await f.api.sweep()).copied, 1);
});

test('reports a missing original rather than silently succeeding', async t => {
  const f = fixture(t), rec = f.add('missing');
  fs.unlinkSync(path.join(f.cfg.IMAGES_DIR, rec.filename));
  const result = await f.api.sweep();
  assert.equal(result.failed, 1);
  assert.equal((await f.api.status()).onlyHere, 1);
});

test('cloud membership includes every missing item beyond 2000 records', async t => {
  const f = fixture(t);
  for (let i = 0; i < 2005; i++) f.records.push({ id: String(i), filename: i + '.jpg', kind: 'image', size: 20 });
  let yielded = false; setImmediate(() => { yielded = true; });
  const result = await f.api.status();
  assert.equal(yielded, true, 'Cloud checks must let the capture engine handle other events');
  assert.equal(result.onlyHere, 2005);
  assert.equal(result.onlyHereIds.length, 2005);
});

test('concurrent backup requests share the sweep lock before any disk operation', async t => {
  const f = fixture(t); f.add('one');
  const results = await Promise.all([f.api.sweep(), f.api.sweep()]);
  assert.equal(results.filter(r => r.copied === 1).length, 1);
  assert.equal(results.filter(r => r.error === 'already running').length, 1);
});

test('an unavailable cloud folder is not created by a status read', async t => {
  const f = fixture(t);
  f.cfg.CLOUD_ROOT = path.join(f.cfg.CLOUD_ROOT, 'unmounted');
  assert.equal(await f.api.available(), false);
  assert.equal(fs.existsSync(f.cfg.CLOUD_ROOT), false);
});

test('while the cloud folder is away the last known copies still count, and are checked again when it returns', async t => {
  const f = fixture(t), one = f.add('one'), two = f.add('two');
  await f.api.sweep();
  assert.equal((await f.api.status()).onCloud, 2);
  // The drive drops off.
  const parked = f.cfg.CLOUD_ROOT + '-away';
  fs.renameSync(f.cfg.CLOUD_ROOT, parked);
  f.advance(31000);                                   // the availability probe looks again
  let s = await f.api.status();
  assert.deepEqual([s.available, s.onCloud, s.onlyHere], [false, 2, 0]);
  f.advance(150000);                                  // well past how long a "yes" is trusted
  s = await f.api.status();
  assert.deepEqual([s.available, s.onCloud, s.onlyHere], [false, 2, 0]);
  assert.deepEqual([...s.onlyHereIds], []);         // spread: the array comes from the sandbox's realm
  // Back again, one copy gone meanwhile: the folder is asked once more.
  fs.renameSync(parked, f.cfg.CLOUD_ROOT);
  fs.unlinkSync(f.cloud(two));
  f.advance(31000);
  s = await f.api.status();
  assert.deepEqual([s.available, s.onCloud, s.onlyHere], [true, 1, 1]);
  assert.deepEqual([...s.onlyHereIds], [two.id]);
  assert.equal(await f.api.onCloud(one), true);
});

test('two status requests at once share one walk of the library', async t => {
  const f = fixture(t);
  for (let i = 0; i < 300; i++) f.add('p' + i);
  const [a, b, counts] = await Promise.all([f.api.status(), f.api.status(), f.api.status({ ids: false })]);
  assert.equal(a, b);                                 // the same answer object, read once
  assert.equal(a.onlyHere, 300);
  assert.equal(counts.onlyHereIds, undefined);
  assert.notEqual(await f.api.status(), a);           // a later request reads afresh
});
test('content copies keep their actual location across label edits, restarts and switching layouts', async t => {
  const f = fixture(t), rec = f.add('photo');
  f.cfg.CLOUD_LAYOUT = 'content';
  f.labels.set(rec.id, { label:{caption:'Red delivery van'}, album:'Deliveries' });
  const result = await f.api.sweep();
  assert.equal(result.failed,0); assert.equal(result.copied,1);
  const first = await f.api.existingCloudPathFor(rec);
  assert.ok(first.includes('Red delivery van')); assert.equal(path.basename(path.dirname(first)), 'Deliveries');
  f.reopen();
  f.labels.set(rec.id,{ label:{caption:'Van at the loading dock'}, album:'Warehouse' });
  assert.equal(await f.api.existingCloudPathFor(rec),first);
  fs.unlinkSync(path.join(f.cfg.IMAGES_DIR,rec.filename));
  f.api.labelReady(rec.id);
  assert.equal((await f.api.sweep({ids:[rec.id]})).failed,0);
  const moved = await f.api.existingCloudPathFor(rec);
  assert.ok(moved.includes('Van at the loading dock')); assert.equal(fs.existsSync(first),false);
  assert.equal(fs.readFileSync(moved,'utf8'),'complete image');
  f.cfg.CLOUD_LAYOUT = 'flat'; f.reopen();
  assert.equal(await f.api.localPathFor(rec),moved);
});

test('a partial legacy cloud file cannot be reused as an original to make a new semantic backup', async t => {
  const f = fixture(t), rec = f.add('short');
  f.cfg.CLOUD_LAYOUT = 'content';
  fs.unlinkSync(path.join(f.cfg.IMAGES_DIR,rec.filename)); fs.writeFileSync(f.cloud(rec),'cut');
  const s = await f.api.sweep(); assert.equal(s.failed,1); assert.equal(s.copied,0);
  assert.equal(f.catalog.pathFor(rec),null);
  assert.equal(await f.api.onCloud(rec,{fresh:true}),false);
});

test('a different existing file is never overwritten or marked backed up, even when the byte count matches', async t => {
  const f = fixture(t), rec = f.add('conflict');
  f.cfg.CLOUD_LAYOUT = 'content';
  const target = f.api.cloudPathFor(rec);
  fs.mkdirSync(path.dirname(target),{recursive:true});
  fs.writeFileSync(target,'X'.repeat(rec.size));
  const s = await f.api.sweep();
  assert.equal(s.failed,1); assert.equal(s.copied,0); assert.equal(f.catalog.pathFor(rec),null);
  assert.equal(fs.readFileSync(target,'utf8'),'X'.repeat(rec.size));
});

test('interrupted automatic rename resumes from a checked destination and leaves legacy copies alone', async t => {
  const f = fixture(t), rec = f.add('resume'), legacy = f.add('legacy');
  f.cfg.CLOUD_LAYOUT = 'content';
  fs.writeFileSync(f.cloud(legacy),'complete image');
  await f.api.sweep();
  const first = await f.api.existingCloudPathFor(rec);
  f.labels.set(rec.id,{label:{caption:'Blue van in the warehouse'}});
  f.api.labelReady(rec.id); f.api.labelReady(legacy.id);
  const unlink = fs.promises.unlink;
  try {
    fs.promises.unlink = async file => { if (file === first) throw Error('Drive busy'); return unlink(file); };
    assert.equal((await f.api.sweep()).failed,1);
  } finally { fs.promises.unlink = unlink; }
  const next = await f.api.existingCloudPathFor(rec);
  assert.ok(next.includes('Blue van')); assert.equal(fs.existsSync(first),true);
  f.reopen(); assert.equal((await f.api.sweep()).failed,0);
  assert.equal(fs.existsSync(first),false); assert.equal(await f.api.existingCloudPathFor(legacy),f.cloud(legacy));
  assert.equal(fs.readFileSync(next,'utf8'),'complete image');
});

test('case-only changes to cloud names never unlink the only copy on Windows', {skip:process.platform !== 'win32'}, async t => {
  const f = fixture(t), rec = f.add('case');
  f.cfg.CLOUD_LAYOUT = 'content';
  f.labels.set(rec.id,{label:{caption:'Truck with BOXES'}});
  await f.api.sweep(); const from = await f.api.existingCloudPathFor(rec);
  fs.unlinkSync(path.join(f.cfg.IMAGES_DIR,rec.filename));
  f.labels.set(rec.id,{label:{caption:'Truck with boxes'}});
  f.api.labelReady(rec.id);
  assert.equal((await f.api.sweep()).failed,0);
  assert.equal(fs.readFileSync(from,'utf8'),'complete image');
});
test('automatic naming never adopts an identical file that already occupied the new destination', async t => {
  const f = fixture(t), rec = f.add('identical');
  f.cfg.CLOUD_LAYOUT = 'content'; await f.api.sweep();
  const ours = await f.api.existingCloudPathFor(rec);
  f.labels.set(rec.id,{label:{caption:'A forklift at the dock'}});
  const occupied = path.join(f.cfg.CLOUD_ROOT,require('../src/storage-layout').cloudRelative(rec,'content',f.labels.get(rec.id)));
  fs.mkdirSync(path.dirname(occupied),{recursive:true}); fs.copyFileSync(ours,occupied);
  f.api.labelReady(rec.id); assert.equal((await f.api.sweep()).failed,1);
  assert.equal(await f.api.existingCloudPathFor(rec),ours);
  f.labels.set(rec.id,{label:{caption:'Another view of a forklift'}});
  f.api.labelReady(rec.id); assert.equal((await f.api.sweep()).failed,0);
  assert.equal(fs.readFileSync(occupied,'utf8'),'complete image');
});

// The regular backup sweep: a file cut short on this PC must not cost the
// whole copy in the cloud, an item set aside meanwhile is not a failure, and
// a pass with nothing to do looks at each file once.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function open(t, records, layout = 'content') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-fix-sweep-')), cloud = path.join(root, 'cloud');
  fs.mkdirSync(cloud); fs.mkdirSync(path.join(root, 'data')); fs.mkdirSync(path.join(root, 'media', 'images'), { recursive: true }); fs.mkdirSync(path.join(root, 'media', 'videos'));
  fs.writeFileSync(path.join(root, 'data', 'settings.json'), JSON.stringify({ cloudRoot: cloud, cloudLayout: layout, cloudLayoutChosen: true, setupComplete: true }));
  fs.writeFileSync(path.join(root, 'data', 'index.ndjson'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  process.env.WB_HOME = root; delete process.env.WA_CLOUD_DIR;
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/]/.test(k)) delete require.cache[k];
  const log = console.log, said = []; console.log = (...a) => said.push(a.join(' '));
  const store = require('../src/store'); store.ensureDirs(); store.loadAll();
  const backup = require('../src/backup'), catalog = require('../src/cloud-catalog');
  t.after(() => { console.log = log; require('../src/messages').close(); fs.rmSync(root, { recursive: true, force: true }); });
  const local = (rec) => path.join(root, 'media', rec.kind === 'video' ? 'videos' : 'images', rec.filename);
  for (const rec of records) fs.writeFileSync(local(rec), 'W'.repeat(rec.size));
  return { root, cloud, store, backup, catalog, said, local, get: (rec) => store.get(rec.id) };
}
const picture = (id, extra = {}) => ({ id, ts: 1700000000000, kind: 'image', chat: 'Mum', filename: id + '.jpg', size: 1000, ...extra });
// Runs with every look at a file counted, and slowed down when asked.
async function watched(f, run, wait = 0) {
  const seen = { cloud: 0, local: 0, lookups: 0 }, undo = [];
  for (const name of ['stat', 'lstat']) {
    const real = fs.promises[name];
    fs.promises[name] = async (p, ...rest) => {
      const there = String(p).startsWith(f.cloud + path.sep);
      if (there || String(p).startsWith(path.join(f.root, 'media'))) seen[there ? 'cloud' : 'local']++;
      if (there && wait) await new Promise((r) => setTimeout(r, wait));
      return real.call(fs.promises, p, ...rest);
    };
    undo.push(() => { fs.promises[name] = real; });
  }
  const real = f.catalog.pathFor; f.catalog.pathFor = (rec) => { seen.lookups++; return real(rec); };
  undo.push(() => { f.catalog.pathFor = real; });
  try { await run(); } finally { undo.forEach((u) => u()); }
  return seen;
}

for (const layout of ['flat', 'source-date', 'content']) {
  test(`a file cut short on this PC never replaces the whole copy in the cloud, and is reported once (${layout})`, async (t) => {
    const rec = picture('p1'), f = open(t, [rec], layout);
    assert.equal((await f.backup.sweep()).copied, 1);
    const copy = await f.backup.existingCloudPathFor(f.get(rec));
    fs.writeFileSync(f.local(rec), 'W'.repeat(400));
    const first = await f.backup.sweep();
    assert.equal(fs.statSync(copy).size, 1000);
    assert.equal(first.copied, 0); assert.equal(first.failed, 1);
    assert.match(f.backup.progress().lastError, /on this PC is incomplete\. Its whole copy in the cloud folder was kept/);
    assert.equal((await f.backup.sweep()).failed, 0);                    // said once per start
    assert.equal((await f.backup.status()).onCloud, 1);
    // Repaired, then damaged again: that is news.
    fs.writeFileSync(f.local(rec), 'W'.repeat(1000));
    assert.equal((await f.backup.sweep()).failed, 0);
    fs.writeFileSync(f.local(rec), '');
    assert.equal((await f.backup.sweep()).failed, 1);
    assert.equal(fs.statSync(copy).size, 1000);
  });
}

test('a file whose size changed for a good reason is still copied as before', async (t) => {
  // Neither side has the size on the record: the file on this PC counts.
  const rec = picture('p1', { size: 1000 }), f = open(t, [rec], 'flat');
  await f.backup.sweep();
  const copy = await f.backup.existingCloudPathFor(f.get(rec));
  fs.writeFileSync(f.local(rec), 'N'.repeat(700)); fs.writeFileSync(copy, 'W'.repeat(400));
  assert.equal((await f.backup.sweep()).copied, 1);
  assert.equal(fs.statSync(copy).size, 700);
  // A longer file on this PC replaces the shorter copy.
  fs.writeFileSync(copy, 'W'.repeat(1000)); fs.writeFileSync(f.local(rec), 'N'.repeat(1500));
  assert.equal((await f.backup.sweep()).copied, 1);
  assert.equal(fs.statSync(copy).size, 1500);
});

test('an item set aside or removed while the sweep is under way is not a missing original', async (t) => {
  const recs = Array.from({ length: 30 }, (_, i) => picture('m' + i, { ts: 1700000000000 - i })), f = open(t, recs);
  const cleanup = require('../src/cleanup');
  await f.backup.sweep();
  let aside;
  await watched(f, async () => {
    const run = f.backup.sweep();
    aside = await cleanup.quarantine(['m29', 'm28'], 'chosen');
    assert.equal((await run).failed, 0);
  }, 8);
  assert.equal(aside.moved, 2);
  assert.equal(f.backup.progress().lastError, null);
  // A file that is really gone is still reported.
  fs.unlinkSync(f.local(recs[3])); fs.unlinkSync(await f.backup.existingCloudPathFor(f.get(recs[3])));
  assert.equal((await f.backup.sweep()).failed, 1);
  assert.match(f.backup.progress().lastError, /An original file is missing/);
});

test('a pass with nothing to do looks at each file once in each place', async (t) => {
  const recs = [...Array.from({ length: 20 }, (_, i) => picture('p' + i)), ...Array.from({ length: 5 }, (_, i) => picture('v' + i, { kind: 'video', filename: 'v' + i + '.mp4' }))];
  const f = open(t, recs);
  assert.equal((await f.backup.sweep()).copied, 25);
  // Videos kept only in the cloud folder: nothing here to compare with.
  fs.unlinkSync(f.local(recs[24]));
  const seen = await watched(f, async () => assert.equal((await f.backup.sweep()).failed, 0));
  assert.equal(seen.cloud, 25);
  assert.equal(seen.local, 25);
  assert.equal(seen.lookups, 25);
});

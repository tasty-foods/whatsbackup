// Clean up after an interruption: a log line cut short, or an item logged as
// set aside whose file never moved.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const picture = (id, extra = {}) => ({ id, ts: 1700000000000, kind: 'image', chat: 'Mum', filename: id + '.jpg', size: 500, ...extra });
function open(t, records, { cloud = false, fill = (rec) => Buffer.alloc(rec.size, rec.id) } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-fix-cleanup-')), drive = path.join(root, 'cloud');
  fs.mkdirSync(path.join(root, 'data')); fs.mkdirSync(path.join(root, 'media', 'images'), { recursive: true });
  if (cloud) fs.mkdirSync(drive);
  fs.writeFileSync(path.join(root, 'data', 'settings.json'), JSON.stringify({ cloudRoot: cloud ? drive : '', cloudLayout: 'flat', cloudLayoutChosen: true, setupComplete: true }));
  fs.writeFileSync(path.join(root, 'data', 'index.ndjson'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  process.env.WB_HOME = root; delete process.env.WA_CLOUD_DIR;
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/]/.test(k)) delete require.cache[k];
  const quiet = console.log; console.log = () => {};
  const store = require('../src/store'); store.ensureDirs(); store.loadAll();
  const cleanup = require('../src/cleanup');
  t.after(async () => {
    console.log = quiet; cleanup.shutdown();
    for (let i = 0; cleanup.exactStatus().running && i < 400; i++) await new Promise((r) => setTimeout(r, 5));
    require('../src/messages').close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const local = (rec) => path.join(root, 'media', 'images', rec.filename);
  for (const rec of records) fs.writeFileSync(local(rec), fill(rec));
  return { root, drive, store, cleanup, local, log: path.join(root, 'quarantine', 'manifest.ndjson'), aside: () => fs.readdirSync(path.join(root, 'quarantine')).filter((n) => n !== 'manifest.ndjson') };
}

test('an item set aside after a log line was cut short is listed and can be restored', async (t) => {
  const [a, b, c] = ['a', 'b', 'c'].map((id) => picture(id)), f = open(t, [a, b, c]);
  assert.equal((await f.cleanup.quarantine(['a'], 'chosen')).moved, 1);
  fs.appendFileSync(f.log, '{"op":"in","id":"zz');                         // the PC went off here
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/]cleanup/.test(k)) delete require.cache[k];
  const cleanup = require('../src/cleanup');
  assert.equal((await cleanup.quarantine(['b', 'c'], 'chosen')).moved, 2);
  assert.deepEqual(cleanup.list().items.map((i) => i.id).sort(), ['a', 'b', 'c']);
  assert.equal((await cleanup.restore(['b'])).restored, 1);
  assert.equal(fs.existsSync(f.local(b)), true);
  assert.equal(fs.readFileSync(f.log, 'utf8').split('\n').filter((l) => !l).length, 1);   // no blank lines added
});

test('a write to the log that fails half way does not swallow the next one either', async (t) => {
  const f = open(t, [picture('a'), picture('b')]), real = fs.promises.appendFile;
  let first = true;
  fs.promises.appendFile = async (file, text, ...rest) => {
    if (first && String(file).endsWith('manifest.ndjson')) { first = false; await real.call(fs.promises, file, text.slice(0, 20)); throw new Error('ENOSPC: no space left on device'); }
    return real.call(fs.promises, file, text, ...rest);
  };
  try { assert.equal((await f.cleanup.quarantine(['a'], 'chosen')).moved, 0); } finally { fs.promises.appendFile = real; }
  assert.equal((await f.cleanup.quarantine(['b'], 'chosen')).moved, 1);
  assert.deepEqual(f.cleanup.list().items.map((i) => i.id), ['b']);
});

test('"Delete forever" refuses while the original never left its folder, and works once it was restored and set aside', async (t) => {
  const f = open(t, [picture('a'), picture('b')]);
  await f.cleanup.quarantine(['a', 'b'], 'chosen');
  const entries = f.cleanup.list().items, payload = (id) => path.join(f.root, 'quarantine', entries.find((e) => e.id === id).filename);
  fs.renameSync(payload('a'), f.local(picture('a')));                       // stopped before the move
  fs.linkSync(payload('b'), f.local(picture('b')));                         // stopped half way through it
  const result = await f.cleanup.purge(['a', 'b']);
  assert.equal(result.removed, 0);
  for (const failed of result.failed) assert.match(failed.error, /still in its original folder/);
  for (const id of ['a', 'b']) { assert.equal(fs.existsSync(f.local(picture(id))), true); assert.equal(f.store.get(id).purged, undefined); }
  assert.equal((await f.cleanup.restore(['a', 'b'])).restored, 2);
  assert.equal((await f.cleanup.quarantine(['a', 'b'], 'chosen')).moved, 2);
  assert.equal((await f.cleanup.purge(['a', 'b'])).removed, 2);
  assert.deepEqual(f.aside(), []);
});

test('a different file under the original name, or a deletion cut short, does not stand in the way of deleting', async (t) => {
  const f = open(t, [picture('a'), picture('b')]);
  await f.cleanup.quarantine(['a', 'b'], 'chosen');
  fs.writeFileSync(f.local(picture('a')), 'something else');
  fs.unlinkSync(path.join(f.root, 'quarantine', f.cleanup.list().items.find((e) => e.id === 'b').filename));
  assert.equal((await f.cleanup.purge(['a', 'b'])).removed, 2);
  assert.equal(fs.readFileSync(f.local(picture('a')), 'utf8'), 'something else');
});

// An item with a copy on the cloud drive, set aside. `back` puts the cloud copy
// back where it was, as if the app had been stopped before that one moved.
async function withCloudCopy(t, { back }) {
  const a = picture('a'), f = open(t, [a], { cloud: true });
  fs.mkdirSync(path.join(f.drive, 'Images')); fs.copyFileSync(f.local(a), path.join(f.drive, 'Images', a.filename));
  assert.equal((await f.cleanup.quarantine(['a'], 'chosen')).moved, 1);
  const files = f.cleanup.list().items[0].files, cloud = files.find((x) => x.from.startsWith(fs.realpathSync(f.drive)));
  assert.equal(files.length, 2);
  if (back) fs.renameSync(path.join(f.root, 'quarantine', cloud.storedName), cloud.from);
  return { ...f, a, cloud };
}

test('"Delete forever" waits for a drive that is away instead of taking its files for gone', async (t) => {
  const f = await withCloudCopy(t, { back: true }), before = f.aside();
  const drive = f.drive + '-away';
  fs.renameSync(f.drive, drive);
  const result = await f.cleanup.purge(['a']);
  assert.equal(result.removed, 0);
  assert.match(result.failed[0].error, /cannot be reached right now, so nothing was deleted/);
  assert.deepEqual(f.aside(), before);
  assert.equal(f.store.get('a').purged, undefined);
  fs.renameSync(drive, f.drive);
  assert.match((await f.cleanup.purge(['a'])).failed[0].error, /still in its original folder/);
  assert.equal((await f.cleanup.restore(['a'])).restored, 1);
  assert.equal((await f.cleanup.quarantine(['a'], 'chosen')).moved, 1);
  assert.equal((await f.cleanup.purge(['a'])).removed, 1);
  assert.deepEqual(fs.readdirSync(path.join(f.drive, 'Images')), []);
});

test('the folder around a storage folder that is away cannot say what was in it', async (t) => {
  const a = picture('a'), f = open(t, [a]);
  assert.equal((await f.cleanup.quarantine(['a'], 'chosen')).moved, 1);
  // Stopped before the PC file had moved; then "images" itself is away, "media" is not.
  fs.renameSync(path.join(f.root, 'quarantine', f.aside()[0]), f.local(a));
  const images = path.join(f.root, 'media', 'images');
  fs.renameSync(images, images + '-away');
  const result = await f.cleanup.purge(['a']);
  assert.equal(result.removed, 0);
  assert.match(result.failed[0].error, /cannot be reached right now, so nothing was deleted/);
  fs.renameSync(images + '-away', images);
  assert.ok(fs.existsSync(f.local(a)));
  assert.equal(f.cleanup.list().count, 1);
});

test('an original that cannot be looked at is not taken for gone', async (t) => {
  const f = await withCloudCopy(t, { back: true }), real = fs.promises.stat;
  fs.promises.stat = async (file, ...rest) => { if (file === f.cloud.from) throw Object.assign(new Error('EIO: i/o error, stat'), { code: 'EIO' }); return real.call(fs.promises, file, ...rest); };
  try { assert.match((await f.cleanup.purge(['a'])).failed[0].error, /cannot be reached right now/); } finally { fs.promises.stat = real; }
});

test('a folder removed from the cloud folder since then does not block deleting', async (t) => {
  const f = await withCloudCopy(t, { back: false });
  fs.rmdirSync(path.join(f.drive, 'Images'));
  assert.equal((await f.cleanup.purge(['a'])).removed, 1);
  assert.deepEqual(f.aside(), []);
});

test('a cloud folder no longer in use does not block deleting', async (t) => {
  const f = await withCloudCopy(t, { back: false });
  // Another cloud folder was chosen, and the drive of the old one is no longer there.
  fs.renameSync(f.drive, f.drive + '-old'); fs.mkdirSync(path.join(f.root, 'new'));
  require('../src/config').CLOUD_ROOT = path.join(f.root, 'new');
  assert.equal((await f.cleanup.purge(['a'])).removed, 1);
  assert.deepEqual(f.aside(), []);
});

test('an old set-aside entry without a hash is deleted by its own file, whatever has its former name', async (t) => {
  const items = ['a', 'b', 'c'].map((id) => picture(id)), f = open(t, items), folder = path.join(f.root, 'quarantine');
  fs.mkdirSync(folder, { recursive: true });
  for (const rec of items) fs.renameSync(f.local(rec), path.join(folder, 'old__' + rec.filename));
  const from = { a: f.local(items[0]), b: path.join(f.root, 'gone', 'b.jpg'), c: undefined };
  fs.writeFileSync(f.log, items.map((rec) => JSON.stringify({ op: 'in', id: rec.id, filename: 'old__' + rec.filename, from: from[rec.id], kind: 'image', bytes: rec.size, reason: '', at: 1 }) + '\n').join(''));
  fs.writeFileSync(f.local(items[0]), 'saved again since');
  assert.deepEqual(await f.cleanup.purge(['a', 'b', 'c']), { ok: true, removed: 3, failed: [] });
  assert.deepEqual(f.aside(), []);
  assert.equal(fs.readFileSync(f.local(items[0]), 'utf8'), 'saved again since');
});

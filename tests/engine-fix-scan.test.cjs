// The duplicate check that runs by itself. A new file of a size nothing else
// has cannot be a copy, so it no longer sends the check past every candidate
// (on a cloud drive) again. Everything else still does.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: wait } = require('node:timers/promises');

function open(t, options = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-fix-scan-')), cloud = path.join(home, 'cloud');
  fs.mkdirSync(cloud);
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/]/.test(k)) delete require.cache[k];
  Object.assign(process.env, { WB_HOME: home, WA_CLOUD_DIR: cloud, WB_NO_WHATSAPP: '1' });
  const quiet = { log: console.log, warn: console.warn }; console.log = console.warn = () => {};
  const cfg = require('../src/config'), cleanup = require('../src/cleanup'), store = require('../src/store');
  store.ensureDirs(); store.loadAll();
  const looked = [], real = fs.promises.stat;
  fs.promises.stat = async (file, ...rest) => { if (/\.jpg$/.test(String(file))) looked.push(path.basename(String(file))); return real.call(fs.promises, file, ...rest); };
  const settled = async () => { const end = Date.now() + 15000; do { assert.ok(Date.now() < end, 'the scan did not end'); await wait(20); } while (cleanup.exactStatus().running); };
  t.after(async () => {
    cleanup.shutdown(); await settled(); fs.promises.stat = real; Object.assign(console, quiet); delete process.env.WA_CLOUD_DIR;
    require('../src/messages').close(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  let n = 0;
  const f = { home, cloud, cfg, cleanup, store, looked,
    file: (name) => path.join(cfg.IMAGES_DIR, name),
    add(id, data, extra = {}) { const rec = { id, ts: ++n, kind: 'image', number: '123', chat: 'Shop', filename: id + '.jpg', size: Buffer.byteLength(data), ...extra }; fs.writeFileSync(f.file(rec.filename), data); store.addRecord(rec); return rec; },
    // Runs `change`, then waits until the check has dealt with it. Answers whether it went past the files again.
    async after(change) {
      const before = cleanup.exactStatus().startedAt; looked.length = 0;
      await change();
      for (let i = 0; i < 60 && (cleanup.ready().stale || i < 12); i++) await wait(10);
      await settled();
      assert.equal(cleanup.ready().stale, false);
      return cleanup.exactStatus().startedAt !== before;
    },
    copies: () => cleanup.ready().groups.flatMap((g) => g.items.map((i) => i.id)).sort() };
  f.begin = async () => { cleanup.init({ delay: 5, interval: 10, ...options }); await f.after(() => {}); };
  return f;
}

test('a new file of a size of its own is not a reason to go past every file again', async (t) => {
  const f = open(t);
  f.add('a', 'same image'); f.add('b', 'same image'); f.add('c', 'same photo'); f.add('d', 'something longer');
  await f.begin();
  assert.deepEqual(f.copies(), ['b']);
  const { token } = f.cleanup.ready();
  assert.equal(await f.after(() => f.add('e', 'a size nothing else has')), false);
  assert.equal(await f.after(() => f.add('empty', '')), false);
  assert.deepEqual(f.looked, []);
  assert.equal(f.cleanup.exactStatus().records, 6);
  assert.deepEqual(f.copies(), ['b']);
  assert.equal(f.cleanup.ready().token, token);                       // what the owner is looking at still holds
  // The next file has the size of that one, or of one seen long ago.
  assert.equal(await f.after(() => f.add('e2', 'a size nothing else has')), true);
  assert.equal(await f.after(() => f.add('d2', 'something longer')), true);
  assert.deepEqual(f.copies(), ['b', 'd2', 'e2']);
  assert.equal(f.cleanup.list().count, 0);
});

test('setting aside, restoring and deleting still lead to a new check', async (t) => {
  const f = open(t);
  f.add('a', 'same image'); f.add('b', 'same image');
  await f.begin();
  assert.equal(await f.after(() => f.cleanup.quarantine(['b'], 'chosen')), true);
  assert.deepEqual(f.copies(), []);
  assert.equal(await f.after(() => f.cleanup.restore(['b'])), true);
  assert.deepEqual(f.copies(), ['b']);
  assert.equal(await f.after(async () => { await f.cleanup.quarantine(['b'], 'chosen'); assert.equal((await f.cleanup.purge(['b'])).removed, 1); }), true);
  assert.deepEqual(f.copies(), []);
  // Also when a file of its own size arrives in the same moment.
  assert.equal(await f.after(() => { f.add('x', 'of its own size'); f.store.hide(['a']); }), true);
});

test('a drive that goes or comes back still leads to a new check', async (t) => {
  const f = open(t);
  f.add('a', 'same image'); f.add('b', 'same image');
  await f.begin();
  const away = f.cloud + '-away';
  fs.renameSync(f.cloud, away);
  assert.equal(await f.after(async () => { await f.cfg.recheckCloud(); f.add('x', 'of its own size'); }), true);
  assert.equal(f.cleanup.ready().cloudOffline, true);
  // Checked without the drive: any arrival is a reason to look again.
  assert.equal(await f.after(() => f.add('y', 'also of its own size')), true);
  fs.renameSync(away, f.cloud);
  assert.equal(await f.after(() => f.cfg.recheckCloud()), true);
  assert.deepEqual(f.copies(), ['b']);
});

test('a changed file still leads to a new check: at once when the archive knows, else within hours', async (t) => {
  const f = open(t);
  f.add('a', 'same image'); f.add('b', 'same image'); f.add('false_1@c.us_C', 'same photo', { chat: 'unknown' });
  await f.begin();
  assert.equal(await f.after(() => assert.equal(f.store.renameChat('1@c.us', 'Anna'), 1)), true);
  assert.equal(await f.after(() => { f.add('x', 'of its own size'); f.store.removeRecords(['false_1@c.us_C']); }), true);
  // Another arrival under a name that is already in a group: its file was replaced.
  assert.equal(await f.after(() => f.add('b2', 'new words in the file of b', { filename: 'b.jpg' })), true);
  assert.deepEqual(f.copies(), []);
});

test('files changed behind the back of the archive are noticed at the first arrival after six hours', async (t) => {
  const f = open(t);
  f.add('a', 'same image'); f.add('b', 'same image'); f.add('c', 'same photo');
  await f.begin();
  fs.writeFileSync(f.file('c.jpg'), 'same image');
  assert.equal(await f.after(() => f.add('x', 'of its own size')), false);
  const now = Date.now; Date.now = () => now() + 6 * 3600 * 1000 + 1000;
  t.after(() => { Date.now = now; });
  assert.equal(await f.after(() => f.add('y', 'also of its own size')), true);
  assert.deepEqual(f.copies(), ['b', 'c']);
});

test('the threads that read files end after a minute without work, and start again when needed', async (t) => {
  const threads = require('node:worker_threads'), Real = threads.Worker, running = new Set(), idle = [], later = global.setTimeout;
  threads.Worker = class extends Real { constructor(...a) { super(...a); running.add(this); this.once('exit', () => running.delete(this)); } };
  global.setTimeout = (fn, ms, ...a) => { const timer = later(fn, ms, ...a); if (ms === 60000) idle.push({ fn, timer }); return timer; };
  t.after(() => { threads.Worker = Real; global.setTimeout = later; });
  const f = open(t), end = async () => { while (f.cleanup.exactStatus().running) await wait(10); };
  for (const id of ['a', 'b', 'c', 'd']) f.add(id, 'same image');
  f.cleanup.scanExact(); await end();
  assert.equal(running.size, 2);
  // A minute later: every timer still set runs.
  for (const { fn, timer } of idle.splice(0)) if (!timer._destroyed) { clearTimeout(timer); fn(); }
  for (let i = 0; i < 100 && running.size; i++) await wait(10);
  assert.equal(running.size, 0);
  f.add('e', 'same image');
  f.cleanup.scanExact({ force: true }); await end();
  assert.equal(f.cleanup.exactStatus().phase, 'complete');
  assert.equal(f.cleanup.exactStatus().failed, 0);
  assert.equal(f.copies().length, 4);
});

test('a stopped check, or one that could not read a file, is done again at the next arrival', async (t) => {
  const f = open(t);
  f.add('a', 'same image'); f.add('b', 'same image');
  await f.begin();
  f.cleanup.scanExact(); f.cleanup.stopExact(); await f.after(() => {});
  assert.equal(f.cleanup.ready().phase, 'cancelled');
  assert.equal(await f.after(() => f.add('x', 'of its own size')), true);
  assert.deepEqual(f.copies(), ['b']);
});

test('a check during which files were away is done again at the next arrival, but not before', async (t) => {
  const f = open(t);
  f.add('a', 'same image'); f.add('b', 'same image');
  fs.renameSync(f.cfg.IMAGES_DIR, f.cfg.IMAGES_DIR + '-away'); fs.mkdirSync(f.cfg.IMAGES_DIR);
  await f.begin();
  assert.equal(f.cleanup.exactStatus().missing, 2);
  assert.deepEqual(f.copies(), []);
  // The drive stays away and nothing arrives: checked once, not over and over.
  const first = f.cleanup.exactStatus().startedAt;
  await wait(200);
  assert.equal(f.cleanup.exactStatus().startedAt, first);
  assert.equal(await f.after(() => f.add('x', 'of its own size')), true);
  for (const name of ['a.jpg', 'b.jpg']) fs.renameSync(path.join(f.cfg.IMAGES_DIR + '-away', name), f.file(name));
  assert.equal(await f.after(() => f.add('y', 'also a size of its own')), true);
  assert.deepEqual(f.copies(), ['b']);
  assert.equal(await f.after(() => f.add('z', 'and one more, of its own size too')), false);     // everything was there
});

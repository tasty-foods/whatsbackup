const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture(moduleName, overrides, timers = {}) {
  const module = { exports: {} };
  const requireModule = name => Object.hasOwn(overrides, name) ? overrides[name] : require(name);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src', moduleName), 'utf8'), {
    module, process, console: { log() {}, warn() {}, error() {} }, setImmediate,
    setTimeout, clearTimeout, ...timers, require: requireModule,
  });
  return module.exports;
}

function scheduledTimers() {
  const active = new Set();
  return {
    active,
    setTimeout(callback, delay) { const item = { callback, delay, unref() {} }; active.add(item); return item; },
    clearTimeout(item) { active.delete(item); },
  };
}

test('live captures check only newly saved cloud copies, while a manual sweep still finds older missing files', async () => {
  const timers = scheduledTimers();
  const old = { id: 'old', kind: 'image', filename: 'old.jpg', size: 20 };
  const recent = { id: 'new', kind: 'image', filename: 'new.jpg', size: 20 };
  const records = new Map([['old', old], ['new', recent]]);
  const cfg = { CLOUD_ROOT: 'cloud', IMAGES_DIR: 'local' };
  const touchedFiles = [], existing = new Set(['cloud', path.join('local', 'new.jpg'), path.join('local', 'old.jpg')]);
  let archiveScans = 0;
  const backup = fixture('backup.js', {
    './config': cfg,
    './store': { get: id => records.get(id), hiddenIds: () => new Set(), listRecords: () => { archiveScans++; return [...records.values()]; } },
    './cloud-catalog': { pathFor: rec => rec.cloudFile || null },
    './cloud-io': require('../src/cloud-io'),
    './storage-layout': { cloudRelative: rec => path.join('Images', rec.filename) },
    fs: { promises: {
      async stat(file) {
        touchedFiles.push(file);
        if (!existing.has(file)) throw Error('missing');
        return { isDirectory: () => file === cfg.CLOUD_ROOT, isFile: () => file !== cfg.CLOUD_ROOT, size: 20 };
      },
      async mkdir() {},
      async copyFile(from, to) { assert(existing.has(from)); existing.add(to); },
      async rename(from, to) { assert(existing.delete(from)); existing.add(to); },
    } },
  }, timers);
  backup.nudge(recent);
  backup.nudge(recent);
  assert.equal(timers.active.size, 1);
  const [pending] = timers.active;
  timers.active.delete(pending);
  await pending.callback();
  assert.equal(archiveScans, 0);
  assert.equal(touchedFiles.some(file => file.includes('old.jpg')), false);
  assert(existing.has(path.join('cloud', 'Images', 'new.jpg')));
  await backup.sweep();
  assert.equal(archiveScans, 1);
  assert(existing.has(path.join('cloud', 'Images', 'old.jpg')));
});

test('performance diagnostics only sample on demand and share one measurement', async () => {
  const timers = scheduledTimers();
  let enabled = 0, disabled = 0;
  const measure = fixture('performance.js', {
    'node:perf_hooks': { monitorEventLoopDelay: () => ({
      enable() { enabled++; }, disable() { disabled++; }, percentile() { return 20e6; }, max: 22e6,
    }) },
  }, timers);
  assert.equal(timers.active.size, 0);
  assert.equal(enabled, 0);
  const first = measure();
  assert.equal(measure(), first);
  assert.equal(enabled, 1);
  const [timer] = timers.active;
  timers.active.delete(timer);
  timer.callback();
  assert.equal((await first).loopP95Ms, 20);
  assert.equal(disabled, 1);
  assert.equal(timers.active.size, 0);
});

test('backup badge reuses verified coverage until the first expiry, archive change, copy or reconnect', async () => {
  let now = Date.now(), revision = 1, scans = 0, online = true;
  const cfg = { CLOUD_ROOT: 'cloud', IMAGES_DIR: 'local' };
  const row = id => ({ id, kind: 'image', filename: id + '.jpg', size: 20 });
  const records = [row('one'), row('two')], hidden = new Set();
  const cloud = new Set([path.join('cloud', 'one.jpg')]);
  const backup = fixture('backup.js', {
    './config': cfg,
    './store': {
      get: id => records.find(r => r.id === id),
      catalogRevision: () => revision,
      hiddenIds: () => hidden,
      listRecords: () => { scans++; return records; },
    },
    './cloud-catalog': { pathFor: () => null },
    './cloud-io': require('../src/cloud-io'),
    './storage-layout': { cloudRelative: rec => rec.filename },
    fs: { promises: {
      async stat(file) {
        if (path.dirname(file) !== 'local' && (!online || (file !== cfg.CLOUD_ROOT && !cloud.has(file)))) {
          throw Object.assign(Error('missing'), { code: 'ENOENT' });
        }
        return { isDirectory: () => file === cfg.CLOUD_ROOT, isFile: () => file !== cfg.CLOUD_ROOT, size: 20 };
      },
      async mkdir() {},
      async copyFile(_, to) { cloud.add(to); },
      async rename(from, to) { assert(cloud.delete(from)); cloud.add(to); },
    } },
  }, { Date: { now: () => now } });

  const [counts, full] = await Promise.all([backup.status({ ids: false }), backup.status()]);
  assert.equal(scans, 1);
  assert.equal(counts.onlyHereIds, undefined);
  assert.deepEqual([...full.onlyHereIds], ['two']);
  full.onlyHereIds.push('stale');
  full.byKind.image.total = 999;
  cloud.add(path.join('cloud', 'two.jpg'));
  now += 119999;
  const cached = await backup.status();
  assert.deepEqual([...cached.onlyHereIds], ['two']);
  assert.equal(cached.byKind.image.total, 2);
  assert.equal(scans, 1);
  now++;
  assert.equal((await backup.status()).onCloud, 2);
  assert.equal(scans, 2);
  records.push(row('three'));
  revision++;
  assert.deepEqual([...(await backup.status()).onlyHereIds], ['three']);
  assert.equal((await backup.sweep({ ids: ['three'] })).copied, 1);
  const copied = await backup.status();
  assert.equal(copied.onCloud, 3);
  assert.equal(copied.sweep.copied, 1);
  hidden.add('two');
  revision++;
  assert.equal((await backup.status()).total, 2);
  online = false;
  now += 31000;
  const offline = await backup.status();
  assert.equal(offline.available, false);
  assert.equal(offline.onCloud, 2);
  online = true;
  cloud.delete(path.join('cloud', 'one.jpg'));
  now += 31000;
  const reconnected = await backup.status();
  assert.equal(reconnected.available, true);
  assert.deepEqual([...reconnected.onlyHereIds], ['one']);
  cloud.delete(path.join('cloud', 'three.jpg'));
  now += 36 * 60000;
  assert.equal((await backup.status()).onCloud, 0);
});

test('the archive revision changes for captures, quarantine, restore and same-count edits', () => {
  const files = new Map(), open = [];
  const missing = () => Object.assign(Error('missing'), { code: 'ENOENT' });
  const store = fixture('store.js', {
    './config': { INDEX_FILE: 'index.ndjson', DATA_DIR: 'data' },
    fs: {
      readFileSync(file) { if (!files.has(file)) throw missing(); return files.get(file); },
      // The index is written through a file handle so it can be flushed first.
      openSync(file) { files.set(file, ''); return open.push(file) - 1; },
      writeFileSync(file, content) { files.set(typeof file === 'number' ? open[file] : file, content); },
      fsyncSync() {}, closeSync() {}, utimesSync() {},
      appendFileSync(file, content) { files.set(file, (files.get(file) || '') + content); },
      renameSync(from, to) { files.set(to, files.get(from)); files.delete(from); },
      copyFileSync(from, to) { if (!files.has(from)) throw missing(); files.set(to, files.get(from)); },
      statSync(file) { if (!files.has(file)) throw missing(); return { mtimeMs: 1 }; },
      existsSync(file) { return files.has(file); },
    },
  });
  const rec = { id: 'true_123@c.us_msg', kind: 'image', ts: 1, chat: 'Old name' };
  const changes = new Set([store.catalogRevision()]);
  store.addRecord(rec);
  assert.equal(store.counts().images, 1);
  changes.add(store.catalogRevision());
  store.retitleChat('123@c.us', 'New name');
  assert.equal(store.counts().images, 1);
  changes.add(store.catalogRevision());
  store.hide([rec.id]);
  assert.equal(store.counts().images, 0);
  changes.add(store.catalogRevision());
  store.unhide([rec.id]);
  assert.equal(store.counts().images, 1);
  changes.add(store.catalogRevision());
  store.loadAll();
  assert.equal(store.get(rec.id).chat, 'New name');
  changes.add(store.catalogRevision());
  assert.equal(changes.size, 6);
});

test('the capture health read skips archive queries and a retry closes the previous Chromium first', async () => {
  const timers = scheduledTimers();
  const lifecycle = [];
  class Client extends EventEmitter {
    async initialize() {
      lifecycle.push('start');
      if (lifecycle.length === 1) throw Error('failed after starting Chromium');
    }
    async destroy() { lifecycle.push('close'); }
  }
  const whatsapp = fixture('whatsapp.js', {
    'whatsapp-web.js': { Client, LocalAuth: class {} },
    './wwebjs-patches': {},
    './config': {},
    './store': { counts() { throw Error('Health must not enumerate the media index'); } },
    './settings': {},
    './messages': { counts() { throw Error('Health must not count messages'); } },
    './contacts': {},
  }, timers);
  assert.equal(whatsapp.getHealth().health.ok, true);
  assert.equal(whatsapp.getHealth().needsRelink, false);
  whatsapp.startClient({ retry: true });
  await new Promise(resolve => setImmediate(resolve));
  const timer = [...timers.active].find(t => t.delay === 5000);
  assert(timer);
  timers.active.delete(timer);
  await timer.callback();
  assert.deepEqual(lifecycle, ['start', 'close', 'start']);
});

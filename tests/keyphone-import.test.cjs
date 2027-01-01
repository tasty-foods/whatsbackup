'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const phone = require('../src/keyphone');
const { createImporter } = require('../src/keyphone-import');

const png = background => sharp({ create: { width: 5, height: 4, channels: 3, background } }).png().toBuffer();
const idFor = bytes => 'kp_' + createHash('sha256').update(bytes).digest('hex');

function fixture(t, { enabled = true, available = true, watch } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-keyphone-import-'));
  const root = path.join(home, 'KeyphoneDesk'), images = path.join(home, 'Library', 'images');
  const records = new Map(), backup = [], ai = [], writes = [];
  const settings = {
    read: () => ({ keyphoneImport: enabled }),
    write(patch) { writes.push(patch); enabled = patch.keyphoneImport; },
  };
  const store = {
    health: () => ({ loadFailed: '' }),
    has: id => records.has(id),
    catalogRevision: () => records.size,
    everyRecord: () => [...records.values()],
    isHidden: id => !!records.get(id)?.hidden,
    addRecord(record) {
      if (records.has(record.id)) return false;
      records.set(record.id, record);
      return true;
    },
  };
  const service = createImporter({
    root: available ? root : null, images, store, settings, watch, cfg: {}, cloudPathsFor: () => [],
    notifyBackup: record => backup.push(record.id), notifyAI: record => ai.push(record.id),
  });
  t.after(async () => {
    await service.shutdown();
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    assert.ok(path.basename(home).startsWith('wb-keyphone-import-'));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  function put(relative, bytes) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return file;
  }
  const preview = phone.createPhotos(root, store.has);
  async function previews() {
    let items;
    await preview.list({ socket: { remoteAddress: '127.0.0.1' }, query: {} }, {
      set() {}, json(result) { items = result.items; },
    });
    return items;
  }
  return { home, root, images, records, backup, ai, writes, store, service, put, previews };
}

function fakeWatcher() {
  const current = new EventEmitter();
  current.close = () => { current.closed = true; current.emit('close'); };
  return current;
}

test('a quiet phone folder sleeps between safety scans and reacts promptly to batches of changes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const monitors = [];
  const f = fixture(t, { watch(dir, options, changed) {
    const monitor = Object.assign(fakeWatcher(), { dir, options, changed });
    monitors.push(monitor);
    return monitor;
  } });
  const scans = t.mock.method(f.store, 'health');
  f.put('Received/note.txt', 'ignored');
  f.service.init();
  await f.service.check();
  const [monitor] = monitors;
  assert.equal(monitor.dir, f.root);
  assert.deepEqual(monitor.options, { recursive: true, persistent: false });
  monitor.changed('change', 'sms.dat');
  t.mock.timers.tick(179999);
  assert.equal(scans.mock.callCount(), 1);
  t.mock.timers.tick(1);
  assert.equal(f.service.status().running, true, 'periodic scan catches missed changes');
  await f.service.check();
  const photo = await png('gold');
  f.put('USB/sub/image.png', photo);
  monitor.changed('rename', 'USB');
  monitor.changed('change', 'USB\\sub\\image.png');
  t.mock.timers.tick(1499);
  assert.equal(f.service.status().running, false);
  t.mock.timers.tick(1);
  assert.equal(f.service.status().running, true);
  monitor.changed('change', 'Received/new.png');
  await f.service.check();
  assert.equal(f.records.size, 1);
  assert.deepEqual(f.backup, [idFor(photo)]);
  t.mock.timers.tick(1500);
  assert.equal(f.service.status().running, true, 'events during a scan trigger a follow-up');
  await f.service.check();
  assert.equal(scans.mock.callCount(), 4);
  assert.equal(monitors.length, 1);
  monitor.emit('error', Error('watch lost'));
  assert.equal(monitor.closed, true);
  t.mock.timers.tick(20000);
  assert.equal(f.service.status().running, true, 'watch failure restores regular polling');
  await f.service.check();
  assert.equal(monitors.length, 2);
  monitors[1].changed('change', null);
  f.service.configure(false);
  assert.equal(monitors[1].closed, true);
  t.mock.timers.tick(200000);
  assert.equal(scans.mock.callCount(), 5);
  f.service.configure(true);
  await f.service.check();
  assert.equal(monitors.length, 3);
  await f.service.shutdown();
  assert.equal(monitors[2].closed, true);
  t.mock.timers.tick(200000);
  assert.equal(scans.mock.callCount(), 6);
});

test('a failed folder subscription retains the original retry interval and validates new files', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, { watch() { throw Error('unsupported'); } });
  f.put('Received/note.txt', 'ignored');
  f.service.init();
  await f.service.check();
  f.put('Received/image.png', await png('lime'));
  t.mock.timers.tick(20000);
  assert.equal(f.service.status().running, true);
  await f.service.check();
  assert.equal(f.records.size, 1);
});

test('legacy preview consent alone never writes to the Library or queues cloud or AI work', async t => {
  const f = fixture(t, { enabled: false });
  f.put('whatsbackup-photos', 'enabled');
  const bytes = await png('navy');
  f.put('USB/DCIM/camera.png', bytes);
  f.service.init();
  await f.service.check();
  assert.equal((await f.previews())[0].localPreview, true);
  assert.equal(f.service.status().enabled, false);
  assert.equal(f.records.size, 0);
  assert.deepEqual([f.backup, f.ai, f.writes], [[], [], []]);
  assert.equal(fs.existsSync(f.images), false);

  f.service.configure(true);
  await f.service.check();
  assert.deepEqual(f.writes, [{ keyphoneImport: true }]);
  assert.deepEqual(f.backup, [idFor(bytes)]);
  assert.deepEqual(f.ai, f.backup);
  assert.deepEqual(await f.previews(), []);
  f.service.configure(false);
  f.put('Received/next.png', await png('red'));
  await f.service.check();
  assert.equal(f.records.size, 1);
  assert.equal(f.service.status().total, 1);
  assert.equal((await f.previews()).length, 1);
  assert.deepEqual(f.writes.at(-1), { keyphoneImport: false });
  assert.equal(fs.existsSync(path.join(f.images, f.records.get(idFor(bytes)).filename)), true);
});

test('USB and Bluetooth import distinct originals once, cache unchanged files, and keep changed versions', async t => {
  const f = fixture(t);
  const inspect = t.mock.method(phone, 'inspect');
  const original = await png('teal'), received = await png('red'), changed = await png('lime');
  const usb = f.put('USB/Phone/DCIM/Camera/first.PNG', original);
  f.put('Received/duplicate.png', original);
  f.put('Received/shared.png', received);
  const run = f.service.check();
  assert.equal(f.service.check(), run);
  await run;
  assert.equal(f.service.status().saved, 2);
  assert.equal(f.service.status().total, 2);
  assert.equal(f.service.status().skipped, 1);
  const first = f.records.get(idFor(original));
  assert.equal(first.importMethod, 'usb');
  assert.equal(first.source, 'keyphone');
  assert.equal(first.kind, 'image');
  assert.equal(first.originalFilename, 'first.PNG');
  assert.equal(first.mimetype, 'image/png');
  assert.equal(first.size, original.length);
  assert.equal(first.ts, Math.trunc(fs.statSync(usb).mtimeMs));
  assert.equal(f.records.get(idFor(received)).importMethod, 'bluetooth');
  assert.equal(inspect.mock.callCount(), 3);
  await f.service.check();
  assert.equal(inspect.mock.callCount(), 3);
  assert.equal(f.service.status().skipped, 3);

  fs.writeFileSync(usb, changed);
  fs.utimesSync(usb, new Date(0), new Date('2025-05-16T08:00:00Z'));
  await f.service.check();
  assert.equal(inspect.mock.callCount(), 4);
  assert.equal(f.service.status().saved, 1);
  assert.equal(f.service.status().total, 3);
  assert.deepEqual(f.backup, [original, received, changed].map(idFor));
  assert.deepEqual(f.ai, f.backup);
  for (const bytes of [original, received, changed]) {
    const file = path.join(f.images, f.records.get(idFor(bytes)).filename);
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
  assert.deepEqual(fs.readFileSync(usb), changed);
});

test('a fresh scan does not reimport or preview hidden and purged photos', async t => {
  const f = fixture(t);
  f.put('whatsbackup-photos', 'enabled');
  for (const [state, color] of [['hidden', 'gold'], ['purged', 'olive']]) {
    const bytes = await png(color), id = idFor(bytes);
    f.records.set(id, { id, source: 'keyphone', [state]: true });
    f.put('USB/' + state + '.png', bytes);
  }
  f.records.set('elsewhere', { id: 'elsewhere', source: 'gmail' });
  const add = t.mock.method(f.store, 'addRecord');
  await f.service.check();
  assert.equal(add.mock.callCount(), 0);
  assert.equal(f.service.status().skipped, 2);
  assert.equal(f.service.status().total, 0);
  assert.deepEqual(await f.previews(), []);
  assert.deepEqual([f.backup, f.ai], [[], []]);
  assert.equal(fs.existsSync(f.images), false);
});

test('failed index writes retry the verified copy and never enqueue an unsaved record', async t => {
  const f = fixture(t);
  const bytes = await png('aqua');
  f.put('USB/Camera/retry.png', bytes);
  f.store.health = () => ({ loadFailed: 'unavailable' });
  await f.service.check();
  assert.equal(f.service.status().failed, 1);
  assert.equal(fs.existsSync(f.images), false);

  f.store.health = () => ({ loadFailed: '' });
  const add = f.store.addRecord;
  f.store.addRecord = () => { throw new Error('index busy'); };
  await f.service.check();
  assert.equal(f.service.status().failed, 1);
  assert.deepEqual([f.backup, f.ai], [[], []]);
  const names = fs.readdirSync(f.images);
  assert.equal(names.length, 1);
  f.store.addRecord = add;
  await f.service.check();
  assert.equal(f.service.status().saved, 1);
  assert.equal(f.service.status().failed, 0);
  assert.deepEqual(fs.readdirSync(f.images), names);
  assert.deepEqual(fs.readFileSync(path.join(f.images, names[0])), bytes);
  assert.deepEqual(f.backup, [idFor(bytes)]);
  assert.deepEqual(f.ai, f.backup);
});

test('an interrupted write leaves no partial Library file and a later scan can save the image', async t => {
  const f = fixture(t);
  const bytes = await png('blue');
  const original = f.put('Received/incoming.png', bytes);
  const open = fs.promises.open;
  let interrupted = false;
  t.mock.method(fs.promises, 'open', async (filename, flags, ...args) => {
    const handle = await open(filename, flags, ...args);
    if (!interrupted && flags === 'wx' && path.dirname(filename) === f.images) {
      interrupted = true;
      handle.writeFile = async data => {
        await handle.write(data.subarray(0, 8));
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      };
    }
    return handle;
  });
  await f.service.check();
  assert.equal(f.service.status().failed, 1);
  assert.equal(f.records.size, 0);
  assert.deepEqual(fs.readdirSync(f.images), []);
  assert.deepEqual(fs.readFileSync(original), bytes);
  assert.deepEqual([f.backup, f.ai], [[], []]);
  await f.service.check();
  assert.equal(f.service.status().saved, 1);
  assert.equal(f.service.status().failed, 0);
  assert.deepEqual(f.backup, [idFor(bytes)]);
  assert.deepEqual(f.ai, f.backup);
});

test('an unrelated file of the same length is never overwritten or indexed after a failed append', async t => {
  const f = fixture(t);
  const original = await png('seagreen');
  f.put('Received/photo.png', original);
  const add = f.store.addRecord;
  f.store.addRecord = () => { throw new Error('index busy'); };
  await f.service.check();
  const existing = path.join(f.images, fs.readdirSync(f.images)[0]);
  const unrelated = Buffer.alloc(original.length, 15);
  fs.writeFileSync(existing, unrelated);
  f.store.addRecord = add;
  await f.service.check();
  assert.equal(f.service.status().failed, 1);
  assert.equal(f.records.size, 0);
  assert.deepEqual(fs.readFileSync(existing), unrelated);
  assert.deepEqual([f.backup, f.ai], [[], []]);
});

test('private files, fake images, cache folders, hardlinks and directory junctions are skipped', async t => {
  const f = fixture(t);
  const bytes = await png('pink');
  for (const relative of ['sms.dat', 'USB/notes.txt', 'USB/.private.png', 'USB/Android/data/app/file.png',
    'USB/Android/obb/file.png', 'USB/.thumbnails/small.png', 'USB/Thumbnails/file.png', 'USB/cache/file.png',
    'Received/subfolder/file.png', 'Received/wrong-format.jpg']) f.put(relative, bytes);
  f.put('Received/fake.png', 'ordinary text');
  f.put('USB/empty.png', '');
  const outside = path.join(f.home, 'outside');
  fs.mkdirSync(outside);
  const source = path.join(outside, 'private.png');
  fs.writeFileSync(source, bytes);
  fs.linkSync(source, path.join(f.root, 'USB', 'linked.png'));
  fs.writeFileSync(path.join(outside, 'another.png'), await png('purple'));
  fs.symlinkSync(outside, path.join(f.root, 'USB', 'linked-folder'), process.platform === 'win32' ? 'junction' : 'dir');
  await f.service.check();
  assert.equal(f.records.size, 0);
  assert.deepEqual([f.backup, f.ai], [[], []]);
  assert.equal(fs.existsSync(f.images), false);
  assert.deepEqual(fs.readFileSync(source), bytes);
});

test('an unavailable profile cannot start an import even with a saved preference', async t => {
  const f = fixture(t, { available: false });
  assert.equal(f.service.status().available, false);
  assert.equal(f.service.status().enabled, false);
  assert.throws(() => f.service.configure(true));
  f.service.init();
  await f.service.check();
  assert.deepEqual(f.writes, []);
});

for (const action of ['disable', 'shutdown']) {
  test(action + ' during an active read cancels the import before adding files or notifying consumers', async t => {
    const f = fixture(t);
    f.put('USB/camera.png', await png('maroon'));
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    const inspect = phone.inspect;
    t.mock.method(phone, 'inspect', async (...args) => {
      started.resolve(true);
      await resume.promise;
      return inspect(...args);
    });
    const run = f.service.check();
    assert.equal(await Promise.race([started.promise, run]), true);
    const stopping = action === 'shutdown' ? f.service.shutdown() : f.service.configure(false);
    resume.resolve();
    await Promise.all([run, stopping]);
    await f.service.check();
    assert.equal(f.service.status().running, false);
    assert.equal(f.records.size, 0);
    assert.equal(fs.existsSync(f.images), false);
    assert.deepEqual([f.backup, f.ai], [[], []]);
    if (action === 'shutdown') assert.throws(() => f.service.configure(true));
  });
}

test('phone import shares the verified library copy with another source', async t => {
  const f = fixture(t);
  const bytes = await png('teal');
  const original = f.put('USB/DCIM/camera.png',bytes);
  fs.mkdirSync(f.images,{recursive:true});
  fs.writeFileSync(path.join(f.images,'saved.png'),bytes);
  const row = { id:'other',source:'googlephotos',filename:'saved.png',size:bytes.length,kind:'image' };
  f.records.set(row.id,row);
  f.store.setField = (id,k,v)=>{f.records.get(id)[k]=v;};
  await f.service.check();
  assert.equal(f.records.size,1);
  assert.equal(row.alsoFrom.keyphone,'camera.png');
  assert.deepEqual(f.ai,[]);
  assert.deepEqual(f.backup,[]);
  assert.deepEqual(fs.readFileSync(original),bytes);
});

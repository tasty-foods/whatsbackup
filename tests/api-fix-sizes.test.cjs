'use strict';
// Storage in Settings: the same numbers as counting file by file, a few files
// at a time. Backup status: the long list of ids only where it can be used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

function moduleLoad(file, overrides) {
  const context = {
    module: { exports: {} }, console, process, Buffer, URL, setTimeout, clearTimeout, setImmediate,
    require: (name) => (name in overrides ? overrides[name] : name.startsWith('./') ? {} : require(name)),
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src', file), 'utf8'), context);
  return context.module.exports;
}

async function start(t, { files = {}, videos = [], backup = {}, health } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-api-sizes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = (name) => path.join(root, name);
  for (const [name, size] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(dir(name)), { recursive: true });
    fs.writeFileSync(dir(name), Buffer.alloc(size));
  }
  // Every check takes a moment, as on a slow or a cloud drive.
  const asked = { now: 0, most: 0, total: 0 };
  const stat = async (file) => {
    asked.total++;
    asked.most = Math.max(asked.most, ++asked.now);
    try { await new Promise((resolve) => setTimeout(resolve, 2)); return await fs.promises.stat(file); }
    finally { asked.now--; }
  };
  const createApp = moduleLoad('web.js', {
    fs: { ...fs, promises: { ...fs.promises, stat } },
    './config': { PUBLIC_DIR: path.resolve(__dirname, '../public'), DATA_DIR: dir('data'), IMAGES_DIR: dir('images'), VIDEO_DIR: dir('videos'), LOCAL_VIDEO_DIR: dir('videos'), FILES_DIR: dir('files'), CLOUD_ROOT: '', APP_HOME: root, MEDIA_ROOT: root },
    './paths': { DATA_DIR: root }, './settings': moduleLoad('settings.js', { './paths': { DATA_DIR: root } }), './logger': { FILE: dir('log') },
    './store': { listRecords: () => videos.map((name) => ({ kind: 'video', name })), get: () => null, hiddenIds: () => new Set(), health }, './messages': { listChats: () => [] },
    './whatsapp': { getState: () => ({ status: 'ready' }), getHealth: () => ({}) }, './ai': { store: { revision: () => 0 } },
    './backup': { localPathFor: async (rec) => { if (rec.name === 'broken') throw Error('drive away'); return rec.name && fs.existsSync(dir(rec.name)) ? dir(rec.name) : null; }, ...backup },
    './cloud-io': require('../src/cloud-io'), './cleanup': { QUARANTINE_DIR: dir('quarantine') }, './media-export': { register() {} },
  });
  const server = await new Promise((resolve) => { const s = createApp().listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { asked, root, get: async (route) => (await fetch(`http://127.0.0.1:${server.address().port}${route}`)).json() };
}

test('storage counts every file once, several at a time but never more than sixteen in all', async (t) => {
  const files = { 'images/1/2/3/4/deep.jpg': 1000, 'images/1/2/3/4/5/deeper.jpg': 5_000_000, 'data/messages.db': 4321, 'data/thumbnails/a.jpg': 99 };
  const sum = { images: 1000, files: 0, videos: 0 }, names = [];
  for (let i = 0; i < 150; i++) { files[`images/${i % 3}/p${i}.jpg`] = 100 + i; sum.images += 100 + i; }
  for (let i = 0; i < 60; i++) { files[`files/v${i}.ogg`] = 7 * i; sum.files += 7 * i; }
  for (let i = 0; i < 80; i++) { files[`videos/c${i}.mp4`] = 1000 + i; sum.videos += 1000 + i; names.push(`videos/c${i}.mp4`); }
  // The same file under two records counts once; one that is gone or cannot be reached does not count.
  const app = await start(t, { files, videos: [...names, ...names.slice(0, 40), 'videos/gone.mp4', 'broken'] });
  const s = await app.get('/api/storage');
  assert.deepEqual([s.images.files, s.images.bytes], [151, sum.images]);
  assert.deepEqual([s.files.files, s.files.bytes], [60, sum.files]);
  assert.deepEqual([s.videos.files, s.videos.bytes], [80, sum.videos]);
  assert.deepEqual([s.data.files, s.data.bytes], [2, 4420]);
  assert.equal(s.total, sum.images + sum.files + sum.videos + 4420);
  assert.ok(app.asked.most > 8 && app.asked.most <= 16, `${app.asked.most} at once`);
  const before = app.asked.total;
  assert.deepEqual(await app.get('/api/storage'), s);
  assert.equal(app.asked.total, before, 'the answer is kept for a minute');
});

test('a cloud copy still being made is not counted as a saved file', async (t) => {
  const app = await start(t, { files: { 'images/done.jpg': 500, 'images/half.jpg.whatsbackup-part': 9000 } });
  const s = await app.get('/api/storage');
  assert.deepEqual([s.images.files, s.images.bytes], [1, 500]);
});

test('health says when the settings had to be restored from their copy', async (t) => {
  const app = await start(t, { files: { 'settings.json.bak': 0 } });
  assert.equal('settingsRestoredAt' in await app.get('/api/health'), false);
  fs.writeFileSync(path.join(app.root, 'settings.json'), JSON.stringify({ setupComplete: true, settingsRestoredAt: 1234 }));
  assert.equal((await app.get('/api/health')).settingsRestoredAt, 1234);
});

test('the status answer says when the list of saved files is not whole', async (t) => {
  let now = { ok: true, message: 'One entry in the list of saved files could not be read.' };
  const app = await start(t, { health: () => now });
  assert.equal((await app.get('/api/state')).listProblem, null);
  now = { ok: false, loadFailed: 'EBUSY', message: 'The list could not be read.' };
  assert.deepEqual((await app.get('/api/state')).listProblem, { text: 'The list could not be read.', unreadable: true });
  now = { ok: false, loadFailed: '', message: 'The list was restored.' };
  assert.deepEqual((await app.get('/api/state')).listProblem, { text: 'The list was restored.', unreadable: false });
});

test('missing folders count as empty', async (t) => {
  const s = await (await start(t)).get('/api/storage');
  assert.deepEqual([s.total, s.images.files, s.data.files], [0, 0, 0]);
});

test('the ids that are only here are sent where the dashboard can use them, and always when asked for', async (t) => {
  const state = { configured: false, available: false, root: null, total: 3, onCloud: 0, onlyHere: 3, unknown: 0, byKind: {}, sweep: {} };
  const status = async ({ ids }) => ({ ...state, onlyHereIds: ids ? ['a', 'b', 'c'] : undefined });
  const app = await start(t, { backup: { status } });
  const cases = [
    [{ configured: false, available: false, unknown: 0 }, undefined],
    [{ configured: true, available: false, unknown: 0 }, undefined],
    [{ configured: true, available: true, unknown: 2 }, undefined],
    [{ configured: true, available: true, unknown: 0 }, ['a', 'b', 'c']],
  ];
  for (const [change, expected] of cases) {
    Object.assign(state, change);
    const plain = await app.get('/api/backup/status');
    assert.deepEqual(plain.onlyHereIds, expected);
    assert.deepEqual({ ...plain, onlyHereIds: undefined }, { ...state, onlyHereIds: undefined }, 'every other field is as it was');
    assert.deepEqual((await app.get('/api/backup/status?ids=1')).onlyHereIds, ['a', 'b', 'c']);
    assert.equal((await app.get('/api/backup/status?ids=0')).onlyHereIds, undefined);
  }
});

test('the dashboard looks at those ids only while it can filter by them', () => {
  // The rule in web.js repeats this condition; if the dashboard changes it, so must the route.
  const read = (name) => fs.readFileSync(path.join(__dirname, '../public', name), 'utf8');
  const app = read('app.js');
  assert.match(app, /const canFilter = \(\) => configured\(\) && st\.available && !st\.unknown && !statusError;/);
  assert.equal(app.split('onlyHereIds').length - 1, 1);
  assert.equal(app.split('Backup.onlyHere()').length - 1, 2);
  assert.match(app, /Backup\.canFilter\(\)\s*\? \(Backup\.onlyHere\(\)\.has/);
  assert.match(app, /if \(!Backup\.canFilter\(\)[^\n]*return false;\s*const local = Backup\.onlyHere\(\)/);
  assert.match(read('workspace.js'), /Backup\.canFilter\(\) && Backup\.onlyHere\(\)/);
});

'use strict';
// Folders typed by hand: a network address is refused however its slashes are
// written, and checking a folder never writes outside it.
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

async function start(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-api-paths-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // No test may reach a server: what would go to one is noted and stopped here.
  const reached = [];
  const watched = (name) => (target, ...rest) => {
    if (/^[\\/]{2}/.test(String(target))) { reached.push(String(target)); throw Object.assign(new Error('stopped by the test'), { code: 'ENOENT' }); }
    return fs[name](target, ...rest);
  };
  const dir = (name) => path.join(root, name);
  const createApp = moduleLoad('web.js', {
    fs: { ...fs, mkdirSync: watched('mkdirSync'), existsSync: watched('existsSync'), writeFileSync: watched('writeFileSync') },
    './config': { PUBLIC_DIR: path.resolve(__dirname, '../public'), DATA_DIR: root, IMAGES_DIR: dir('images'), VIDEO_DIR: dir('videos'), LOCAL_VIDEO_DIR: dir('videos'), FILES_DIR: dir('files'), CLOUD_ROOT: '', APP_HOME: root, MEDIA_ROOT: root },
    './paths': { DATA_DIR: root }, './settings': moduleLoad('settings.js', { './paths': { DATA_DIR: root } }), './logger': { FILE: dir('log') },
    './store': { listRecords: () => [], get: () => null, hiddenIds: () => new Set() }, './messages': { listChats: () => [] },
    './whatsapp': { getState: () => ({ status: 'ready' }), getHealth: () => ({}) }, './ai': { store: {} },
    './cleanup': { QUARANTINE_DIR: dir('quarantine') }, './media-export': { register() {} },
  });
  const server = await new Promise((resolve) => { const s = createApp().listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const post = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  return { root, reached, post };
}

const NETWORK = ['\\\\nas\\photos', '//nas/photos', '\\/nas/photos', '/\\nas\\photos', '  \\/nas/photos'];

test('a network folder is refused before anything is asked of it, whichever way its slashes lean', async (t) => {
  const app = await start(t);
  for (const folder of NETWORK) {
    const checked = await app.post('/api/check-path', { path: folder });
    assert.deepEqual(checked.json, { ok: false, writable: false, message: 'Network (UNC) paths are not allowed.' }, folder);
    const merged = await app.post('/api/maintenance/merge-from', { from: folder, dryRun: true });
    assert.equal(merged.status, 400);
    assert.match(merged.json.error, /^Network folders cannot be merged/, folder);
  }
  assert.deepEqual(app.reached, []);
});

test('checking a folder works as before and writes nowhere else', async (t) => {
  const app = await start(t);
  const folder = path.join(app.root, 'Photos');
  assert.deepEqual((await app.post('/api/check-path', { path: ` ${folder} ` })).json, { ok: true, writable: true, message: 'Writable — ' + path.join(folder, 'Videos') });
  assert.equal((await app.post('/api/check-path', { path: folder, sub: 'images' })).json.writable, true);
  assert.deepEqual(fs.readdirSync(folder).sort(), ['Videos', 'images']);
  for (const sub of ['..', '../elsewhere', 'a\\b', 'C:', 5]) {
    const answer = await app.post('/api/check-path', { path: folder, sub });
    assert.equal(answer.status, 200);
    assert.equal(answer.json.writable, false, String(sub));
  }
  assert.equal(fs.existsSync(path.join(app.root, 'elsewhere')), false);
  for (const odd of [5, ['C:\\'], {}, null, '']) assert.deepEqual((await app.post('/api/check-path', { path: odd })).json, { ok: false, writable: false, message: 'Empty path' });
  const relative = await app.post('/api/check-path', { path: 'Photos' });
  assert.equal(relative.json.writable, false);
  assert.equal(fs.existsSync(path.resolve('Photos')), false);
});

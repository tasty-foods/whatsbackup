const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

// The Google Photos connector with a stub browser and temporary folders only.
function load(t, { walk, download } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-gp-src-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'data'), profile = path.join(root, 'google-photos-session');
  fs.mkdirSync(data); fs.mkdirSync(profile); fs.writeFileSync(path.join(profile, 'linked.json'), '{}');
  const timers = [];
  let closed = 0;
  const overrides = {
    '../paths': { DATA_DIR: data, APP_HOME: root, GOOGLE_PHOTOS_DIR: profile },
    '../import-catalog': require('../src/import-catalog'),
    '../import-screen': { inspect: async () => null, apply: async () => false },
    '../config': { IMAGES_DIR: path.join(root, 'images'), LOCAL_VIDEO_DIR: path.join(root, 'videos'), FILES_DIR: path.join(root, 'files'), DOWNLOAD_TIMEOUT_MS: 1000 },
    '../settings': { read: () => ({ googlePhotosEnabled: true, googlePhotosScanHours: 6 }) },
    '../store': { has: () => false, listRecords: () => [], addRecord: () => true },
    '../source-history': { read: () => null, write() {} },
    '../ai': { noteNewMedia() {} }, '../backup': { nudge() {} },
    './library': { ...require('../src/google-photos/library'), walkLibrary: walk || (async () => ({ complete: true, found: 0 })) },
    './download': { ...require('../src/google-photos/download'), createDownloader: async () => ({ download: download || (async () => { throw new Error('none'); }), close: async () => {} }) },
  };
  const context = vm.createContext({
    module: { exports: {} }, console: { log() {} }, process, Buffer, URL, AbortController,
    setTimeout: (fn, ms) => { const value = { fn, ms, unref() {} }; timers.push(value); return value; },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
    require: name => name in overrides ? overrides[name] : name.startsWith('./') ? require(path.join(__dirname, '../src/google-photos', name)) : require(name),
    fixtureBrowser: { newPage: async () => ({ setDefaultTimeout() {}, setExtraHTTPHeaders: async () => {}, goto: async () => {}, url: () => 'https://photos.google.com/' }) },
    noteClosed: () => { closed++; },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/google-photos/index.js'), 'utf8'), context);
  vm.runInContext('launch = async () => fixtureBrowser; openPage = async () => ({}); requireSignIn = async () => { state.linked = true; }; closeBrowser = async () => { noteClosed(); };', context);
  return { api: context.module.exports, root, data, timers, closed: () => closed };
}

test('Google Photos: closing the app stops the import, closes the browser and starts nothing new', async t => {
  let release, entered;
  const reached = new Promise(resolve => { entered = resolve; });
  const f = load(t, { walk: async (_page, _visit, { signal }) => {
    entered();
    // Waits like a long library walk, until the import is stopped.
    await new Promise(resolve => { release = resolve; signal.addEventListener('abort', resolve, { once: true }); });
    signal.throwIfAborted();
    return { complete: true, found: 0 };
  } });
  f.api.init();
  const running = f.api.scan({ reason: 'manual' });
  await reached;
  await f.api.shutdown();
  const result = await running;
  assert.equal(result.cancelled, true);
  assert.ok(f.closed() >= 1, 'the browser was closed');
  const state = f.api.getState();
  assert.equal(state.busy, false); assert.equal(state.nextScanAt, null);
  assert.ok(f.timers.filter(timer => timer.ms >= 180000).every(timer => timer.cleared), 'start-up and schedule timers are cleared');
  assert.equal((await f.api.scan()).ok, false);
  assert.equal((await f.api.importFolder({ folder: f.root })).ok, false);
  assert.equal((await f.api.connect()).ok, false);
  await f.api.shutdown();   // safe to call again
  release?.();
});

test('Google Photos: a Takeout folder is checked on its own, so a wrong one is refused before any import starts', async t => {
  const f = load(t);
  const takeoutDir = path.join(f.root, 'Takeout');
  fs.mkdirSync(takeoutDir);
  const good = await f.api.validateTakeoutFolder(takeoutDir);
  assert.equal(good.ok, true);
  const missing = await f.api.validateTakeoutFolder(path.join(f.root, 'nope'));
  assert.equal(missing.ok, false); assert.match(missing.error, /unavailable/);
  const inside = await f.api.validateTakeoutFolder(f.data);
  assert.equal(inside.ok, false); assert.match(inside.error, /outside/);
  assert.equal((await f.api.validateTakeoutFolder('')).ok, false);
  assert.equal(f.api.getState().busy, false, 'checking starts nothing');
});

test('Google Photos: a web page instead of a photo is tried again later; only a ZIP is passed over for good', async t => {
  const items = ['page', 'zip'].map(mediaId => ({ mediaId, url: 'https://photos.google.com/photo/' + mediaId }));
  let current = '';
  const f = load(t, {
    walk: async (_page, visit) => { for (const item of items) { current = item.mediaId; await visit(item); } return { complete: true, found: items.length }; },
    download: async () => {
      // The same texts the real downloader uses.
      if (current === 'page') throw new Error('Google Photos returned a web page rather than a single photo or video');
      throw new Error('Google Photos returned a ZIP rather than a single photo or video');
    },
  });
  const result = await f.api.scan({ reason: 'manual' });
  assert.equal(result.itemFailures, 2);
  const failed = Object.values(JSON.parse(fs.readFileSync(path.join(f.data, 'googlephotos-failed.json'), 'utf8')));
  const kindOf = word => failed.find(entry => entry.lastError.includes(word)).kind;
  assert.equal(kindOf('web page'), 'failed', 'a sign-in or error page must not shut the item out for good');
  assert.equal(kindOf('ZIP'), 'unsupported');
  // An .html download is a page too, not an unsupported kind of photo.
  const index = fs.readFileSync(path.join(__dirname, '../src/google-photos/index.js'), 'utf8');
  const unsupportedError = vm.runInNewContext(index.match(/const unsupportedError = ([^\n]+);/)[1]);
  assert.equal(unsupportedError('Google Photos returned an unsupported download type: html'), false);
  assert.equal(unsupportedError('Google Photos returned an unsupported download type: psd'), true);
});

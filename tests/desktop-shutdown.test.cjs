'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

function clock() {
  let now = 0, nextId = 0; const timers = new Map();
  const setTimeout = (fn, delay) => { const handle = { id: ++nextId, unref() {} }; timers.set(handle.id, { handle, fn, at: now + delay }); return handle; };
  const clearTimeout = handle => { if (handle) timers.delete(handle.id); };
  const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  async function advance(duration) {
    const until = now + duration;
    for (;;) {
      const due = [...timers.values()].filter(timer => timer.at <= until).sort((a, b) => a.at - b.at || a.handle.id - b.handle.id)[0];
      if (!due) break;
      now = due.at; timers.delete(due.handle.id); due.fn(); await settle();
    }
    now = until; await settle();
  }
  return { setTimeout, clearTimeout, advance, settle };
}
function harness(t, { hiddenLaunch = false, alerts = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-shutdown-'));
  t.after(() => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith('whatsbackup-shutdown-')); fs.rmSync(root, { recursive: true, force: true }); });
  const app = new EventEmitter(), timer = clock(); let quits = 0, starts = 0;
  Object.assign(app, { isPackaged: true, getVersion: () => '2.2.0', setPath() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), quit: () => { quits++; }, exit() {} });
  const windows = [];
  const notes = [], navigation = [];
  const preferences = { startMinimized: hiddenLaunch, closeToTray: true, notifyMessages: true, notifyOnProblem: true };
  class FakeNotification extends EventEmitter {
    static isSupported() { return alerts; }
    constructor(options) { super(); this.options = options; }
    show() { notes.push(this); }
  }
  class TestWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.visible = this.minimized = this.destroyed = false;
      this.snapshot = null;
      this.scripts = [];
      this.webContents = {
        getURL: () => this.url,
        send: (channel, value) => navigation.push([channel, value, this.scripts.slice()]),
        setWindowOpenHandler() {}, setFrameRate() {}, on() {}, setAudioMuted() {},
        executeJavaScript: async code => {
          this.scripts.push(code);
          if (code === 'window.DashboardResume?.snapshot()') return this.snapshot;
          if (options.webPreferences.offscreen) return ['YQ=='];
        },
      };
      windows.push(this);
    }
    async loadURL(url) { this.url = url; this.emit('ready-to-show'); }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return this.minimized; }
    isMaximized() { return this.maximized || false; }
    getNormalBounds() { return { x: 35, y: 50, width: 1100, height: 800 }; }
    maximize() { this.maximized = true; }
    show() { this.visible = true; this.emit('show'); }
    minimize() { this.minimized = true; this.emit('minimize'); }
    restore() { this.minimized = false; this.emit('restore'); }
    hide() { this.visible = false; this.emit('hide'); }
    focus() {}
    destroy() { this.destroyed = true; this.emit('closed'); }
    close() { this.emit('close', { preventDefault() {} }); }
  }
  const directory = path.resolve(__dirname, '../electron');
  const context = vm.createContext({
    module: { exports: {} }, __dirname: directory, console, Buffer, URL,
    process: { env: { LOCALAPPDATA: root }, resourcesPath: root, argv: hiddenLaunch ? ['--hidden'] : [] },
    setTimeout: timer.setTimeout, clearTimeout: timer.clearTimeout, setInterval: timer.setTimeout, setImmediate,
    countStart: () => { starts++; },
    require: name => name === 'electron' ? { app, BrowserWindow: TestWindow, nativeImage: { createEmpty() {}, createFromPath() {} }, ipcMain: { handle() {} }, Notification: FakeNotification }
      : name === './updates' ? require('../electron/updates') : name === './migrate' ? { findOldInstall: () => null }
      : name.endsWith('src' + path.sep + 'settings.js') ? { read: () => preferences } : require(name),
  });
  vm.runInContext(fs.readFileSync(path.join(directory, 'main.js'), 'utf8') + `
    startEngine = () => countStart();
    module.exports = {
      stop: stopEngine, restart: restartEngine,
      openWindow, engineListening, extractFrames, activity, raiseAlert,
      setChild(value) { child = value; value.on('exit', () => { if (child === value) child = null; }); },
      state() { return { suspended, quitting }; }
    };
  `, context);
  const child = new EventEmitter(), sent = []; let kills = 0;
  child.postMessage = message => { sent.push(message); }; child.kill = () => { kills++; return true; };
  context.module.exports.setChild(child);
  return { ...context.module.exports, app, child, sent, timer, windows, notes, navigation, preferences, kills: () => kills, quits: () => quits, starts: () => starts };
}

test('clicking a Windows activity reopens a retired dashboard and navigates after restoring its old view', async t => {
  const h = harness(t, { alerts: true });
  h.engineListening(8788);
  const w = h.windows[0];
  h.activity({ message: 1 });
  await h.timer.advance(9000);
  assert.equal(h.notes.length, 0);
  w.snapshot = { view: 'media', y: 10 };
  w.minimize();
  await h.timer.advance(30000);
  assert.equal(w.isDestroyed(), true);
  h.activity({ message: 2, filename: 'private name' });
  await h.timer.advance(9000);
  assert.equal(h.notes.length, 1);
  assert.equal(h.notes[0].options.body, '2 messages saved');
  assert.equal(h.notes[0].options.silent, true);
  h.notes[0].emit('click');
  await h.timer.settle();
  assert.equal(h.windows[1].visible, true);
  assert.deepEqual(h.navigation, [['wb:notification', 'convo', ['window.DashboardResume?.restore({"view":"media","y":10})']]]);
  h.windows[1].url = 'https://untrusted.invalid/';
  h.notes[0].emit('click');
  await h.timer.settle();
  assert.equal(h.navigation.length, 1);
});

test('disabled and foreground alerts stay silent and delayed alerts respect changes during grouping', async t => {
  const h = harness(t, { hiddenLaunch: true, alerts: true });
  h.engineListening(8788);
  h.activity({ message: 2 });
  h.preferences.notifyMessages = false;
  h.preferences.notifyOnProblem = false;
  await h.timer.advance(10000);
  h.raiseAlert('storage');
  assert.equal(h.notes.length, 0);
  h.preferences.notifyOnProblem = true;
  h.raiseAlert('storage');
  assert.equal(h.notes.length, 1);
  assert.equal(h.notes[0].options.silent, false);
  h.notes[0].emit('click');
  await h.timer.settle();
  assert.equal(h.navigation[0][1], 'storage');
});

test('desktop shutdown waits for the engine prepared-stop reply before killing, then waits for exit and profile release', async t => {
  const h = harness(t); let resolved = false;
  const pending = h.stop().then(() => { resolved = true; });
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0].type, 'prepare-stop'); assert.equal(h.kills(), 0);
  h.child.emit('message', { type: 'unrelated-message' }); assert.equal(h.kills(), 0);
  h.child.emit('message', { type: 'prepared-stop' }); assert.equal(h.kills(), 1); assert.equal(resolved, false);
  h.child.emit('exit', 0); await h.timer.advance(1499); assert.equal(resolved, false);
  await h.timer.advance(1); await pending; assert.equal(resolved, true); assert.equal(h.state().suspended, true);
});

test('desktop shutdown kills a nonresponsive engine after the 12-second grace deadline and resolves by the 20-second cap if exit is absent', async t => {
  const h = harness(t); let resolved = false;
  const pending = h.stop().then(() => { resolved = true; });
  await h.timer.advance(11999); assert.equal(h.kills(), 0); assert.equal(resolved, false);
  await h.timer.advance(1); assert.equal(h.kills(), 1); assert.equal(resolved, false);
  await h.timer.advance(7999); assert.equal(resolved, false);
  await h.timer.advance(1); await pending; assert.equal(resolved, true);
  assert.equal(h.kills(), 1);
});

test('an engine exiting while preparing shutdown cancels the stale kill timer', async t => {
  const h = harness(t); const pending = h.stop();
  h.child.emit('exit', 1); await h.timer.advance(1500); await pending;
  await h.timer.advance(20000); assert.equal(h.kills(), 0);
  assert.equal(h.child.listenerCount('message'), 0);
});

test('desktop restart deduplicates requests and launches only after engine exit plus the profile grace period', async t => {
  const h = harness(t), first = h.restart(), second = h.restart();
  assert.equal(first, second); assert.equal(h.sent.length, 1); assert.equal(h.starts(), 0);
  h.child.emit('message', { type: 'prepared-stop' }); await h.timer.advance(3000); assert.equal(h.starts(), 0);
  h.child.emit('exit', 0); await h.timer.advance(1499); assert.equal(h.starts(), 0);
  await h.timer.advance(1); await first; assert.equal(h.starts(), 1); assert.equal(h.state().suspended, false);
});

test('tray startup and background engine restarts avoid loading a dashboard until requested', t => {
  const h = harness(t, { hiddenLaunch: true });
  h.engineListening(8788);
  h.engineListening(8788);
  assert.equal(h.windows.length, 0);
  h.openWindow();
  assert.equal(h.windows.length, 1);
  assert.equal(h.windows[0].visible, true);
});

test('closing to the tray releases an idle dashboard and restores the window and browsing state', async t => {
  const h = harness(t);
  h.engineListening(8788);
  const first = h.windows[0];
  first.snapshot = { view: 'media', y: 400 };
  first.maximize();
  first.close();
  await h.timer.advance(29999);
  assert.equal(first.isDestroyed(), false);
  await h.timer.advance(1);
  assert.equal(first.isDestroyed(), true);
  assert.equal(h.kills(), 0);
  h.engineListening(8788);
  assert.equal(h.windows.length, 1);
  h.openWindow();
  await h.timer.settle();
  const reopened = h.windows[1];
  assert.equal(reopened.options.x, 35);
  assert.equal(reopened.isMaximized(), true);
  assert.deepEqual(reopened.scripts, ['window.DashboardResume?.restore({"view":"media","y":400})']);
});

test('minimized dashboard retains playback or pending work and a reopened window cancels pending retirement', async t => {
  const h = harness(t);
  h.engineListening(8788);
  const w = h.windows[0];
  w.snapshot = { stayOpen: true };
  w.minimize();
  await h.timer.advance(30000);
  assert.equal(w.isDestroyed(), false);
  let resolveSnapshot;
  w.snapshot = new Promise(resolve => { resolveSnapshot = resolve; });
  await h.timer.advance(30000);
  h.openWindow();
  resolveSnapshot({ view: 'home' });
  await h.timer.settle();
  assert.equal(w.isDestroyed(), false);
  assert.equal(w.isMinimized(), false);
  assert.equal(h.windows.length, 1);
});

test('hidden frame decoder is reused within a burst and disposed when idle', async t => {
  const h = harness(t, { hiddenLaunch: true });
  const first = await h.extractFrames(__filename, 1, 400);
  assert.equal(Buffer.from(first[0]).toString(), 'a');
  await h.timer.advance(4000);
  await h.extractFrames(__filename, 1, 400);
  await h.timer.advance(4999);
  assert.equal(h.windows.length, 1);
  assert.equal(h.windows[0].isDestroyed(), false);
  await h.timer.advance(1);
  assert.equal(h.windows[0].isDestroyed(), true);
});

test('quitting prevents the first native quit until preparation completes and suppresses an already requested restart', async t => {
  const h = harness(t); const restart = h.restart(); let prevented = 0;
  h.app.emit('before-quit', { preventDefault: () => { prevented++; } });
  assert.equal(prevented, 1); assert.equal(h.quits(), 0); assert.equal(h.state().quitting, true);
  h.child.emit('message', { type: 'prepared-stop' }); h.child.emit('exit', 0);
  await h.timer.advance(1500); await restart;
  assert.equal(h.starts(), 0); assert.equal(h.quits(), 1);
  h.app.emit('before-quit', { preventDefault: () => { prevented++; } }); assert.equal(prevented, 1);
});

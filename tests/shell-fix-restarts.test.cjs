'use strict';
// An engine that dies soon after it got ready is a failing engine too: the
// wait grows and the tray says so. A deliberate restart is as quick as ever.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const MIN = 60 * 1000;

function shell(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-shell-restarts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = new EventEmitter();
  Object.assign(app, { isPackaged: false, getVersion: () => '2.5.0', setPath() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), quit() {}, exit() {} });
  const clock = { now: 1_000_000 }, engines = [], timers = [], toasts = [];
  class Notification extends EventEmitter { constructor(options) { super(); this.title = options.title; } show() { toasts.push(this.title); } static isSupported() { return true; } }
  class FakeDate extends Date { static now() { return clock.now; } }
  const context = vm.createContext({
    module: { exports: {} }, __dirname: path.resolve(__dirname, '../electron'), console: { log() {}, error() {}, warn() {} }, Buffer, URL, Date: FakeDate,
    process: { env: { LOCALAPPDATA: root }, resourcesPath: root, argv: ['--hidden'] },
    setTimeout: (fn, ms) => { const timer = { fn, ms, unref() {} }; timers.push(timer); return timer; },
    clearTimeout: timer => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); },
    setInterval: () => ({ unref() {} }), setImmediate,
    require: name => name === 'electron' ? { app, nativeImage: { createEmpty() {}, createFromPath() {} }, ipcMain: { handle() {} }, Notification,
      utilityProcess: { fork: () => { const engine = new EventEmitter(); engine.sent = []; engine.postMessage = msg => engine.sent.push(msg); engine.kill = () => engine.emit('exit', 0); engines.push(engine); return engine; } } }
      : name === './migrate' ? { findOldInstall: () => null }
      : name.endsWith('src' + path.sep + 'settings.js') ? { read: () => ({ startMinimized: true, closeToTray: true, notifyOnProblem: true }) }
      : name.startsWith('./') ? require(path.resolve(__dirname, '../electron', name)) : require(name),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../electron/main.js'), 'utf8') + `
    refreshCaBundle = () => null; bundledChrome = () => null; sendAiKey = () => {};
    get = async () => ({ health: { ok: true }, link: { status: 'ready' } });
    module.exports = { startEngine, restartEngine, pollHealth, label: () => trayState.describe(trayFacts()).label };
  `, context);
  const h = context.module.exports;
  return {
    ...h, engines, clock, toasts,
    // The newest engine gets ready (or not), lives for a while and dies.
    // Returns how long the shell waits before the next one; that one is started.
    die(lived, { ready = true } = {}) {
      const engine = engines.at(-1);
      if (ready) engine.emit('message', { type: 'listening', port: 8788 });
      clock.now += lived;
      timers.length = 0;
      engine.emit('exit', 134);
      const wait = timers.at(-1).ms, label = h.label();
      timers.at(-1).fn();
      return { wait, label };
    },
    fire(match) { for (const timer of timers.filter(match)) { timers.splice(timers.indexOf(timer), 1); timer.fn(); } },
  };
}

test('an engine that keeps dying just after it is ready is waited for longer, and the tray says so', t => {
  const h = shell(t);
  h.startEngine();
  const seen = Array.from({ length: 7 }, () => h.die(5000));
  assert.deepEqual(seen.map(s => s.wait), [2000, 4000, 8000, 16000, 32000, 60000, 60000]);
  assert.deepEqual(seen.map(s => s.label).slice(0, 4), ['Starting…', 'Starting…', 'Capture cannot start', 'Capture cannot start']);
});

test('one that never gets ready is treated as before', t => {
  const h = shell(t);
  h.startEngine();
  const seen = Array.from({ length: 4 }, () => h.die(5000, { ready: false }));
  assert.deepEqual(seen.map(s => s.wait), [2000, 4000, 8000, 16000]);
  assert.equal(seen[2].label, 'Capture cannot start');
});

test('a crash after a good run starts over from the shortest wait', t => {
  const h = shell(t);
  h.startEngine();
  h.die(5000); h.die(5000);
  assert.deepEqual(h.die(60 * MIN), { wait: 2000, label: 'Starting…' });
  assert.equal(h.die(60 * MIN).wait, 2000);
  assert.equal(h.die(5000).wait, 4000);
});

test('the alert about it comes twice a day at most, however healthy each engine looks at first', async t => {
  const h = shell(t);
  h.startEngine();
  const run = async lived => { h.engines.at(-1).emit('message', { type: 'listening', port: 8788 }); await h.pollHealth(); return h.die(lived); };
  const start = h.clock.now;
  while (h.clock.now - start < 23 * 60 * MIN) await run(4 * MIN);
  assert.deepEqual(h.toasts, Array(2).fill('WhatsBackUp: capture cannot start'));
  // Once it has run well, a new series of crashes is news again.
  await run(60 * MIN);
  for (let i = 0; i < 3; i++) await run(5000);
  assert.equal(h.toasts.length, 3);
});

test('a restart on purpose is not a failure, also in the middle of a run of crashes', async t => {
  const h = shell(t);
  h.startEngine();
  for (let i = 0; i < 4; i++) h.die(5000);
  h.engines.at(-1).emit('message', { type: 'listening', port: 8788 });
  const before = h.engines.length;
  const done = h.restartEngine();
  h.engines.at(-1).emit('message', { type: 'prepared-stop' });
  assert.equal(h.label(), 'Starting…');
  h.fire(timer => timer.ms === 1500);          // the pause that lets Chrome go, as always
  await done;
  assert.equal(h.engines.length, before + 1);
  assert.equal(h.die(5000).wait, 2000);
});

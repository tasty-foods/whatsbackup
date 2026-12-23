'use strict';
// When another program holds the port the owner is offered a free one. Nothing
// changes without that click, and never while the other program may be WhatsBackUp.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const until = async what => { for (let i = 0; i < 400; i++) { if (what()) return; await new Promise(resolve => setTimeout(resolve, 10)); } assert.fail('timed out'); };
const rest = () => new Promise(resolve => setTimeout(resolve, 150));

// The port is taken by a server that answers like this; false when nothing holds it.
async function shell(t, answer, env = {}, reserved = () => false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-shell-port-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const other = http.createServer(answer || ((req, res) => res.end('<title>Something else</title>')));
  // Low enough to leave room for the ports after it.
  while (!other.listening) await new Promise(resolve => { other.once('error', resolve); other.listen(20000 + Math.floor(Math.random() * 20000), '127.0.0.1', resolve); });
  t.after(() => { other.closeAllConnections(); other.close(); });
  const port = other.address().port;
  const app = new EventEmitter();
  Object.assign(app, { isPackaged: false, getVersion: () => '2.5.0', setPath() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), quit() {}, exit() {} });
  const h = { port, engines: [], errors: [], asked: [], written: [], saved: { port, startMinimized: true, closeToTray: true } };
  const dialog = {
    showErrorBox: (title, text) => h.errors.push(text),
    showMessageBox: options => {
      const answered = Promise.withResolvers();
      options.signal.addEventListener('abort', () => answered.resolve({ response: options.cancelId }));
      h.asked.push({ ...options, answer: response => { answered.resolve({ response }); return rest(); } });
      return answered.promise;
    },
  };
  const context = vm.createContext({
    module: { exports: {} }, __dirname: path.resolve(__dirname, '../electron'), console: { log() {}, error() {}, warn() {} }, Buffer, URL, AbortController, setImmediate,
    process: { env: { LOCALAPPDATA: root, ...env }, resourcesPath: root, argv: ['--hidden'] },
    setTimeout: () => ({ unref() {} }), clearTimeout() {}, setInterval: () => ({ unref() {} }),
    require: name => name === 'electron' ? { app, dialog, nativeImage: { createEmpty() {}, createFromPath() {} }, ipcMain: { handle() {} }, Notification: { isSupported: () => false },
      utilityProcess: { fork: () => { const engine = new EventEmitter(); engine.postMessage = () => {}; engine.kill = () => engine.emit('exit', 0); h.engines.push(engine); return engine; } } }
      : name === './migrate' ? { findOldInstall: () => null }
      : name.endsWith('src' + path.sep + 'settings.js') ? { read: () => h.saved, write: patch => { if (h.locked) throw Error(h.locked); h.written.push({ ...patch }); Object.assign(h.saved, patch); } }
      : name.startsWith('./') ? require(path.resolve(__dirname, '../electron', name)) : name === 'net' ? {
        createServer: () => {
          const real = net.createServer(), listen = real.listen;
          real.listen = (at, ...rest) => (reserved(at, h.port) ? (process.nextTick(() => real.emit('error', Object.assign(Error('listen EACCES'), { code: 'EACCES' }))), real) : listen.call(real, at, ...rest));
          return real;
        },
      } : require(name),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../electron/main.js'), 'utf8') + `
    refreshCaBundle = () => null; bundledChrome = () => null; sendAiKey = () => {};
    module.exports = { startEngine };
  `, context);
  Object.assign(h, context.module.exports);
  h.conflict = (at = port) => { const engine = h.engines.at(-1); engine.emit('message', { type: 'port-in-use', port: at }); engine.emit('exit', 0); };
  h.startEngine();
  h.conflict();
  return h;
}

test('another program on the port: the old text, plus a free port that is used only after the click', async t => {
  const h = await shell(t);
  await until(() => h.asked.length);
  const box = h.asked[0];
  assert.equal(box.message, `Port ${h.port} is already in use, so the dashboard can't start.`);
  assert.match(box.detail, /^Close the other copy of WhatsBackUp or the program that uses this port\. Then right-click the WhatsBackUp tray icon and choose Try again now\./);
  const free = Number(/Use port (\d+) instead/.exec(box.buttons[1])[1]);
  assert.ok(free > h.port && free <= 65535);
  assert.equal(box.defaultId, 0);
  assert.equal(box.cancelId, 0);
  assert.deepEqual([h.written, h.engines.length], [[], 1], 'nothing happens before the answer');
  await box.answer(1);
  assert.deepEqual(h.written, [{ port: free }]);
  assert.equal(h.engines.length, 2, 'the engine starts at once');
  assert.deepEqual(h.errors, []);
  const second = http.createServer((req, res) => res.end('another one'));
  await new Promise(resolve => second.listen(free, '127.0.0.1', resolve));
  t.after(() => { second.closeAllConnections(); second.close(); });
  h.conflict(free);
  await until(() => h.asked.length === 2);
});

test('closing the question changes nothing and it is not asked again', async t => {
  const h = await shell(t);
  await until(() => h.asked.length);
  await h.asked[0].answer(0);
  h.startEngine();
  h.conflict();
  await rest();
  assert.deepEqual([h.written, h.asked.length, h.errors.length], [[], 1, 0]);
});

test('no other port is offered when WhatsBackUp itself may be on it, or the port is set from outside', async t => {
  const plain = /^Port \d+ is already in use, so the dashboard can't start\.\n\nClose the other copy .* choose Try again now\.$/;
  for (const [answer, env] of [
    [(req, res) => res.end('<!doctype html><title>WhatsBackUp</title>')],
    [(req, res) => req.socket.destroy()],
    [undefined, { PORT: '8788' }],
  ]) {
    const h = await shell(t, answer, env);
    await until(() => h.errors.length);
    assert.match(h.errors[0], plain);
    assert.deepEqual([h.asked.length, h.written], [0, []]);
  }
});

test('a port that Windows keeps for itself is named so, and a free one is found beyond the reserved block', async t => {
  // Ranges of a hundred, side by side. Whatever answers there is not asked: it cannot be WhatsBackUp.
  const h = await shell(t, () => assert.fail('nobody should be asked'), {}, (at, port) => at >= port && at < port + 500);
  await until(() => h.asked.length);
  const box = h.asked[0], free = Number(/Use port (\d+) instead/.exec(box.buttons[1])[1]);
  assert.equal(box.message, `Port ${h.port} is reserved by Windows, so the dashboard can't start.`);
  assert.doesNotMatch(box.detail, /Close the other copy/);
  assert.match(box.detail, new RegExp(`use port ${free} from now on`));
  assert.ok(free >= h.port + 500 && free <= 65535);
  assert.deepEqual([box.defaultId, box.cancelId, h.written], [0, 0, []]);
  await box.answer(1);
  assert.deepEqual(h.written, [{ port: free }]);
  assert.equal(h.engines.length, 2);
});

test('with nothing to offer, a reserved port is still named', async t => {
  const h = await shell(t, undefined, {}, () => true);
  await until(() => h.errors.length);
  assert.match(h.errors[0], /^Port \d+ is reserved by Windows, so the dashboard can't start\.\n\n/);
  assert.equal(h.asked.length, 0);
});

test('the question goes away when the engine gets its port after all', async t => {
  const h = await shell(t);
  await until(() => h.asked.length);
  h.startEngine();
  h.engines.at(-1).emit('message', { type: 'listening', port: h.port });
  assert.equal(h.asked[0].signal.aborted, true);
  await rest();
  assert.deepEqual([h.written, h.engines.length], [[], 2]);
});

test('settings that cannot be saved are reported and the engine stays on its port', async t => {
  const h = await shell(t);
  await until(() => h.asked.length);
  h.locked = 'The settings file could not be opened right now.';
  await h.asked[0].answer(1);
  assert.match(h.errors[0], /could not be opened right now/);
  assert.equal(h.saved.port, h.port);
});

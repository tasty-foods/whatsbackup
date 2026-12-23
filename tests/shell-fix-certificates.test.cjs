'use strict';
// The copy of the Windows certificate roots the engine is started with: any
// user name will do, and renewing it never holds up the desktop.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

function shell(t, name, processes) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = new EventEmitter();
  Object.assign(app, { isPackaged: false, getVersion: () => '2.5.0', setPath() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), quit() {}, exit() {} });
  const context = vm.createContext({
    module: { exports: {} }, __dirname: path.resolve(__dirname, '../electron'), console: { log() {}, error() {}, warn() {} }, Buffer, URL,
    process: { env: { ...process.env, LOCALAPPDATA: root }, resourcesPath: root, argv: [] },
    setTimeout: () => ({ unref() {} }), clearTimeout() {}, setInterval: () => ({ unref() {} }), setImmediate,
    require: name => name === 'electron' ? { app, nativeImage: { createEmpty() {}, createFromPath() {} }, ipcMain: { handle() {} }, Notification: { isSupported: () => false } }
      : name === './migrate' ? { findOldInstall: () => null }
      : name === 'child_process' ? processes
      : name.endsWith('src' + path.sep + 'settings.js') ? { read: () => ({}) }
      : name.startsWith('./') ? require(path.resolve(__dirname, '../electron', name)) : require(name),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../electron/main.js'), 'utf8') + '\nmodule.exports = { refreshCaBundle, CA_BUNDLE };', context);
  return context.module.exports;
}

test('the first copy is made for a user name with quotes and other letters in it', { skip: process.platform !== 'win32' }, t => {
  const h = shell(t, "wb-ca-o'neil ’ דוד $x-", childProcess);
  assert.equal(h.refreshCaBundle(), h.CA_BUNDLE);
  assert.match(fs.readFileSync(h.CA_BUNDLE, 'latin1'), /^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/);
  assert.deepEqual(fs.readdirSync(path.dirname(h.CA_BUNDLE)).filter(name => name.startsWith('system-roots')), ['system-roots.pem']);
});

test('an old copy is used at once and renewed behind the scenes, whole or not at all', t => {
  const started = [];
  const h = shell(t, 'wb-ca-old-', {
    execFileSync() { throw new Error('the desktop must not wait for this'); },
    execFile(file, args, options, done) { started.push({ options, done }); return { unref() {} }; },
  });
  const OLD = 'old '.repeat(400), NEW = 'new '.repeat(400);
  fs.mkdirSync(path.dirname(h.CA_BUNDLE), { recursive: true });
  const age = days => { const when = new Date(Date.now() - days * 24 * 3600 * 1000); fs.utimesSync(h.CA_BUNDLE, when, when); };
  const now = () => fs.readFileSync(h.CA_BUNDLE, 'utf8');
  fs.writeFileSync(h.CA_BUNDLE, OLD); age(1);
  assert.equal(h.refreshCaBundle(), h.CA_BUNDLE);
  assert.equal(started.length, 0, 'a recent copy is left alone');
  age(8);
  assert.equal(h.refreshCaBundle(), h.CA_BUNDLE);
  assert.equal(h.refreshCaBundle(), h.CA_BUNDLE);
  assert.equal(started.length, 1, 'one renewal at a time');
  assert.equal(now(), OLD);
  const target = started[0].options.env.WB_CA_TARGET;
  assert.notEqual(target, h.CA_BUNDLE);
  // PowerShell fails halfway: the old copy stays, and the next start tries again.
  fs.writeFileSync(target, 'half');
  started[0].done(new Error('killed'));
  assert.equal(now(), OLD);
  h.refreshCaBundle();
  assert.equal(started.length, 2);
  fs.writeFileSync(started[1].options.env.WB_CA_TARGET, NEW);
  started[1].done(null);
  assert.equal(now(), NEW);
  assert.deepEqual(fs.readdirSync(path.dirname(h.CA_BUNDLE)).filter(name => name.startsWith('system-roots')), ['system-roots.pem']);
  h.refreshCaBundle();
  assert.equal(started.length, 2);
});

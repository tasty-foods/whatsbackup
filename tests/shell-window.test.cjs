'use strict';
// The dashboard window never leaves the dashboard, and links open outside only
// for web and mail addresses.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

function shell(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-shell-window-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = new EventEmitter();
  Object.assign(app, { isPackaged: false, getVersion: () => '2.5.0', setPath() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), quit() {}, exit() {} });
  const opened = [], windows = [];
  class TestWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.handlers = {};
      this.webContents = {
        getURL: () => this.url,
        on: (name, fn) => { this.handlers[name] = fn; },
        setWindowOpenHandler: fn => { this.openHandler = fn; },
        setAudioMuted() {}, setFrameRate() {},
        executeJavaScript: async () => null,
      };
      windows.push(this);
    }
    async loadURL(url) { this.url = url; }
    isDestroyed() { return false; } isVisible() { return true; } isMinimized() { return false; }
    show() {} focus() {} maximize() {}
  }
  const context = vm.createContext({
    module: { exports: {} }, __dirname: path.resolve(__dirname, '../electron'), console, Buffer, URL,
    process: { env: { LOCALAPPDATA: root }, resourcesPath: root, argv: [] },
    setTimeout: () => ({ unref() {} }), clearTimeout() {}, setInterval: () => ({ unref() {} }), setImmediate,
    require: name => name === 'electron' ? { app, BrowserWindow: TestWindow, shell: { openExternal: url => { opened.push(url); } }, nativeImage: { createEmpty() {}, createFromPath() {} }, ipcMain: { handle() {} }, Notification: { isSupported: () => false } }
      : name === './migrate' ? { findOldInstall: () => null }
      : name.endsWith('src' + path.sep + 'settings.js') ? { read: () => ({ closeToTray: true }) }
      : name.startsWith('./') ? require(path.resolve(__dirname, '../electron', name)) : require(name),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../electron/main.js'), 'utf8') + `
    startEngine = () => {};
    module.exports = { engineListening };
  `, context);
  return { ...context.module.exports, opened, windows };
}

test('the dashboard window stays on the dashboard and hands only web links to the browser', t => {
  const h = shell(t);
  h.engineListening(8799);
  const w = h.windows[0];
  assert.equal(w.options.webPreferences.sandbox, true);
  const navigate = url => { let prevented = false; w.handlers['will-navigate']({ url, preventDefault: () => { prevented = true; } }, url); return prevented; };
  assert.equal(navigate('http://127.0.0.1:8799/third-party.html'), false);
  assert.equal(navigate('file:///C:/Users/x/photo.jpg'), true);
  assert.equal(navigate('https://example.com/'), true);
  assert.deepEqual(h.opened, ['https://example.com/']);
  let redirected = false;
  w.handlers['will-redirect']({ url: 'http://evil.example/', preventDefault: () => { redirected = true; } });
  assert.equal(redirected, true);
  for (const url of ['ms-calculator:', 'file:///C:/Windows/System32/calc.exe', 'javascript:alert(1)']) {
    assert.equal(w.openHandler({ url }).action, 'deny');
  }
  assert.deepEqual(h.opened, ['https://example.com/']);
  w.openHandler({ url: 'https://takeout.google.com/' });
  w.openHandler({ url: 'mailto:help@example.com' });
  assert.deepEqual(h.opened, ['https://example.com/', 'https://takeout.google.com/', 'mailto:help@example.com']);
});

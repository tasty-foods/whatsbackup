'use strict';
// The tray never says "Capturing" while nothing is being saved, and the owner
// is told once per problem.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { describe: tray, CONNECT_GRACE_MS, LINK_ALERT_MS } = require('../electron/tray-state');
const { isInside } = require('../electron/file-actions');

const MIN = 60 * 1000;
const up = facts => tray({ engineUp: true, healthy: true, storageOk: true, ...facts });

test('tray labels follow the link, the media folder and the engine', () => {
  assert.deepEqual(up({ status: 'ready' }), { label: 'Capturing', icon: 'tray-ok.ico', alertKey: null });
  assert.equal(up({ status: 'qr' }).label, 'Scan the QR code to link WhatsApp');
  assert.equal(up({ status: 'qr' }).alertKey, 'relink');
  assert.equal(up({ status: 'error', needsRelink: true }).alertKey, 'relink');
  assert.equal(up({ status: 'starting', downMs: 2 * MIN }).label, 'Connecting…');
  assert.equal(up({ status: 'starting', downMs: 2 * MIN }).alertKey, null);
  assert.equal(up({ status: 'authenticated', downMs: CONNECT_GRACE_MS + 1 }).label, 'WhatsApp is not connected');
  const brief = up({ status: 'disconnected', downMs: 6 * MIN });
  assert.equal(brief.label, 'WhatsApp is not connected');
  assert.equal(brief.icon, 'tray-warn.ico');
  assert.equal(brief.alertKey, null);
  assert.equal(up({ status: 'disconnected', downMs: LINK_ALERT_MS }).alertKey, 'link-down');
  assert.deepEqual(up({ status: 'qr', linkDisabled: true }), { label: 'Capturing', icon: 'tray-ok.ico', alertKey: null });
  assert.equal(up({ status: 'ready', storageOk: false }).label, 'Cannot save new files');
  assert.equal(up({ status: 'ready', storageOk: false }).alertKey, 'storage');
  assert.equal(up({ status: 'ready', healthy: false }).alertKey, 'capture-broken');
  // An engine that does not report the link behaves as before.
  assert.equal(up({}).label, 'Capturing');
  assert.equal(tray({ engineUp: false }).label, 'Starting…');
  assert.equal(tray({ engineUp: false, failedStarts: 3 }).alertKey, 'engine-failing');
  assert.equal(up({ unresponsive: true, status: 'ready' }).label, 'Not responding');
});

test('a folder inside the program folder is recognised, a look-alike next to it is not', () => {
  assert.equal(isInside('D:\\WhatsBackUp', 'd:\\whatsbackup\\Media\\', 'win32'), true);
  assert.equal(isInside('D:\\WhatsBackUp', 'D:\\WhatsBackUp', 'win32'), true);
  assert.equal(isInside('D:\\WhatsBackUp', 'D:\\WhatsBackUp Media', 'win32'), false);
  assert.equal(isInside('D:\\WhatsBackUp', 'E:\\WhatsBackUp\\Media', 'win32'), false);
  assert.equal(isInside('', 'D:\\x', 'win32'), false);
});

// main.js in a vm with fakes: feed health answers, count the notifications.
function shell(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-shell-tray-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = new EventEmitter();
  Object.assign(app, { isPackaged: false, getVersion: () => '2.5.0', setPath() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), quit() {}, exit() {} });
  const context = vm.createContext({
    module: { exports: {} }, __dirname: path.resolve(__dirname, '../electron'), console, Buffer, URL,
    process: { env: { LOCALAPPDATA: root }, resourcesPath: root, argv: [] },
    setTimeout: () => ({ unref() {} }), clearTimeout() {}, setInterval: () => ({ unref() {} }), setImmediate,
    require: name => name === 'electron' ? { app, nativeImage: { createEmpty() {}, createFromPath() {} }, ipcMain: { handle() {} }, Notification: { isSupported: () => false } }
      : name === './migrate' ? { findOldInstall: () => null }
      : name.endsWith('src' + path.sep + 'settings.js') ? { read: () => ({ closeToTray: true, notifyOnProblem: true }) }
      : name.startsWith('./') ? require(path.resolve(__dirname, '../electron', name)) : require(name),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../electron/main.js'), 'utf8') + `
    const answers = [], notes = [];
    get = async () => answers.shift();
    notify = (title) => { notes.push(title); };
    child = { kill() {} }; serverPort = 8799; healthTimer = {};
    module.exports = { answers, notes, poll: pollHealth, label: () => trayState.describe(trayFacts()).label };
  `, context);
  return context.module.exports;
}

test('the health loop tells the owner once per problem and the tray follows each answer', async t => {
  const h = shell(t);
  const step = async (answer) => { h.answers.push(answer); await h.poll(); return h.label(); };
  const ready = { health: { ok: true }, link: { status: 'ready', since: Date.now() } };
  const qr = { health: { ok: true }, link: { status: 'qr', since: Date.now() } };
  assert.equal(await step(ready), 'Capturing');
  assert.equal(await step(qr), 'Scan the QR code to link WhatsApp');
  assert.equal(await step(qr), 'Scan the QR code to link WhatsApp');
  assert.equal(h.notes.length, 1);
  assert.equal(await step(ready), 'Capturing');
  assert.equal(await step(qr), 'Scan the QR code to link WhatsApp');
  assert.equal(h.notes.length, 2);
  assert.equal(await step({ health: { ok: true, storageOk: false, storageError: 'The disk is full.' }, link: { status: 'ready' } }), 'Cannot save new files');
  assert.equal(h.notes.length, 3);
  assert.match(h.notes[2], /cannot be saved/);
  // An older engine without link facts: as before.
  assert.equal(await step({ health: { ok: true } }), 'Capturing');
});

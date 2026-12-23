'use strict';
// A release server that never answers must not leave the window saying
// "Checking…" until the app is restarted.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createUpdates, RETRY_INTERVAL } = require('../electron/updates');

// Shares one check between callers until it is over and announces a failure
// before it rejects, like electron-updater does.
function updater(answers) {
  const u = Object.assign(new EventEmitter(), { asked: 0, checkForUpdatesPromise: null });
  u.checkForUpdates = () => {
    if (u.checkForUpdatesPromise) return u.checkForUpdatesPromise;
    u.asked++;
    u.emit('checking-for-update');
    const mine = u.checkForUpdatesPromise = answers.shift()(u).catch(e => { u.emit('error', e, 'Cannot check for updates: ' + e.stack); throw e; });
    const over = () => { if (u.checkForUpdatesPromise === mine) u.checkForUpdatesPromise = null; };
    mine.then(over, over);
    return mine;
  };
  return u;
}
const create = (u, more) => createUpdates({ getUpdater: () => u, packaged: true, current: '1.0.0', logger: { error() {} }, checkLimit: 60, ...more });
const upToDate = async u => { u.emit('update-not-available', { version: '1.0.0' }); return { isUpdateAvailable: false }; };

test('the library still keeps its pending check where the fix lets go of it', () => {
  const source = require('node:fs').readFileSync(require.resolve('electron-updater/out/AppUpdater.js'), 'utf8');
  assert.match(source, /let checkForUpdatesPromise = this\.checkForUpdatesPromise;/);
  assert.match(source, /this\.emit\("error", e, `Cannot check for updates: /, 'how a failed check is told from a failed download or install');
});

test('a check that is never answered ends as an error and the next one asks again', async () => {
  const u = updater([() => new Promise(() => {}), upToDate]);
  const updates = create(u);
  const first = updates.check();
  assert.equal(updates.status().status, 'checking');
  assert.equal(updates.check(), first, 'clicks during a check share it');
  assert.equal((await first).status, 'error');
  assert.match(updates.status().error, /did not answer/);
  assert.equal((await updates.check()).status, 'current');
  assert.equal(u.asked, 2);
});

test('in the background the next try comes after fifteen minutes, not four hours', async () => {
  const updates = create(updater([() => new Promise(() => {})]));
  const waits = [], ticks = [];
  updates.startAutomatic(() => true, (fn, ms) => { ticks.push(fn); waits.push(ms); return ticks.length; }, () => {});
  await ticks[0]();
  assert.equal(waits.at(-1), RETRY_INTERVAL);
  updates.stopAutomatic();
});

test('an answer that comes after all is still used, and its failure is not left unhandled', async t => {
  const unhandled = [];
  const note = error => unhandled.push(error);
  process.on('unhandledRejection', note);
  t.after(() => process.off('unhandledRejection', note));
  const late = Promise.withResolvers();
  const u = updater([() => late.promise]);
  const updates = create(u);
  assert.equal((await updates.check()).status, 'error');
  u.emit('update-available', { version: '2.0.0' });
  late.resolve({ isUpdateAvailable: true, downloadPromise: Promise.reject(Error('disk full')) });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(unhandled, []);
  assert.equal(updates.status().error, 'disk full');
});

// One check is given up on; the next one finds a version and downloads it.
async function readyAfterAnAbandonedCheck(more, upTo = 'ready') {
  const hung = Promise.withResolvers();
  const u = updater([() => hung.promise, async up => {
    up.emit('update-available', { version: '2.0.0' });
    if (upTo === 'ready') up.emit('update-downloaded', { version: '2.0.0' });
    return { isUpdateAvailable: true, downloadPromise: new Promise(() => {}) };
  }]);
  u.quitAndInstall = () => { u.installs = (u.installs || 0) + 1; };
  const updates = create(u, more);
  assert.equal((await updates.check()).status, 'error');
  assert.equal((await updates.check()).status, upTo);
  return { u, updates, hung };
}
const turn = () => new Promise(resolve => setTimeout(resolve, 10));

test('an abandoned check that fails later does not undo the update that is ready', async () => {
  const logged = [];
  const { u, updates, hung } = await readyAfterAnAbandonedCheck({ logger: { error: line => logged.push(line) } });
  hung.reject(Error('net::ERR_NETWORK_CHANGED'));
  await turn();
  assert.deepEqual([updates.status().status, updates.status().error], ['ready', null]);
  assert.match(logged.at(-1), /ERR_NETWORK_CHANGED/);
  assert.equal(await updates.install(), true);
  assert.equal(u.installs, 1);
});

test('nor does it interrupt an installation or a download, while their own errors still count', async () => {
  let recovered = 0;
  const { u, updates, hung } = await readyAfterAnAbandonedCheck({ onInstallError: () => recovered++ });
  assert.equal(await updates.install(async () => { hung.reject(Error('late')); await turn(); }), true);
  assert.deepEqual([updates.status().status, recovered, u.installs], ['installing', 0, 1]);
  u.emit('error', Error('spawn failed'), 'Error: spawn failed');
  assert.deepEqual([updates.status().status, recovered], ['error', 1]);

  const second = await readyAfterAnAbandonedCheck({}, 'downloading');
  second.hung.reject(Error('late'));
  await turn();
  assert.equal(second.updates.status().status, 'downloading');
  second.u.emit('error', Error('disk full'), 'Error: disk full');
  assert.equal(second.updates.status().error, 'disk full');
});

test('an abandoned check that is answered later does not hide the update either', async () => {
  for (const event of ['checking-for-update', 'update-available', 'update-not-available', 'download-progress']) {
    const { u, updates } = await readyAfterAnAbandonedCheck();
    u.emit(event, { version: '2.0.0', percent: 5 });
    assert.deepEqual([updates.status().status, updates.status().version, updates.status().percent], ['ready', '2.0.0', 100], event);
  }
});

test('a slow download is not cut off by the limit on the check', async () => {
  const u = updater([async up => { up.emit('update-available', { version: '2.0.0' }); return { isUpdateAvailable: true, downloadPromise: new Promise(() => {}) }; }]);
  const updates = create(u);
  await updates.check();
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(updates.status().status, 'downloading');
});

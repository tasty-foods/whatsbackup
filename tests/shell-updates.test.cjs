'use strict';
// A downloaded update is shown in the tray, reminded about once a day, and
// held back while a folder of the owner's sits inside the program folder.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createUpdates, REMIND_INTERVAL } = require('../electron/updates');

function fixture(options = {}) {
  const updater = new EventEmitter();
  updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version: '2.6.0' } });
  updater.quitAndInstall = () => { installs++; };
  let installs = 0, clock = 1000;
  const notices = [], changes = [];
  const timers = [];
  const updates = createUpdates({
    getUpdater: () => updater, packaged: true, current: '2.5.0', now: () => clock,
    logger: { error() {}, info() {} },
    notify: version => notices.push(version), onChange: s => changes.push(s.status), ...options,
  });
  return {
    updater, updates, notices, changes, installs: () => installs,
    tick: async () => { const t = timers.shift(); await t(); },
    start: enabled => updates.startAutomatic(enabled, fn => { timers.push(fn); return timers.length; }, () => {}),
    advance: ms => { clock += ms; },
  };
}

test('the tray hears about a downloaded update and the owner is reminded a day later', async () => {
  const f = fixture();
  f.start(() => true);
  await f.tick();
  f.updater.emit('update-downloaded', { version: '2.6.0' });
  assert.ok(f.changes.includes('ready'));
  assert.deepEqual(f.notices, ['2.6.0']);
  await f.tick();
  assert.equal(f.notices.length, 1);                 // not again within the day
  f.advance(REMIND_INTERVAL);
  await f.tick();
  assert.deepEqual(f.notices, ['2.6.0', '2.6.0']);
});

test('an update waits while a folder of the owner is inside the program folder', async () => {
  let risky = 'D:\\WhatsBackUp\\Media is inside the program folder.';
  const f = fixture({ blocked: () => risky });
  await f.updates.check();
  f.updater.emit('update-downloaded', { version: '2.6.0' });
  assert.equal(f.updater.autoInstallOnAppQuit, false);
  assert.equal(f.updates.status().blocked, risky);
  assert.equal(await f.updates.install(async () => {}), false);
  assert.equal(f.installs(), 0);
  risky = null;
  f.updates.applyHold();
  assert.equal(f.updater.autoInstallOnAppQuit, true);
});

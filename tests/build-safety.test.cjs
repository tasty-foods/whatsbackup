'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { assertDisposable } = require('../tools/seed-dev.js');
const pkg = require('../package.json');

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wb-seed-'));

test('the dev seed refuses to wipe a folder that holds an archive', () => {
  const dir = temp();
  fs.mkdirSync(path.join(dir, 'data'));
  fs.writeFileSync(path.join(dir, 'data', 'messages.db'), 'x');
  assert.throws(() => assertDisposable(dir), /Refusing to wipe/);
  assert.ok(fs.existsSync(path.join(dir, 'data', 'messages.db')), 'the folder is left untouched');
  fs.writeFileSync(path.join(dir, '.wb-dev-home'), '');
  assert.doesNotThrow(() => assertDisposable(dir), 'a folder the seed made before may be wiped');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the dev seed accepts an empty or missing folder', () => {
  const dir = temp();
  assert.doesNotThrow(() => assertDisposable(dir));
  assert.doesNotThrow(() => assertDisposable(path.join(dir, 'not-there')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the dev seed never wipes the installed app data folder', { skip: !process.env.LOCALAPPDATA }, () => {
  assert.throws(() => assertDisposable(path.join(process.env.LOCALAPPDATA, 'WhatsBackUp')), /installed app/);
});

test('the installer cannot be pointed at another folder, and releases run the tests', () => {
  assert.strictEqual(pkg.build.nsis.allowToChangeInstallationDirectory, false);
  assert.ok(!pkg.scripts.backfill, 'the old history importer script is gone');
  assert.match(pkg.scripts.dist, /^npm test && /);
  assert.match(pkg.scripts.release, /^npm test && /);
});

const chrome = require('../tools/fetch-chrome.js');
const { verifyChrome } = require('../tools/verify-desktop-release.cjs');

function fakeResources({ marker = true, extraBuild = false, dropAfterMarker = false } = {}) {
  const resources = temp();
  const build = chrome.buildDir(path.join(resources, 'chromium'));
  const exeDir = path.join(build, 'chrome-win64');
  fs.mkdirSync(exeDir, { recursive: true });
  for (const f of ['chrome.exe', 'chrome.dll', 'icudtl.dat', 'resources.pak']) fs.writeFileSync(path.join(exeDir, f), f.repeat(10));
  if (marker) fs.writeFileSync(path.join(build, chrome.MARKER), JSON.stringify({ buildId: chrome.BUILD_ID, ...chrome.census(build) }));
  if (dropAfterMarker) fs.rmSync(path.join(exeDir, 'resources.pak'));
  if (extraBuild) {
    const old = path.join(resources, 'chromium', 'chrome', 'win64-1.0.0.0', 'chrome-win64');
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'chrome.exe'), 'old');
  }
  return resources;
}

test('a release carries exactly one complete pinned Chrome', () => {
  const ok = fakeResources();
  assert.doesNotThrow(() => verifyChrome(ok));
  assert.throws(() => verifyChrome(fakeResources({ marker: false })), /not staged completely/);
  assert.throws(() => verifyChrome(fakeResources({ dropAfterMarker: true })), /incomplete/);
  assert.throws(() => verifyChrome(fakeResources({ extraBuild: true })), /exactly one Chrome/);
});

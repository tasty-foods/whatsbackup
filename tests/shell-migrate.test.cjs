'use strict';
// First-run import of a previous installation must never replace a live
// archive without an explicit yes, and keeps a copy of it when told to.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const migrate = require('../electron/migrate');

function tempDir(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-shell-migrate-' + name + '-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const lines = n => Array.from({ length: n }, (_, i) => JSON.stringify({ id: 'r' + i })).join('\n') + '\n';

function setup(t, existingLines) {
  const old = tempDir(t, 'old'), home = tempDir(t, 'home');
  fs.mkdirSync(path.join(old, 'data'), { recursive: true });
  fs.writeFileSync(path.join(old, 'data', 'index.ndjson'), lines(2));
  // Port 1: nothing answers there, so the "old copy still running" check passes.
  fs.writeFileSync(path.join(old, 'data', 'settings.json'), JSON.stringify({ port: 1 }));
  if (existingLines) {
    fs.mkdirSync(path.join(home, 'data'), { recursive: true });
    fs.writeFileSync(path.join(home, 'data', 'index.ndjson'), lines(existingLines));
  }
  return { old, home };
}

test('an import over an archive that has something in it is held and touches nothing', async t => {
  const { old, home } = setup(t, 10);
  const index = path.join(home, 'data', 'index.ndjson');
  const before = fs.statSync(index);
  const held = migrate.needsConfirm(migrate.describe(old), home);
  assert.equal(held.needsConfirm, true);
  assert.deepEqual(held.existing, { records: 10, messages: 0 });
  assert.deepEqual(held.incoming, { records: 2, messages: 0 });
  const result = await migrate.run(old, home);
  assert.equal(result.ok, false);
  assert.equal(result.needsConfirm, true);
  const after = fs.statSync(index);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.deepEqual(fs.readdirSync(home), ['data']);
});

test('an empty home needs no confirmation', t => {
  const { old, home } = setup(t, 0);
  assert.equal(migrate.needsConfirm(migrate.describe(old), home), null);
});

test('the developer folder is not offered as a previous installation', t => {
  const empty = tempDir(t, 'root');
  assert.equal(migrate.findOldInstall(empty), null);
});

test('a confirmed import keeps a copy of the current archive first', { skip: process.platform !== 'win32' && 'robocopy is Windows only' }, async t => {
  const { old, home } = setup(t, 10);
  const result = await migrate.run(old, home, () => {}, { force: true });
  assert.equal(result.ok, true, result.message);
  const kept = fs.readdirSync(home).filter(name => name.startsWith('data.before-import-'));
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(home, kept[0], 'index.ndjson'), 'utf8'), lines(10));
});

'use strict';
// settings.json survives a damaged write: a backup is kept, a damaged file is
// replaced from it, and nothing silently turns into factory defaults.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function fresh(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-shell-settings-'));
  const before = process.env.WB_HOME;
  t.after(() => {
    if (before === undefined) delete process.env.WB_HOME; else process.env.WB_HOME = before;
    for (const m of ['../src/paths', '../src/settings']) delete require.cache[require.resolve(m)];
    fs.rmSync(home, { recursive: true, force: true });
  });
  const load = () => {
    process.env.WB_HOME = home;
    for (const m of ['../src/paths', '../src/settings']) delete require.cache[require.resolve(m)];
    return require('../src/settings');
  };
  return { home, load, data: path.join(home, 'data') };
}

test('a truncated settings file is replaced from the backup and keeps the folders', t => {
  const { load, data } = fresh(t);
  let settings = load();
  settings.write({ mediaRoot: 'D:\\Media', setupComplete: true });
  settings.write({ uiTheme: 'dark' });
  assert.ok(fs.existsSync(path.join(data, 'settings.json.bak')));
  fs.writeFileSync(path.join(data, 'settings.json'), '');
  settings = load();                                   // a new process
  const s = settings.read();
  assert.equal(s.mediaRoot, 'D:\\Media');
  assert.equal(settings.unreadable(), false);
  settings.write({ x: 1 });
  assert.equal(settings.read().mediaRoot, 'D:\\Media');
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).x, 1);
});

test('without a usable backup the damage is reported and the bytes are kept aside', t => {
  const { load, data } = fresh(t);
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'settings.json'), '\0\0\0\0');
  const settings = load();
  const s = settings.read();
  assert.equal(settings.unreadable(), true);
  assert.equal(s.setupComplete, true);                 // never sent back through first-run setup
  settings.write({ uiTheme: 'dark' });
  assert.equal(settings.unreadable(), false);
  const aside = fs.readdirSync(data).filter(name => name.startsWith('settings.corrupt-'));
  assert.equal(aside.length, 1);
  assert.equal(fs.readFileSync(path.join(data, aside[0]), 'utf8'), '\0\0\0\0');
  // The damaged file never became the backup.
  assert.equal(fs.existsSync(path.join(data, 'settings.json.bak')), false);
});

test('a fresh install that saves something before setup still runs setup', t => {
  const { load } = fresh(t);
  const settings = load();
  settings.write({ uiTheme: 'dark' });
  const s = load().read();
  assert.equal(s.setupComplete, false);
  assert.equal(s.consentAccepted, false);
  assert.equal(s.aiSendDocumentText, false);
});

test('a settings file that cannot be opened is never overwritten with defaults', t => {
  const { load, data } = fresh(t);
  let settings = load();
  settings.write({ mediaRoot: 'D:\\Media', setupComplete: true });
  const file = path.join(data, 'settings.json');
  const before = fs.readFileSync(file, 'utf8');
  settings = load();                                   // a new process that never read it
  const realRead = fs.readFileSync;
  fs.readFileSync = function (p, ...rest) {
    if (p === file) { const e = new Error('locked'); e.code = 'EBUSY'; throw e; }
    return realRead.call(this, p, ...rest);
  };
  try {
    assert.equal(settings.read().setupComplete, true);
    assert.equal(settings.unreadable(), true);
    assert.throws(() => settings.write({ uiTheme: 'dark' }), /could not be opened/);
  } finally { fs.readFileSync = realRead; }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  settings.write({ uiTheme: 'dark' });                 // readable again: saved over the real values
  assert.equal(settings.read().mediaRoot, 'D:\\Media');
  assert.equal(settings.read().uiTheme, 'dark');
});

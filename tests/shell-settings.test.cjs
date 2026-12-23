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

// Collects what is written to the log while `run` works.
function logged(run) {
  const real = console.error, said = [];
  console.error = (...a) => said.push(a.join(' '));
  try { run(); } finally { console.error = real; }
  return said;
}

test('a settings file that is gone comes back from the copy beside it, and the copy keeps its contents', t => {
  const { load, data } = fresh(t), file = path.join(data, 'settings.json');
  let settings = load();
  settings.write({ mediaRoot: 'D:\\Media', cloudRoot: 'P:\\Kept', setupComplete: true, aiKeysEnc: { openai: 'CIPHER' } });
  settings.write({ uiTheme: 'light' });
  fs.rmSync(file);
  settings = load();                                   // a new process
  const said = logged(() => {
    const s = settings.read();
    assert.equal(s.setupComplete, true);
    assert.equal(s.cloudRoot, 'P:\\Kept');
    assert.equal(s.aiKeysEnc.openai, 'CIPHER');
    assert.ok(Date.now() - s.settingsRestoredAt < 60000);
    settings.read();
  });
  assert.equal(said.filter(line => /settings\.json was missing/.test(line)).length, 1);
  assert.equal(settings.unreadable(), false);
  settings.write({ uiTheme: 'dark' }); settings.write({ uiTheme: 'light' });
  for (const f of [file, file + '.bak']) assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).aiKeysEnc.openai, 'CIPHER');
});

test('a settings file gone while the app runs is not taken for a first run, with or without a copy', t => {
  const { load, data } = fresh(t), file = path.join(data, 'settings.json');
  const settings = load();
  settings.write({ mediaRoot: 'D:\\Media', setupComplete: true });
  assert.equal(fs.existsSync(file + '.bak'), false);
  fs.rmSync(file);
  assert.equal(settings.read().mediaRoot, 'D:\\Media');
  settings.write({ uiTheme: 'dark' });
  assert.equal(load().read().mediaRoot, 'D:\\Media');
});

test('a missing settings file whose copy is locked is left for later, never replaced with defaults', t => {
  const { load, data } = fresh(t), file = path.join(data, 'settings.json');
  let settings = load();
  settings.write({ mediaRoot: 'D:\\Media', setupComplete: true }); settings.write({ uiTheme: 'dark' });
  fs.rmSync(file);
  settings = load();
  const realRead = fs.readFileSync;
  fs.readFileSync = function (p, ...rest) {
    if (p === file + '.bak') { const e = new Error('locked'); e.code = 'EBUSY'; throw e; }
    return realRead.call(this, p, ...rest);
  };
  try {
    assert.equal(settings.read().setupComplete, true);
    assert.equal(settings.unreadable(), true);
    assert.throws(() => settings.write({ uiTheme: 'light' }), /could not be opened/);
  } finally { fs.readFileSync = realRead; }
  logged(() => assert.equal(settings.read().mediaRoot, 'D:\\Media'));
  assert.equal(settings.unreadable(), false);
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

// Every attempt to write settings.json anew is refused, as on a full disk.
function fullDisk(t, on = () => true) {
  const real = fs.openSync, tries = [];
  fs.openSync = function (p, flags, ...rest) {
    if (/settings\.json\.\d+\.tmp$/.test(String(p))) { tries.push(p); if (on()) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); }
    return real.call(this, p, flags, ...rest);
  };
  t.after(() => { fs.openSync = real; });
  return tries;
}
const stored = f => JSON.parse(fs.readFileSync(f, 'utf8'));

test('a damaged settings file restored from the copy beside it says when, once', t => {
  const { load, data } = fresh(t), file = path.join(data, 'settings.json');
  let settings = load();
  settings.write({ mediaRoot: 'D:\\Media', setupComplete: true }); settings.write({ uiTheme: 'light' });
  fs.writeFileSync(file, Buffer.alloc(300));
  settings = load();
  let at;
  const said = logged(() => { at = settings.read().settingsRestoredAt; });
  assert.ok(Math.abs(Date.now() - at) < 60000);
  assert.equal(said.length, 1);
  assert.equal(stored(file).settingsRestoredAt, at);
  assert.equal(settings.read().settingsRestoredAt, at);
  settings.write({ uiTheme: 'dark' });
  assert.equal(load().read().settingsRestoredAt, at);
});

test('settings put back from memory are not reported as restored: nothing was lost', t => {
  const { load, data } = fresh(t), file = path.join(data, 'settings.json');
  const settings = load();
  settings.write({ mediaRoot: 'D:\\Media', setupComplete: true }); settings.write({ uiTheme: 'light' });
  fs.rmSync(file);
  logged(() => assert.equal(settings.read().uiTheme, 'light'));
  assert.equal(settings.read().settingsRestoredAt, undefined);
  assert.equal(stored(file).settingsRestoredAt, undefined);
  assert.equal(stored(file).uiTheme, 'light');
});

for (const [what, spoil] of [['gone', f => fs.rmSync(f)], ['damaged', f => fs.writeFileSync(f, Buffer.alloc(300))]]) {
  test(`settings that are ${what} and cannot be written back are answered from memory, with one time of restoring`, t => {
    const { load, data } = fresh(t), file = path.join(data, 'settings.json'), now = Date.now;
    let settings = load(), later = 0, full = true;
    settings.write({ mediaRoot: 'D:\\Media', setupComplete: true }); settings.write({ uiTheme: 'light' });
    spoil(file);
    settings = load();
    const tries = fullDisk(t, () => full);
    Date.now = () => now() + later; t.after(() => { Date.now = now; });
    const said = logged(() => {
      const at = settings.read().settingsRestoredAt, began = performance.now();
      assert.ok(at);
      for (let i = 0; i < 40; i++) { later += 50; const s = settings.read(); assert.equal(s.mediaRoot, 'D:\\Media'); assert.equal(s.settingsRestoredAt, at); }
      assert.equal(tries.length, 1);
      assert.ok(performance.now() - began < 1000);
      assert.equal(settings.unreadable(), false);
      // What the owner saves is tried at once, and refused aloud.
      assert.throws(() => settings.write({ uiTheme: 'dark' }), /ENOSPC/);
      later += 60000;
      assert.equal(settings.read().settingsRestoredAt, at);
      assert.equal(tries.length, 3);
      full = false; later += 60000;
      assert.equal(settings.read().settingsRestoredAt, at);
      assert.equal(stored(file).settingsRestoredAt, at);
      assert.equal(stored(file).mediaRoot, 'D:\\Media');
      // Lost a second time, by an app that no longer has it in memory: that is another time.
      settings.write({ uiTheme: 'dark' }); spoil(file); settings = load();
      assert.ok(settings.read().settingsRestoredAt > at);
    });
    assert.equal(said.length, 2);
    assert.equal(fs.existsSync(file + '.bak'), true);
  });
}

test('a damaged settings file whose copy is locked is left for later, and neither is written over with defaults', t => {
  const { load, data } = fresh(t), file = path.join(data, 'settings.json');
  let settings = load();
  settings.write({ mediaRoot: 'D:\\Media', setupComplete: true, aiKeysEnc: { openai: 'CIPHER' } }); settings.write({ uiTheme: 'light' });
  const copy = fs.readFileSync(file + '.bak', 'utf8');
  fs.writeFileSync(file, Buffer.alloc(300));
  settings = load();
  const realRead = fs.readFileSync;
  fs.readFileSync = function (p, ...rest) {
    if (p === file + '.bak') throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return realRead.call(this, p, ...rest);
  };
  logged(() => {
    try {
      assert.equal(settings.read().setupComplete, true);
      assert.equal(settings.unreadable(), true);
      for (const theme of ['dark', 'light']) assert.throws(() => settings.write({ uiTheme: theme }), /could not be opened/);
    } finally { fs.readFileSync = realRead; }
    assert.equal(fs.readFileSync(file).equals(Buffer.alloc(300)), true);
    assert.equal(fs.readFileSync(file + '.bak', 'utf8'), copy);
    assert.equal(settings.read().mediaRoot, 'D:\\Media');
  });
  settings.write({ uiTheme: 'dark' });
  for (const f of [file, file + '.bak']) assert.equal(stored(f).aiKeysEnc.openai, 'CIPHER');
});

// The copy cannot be opened, as when Windows denies it or a program holds it;
// `held`: not even its name can be changed.
function unreadable(t, bak, held = () => false) {
  const real = { read: fs.readFileSync, open: fs.openSync, rename: fs.renameSync }, tries = [];
  const no = () => { throw Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' }); };
  fs.readFileSync = function (p, ...rest) { if (p === bak && fs.existsSync(bak)) { tries.push(p); no(); } return real.read.call(this, p, ...rest); };
  fs.openSync = function (p, ...rest) { if (p === bak && fs.existsSync(bak)) no(); return real.open.call(this, p, ...rest); };
  fs.renameSync = function (from, to) { if (from === bak && held()) throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' }); return real.rename.call(this, from, to); };
  const undo = () => { fs.readFileSync = real.read; fs.openSync = real.open; fs.renameSync = real.rename; };
  t.after(undo);
  return { tries, undo };
}
function clock(t) {
  const now = Date.now; let later = 0;
  Date.now = () => now() + later; t.after(() => { Date.now = now; });
  return (ms) => { later += ms; };
}
const asides = data => fs.readdirSync(data).filter(n => /^settings\.json\.bak\.unreadable-\d{4}-\d\d-\d\dT/.test(n));

for (const [what, spoil] of [['damaged', f => fs.writeFileSync(f, Buffer.alloc(300))], ['missing', f => fs.rmSync(f)]]) {
  test(`${what} settings whose copy stays unreadable are waited for two minutes, then the copy is set aside and saving works again`, t => {
    const { load, data } = fresh(t), file = path.join(data, 'settings.json'), bak = file + '.bak', pass = clock(t);
    let settings = load();
    settings.write({ mediaRoot: 'D:\\Media', setupComplete: true }); settings.write({ uiTheme: 'light' });
    const copy = fs.readFileSync(bak, 'utf8');
    spoil(file);
    settings = load();
    let held = true;
    const { tries } = unreadable(t, bak, () => held);
    const said = logged(() => {
      settings.read();
      const first = tries.length;
      for (let i = 0; i < 50; i++) settings.read();
      assert.equal(tries.length, first);                                   // not opened again at every read
      pass(5000); settings.read();
      assert.ok(tries.length > first);
      assert.throws(() => settings.write({ uiTheme: 'dark' }), /could not be opened/);
      pass(120000);
      assert.throws(() => settings.write({ uiTheme: 'dark' }), /could not be opened/);   // held by a program: still waiting
      assert.deepEqual(asides(data), []);
      held = false; pass(5000);
      settings.write({ mediaRoot: 'E:\\Media' });
      assert.equal(settings.read().mediaRoot, 'E:\\Media');
      assert.equal(settings.unreadable(), false);
    });
    assert.equal(asides(data).length, 1);
    assert.equal(fs.readFileSync(path.join(data, asides(data)[0]), 'utf8'), copy);
    assert.ok(said.some(line => line.includes(asides(data)[0])));
    assert.equal(fs.existsSync(bak + '.waiting'), false);
    assert.ok(said.length <= 4, said.join('\n'));
  });
}

test('a copy that was unreadable at an earlier start is set aside at the next one, not while the other process is only starting', async t => {
  const { load, data } = fresh(t), file = path.join(data, 'settings.json'), bak = file + '.bak';
  let settings = load();
  settings.write({ mediaRoot: 'D:\\Media', setupComplete: true }); settings.write({ uiTheme: 'light' });
  fs.writeFileSync(file, Buffer.alloc(300));
  unreadable(t, bak);
  settings = load();
  logged(() => {
    assert.throws(() => settings.write({ uiTheme: 'dark' }), /could not be opened/);
    // The other of the two processes that read this file saw it first, just now, and is still running.
    const other = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    const note = stored(bak + '.waiting');
    fs.writeFileSync(bak + '.waiting', JSON.stringify({ ...note, pid: other.pid }));
    try { assert.throws(() => load().write({ uiTheme: 'dark' }), /could not be opened/); } finally { other.kill(); }
    assert.deepEqual(asides(data), []);
    fs.writeFileSync(bak + '.waiting', JSON.stringify(note));
    settings = load();                                                     // started again
    settings.write({ mediaRoot: 'E:\\Media' });
  });
  assert.equal(asides(data).length, 1);
  assert.equal(stored(file).mediaRoot, 'E:\\Media');
});

test('a copy that the other process has set aside meanwhile is not waited for', t => {
  const { load, data } = fresh(t), file = path.join(data, 'settings.json'), bak = file + '.bak';
  let settings = load();
  settings.write({ mediaRoot: 'D:\\Media', setupComplete: true }); settings.write({ uiTheme: 'light' });
  fs.writeFileSync(file, Buffer.alloc(300));
  settings = load();
  unreadable(t, bak);
  logged(() => {
    assert.throws(() => settings.write({ uiTheme: 'dark' }), /could not be opened/);
    fs.renameSync(bak, bak + '.unreadable-by-the-other');
    settings.write({ uiTheme: 'dark' });
  });
  assert.equal(stored(file).uiTheme, 'dark');
  assert.equal(settings.unreadable(), false);
});

test('settings gone missing come from the copy when that is newer than what this process read', t => {
  const { load, data } = fresh(t), file = path.join(data, 'settings.json');
  const first = load(); first.write({ cloudRoot: 'P:\\Old', setupComplete: true });
  const shell = load(); shell.read();
  const engine = load();
  engine.read();
  const wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  for (const change of [{ cloudRoot: 'P:\\New' }, { aiKeysEnc: { openai: 'NEWKEY' } }, { uiTheme: 'light' }]) { wait(); engine.write(change); }
  fs.rmSync(file);
  logged(() => {
    const s = shell.read();
    assert.equal(s.cloudRoot, 'P:\\New'); assert.equal(s.aiKeysEnc.openai, 'NEWKEY');
    assert.ok(s.settingsRestoredAt);
  });
  assert.equal(stored(file).aiKeysEnc.openai, 'NEWKEY');
  // The one that made the last change still has it, and nothing is lost.
  fs.rmSync(file);
  engine.write({ uiTheme: 'dark' }); wait(); engine.write({ uiTheme: 'light' });
  fs.rmSync(file);
  logged(() => assert.equal(engine.read().uiTheme, 'light'));
});

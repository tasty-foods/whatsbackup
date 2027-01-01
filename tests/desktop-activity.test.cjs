'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createActivity } = require('../electron/activity');
const { types, report } = require('../src/desktop-events');

function fixture() {
  const alerts = [], timers = new Map();
  const settings = Object.fromEntries(Object.values(types).map(([key]) => [key, true]));
  const f = { alerts, timers, settings, background: true, now: 0 };
  f.enqueue = createActivity({
    read: () => settings, background: () => f.background,
    now: () => f.now, show: (...args) => alerts.push(args),
    schedule: (fn, delay) => { timers.set(fn, delay); return fn; },
    cancel: fn => timers.delete(fn),
  });
  f.flush = () => {
    const callbacks = [...timers.keys()];
    timers.clear();
    callbacks.forEach(fn => fn());
  };
  return f;
}

test('engine activity counts newly committed files, messages, backups and final imports only', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-activity-'));
  const prior = { WB_HOME: process.env.WB_HOME, WA_CLOUD_DIR: process.env.WA_CLOUD_DIR };
  const packets = [];
  const parent = Object.getOwnPropertyDescriptor(process, 'parentPort');
  process.env.WB_HOME = folder;
  process.env.WA_CLOUD_DIR = path.join(folder, 'copies');
  Object.defineProperty(process, 'parentPort', { value: { postMessage: packet => packets.push(packet) }, configurable: true });
  t.after(() => {
    if (parent) Object.defineProperty(process, 'parentPort', parent); else delete process.parentPort;
    for (const [key, val] of Object.entries(prior)) {
      if (val == null) delete process.env[key];
      else process.env[key] = val;
    }
    assert.equal(path.dirname(folder), path.resolve(os.tmpdir()));
    assert.ok(path.basename(folder).startsWith('wb-activity-'));
    fs.rmSync(folder, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = require('../src/store');
  const messages = require('../src/messages');
  const history = require('../src/source-history');
  assert.equal(require('../src/paths').APP_HOME, folder);
  store.ensureDirs();
  const file = { id: 'fake', kind: 'image', filename: 'secret.jpg', chat: 'private', ts: 1000 };
  store.addRecord(file);
  store.addRecord(file);
  store.addRecord({ ...file, id: 'test', sample: true });
  store.addRecord({ ...file, id: 'gone', purged: true });
  const message = { id: 'one', chatId: 'private', body: 'sensitive', ts: 1000 };
  try {
    messages.addMessage(message);
    messages.addMessage(message);
    messages.addManyDetailed([message, { ...message, id: 'two' }, { ...message, id: 'three' }]);
    const result = await require('../src/archive-backup').run();
    assert.equal(result.ok, true);
  } finally { messages.close(); }
  history.write('chatgpt', { searching: true });
  history.write('chatgpt', { searching: false });
  history.write('chatgpt', { saved: 5 });
  history.write('gemini', { cancelled: true });
  history.write('googlephotos', { failed: 1, firstError: 'secret filename' });
  history.write('gemini', { truncated: true });
  report('private account', 2);
  report('__proto__', 1);
  report('file', -5);
  report('file', 0.5);
  report('file', Number.MAX_SAFE_INTEGER);
  assert.equal(packets.length, 0);
  t.mock.timers.tick(1500);
  assert.deepEqual(packets, [{ type: 'archive-activity', counts: {
    file: 1, message: 3, archive: 1, import: 1, issueImport: 2,
  } }]);
  const f = fixture();
  f.enqueue(packets[0].counts);
  f.flush();
  assert.match(f.alerts[0][1], /3 messages saved/);
  assert.equal(f.alerts[0][2], 'connection');
  assert.doesNotMatch(JSON.stringify(f.alerts), /private|sensitive|secret|fake|chatgpt/i);
});

test('bursts, disabled preferences, foreground changes, malicious payloads and problem reminders', () => {
  const f = fixture();
  f.enqueue({ message: 1, file: 2 });
  f.enqueue({ message: 7, copied: 1, archive: 1 });
  assert.deepEqual([...f.timers.values()], [8500]);
  f.enqueue({ issueAI: 1, issueAIPrivate: 'filename', toString: 1, constructor: 2, indexed: NaN });
  assert.deepEqual([...f.timers.values()], [500]);
  f.settings.notifyBackups = false;
  f.flush();
  assert.deepEqual(f.alerts, [['WhatsBackUp needs attention', 'Check AI settings and budget · 8 messages saved · 2 files saved', 'ai', { silent: false }]]);
  f.enqueue({ issueAI: 2, copied: 1, unknown: 1, message: '1', file: 'filename' });
  assert.equal(f.timers.size, 0);
  f.now += 600000;
  f.enqueue({ issueAI: 1 });
  f.flush();
  assert.equal(f.alerts.length, 2);
  f.enqueue({ message: 3 });
  f.background = false;
  f.flush();
  f.enqueue({ issueCopy: 1 });
  assert.equal(f.timers.size, 0);
  assert.equal(f.alerts.length, 2);
});

test('Quiet mode groups repeated successes silently, while a problem bypasses the wait', () => {
  const f = fixture();
  f.settings.performanceMode = 'quiet';
  f.enqueue({ file: 1 });
  assert.deepEqual([...f.timers.values()], [8500]);
  f.now += 8500;
  f.flush();
  assert.deepEqual(f.alerts[0], ['WhatsBackUp', '1 file saved', 'media', { silent: true }]);
  f.now += 1000;
  f.enqueue({ copied: 4 });
  f.enqueue({ copied: 6 });
  assert.deepEqual([...f.timers.values()], [59000]);
  f.now += 59000;
  f.flush();
  assert.deepEqual(f.alerts[1], ['WhatsBackUp', '10 files copied', 'storage', { silent: true }]);
  f.enqueue({ file: 3 });
  f.enqueue({ issueCopy: 1 });
  assert.deepEqual([...f.timers.values()], [500]);
  f.flush();
  assert.equal(f.alerts[2][3].silent, false);
  assert.equal(f.alerts[2][2], 'storage');
  f.enqueue({ statusSkipped: 2 });
  assert.deepEqual([...f.timers.values()], [500]);
  f.flush();
  assert.equal(f.alerts[3][3].silent, false);
  assert.equal(f.alerts[3][2], 'status');
  f.settings.performanceMode = 'balanced';
  f.enqueue({ copied: 1 });
  assert.deepEqual([...f.timers.values()], [8500]);
});

test('each event can be turned off and opens only the matching workspace', () => {
  const defaults = require('../src/settings').DEFAULTS;
  const valid = ['media', 'convo', 'storage', 'ai', 'connection', 'status'];
  for (const [event, [setting, destination]] of Object.entries(types)) {
    const f = fixture();
    assert.equal(defaults[setting], true, setting);
    assert.ok(valid.includes(destination));
    f.settings[setting] = false;
    f.enqueue({ [event]: 1 });
    f.flush();
    assert.equal(f.alerts.length, 0, event);
    f.settings[setting] = true;
    f.enqueue({ [event]: 1 });
    f.flush();
    assert.equal(f.alerts[0][2], destination);
  }
  assert.equal(defaults.notifyUpdates, true);
});

test('the local document reader sends only counts even when a file fails', async () => {
  const calls = [];
  const docs = [{ docName: 'private one' }, { docName: 'private two' }];
  const modules = {
    '../ai': { status: () => ({ running: false }) },
    '../ai/store': { getLabel: () => null },
    '../settings': { read: () => ({}) },
    '../store': { listRecords: () => docs },
    '../desktop-events': { report: (...args) => calls.push(args) },
    '../ai/label': { currentLabel: () => false, labelDocument: async (_, doc) => { if (doc === docs[1]) throw Error('private reason'); } },
  };
  const ctx = { module: { exports: {} }, process: { parentPort: {} }, require: k => modules[k], setTimeout: fn => fn() };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../src/content/documents.js'), 'utf8'), ctx);
  const reader = ctx.module.exports;
  assert.equal(reader.run().started, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reader.status().failed, 1);
  assert.deepEqual(calls, [['indexed', 1], ['issueAI']]);
});

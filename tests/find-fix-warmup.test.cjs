'use strict';
// Opening the search screen gets the words of every file ready for the first
// search: once the page has had its data, once, and without a trace when there
// is nothing to read or it goes wrong.
const { test, after, beforeEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-find-warmup-'));
process.env.WB_HOME = root;
const messages = require('../src/messages');
messages.init();
const store = require('../src/store');
const content = require('../src/content/search');
const ai = require('../src/ai');
const engine = require('../src/find');

let records = [], built = 0, stray = [];
const realEntries = content.entries;
store.findRecord = (accept) => records.find(accept) || null;
store.get = (id) => records.find((r) => r.id === id) || null;
store.listRecords = () => records;
// Every reading of the words looks once at which labels there are.
ai.store.labelStamps = ((real) => (kinds) => { built++; return real(kinds); })(ai.store.labelStamps);
let asked = 0;
for (const name of ['searchCompletion', 'findCompletion']) ai[name] = async () => { asked++; throw new Error('no AI here'); };
process.on('unhandledRejection', (e) => stray.push(e));
const warn = console.warn;
let said = [];
console.warn = (...args) => said.push(args.join(' '));
after(() => { console.warn = warn; engine.reset(); content.invalidate(); messages.close(); fs.rmSync(root, { recursive: true, force: true }); });

const photo = (id, caption, extra = {}) => ({ id, kind: 'image', ts: 1000, dir: 'in', chat: 'Bakery', filename: id + '.jpg', caption, ...extra });
mock.timers.enable({ apis: ['setTimeout'] });
const turns = async () => { for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r)); };
const later = async (ms = 2000) => { mock.timers.tick(ms); await turns(); };
beforeEach(async () => {
  await later();
  content.entries = realEntries; content.invalidate(); engine.reset();
  records = [photo('p1', 'red oven'), photo('p2', 'blue door')]; built = 0; asked = 0; stray = []; said = [];
});

test('opening the screen answers first, then reads the words once, and the first search uses them', async () => {
  const out = engine.start();
  assert.ok(out.examples.length);
  engine.start(); engine.start();
  await later(300);
  assert.equal(built, 0, 'the page is still being filled');
  await later();
  assert.equal(built, 1);
  const found = await engine.find('red oven', { ai: false, check: false });
  assert.deepEqual(found.groups.image.map((h) => h.id), ['p1']);
  assert.equal(built, 1);
  assert.equal(asked, 0);
  assert.deepEqual([stray, said], [[], []]);
});

test('a search that comes while the words are still being read waits for that reading', async () => {
  let calls = 0;
  content.entries = () => { calls++; return realEntries(); };
  engine.start();
  mock.timers.tick(2000); await Promise.resolve(); await Promise.resolve();
  assert.equal(calls, 1);
  const found = await engine.find('blue door', { ai: false, check: false });
  assert.deepEqual(found.groups.image.map((h) => h.id), ['p2']);
  assert.equal(calls, 2);
  assert.equal(built, 1);
});

test('an empty archive, or one with sample pictures only, reads nothing', async () => {
  let calls = 0;
  content.entries = () => { calls++; return realEntries(); };
  records = []; engine.start(); await later();
  engine.reset();
  records = [photo('s1', 'sample', { sample: true })]; engine.start(); await later();
  assert.equal(calls, 0);
});

test('a reading that fails is noted, breaks nothing, and is tried again the next time', async () => {
  let calls = 0;
  content.entries = async () => { calls++; throw new Error('the disk is away'); };
  engine.start(); await later();
  assert.equal(calls, 1);
  assert.deepEqual(stray, []);
  assert.equal(said.length, 1);
  content.entries = () => { calls++; return realEntries(); };
  engine.start(); await later();
  assert.equal(calls, 2);
  assert.equal(said.length, 1);
});

test('it does not keep the engine running', () => {
  const code = `const m = require(${JSON.stringify(path.join(__dirname, '../src/messages'))}); m.init();
    const s = require(${JSON.stringify(path.join(__dirname, '../src/store'))}); s.findRecord = () => ({ id: 'a' });
    require(${JSON.stringify(path.join(__dirname, '../src/find'))}).start(); const at = performance.now(); process.on('exit', () => console.log('over after', Math.round(performance.now() - at)));`;
  const home = fs.mkdtempSync(path.join(root, 'child-'));
  const r = spawnSync(process.execPath, ['--no-warnings', '-e', code], { env: { ...process.env, WB_HOME: home }, encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Number(/over after (\d+)/.exec(r.stdout)[1]) < 400, r.stdout);
});

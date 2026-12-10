const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// The Gemini connector in a context of its own: no browser, no sign-in, no
// network, no real folders.
function load({ prefs = { geminiEnabled: true, geminiScanHours: 6 }, seen = 'in', items = [], held = [], extra = '' } = {}) {
  const records = [], histories = [], removed = [], timers = [];
  let closed = 0;
  const ctx = {
    module: { exports: {} }, console: { log() {} }, Buffer, AbortController, process,
    setTimeout: (fn, ms) => { const timer = { ms, fn, unref() {} }; timers.push(timer); if (ms < 3600000 / 2) fn(); return timer; },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
    require: name => {
      if (name === 'fs') return { existsSync: () => !removed.length, mkdirSync() {}, writeFileSync() {}, readFileSync() { throw new Error('no file'); }, rmSync: file => removed.push(file) };
      if (name === '../paths') return { GEMINI_DIR: 'profile' };
      if (name === '../config') return { IMAGES_DIR: 'images', DATA_DIR: 'data' };
      if (name === '../settings') return { read: () => prefs };
      if (name === '../store') return { has: () => false, listRecords: () => [], everyRecord: () => held, addRecord: rec => { records.push(rec); return true; } };
      if (name === '../source-history') return { read: () => null, write: (_name, run) => histories.push({ ...run }) };
      if (name === '../ai') return { noteNewMedia() {} };
      if (name === '../backup') return { nudge() {} };
      return require(name);
    },
    fixtureSeen: seen, fixtureItems: items, noteClosed: () => { closed++; },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/gemini/index.js'), 'utf8'), ctx);
  vm.runInContext("launch = async () => ({}); openPage = async () => ({ isClosed: () => false }); closeBrowser = async () => { noteClosed(); }; waitForSignIn = async () => fixtureSeen; listLibrary = async () => fixtureItems; fetchImage = async (_b, base) => ({ bytes: Buffer.from(base), mime: 'image/png', modified: 1 });" + extra, ctx);
  return { api: ctx.module.exports, ctx, records, histories, removed, timers, closed: () => closed };
}

test('Gemini: a page that has not shown who is signed in keeps the saved sign-in and looks again soon', async () => {
  const f = load({ seen: 'unknown' });
  const result = await f.api.scan({ reason: 'scheduled' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Could not check the Gemini sign-in/);
  assert.deepEqual(f.removed, [], 'the marker of the saved sign-in must stay');
  const state = f.api.getState();
  assert.equal(state.status, 'error'); assert.equal(state.busy, false);
  assert.equal(f.timers.at(-1).ms, 30 * 60 * 1000, 'half an hour, not the usual six');
  await f.api.scan(); await f.api.scan(); await f.api.scan();
  assert.equal(f.timers.at(-1).ms, 6 * 3600 * 1000, 'three early looks at most');
  assert.equal(await f.api.checkLink(), f.api.getState().linked);
  assert.deepEqual(f.removed, []);

  const out = load({ seen: 'out' });
  const signedOut = await out.api.scan();
  assert.equal(signedOut.ok, false); assert.match(signedOut.error, /signed out/);
  assert.equal(out.removed.length, 1);
  assert.equal(out.api.getState().status, 'unlinked'); assert.equal(out.api.getState().nextScanAt, null);
});

test('Gemini: the sign-in check reads the account link in any language and never takes "could not read" for "signed out"', async () => {
  const f = load();
  const check = f.ctx.signInState;
  assert.equal(await check({ url: () => 'https://accounts.google.com/ServiceLogin', evaluate: async () => 'in' }), 'out');
  assert.equal(await check({ url: () => 'https://gemini.google.com/app', evaluate: async () => 'in' }), 'in');
  assert.equal(await check({ url: () => 'https://gemini.google.com/app', evaluate: async () => 'out' }), 'out');
  assert.equal(await check({ url: () => 'https://gemini.google.com/app', evaluate: async () => 'unknown' }), 'unknown');
  assert.equal(await check({ url: () => 'https://gemini.google.com/app', evaluate: async () => { throw new Error('Execution context was destroyed'); } }), 'unknown');
  assert.equal(await check({ isClosed: () => true, url: () => '', evaluate: async () => 'in' }), 'unknown');
});

test('Gemini: Stop and closing the app end the import, close the browser and plan nothing new', async () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ token: 'tok' + i, base: 'https://lh3.googleusercontent.com/gg/tok' + i }));
  let f, fetched = 0;
  f = load({ items, extra: " fetchImage = async (_b, base) => { if (++fetchCount === 3) stopNow(); return { bytes: Buffer.from(base), mime: 'image/png', modified: 1 }; };" });
  f.ctx.fetchCount = 0; f.ctx.stopNow = () => { fetched++; assert.equal(f.api.cancel().ok, true); };
  const result = await f.api.scan();
  assert.equal(result.ok, true); assert.equal(result.cancelled, true);
  assert.equal(fetched, 1); assert.equal(result.saved, 2, 'what was saved before Stop stays');
  assert.equal(f.api.getState().busy, false); assert.equal(f.api.getState().status, 'linked');
  assert.equal(f.api.cancel().ok, false, 'nothing left to stop');

  let closing;
  const g = load({ items, extra: " fetchImage = async (_b, base) => { closingNow(); return { bytes: Buffer.from(base), mime: 'image/png', modified: 1 }; };" });
  g.ctx.closingNow = () => { closing ||= g.api.shutdown(); };
  await g.api.scan();
  await closing;
  assert.ok(g.closed() >= 1, 'the browser was closed');
  assert.equal(g.api.getState().busy, false); assert.equal(g.api.getState().nextScanAt, null);
  assert.equal((await g.api.scan()).ok, false); assert.equal((await g.api.connect()).ok, false);
  await g.api.shutdown();   // safe to call again

  const idle = load();
  idle.api.init();
  await idle.api.shutdown();
  assert.ok(idle.timers.filter(timer => timer.ms >= 120000).every(timer => timer.cleared), 'start-up and schedule timers are cleared');
});

test('Gemini: a picture set aside in Clean up is not saved again under its new address', async () => {
  const crypto = require('node:crypto');
  const base = 'https://lh3.googleusercontent.com/gg/new-token-for-old-picture';
  const hash = crypto.createHash('sha1').update(Buffer.from(base)).digest('hex');
  const f = load({ items: [{ token: 'new-token-for-old-picture', base }], held: [{ id: 'gemini_old', source: 'gemini', hash, filename: 'old.png' }] });
  const result = await f.api.scan();
  assert.equal(result.ok, true);
  assert.equal(result.saved, 0); assert.equal(result.skipped, 1);
  assert.equal(f.records.length, 0);
});

test('Gemini: a library that suddenly reads as empty is an error, not "nothing new", and keeps the sign-in', async () => {
  const f = load({ items: [] });
  require('node:vm').runInContext("state.lastRun = { images: 40, at: 1 };", f.ctx);
  const result = await f.api.scan({ reason: 'scheduled' });
  assert.equal(result.ok, false);
  assert.match(result.error, /0 pictures where there were 40/);
  const state = f.api.getState();
  assert.equal(state.status, 'error'); assert.deepEqual(f.removed, []);
  assert.ok(state.nextScanAt > Date.now(), 'the next look is still planned');
  // A first look at an empty library is simply empty.
  const fresh = load({ items: [] });
  assert.equal((await fresh.api.scan()).ok, true);
});

test('Gemini: a browser close that Stop started is waited for before the profile is used again', async () => {
  const f = load();
  const source = fs.readFileSync(path.join(__dirname, '../src/gemini/index.js'), 'utf8');
  vm.runInContext(source.match(/async function closeBrowser\(\) \{[\s\S]*?\n\}/)[0], f.ctx);
  vm.runInContext('browser = { close: () => new Promise(resolve => { releaseClose = resolve; }) };', f.ctx);
  const first = vm.runInContext('closeBrowser()', f.ctx);
  let secondDone = false;
  const second = vm.runInContext('closeBrowser()', f.ctx).then(() => { secondDone = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(secondDone, false);
  f.ctx.releaseClose();
  await first; await second;
  assert.equal(secondDone, true);
});

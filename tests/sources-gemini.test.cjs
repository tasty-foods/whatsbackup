const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const CLOSE_LIMIT = 20000;             // the one wait a test ends by hand

// The Gemini connector in a context of its own: no browser, no sign-in, no
// network, no real folders.
function load({ prefs = { geminiEnabled: true, geminiScanHours: 6 }, seen = 'in', items = [], held = [], extra = '', disk = {} } = {}) {
  const records = [], histories = [], removed = [], timers = [];
  let closed = 0;
  const ctx = {
    module: { exports: {} }, console: { log() {} }, Buffer, AbortController, process,
    setTimeout: (fn, ms) => { const timer = { ms, fn, unref() {} }; timers.push(timer); if (ms < 3600000 / 2 && ms !== CLOSE_LIMIT) fn(); return timer; },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
    require: name => {
      if (name === 'fs') return { existsSync: () => !removed.length, mkdirSync() {}, writeFileSync() {}, renameSync() {}, readFileSync() { throw new Error('no file'); }, rmSync: file => removed.push(file), ...disk };
      if (name === '../paths') return { GEMINI_DIR: 'profile' };
      if (name === '../config') return { IMAGES_DIR: 'images', DATA_DIR: 'data' };
      if (name === '../settings') return { read: () => prefs };
      if (name === '../import-catalog') return require('../src/import-catalog');
      if (name === '../store') return { has: () => false, listRecords: () => [], everyRecord: () => held, addRecord: rec => { records.push(rec); return true; } };
      if (name === '../source-history') return { read: () => null, write: (_name, run) => histories.push({ ...run }) };
      if (name === '../ai') return { noteNewMedia() {} };
      if (name === '../backup') return { nudge() {} };
      if (name === '../cloud-io') return require('../src/cloud-io');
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

test('Gemini: a picture whose writing is cut off never stays under the name of a finished one', async () => {
  const files = new Map(), items = [{ token: 'tokenAAAAAAAAAA', base: 'x' }]; let cut = true;
  const f = load({ items, extra: " fetchImage = async () => ({ bytes: Buffer.from('a whole picture'), mime: 'image/png', modified: 1000 });", disk: {
    writeFileSync: (file, bytes) => { if (!String(file).startsWith('images')) return; if (cut) { files.set(file, 'a wh'); throw new Error('EIO: the drive went away'); } files.set(file, String(bytes)); },
    renameSync: (from, to) => { files.set(to, files.get(from)); files.delete(from); }, rmSync: file => files.delete(file) } });
  assert.equal((await f.api.scan()).failed, 1);
  assert.deepEqual([...files], []); assert.equal(f.records.length, 0);
  // Google gives the same picture another address, and so another name, each time.
  cut = false; items[0].token = 'tokenBBBBBBBBBB';
  assert.equal((await f.api.scan()).saved, 1);
  assert.deepEqual([...files], [[path.join('images', f.records[0].filename), 'a whole picture']]);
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

test('Gemini: a look that came due while the sign-in was being checked is planned again, and a check moves no other look', async () => {
  const f = load({ prefs: { geminiEnabled: true, geminiScanHours: 48 } });
  f.api.schedule();
  const due = f.timers.at(-1), planned = f.api.getState().nextScanAt;
  await f.api.checkLink();
  assert.equal(f.timers.at(-1), due, 'nothing came due: the plan stays as it was');
  assert.equal(f.api.getState().nextScanAt, planned); assert.ok(!due.cleared);

  vm.runInContext("waitForSignIn = () => new Promise((resolve) => { answer = () => resolve('in'); });", f.ctx);
  const check = f.api.checkLink();
  await new Promise(setImmediate);
  due.fn();                                                    // finds the connector busy
  await new Promise(setImmediate);
  f.ctx.answer(); await check;
  assert.notEqual(f.timers.at(-1), due);
  assert.equal(f.timers.at(-1).ms, 30 * 60 * 1000, 'soon, not two days later');
  assert.ok(f.api.getState().nextScanAt > Date.now());
});

test('Gemini: a Chrome that does not close is ended after a while, so the import does not stay busy for ever', async () => {
  const f = load();
  const source = fs.readFileSync(path.join(__dirname, '../src/gemini/index.js'), 'utf8');
  vm.runInContext(source.match(/async function closeBrowser\(\) \{[\s\S]*?\n\}/)[0], f.ctx);
  f.ctx.killed = 0;
  vm.runInContext('browser = { close: () => new Promise(() => {}), process: () => ({ kill: () => { killed++; } }) };', f.ctx);
  let done = false;
  const closing = vm.runInContext('closeBrowser()', f.ctx).then(() => { done = true; });
  await new Promise(setImmediate);
  assert.equal(done, false); assert.equal(f.ctx.killed, 0);
  const limit = f.timers.at(-1);
  assert.equal(limit?.ms, CLOSE_LIMIT);
  limit.fn(); await closing;
  assert.equal(f.ctx.killed, 1);
  // One that closes, or fails to, is left alone and leaves no timer behind.
  for (const close of ['async () => {}', "async () => { throw new Error('gone'); }", "() => { throw new Error('gone'); }"]) {
    vm.runInContext('browser = { close: ' + close + ', process: () => ({ kill: () => { killed++; } }) };', f.ctx);
    await vm.runInContext('closeBrowser()', f.ctx);
    assert.equal(f.timers.at(-1).cleared, true);
  }
  assert.equal(f.ctx.killed, 1);
});

test('Gemini: a smaller copy is taken only when Google refuses the full size, not when the full size did not come this time', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/gemini/index.js'), 'utf8');
  const base = 'https://lh3.googleusercontent.com/gg/tok1';
  // What each size answers: a status, an error, or the picture itself.
  const look = async (answers) => {
    const asked = [];
    const f = load({ items: [{ token: 'tok1', base }], held: [{ id: 'gemini_old', source: 'gemini', hash: require('node:crypto').createHash('sha1').update('ORIGINAL').digest('hex') }] });
    f.ctx.chrome = { userAgent: async () => 'x', newPage: async () => ({ setDefaultTimeout() {}, setExtraHTTPHeaders: async () => {}, close: async () => { asked.push('closed'); }, goto: async (url) => {
      const size = url.slice(base.length), a = answers[size]; asked.push(size);
      if (a instanceof Error) throw a;
      return { ok: () => typeof a === 'string', status: () => (typeof a === 'string' ? 200 : a), headers: () => ({ 'content-type': 'image/png' }), buffer: async () => Buffer.from(a) };
    } }) };
    vm.runInContext(source.match(/async function fetchImage\([\s\S]*?\n\}/)[0].replace('async function fetchImage', 'fetchImage = async function') + '; launch = async () => chrome;', f.ctx);
    return { run: await f.api.scan(), asked, records: f.records };
  };
  // The full size of a picture already here: nothing to save.
  assert.equal((await look({ '=s0': 'ORIGINAL' })).run.skipped, 1);
  for (const trouble of [new Error('Navigation timeout of 60000 ms exceeded'), new Error('net::ERR_CONNECTION_RESET at ' + base), 500, 503, 429]) {
    const r = await look({ '=s0': trouble, '=d': trouble, '=w2048-h2048': 'SMALLER', '': 'SMALLEST' });
    assert.equal(r.records.length, 0, 'no second, smaller copy of it'); assert.equal(r.run.failed, 1, 'counted, and tried again at the next look');
    assert.deepEqual(r.asked, ['=s0', 'closed']);
  }
  for (const refusal of [403, 404, 400]) {
    // The "=d" address offers a download, which Chrome does not open as a page.
    const r = await look({ '=s0': refusal, '=d': new Error('net::ERR_ABORTED at ' + base), '=w2048-h2048': 'SMALLER' });
    assert.equal(r.records.length, 1); assert.equal(r.records[0].size, 7); assert.equal(r.run.failed, 0);
  }
  assert.equal((await look({ '=s0': 403, '=d': 403, '=w2048-h2048': 403, '': 403 })).run.failed, 1);
});

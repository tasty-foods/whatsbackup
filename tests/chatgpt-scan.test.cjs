const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// The connector is loaded into a context of its own with every outside thing
// stubbed: no browser, no sign-in, no network, no real folders.
function load({ prefs = { chatgptEnabled: false }, session = { state: 'in', token: 'fixture' }, chats = [], fakeRead, extra = '' } = {}) {
  const records = [], histories = [], waits = [], removed = [], written = [], renamed = [], timers = [];
  let closed = 0;
  const ctx = {
    module: { exports: {} }, console: { log() {} }, Buffer, AbortController,
    setTimeout: (fn, ms) => { waits.push(ms); const timer = { ms, fn, unref() {} }; timers.push(timer); if (ms < 3600000 / 2) fn(); return timer; },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
    require: name => {
      if (name === 'fs') return { existsSync: () => !removed.length, mkdirSync() {}, writeFileSync: (file, body) => written.push({ file, body }), renameSync: (from, to) => renamed.push({ from, to }), rmSync: file => removed.push(file) };
      if (name === '../paths') return { CHATGPT_DIR: 'profile' };
      if (name === '../config') return { IMAGES_DIR: 'images', DATA_DIR: 'data' };
      if (name === '../settings') return { read: () => prefs };
      if (name === '../store') return { has: () => false, addRecord: rec => { records.push(rec); return true; } };
      if (name === '../source-history') return { read: () => null, write: (name, run) => histories.push({ ...run }) };
      if (name === '../ai') return { noteNewMedia() {} };
      if (name === '../backup') return { nudge() {} };
      return require(name);
    },
    fakeRead, fixtureSession: session, fixtureChats: chats, noteClosed: () => { closed++; },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/chatgpt/index.js'), 'utf8'), ctx);
  vm.runInContext("launch = async () => ({}); openPage = async () => ({}); closeBrowser = async () => { noteClosed(); }; sessionToken = async () => fixtureSession; listMadeImages = async () => []; listRecentUploads = async () => []; listConversations = async () => fixtureChats; readConversation = fakeRead; fetchImage = async () => ({b64:'aW1hZ2U=',mime:'image/png'});" + extra, ctx);
  return { api: ctx.module.exports, ctx, records, histories, waits, removed, written, renamed, timers, closed: () => closed };
}

test('a throttled read retries and failed chats persist alongside successful images', async () => {
  let attempts = 0;
  const f = load({ chats: [{ id: 'good' }, { id: 'bad' }], fakeRead: async (_page, _token, chat) => {
    if (chat.id === 'bad') return { error: 'http 404', status: 404 };
    if (!attempts++) return { error: 'http 429', status: 429, retryAfter: 2 };
    return { parts: [{ fileId: 'test-file', role: 'tool', title: 'Example', createTime: 100, mime: 'image/png' }] };
  } });
  const result = await f.api.scan();
  assert.equal(result.ok, true);
  assert.equal(attempts, 2);
  assert.equal(result.conversations, 2);
  assert.equal(result.saved, 1);
  assert.equal(result.failedChats, 1);
  assert.equal(result.failedImages, 0);
  assert.equal(result.firstError, 'http 404');
  assert.equal(f.histories.at(-1).failed, 1);
  assert.equal(f.records.length, 1);
  assert.ok(f.waits.includes(2000));
  assert.equal(f.api.getState().busy, false);
});

test('a sign-in that could not be checked keeps the saved sign-in and looks again soon; only a clear "signed out" removes it', async () => {
  const unsure = load({ prefs: { chatgptEnabled: true, chatgptScanHours: 6 }, session: { state: 'unknown', why: 'http 403' } });
  const failed = await unsure.api.scan({ reason: 'scheduled' });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /Could not check the ChatGPT sign-in/);
  assert.deepEqual(unsure.removed, [], 'the marker of the saved sign-in must stay');
  const state = unsure.api.getState();
  assert.equal(state.status, 'error'); assert.equal(state.busy, false);
  assert.ok(state.nextScanAt > Date.now(), 'another look is planned');
  assert.equal(unsure.timers.at(-1).ms, 30 * 60 * 1000, 'half an hour, not the usual six');
  // Three early retries at most, then back to the usual interval.
  await unsure.api.scan(); await unsure.api.scan();
  assert.equal(unsure.timers.at(-1).ms, 30 * 60 * 1000);
  await unsure.api.scan();
  assert.equal(unsure.timers.at(-1).ms, 6 * 3600 * 1000);
  assert.deepEqual(unsure.removed, []);
  // The quick check on the card reports the same way and leaves the sign-in alone.
  assert.equal(await unsure.api.checkLink(), unsure.api.getState().linked);
  assert.deepEqual(unsure.removed, []);

  const out = load({ prefs: { chatgptEnabled: true }, session: { state: 'out' } });
  const result = await out.api.scan();
  assert.equal(result.ok, false); assert.match(result.error, /signed out/);
  assert.equal(out.removed.length, 1); assert.match(String(out.removed[0]), /linked\.json$/);
  assert.equal(out.api.getState().status, 'unlinked'); assert.equal(out.api.getState().nextScanAt, null);
});

test('the chat search gives up after five chats in a row with no answer instead of waiting for days', async () => {
  let reads = 0;
  const chats = Array.from({ length: 50 }, (_, i) => ({ id: 'chat-' + i, updateTime: i + 1 }));
  const f = load({ chats, fakeRead: async () => { reads++; return { error: 'Target closed' }; } });
  const result = await f.api.scan();
  assert.equal(result.ok, true);
  assert.equal(result.conversations, 5);
  assert.equal(result.ended, 'no answer');
  assert.equal(reads, 20, 'four tries for each of five chats, then no more');
  assert.ok(f.waits.reduce((sum, ms) => sum + ms, 0) < 10 * 60 * 1000, 'under ten minutes of waiting in all');
  const state = f.api.getState();
  assert.equal(state.busy, false); assert.equal(state.status, 'linked');
  assert.match(state.lastError, /stopped answering after 5 chats/);
  // A chat that is simply gone is not "no answer": forty of those do not end the search.
  const gone = load({ chats: chats.slice(0, 40), fakeRead: async () => ({ error: 'http 404', status: 404 }) });
  assert.equal((await gone.api.scan()).conversations, 40);
  // A page that is gone ends it at once.
  let closedReads = 0;
  const dead = load({ chats, fakeRead: async () => { closedReads++; return { error: 'Target closed' }; }, extra: " openPage = async () => ({ isClosed: () => true });" });
  const ended = await dead.api.scan();
  assert.equal(ended.conversations, 0); assert.equal(closedReads, 0); assert.equal(ended.ended, 'no answer');
});

test('Stop ends the chat search at once, keeps what was read and writes the ledger', async () => {
  const chats = Array.from({ length: 30 }, (_, i) => ({ id: 'chat-' + i, updateTime: i + 1 }));
  let reads = 0, f;
  f = load({ chats, fakeRead: async (_page, _token, chat) => {
    if (++reads === 3) { assert.equal(f.api.cancel().ok, true); assert.equal(f.api.getState().stopping, true); return { error: 'Target closed' }; }
    return { parts: [{ fileId: 'file-' + chat.id, role: 'tool', title: 'Example', createTime: 100, mime: 'image/png' }] };
  } });
  const result = await f.api.scan();
  assert.equal(result.ok, true); assert.equal(result.cancelled, true);
  assert.equal(reads, 3); assert.equal(result.conversations, 2); assert.equal(result.saved, 2);
  assert.equal(result.failed, 0, 'a stop is not a failure');
  const state = f.api.getState();
  assert.equal(state.busy, false); assert.equal(state.stopping, false); assert.equal(state.status, 'linked'); assert.equal(state.lastError, null);
  assert.equal(state.lastRun.cancelled, true);
  const ledger = f.written.find(entry => /chatgpt-imported\.json\.tmp$/.test(entry.file));
  assert.ok(ledger, 'the ledger was written'); assert.deepEqual(Object.keys(JSON.parse(ledger.body).done), ['chat-0', 'chat-1']);
  assert.ok(f.renamed.some(entry => /chatgpt-imported\.json$/.test(entry.to)));
  assert.equal(f.api.cancel().ok, false, 'nothing left to stop');
  // Switching the slow search off in Settings ends it too.
  const prefs = { chatgptEnabled: false };
  const off = load({ prefs, chats, fakeRead: async () => { prefs.chatgptSearchChats = false; return { parts: [] }; } });
  assert.equal((await off.api.scan()).conversations, 1);
});

test('closing the app stops the import, closes the browser and starts nothing new', async () => {
  const chats = Array.from({ length: 30 }, (_, i) => ({ id: 'chat-' + i, updateTime: i + 1 }));
  let f, closing;
  f = load({ prefs: { chatgptEnabled: true }, chats, fakeRead: async () => { closing ||= f.api.shutdown(); return { parts: [] }; } });
  const result = await f.api.scan();
  await closing;
  assert.equal(result.conversations, 0);
  assert.ok(f.closed() >= 1, 'the browser was closed');
  const state = f.api.getState();
  assert.equal(state.busy, false); assert.equal(state.nextScanAt, null, 'no new look is planned while closing');
  assert.equal((await f.api.scan()).ok, false); assert.equal((await f.api.connect()).ok, false);
  await f.api.shutdown(); await f.api.shutdown();   // safe to call again
  // With nothing running it is still safe, and it clears the timers.
  const idle = load({ prefs: { chatgptEnabled: true } });
  idle.api.init();
  assert.ok(idle.timers.some(timer => !timer.cleared));
  await idle.api.shutdown();
  assert.ok(idle.timers.filter(timer => timer.ms >= 90000).every(timer => timer.cleared), 'start-up and schedule timers are cleared');
});

test('a browser close that Stop started is waited for, so Forget does not delete the profile under a running Chrome', async () => {
  const f = load();
  // The real closeBrowser, not the stub the loader puts in its place.
  const source = fs.readFileSync(path.join(__dirname, '../src/chatgpt/index.js'), 'utf8');
  vm.runInContext(source.match(/async function closeBrowser\(\) \{[\s\S]*?\n\}/)[0], f.ctx);
  vm.runInContext('browser = { close: () => new Promise(resolve => { releaseClose = resolve; }) };', f.ctx);
  const first = vm.runInContext('closeBrowser()', f.ctx);       // what Stop starts and does not wait for
  let secondDone = false;
  const second = vm.runInContext('closeBrowser()', f.ctx).then(() => { secondDone = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(secondDone, false, 'the second call waits for the close already under way');
  f.ctx.releaseClose();
  await first; await second;
  assert.equal(secondDone, true);
  await vm.runInContext('closeBrowser()', f.ctx);              // nothing left: returns at once
});

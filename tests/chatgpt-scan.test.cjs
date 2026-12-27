const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const CLOSE_LIMIT = 20000;             // the one wait a test ends by hand

// The connector is loaded into a context of its own with every outside thing
// stubbed: no browser, no sign-in, no network, no real folders.
function load({ prefs = { chatgptEnabled: false }, session = { state: 'in', token: 'fixture' }, chats = [], fakeRead, extra = '' } = {}) {
  const records = [], histories = [], waits = [], removed = [], written = [], renamed = [], timers = [];
  let closed = 0;
  const ctx = {
    module: { exports: {} }, console: { log() {} }, Buffer, AbortController,
    setTimeout: (fn, ms) => { waits.push(ms); const timer = { ms, fn, unref() {} }; timers.push(timer); if (ms < 3600000 / 2 && ms !== CLOSE_LIMIT) fn(); return timer; },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
    require: name => {
      if (name === 'fs') return { existsSync: () => !removed.length, mkdirSync() {}, writeFileSync: (file, body) => written.push({ file, body }), renameSync: (from, to) => renamed.push({ from, to }), rmSync: file => removed.push(file) };
      if (name === '../paths') return { CHATGPT_DIR: 'profile' };
      if (name === '../config') return { IMAGES_DIR: 'images', DATA_DIR: 'data' };
      if (name === '../settings') return { read: () => prefs };
      if (name === '../import-catalog') return require('../src/import-catalog');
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

test('a chat title with an emoji where the file name is cut, or a title that is no text, costs no picture', async () => {
  const f = load({ prefs: { chatgptEnabled: true, chatgptSearchChats: false }, extra:
    "listMadeImages = async () => [{fileId:'file-a',role:'assistant',title:'x'.repeat(59)+'😀 party',createTime:1},{fileId:'file-b',role:'assistant',title:'😀',createTime:2},{fileId:'file-c',role:'assistant',title:{toString:0},createTime:3},{fileId:'file-d',role:'assistant',title:'ok',createTime:4}];" });
  const result = await f.api.scan();
  assert.equal(result.ok, true); assert.equal(result.error, undefined);
  assert.deepEqual(f.records.map((r) => r.id), ['chatgpt_file-a', 'chatgpt_file-b', 'chatgpt_file-d']);
  assert.equal(result.failedImages, 1, 'the one that cannot be named is counted, and does not stop the rest');
  const images = f.written.filter((w) => /images/.test(w.file));
  assert.equal(images.length, 3, 'nothing is written that is not in the list');
  assert.ok(images.every((w) => w.file.isWellFormed()));
  assert.match(f.records[0].chat, /😀 party$/, 'the title itself stays whole');
});

const ledgerOf = (f) => { const w = f.written.filter((x) => /chatgpt-imported/.test(x.file)).at(-1); return w ? Object.keys(JSON.parse(w.body).done) : []; };
const upload = (fileId) => ({ fileId, role: 'user', title: 't', createTime: 1, mime: 'image/png' });

test('a picture that failed in the quick lists keeps its chat on the list for the next look', async () => {
  const chats = [{ id: 'c1', title: 't', updateTime: 5 }, { id: 'c2', title: 't', updateTime: 6 }, { id: 'c3', title: 't', updateTime: 7 }];
  const f = load({ prefs: { chatgptEnabled: true }, chats, fakeRead: async (_p, _t, c) => ({ parts: [upload(c.id === 'c1' ? 'up1' : c.id === 'c2' ? 'up2' : 'up3')] }), extra:
    "asked = []; listRecentUploads = async () => [{fileId:'up1',role:'user',title:'ChatGPT',createTime:1},{fileId:'up2',role:'user',title:'ChatGPT',createTime:1},{fileId:'up3',role:'user',title:'ChatGPT',createTime:1}];"
    + " fetchImage = async (_p, _t, id) => { asked.push(id); return id === 'up1' ? { error: 'bytes 500' } : id === 'up3' ? { error: 'download 404' } : { b64: 'aW1hZ2U=', mime: 'image/png' }; };" });
  const result = await f.api.scan();
  assert.equal(result.saved, 1); assert.equal(result.failedImages, 2);
  assert.deepEqual([...f.ctx.asked], ['up1', 'up2', 'up3'], 'not asked twice in one look');
  assert.deepEqual(ledgerOf(f), ['c2', 'c3'], 'a picture ChatGPT no longer has is not waited for');
});

test('when no picture arrives any more, a list is left after five instead of waiting for each of hundreds', async () => {
  const many = "Array.from({length:442},(_,i)=>({fileId:'file-'+i,role:'assistant',title:'t',createTime:1}))";
  const dead = load({ prefs: { chatgptEnabled: true, chatgptSearchChats: false }, extra: `asked = 0; listMadeImages = async () => ${many}; fetchImage = async () => { asked++; return { error: 'signal timed out' }; };` });
  const result = await dead.api.scan();
  assert.equal(dead.ctx.asked, 5); assert.equal(result.failedImages, 5); assert.equal(result.ended, 'no answer');
  assert.equal(dead.histories.at(-1).ended, 'no answer');
  const state = dead.api.getState();
  assert.equal(state.status, 'linked'); assert.match(state.lastError, /pictures stopped arriving/i);

  // An answer in between, whatever it says, starts the count again; a plain refusal is an answer.
  for (const other of ["{ b64: 'aW1hZ2U=', mime: 'image/png' }", "{ error: 'bytes 500' }", "{ error: 'download 404' }"]) {
    const f = load({ prefs: { chatgptEnabled: true, chatgptSearchChats: false }, extra: `asked = 0; listMadeImages = async () => ${many}; fetchImage = async () => (++asked % 5 ? { error: 'signal timed out' } : ${other});` });
    const r = await f.api.scan();
    assert.equal(f.ctx.asked, 442, other); assert.equal(r.ended, undefined); assert.equal(f.api.getState().lastError, null);
  }

  // In the chat search: the chat it happened in stays on the list, and the search ends.
  const chats = Array.from({ length: 40 }, (_, i) => ({ id: 'c' + i, title: 't', updateTime: i + 1 }));
  let reads = 0;
  const search = load({ prefs: { chatgptEnabled: true }, chats, fakeRead: async (_p, _t, c) => { reads++; return { parts: [upload(c.id + 'a'), upload(c.id + 'b')] }; },
    extra: "fetchImage = async () => { throw new Error('Protocol error: Target closed'); };" });
  const s = await search.api.scan();
  assert.equal(reads, 3); assert.equal(s.failedImages, 5); assert.equal(s.ended, 'no answer'); assert.deepEqual(ledgerOf(search), []);
});

test('good pictures behind five in the same chat that never answer are asked for at the next look', async () => {
  const chats = [{ id: 'A', title: 't', updateTime: 9 }, { id: 'B', title: 't', updateTime: 5 }];
  const parts = [...Array.from({ length: 5 }, (_, i) => 'bad' + i), ...Array.from({ length: 20 }, (_, i) => 'good' + i)];
  const f = load({ prefs: { chatgptEnabled: true }, chats, fakeRead: async (_p, _t, c) => ({ parts: c.id === 'A' ? parts.map(upload) : [upload('other')] }),
    extra: "fetchImage = async (_p, _t, id) => (/^bad/.test(id) ? { error: 'signal timed out' } : { b64: 'aW1hZ2U=', mime: 'image/png' });" });
  const first = await f.api.scan(), second = await f.api.scan();
  assert.equal(first.saved + second.saved, 21);
});

test('ChatGPT: a look that came due while the sign-in was being checked is planned again, and a check moves no other look', async () => {
  const f = load({ prefs: { chatgptEnabled: true, chatgptScanHours: 48 } });
  f.api.schedule();
  const due = f.timers.at(-1), planned = f.api.getState().nextScanAt;
  await f.api.checkLink();
  assert.equal(f.timers.at(-1), due, 'nothing came due: the plan stays as it was');
  assert.equal(f.api.getState().nextScanAt, planned); assert.ok(!due.cleared);

  vm.runInContext("sessionToken = () => new Promise((resolve) => { answer = () => resolve({ state: 'in', token: 'x' }); });", f.ctx);
  const check = f.api.checkLink();
  await new Promise(setImmediate);
  due.fn();                                                    // finds the connector busy
  await new Promise(setImmediate);
  f.ctx.answer(); await check;
  assert.notEqual(f.timers.at(-1), due);
  assert.equal(f.timers.at(-1).ms, 30 * 60 * 1000, 'soon, not two days later');
  assert.ok(f.api.getState().nextScanAt > Date.now());
});

test('ChatGPT: a Chrome that does not close is ended after a while, so the import does not stay busy for ever', async () => {
  const f = load();
  const source = fs.readFileSync(path.join(__dirname, '../src/chatgpt/index.js'), 'utf8');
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

test('pictures that gave no answer at the last look are asked last, over a restart too, and five of them do not stop the import', async () => {
  const lists = "asked = []; stored = new Set(); listMadeImages = async () => [...Array.from({length:7},(_,i)=>'bad'+i), ...Array.from({length:40},(_,i)=>'ok'+i)].map((fileId)=>({fileId,role:'assistant',title:'t',createTime:1}));"
    + " fetchImage = async (_p, _t, id) => { asked.push(id); return /^bad/.test(id) ? { error: 'signal timed out' } : { b64: 'aW1hZ2U=', mime: 'image/png' }; };";
  const first = load({ prefs: { chatgptEnabled: true, chatgptSearchChats: false }, extra: lists });
  await first.api.scan();
  assert.equal(first.records.length, 0); assert.equal(first.ctx.asked.length, 5);

  // The app was started again, with the summary of that look.
  const f = load({ prefs: { chatgptEnabled: true, chatgptSearchChats: false }, extra: lists + ` state.lastRun = ${JSON.stringify(first.histories.at(-1))};` });
  const second = await f.api.scan();
  assert.equal(f.records.length, 40); assert.deepEqual([...f.ctx.asked].slice(-5), ['bad0', 'bad1', 'bad2', 'bad3', 'bad4']);
  assert.equal(f.api.getState().lastError, null, 'the others did arrive'); assert.equal(second.ended, undefined); assert.equal(second.failedImages, 7);
  f.ctx.asked.length = 0;
  const third = await f.api.scan();
  assert.equal(third.failedImages, 5, 'no more than five are waited for'); assert.deepEqual([...f.ctx.asked].slice(-5), ['bad5', 'bad6', 'bad0', 'bad1', 'bad2'], 'each in its turn');
  // A look that asks for none of them does not forget them.
  vm.runInContext('listMadeImages = async () => [];', f.ctx);
  assert.equal((await f.api.scan()).unanswered.length, 7);
});

test('in the chat search, chats whose picture gave no answer are opened last', async () => {
  const chats = Array.from({ length: 65 }, (_, i) => ({ id: 'c' + i, title: 't', updateTime: 1000 - i })), order = [];
  const f = load({ prefs: { chatgptEnabled: true }, chats, fakeRead: async (_p, _t, c) => { order.push(c.id); return { parts: [upload('p-' + c.id)] }; },
    extra: "fetchImage = async (_p, _t, id) => (/^p-c[0-4]$/.test(id) ? { error: 'signal timed out' } : { b64: 'aW1hZ2U=', mime: 'image/png' });" });
  await f.api.scan();
  assert.equal(f.records.length, 0); order.length = 0;
  const r = await f.api.scan();
  assert.equal(f.records.length, 60); assert.deepEqual(order.slice(-5), ['c0', 'c1', 'c2', 'c3', 'c4']);
  assert.equal(r.ended, undefined); assert.equal(f.api.getState().lastError, null); assert.equal(ledgerOf(f).length, 60);
});

test('pictures that are refused at once do not count as "stopped arriving", a lost connection does', async () => {
  for (const [why, asked] of [['TypeError: Failed to fetch', 40], ['Protocol error (Runtime.callFunctionOn): Target closed', 5], ['Execution context was destroyed.', 5], ['TimeoutError: signal timed out', 5]]) {
    const f = load({ prefs: { chatgptEnabled: true, chatgptSearchChats: false }, extra: `asked = 0; listMadeImages = async () => Array.from({length:40},(_,i)=>({fileId:'f'+i,role:'assistant',title:'t',createTime:1})); fetchImage = async () => { asked++; throw new Error(${JSON.stringify(why)}); };` });
    await f.api.scan();
    assert.equal(f.ctx.asked, asked, why);
  }
});

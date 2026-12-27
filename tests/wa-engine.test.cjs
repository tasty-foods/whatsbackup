// Shared by the tests/wa-*.test.cjs files: src/whatsapp.js loaded in a
// sandbox with a fake WhatsApp client, fake timers and stubbed neighbours.
// Nothing here touches a real WhatsApp link, archive or browser.
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '../src');

function fakeTimers() {
  const active = new Set();
  return {
    active,
    setTimeout(callback, delay) { const item = { callback, delay, unref() {} }; active.add(item); return item; },
    clearTimeout(item) { active.delete(item); },
    find(delay) { return [...active].find((t) => t.delay === delay); },
    async run(delay) {
      const t = [...active].find((x) => x.delay === delay);
      if (!t) throw new Error('no timer of ' + delay + ' ms');
      active.delete(t);
      await t.callback();
      return t;
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// A stub whose unknown members are harmless functions, so the engine's many
// best-effort calls (names, contacts, AI queue) need no listing one by one.
function stub(own) {
  return new Proxy(own, { get: (t, k) => (k in t ? t[k] : (typeof k === 'string' ? () => undefined : undefined)) });
}

function load({ settings = {}, store = {}, messages = {}, contacts = {}, cfg = {}, page = {}, browser = null, clientExtra = {}, deps = {}, clock = null } = {}) {
  const timers = fakeTimers();
  const clients = [];
  const calls = { addRecord: [], addMessage: [], noteNewMessages: [], noteSynced: [], addMany: [], fetch: [], linkMedia: [], settings: [], log: [] };
  const print = (...a) => { calls.log.push(a.join(' ')); };
  class LocalAuth { constructor(o) { this.options = o; } }
  class Client extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.authStrategy = options.authStrategy;
      this.lifecycle = [];
      this.pupPage = Object.assign(new EventEmitter(), { evaluate: async () => [] }, page);
      if (browser) this.pupBrowser = browser(this);
      Object.assign(this, clientExtra);
      clients.push(this);
    }
    async initialize() { this.lifecycle.push('start'); if (this.initializeImpl) return this.initializeImpl(); }
    async destroy() { this.lifecycle.push('close'); if (this.destroyImpl) return this.destroyImpl(); }
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-wa-'));
  const config = { IMAGES_DIR: path.join(tmp, 'images'), FILES_DIR: path.join(tmp, 'files'), LOCAL_VIDEO_DIR: path.join(tmp, 'videos'),
    DOWNLOAD_TIMEOUT_MS: 90000, BACKFILL_LIMIT: 50, PORT: 0, ...cfg };
  const s = { captureImages: true, captureVideos: true, captureDocuments: true, captureVoice: true, captureReceived: true,
    captureSent: true, captureGroups: true, captureConversations: true, excludedChats: [], ...settings };
  const overrides = {
    'whatsapp-web.js': { Client, LocalAuth, Chat: class {}, MessageMedia: {} },
    qrcode: { toDataURL: async () => 'data:qr' },
    './wwebjs-patches': {},
    './config': config,
    './settings': { read: () => ({ ...s }), write(patch) { calls.settings.push(patch); } },
    './store': stub({ has: () => false, hasFilename: () => false, get: () => null, counts: () => ({}), catalogRevision: () => 'r',
      addRecord(rec) { calls.addRecord.push(rec); }, loadAll() {}, ...store }),
    './messages': stub({ getChat: () => null, getById: () => null, counts: () => ({ messages: 0, chats: 0 }), unknownChatIds: () => [],
      addMessage(row) { calls.addMessage.push(row); return true; },
      addManyDetailed(rows) { calls.addMany.push(...rows); return { saved: rows.length, failed: 0, fatal: false }; },
      noteSynced(id, ts) { calls.noteSynced.push([id, ts]); },
      linkMedia(...a) { calls.linkMedia.push(a); },
      ...messages }),
    './contacts': stub({ resolve: () => '', size: () => 0, ...contacts }),
    './ai': stub({ noteNewMessages(id) { calls.noteNewMessages.push(id); } }),
    './backup': stub({ cloudPathFor: () => null }),
    './maintenance': stub({}),
    './content/message-text': require(path.join(SRC, 'content/message-text')),
    ...deps,
  };
  const required = [];
  const requireModule = (name) => {
    required.push(name);
    if (Object.hasOwn(overrides, name)) return overrides[name];
    if (name.startsWith('./')) return require(path.join(SRC, name));
    return require(name);
  };
  const module = { exports: {} };
  class FakeDate extends Date { constructor(...a) { if (a.length) super(...a); else super(clock.now); } static now() { return clock.now; } }
  vm.runInNewContext(fs.readFileSync(path.join(SRC, 'whatsapp.js'), 'utf8'), {
    module, process, Buffer, console: { log: print, warn: print, error: print }, setImmediate,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, require: requireModule, ...(clock ? { Date: FakeDate } : {}),
  });
  return { wa: module.exports, required, overrides, timers, clients, calls, tmp, config, settings: s,
    cleanup() { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} } };
}

// A browser whose Chrome process can be watched and ended.
function fakeBrowser() {
  return () => {
    const proc = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, killed: 0 });
    proc.kill = () => { proc.killed++; proc.exitCode = 1; proc.emit('exit', 1); };
    return Object.assign(new EventEmitter(), { connected: true, process: () => proc, proc });
  };
}

async function linked(env) {
  env.wa.startClient({ retry: true });
  const c = env.clients[env.clients.length - 1];
  c.emit('ready');
  for (let i = 0; i < 10; i++) await tick();
  return c;
}


const { test } = require('node:test');
const assert = require('node:assert/strict');

const JPEG = Buffer.from('fake picture').toString('base64');
let seq = 0;
function photo(chat, extra = {}) {
  seq++;
  return { hasMedia: true, type: 'image', fromMe: false, from: chat.id._serialized, to: 'me@c.us', body: '', timestamp: 1700000000 + seq,
    id: { _serialized: `false_${chat.id._serialized}_MSG${seq}` }, getChat: async () => chat, ...extra };
}
const alice = { id: { _serialized: '111@c.us', user: '111' }, name: 'Alice', isGroup: false };
const send = (c, msg) => c.listeners('message_create')[0](msg);

// ---------- dash1-01: a folder that cannot be written ----------
test('a file that cannot be written turns storageOk off until the next good save', async () => {
  let fail = true;
  const env = load({
    page: { evaluate: async (fn, key) => (typeof key === 'string' ? { data: JPEG, mimetype: 'image/jpeg' } : []) },
    store: { addRecord(rec) { if (fail) { fail = false; throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); } env.calls.addRecord.push(rec); } },
  });
  try {
    env.wa.startClient({ retry: true });
    const c = env.clients[0];
    await send(c, photo(alice));
    let h = env.wa.getHealth().health;
    assert.equal(h.storageOk, false);
    assert.equal(h.storageError, 'The disk is full.');
    assert.equal(h.ok, false);
    assert.equal(h.consecutiveFailures, 0, 'a full disk is not counted as WhatsApp breaking');
    await send(c, photo(alice));
    h = env.wa.getHealth().health;
    assert.equal(h.storageOk, true);
    assert.equal(h.storageError, '');
    assert.equal(h.ok, true);
    assert.equal(env.calls.addRecord.length, 1);
  } finally { env.cleanup(); }
});

// ---------- http-01 / sec-01 / sec-10: extensions ----------
test('a picture declared as a web page is saved as .bin and a runnable document gets .download', async () => {
  const env = load({
    page: { evaluate: async (fn, key) => (typeof key !== 'string' ? [] : key.endsWith('DOC') ? { data: JPEG, mimetype: 'application/octet-stream' } : { data: JPEG, mimetype: 'text/html' }) },
  });
  try {
    env.wa.startClient({ retry: true });
    const c = env.clients[0];
    await send(c, photo(alice));
    await send(c, photo(alice, { type: 'document', id: { _serialized: 'false_111@c.us_XDOC' }, _data: { filename: 'Invoice.pdf.EXE' } }));
    const [pic, doc] = env.calls.addRecord;
    assert.match(pic.filename, /\.bin$/);
    assert.match(doc.filename, /\.exe\.download$/);
    assert.equal(doc.docName, 'Invoice.pdf.EXE');
  } finally { env.cleanup(); }
});

// ---------- wa-06: skipped chats leave nothing behind ----------
test('a skipped chat stores no file, no text and queues nothing for AI - also when the chat cannot be read', async () => {
  let downloads = 0;
  const family = { id: { _serialized: '999@g.us', user: '999' }, name: '', isGroup: true };
  const env = load({
    settings: { excludedChats: ['  Family Group ', '555@c.us'] },
    messages: { getChat: (id) => (id === '999@g.us' ? { name: 'Family group' } : null) },
    page: { evaluate: async (fn, key) => { if (typeof key === 'string') { downloads++; return { data: JPEG, mimetype: 'image/jpeg' }; } return []; } },
  });
  try {
    env.wa.startClient({ retry: true });
    const c = env.clients[0];
    await send(c, photo(family, { author: '1@c.us' }));
    await send(c, photo(family, { type: 'chat', hasMedia: false, body: 'hello' }));
    const lost = { id: { _serialized: '555@c.us' } };
    await send(c, photo(lost, { from: '555@c.us', getChat: async () => { throw new Error('cannot read'); } }));
    assert.equal(downloads, 0);
    assert.equal(env.calls.addRecord.length, 0);
    assert.equal(env.calls.addMessage.length, 0);
    assert.equal(env.calls.noteNewMessages.length, 0);
    // An allowed chat still works.
    await send(c, photo(alice));
    assert.equal(env.calls.addRecord.length, 1);
    assert.equal(env.calls.addMessage.length, 1);
  } finally { env.cleanup(); }
});

// ---------- wa-07: a live photo that cannot be looked up ----------
test('live photos that cannot be found by key make capture unhealthy', async () => {
  const env = load({ page: { evaluate: async () => null } });
  try {
    env.wa.startClient({ retry: true });
    const c = env.clients[0];
    for (let i = 0; i < 3; i++) await send(c, photo(alice));
    const h = env.wa.getHealth().health;
    assert.equal(h.ok, false);
    assert.match(h.lastError, /not found by key/);
  } finally { env.cleanup(); }
});

// ---------- wa-01: a dead browser, page or heartbeat ----------
test('a closed WhatsApp browser leaves "ready" and schedules one restart', async () => {
  const env = load({ browser: fakeBrowser(), clientExtra: { getState: async () => 'CONNECTED' } });
  try {
    const c = await linked(env);
    assert.equal(env.wa.getState().status, 'ready');
    c.pupBrowser.emit('disconnected');
    assert.equal(env.wa.getState().status, 'disconnected');
    assert.equal(env.wa.getHealth().link.status, 'disconnected');
    const reconnects = [...env.timers.active].filter((t) => t.delay === 5000);
    assert.equal(reconnects.length, 1);
    c.lifecycle.length = 0;
    await env.timers.run(5000);
    assert.deepEqual(c.lifecycle, ['close', 'start']);
    assert.equal(env.clients.length, 1);
  } finally { env.cleanup(); }
});

test('a crashed page is noticed too', async () => {
  const env = load({ browser: fakeBrowser() });
  try {
    const c = await linked(env);
    c.pupPage.emit('error', new Error('Page crashed!'));
    assert.equal(env.wa.getState().status, 'disconnected');
    assert.match(env.wa.getState().lastError, /crashed/);
  } finally { env.cleanup(); }
});

test('three unanswered checks restart the link, one does not', async () => {
  let answer = 'ok';
  const env = load({ clientExtra: { getState: async () => { if (answer === 'ok') return 'CONNECTED'; throw new Error('Session closed'); } } });
  try {
    await linked(env);
    answer = 'fail';
    await env.timers.run(60000);
    assert.equal(env.wa.getState().status, 'ready');
    answer = 'ok';
    await env.timers.run(60000);
    assert.equal(env.wa.getHealth().link.phoneState, 'CONNECTED');
    answer = 'fail';
    await env.timers.run(60000);
    await env.timers.run(60000);
    assert.equal(env.wa.getState().status, 'ready', 'two in a row is not yet dead');
    await env.timers.run(60000);
    assert.equal(env.wa.getState().status, 'disconnected');
    assert.ok(env.timers.find(5000), 'a restart is scheduled');
  } finally { env.cleanup(); }
});

test('closing a client ends a Chrome that destroy() left running', async () => {
  const env = load({ browser: fakeBrowser() });
  try {
    const c = await linked(env);
    c.destroyImpl = async () => {};               // "closed", yet the process is still there
    c.pupBrowser.emit('disconnected');
    await env.timers.run(5000);
    assert.equal(c.pupBrowser.proc.killed, 1);
  } finally { env.cleanup(); }
});

// ---------- wa-03: unlinked by the phone ----------
test('an unlink from the phone starts again so a QR code appears, and keeps needsRelink until ready', async () => {
  const env = load({ browser: fakeBrowser() });
  try {
    const c = await linked(env);
    c.emit('disconnected', 'UNPAIRED');
    let h = env.wa.getHealth();
    assert.equal(h.needsRelink, true);
    assert.equal(h.link.needsRelink, true);
    assert.equal(typeof h.link.since, 'number');
    assert.equal(h.link.disabled, false);
    c.lifecycle.length = 0;
    await env.timers.run(5000);
    assert.deepEqual(c.lifecycle, ['close', 'start']);
    c.emit('qr', 'code');
    await new Promise((r) => setImmediate(r));
    assert.equal(env.wa.getState().status, 'qr');
    assert.equal(env.wa.getHealth().needsRelink, true);
    c.emit('ready');
    assert.equal(env.wa.getHealth().needsRelink, false);
  } finally { env.cleanup(); }
});

// ---------- wa-04: Reconnect during the watchdog restart ----------
test('Reconnect pressed while the watchdog restarts a stalled start builds one client, and a replaced client cannot write state', async () => {
  const env = load();
  try {
    env.wa.startClient({ retry: true });
    const first = env.clients[0];
    let release;
    first.destroyImpl = () => new Promise((r) => { release = r; });
    const watchdog = env.timers.find(4 * 60 * 1000);
    env.timers.active.delete(watchdog);
    const running = watchdog.callback();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual({ ...env.wa.reconnectNow() }, { ok: true, pending: true });
    release();
    await running;
    assert.equal(env.clients.length, 1, 'nothing started while the old one closes');
    await env.timers.run(0);
    assert.equal(env.clients.length, 2);
    // No second start comes later.
    for (const t of [...env.timers.active]) if (t.delay < 4 * 60 * 1000 && t.delay !== 20000) { env.timers.active.delete(t); await t.callback(); }
    assert.equal(env.clients.length, 2);
    first.emit('ready');
    assert.equal(env.wa.getState().status, 'starting');
  } finally { env.cleanup(); }
});

// ---------- wa-05: Unlink ----------
test('Unlink removes the session even when the phone cannot be told, and two clicks start one client', async () => {
  const removed = [];
  const env = load({ page: { evaluate: async () => { throw new Error('Target closed'); } } });
  try {
    const c = await linked(env);
    c.authStrategy.userDataDir = 'session-dir';
    c.authStrategy.logout = async () => { removed.push('session-dir'); };
    const [a, b] = await Promise.all([env.wa.unlink(), env.wa.unlink()]);
    assert.deepEqual({ ...a }, { ok: true, phoneTold: false });
    assert.deepEqual(b, a);
    assert.deepEqual(removed, ['session-dir']);
    assert.ok(c.lifecycle.includes('close'));
    assert.equal(env.clients.length, 2);
    assert.equal(env.wa.getState().status, 'starting');
    c.emit('disconnected', 'LOGOUT');                // the old client's own event changes nothing
    assert.equal(env.wa.getHealth().needsRelink, false);
  } finally { env.cleanup(); }
});

// ---------- shell-02 / wa-14: clean shutdown ----------
test('shutdown closes the browser, clears every timer and starts nothing afterwards', async () => {
  const env = load({ browser: fakeBrowser(), clientExtra: { getState: async () => 'CONNECTED' } });
  try {
    const c = await linked(env);
    const p1 = env.wa.shutdown();
    const p2 = env.wa.shutdown();
    assert.equal(p1, p2, 'a second call waits for the same close');
    await p1;
    assert.ok(c.lifecycle.includes('close'));
    assert.equal(env.wa.getState().status, 'stopping');
    // Only timers that belong to nothing remain: none for the link.
    for (const t of env.timers.active) assert.ok(![5000, 60000, 20000, 4 * 60 * 1000].includes(t.delay), 'timer left: ' + t.delay);
    assert.equal(env.wa.startClient({ retry: true }), null);
    c.emit('disconnected', 'NAVIGATION');
    assert.equal(env.timers.find(5000), undefined);
    assert.equal(env.clients.length, 1);
    assert.equal(env.wa.getBrowser(), null);
  } finally { env.cleanup(); }
});

// ---------- wa-11: borrowed browser ----------
test('the status renderer is lent the browser only while linked and connected', async () => {
  const env = load({ browser: fakeBrowser() });
  try {
    env.wa.startClient({ retry: true });
    assert.equal(env.wa.getBrowser(), null, 'not while starting');
    const c = env.clients[0];
    c.emit('ready');
    assert.equal(env.wa.getBrowser(), c.pupBrowser);
    c.pupBrowser.connected = false;
    assert.equal(env.wa.getBrowser(), null);
  } finally { env.cleanup(); }
});

// ---------- wa-02: catch-up reads back far enough ----------
function bigChat(total) {
  const msgs = [];
  for (let i = 1; i <= total; i++) msgs.push({ id: { _serialized: `false_222@c.us_M${i}` }, timestamp: 1000 + i, type: 'chat', body: 'm' + i, from: '222@c.us', to: 'me@c.us', fromMe: false, hasMedia: false });
  return msgs;
}
function catchUpEnv(total, heldUpTo) {
  const msgs = bigChat(total);
  const fetched = [];
  const chat = { id: { _serialized: '222@c.us', user: '222' }, name: 'Shop', isGroup: false,
    fetchMessages: async ({ limit }) => { fetched.push(limit); return msgs.slice(-limit); } };
  const env = load({
    clientExtra: { getChatById: async () => chat },
    messages: {
      chatsNeedingSync: () => [{ id: '222@c.us', synced_ts: (1000 + heldUpTo) * 1000, last_ts: (1000 + total + 5) * 1000 }],
      getById: (key) => { const n = Number(String(key).split('_M')[1]); return n <= heldUpTo ? { id: key, body: 'm' + n } : null; },
    },
  });
  return { env, fetched };
}

test('catch-up reads further back until it meets what is held, then ticks the chat off', async () => {
  const { env, fetched } = catchUpEnv(300, 100);
  try {
    await linked(env);
    const r = await env.wa.catchUp();
    assert.equal(r.ok, true);
    assert.deepEqual(fetched, [80, 320]);
    assert.equal(env.calls.addMany.length, 200);
    assert.deepEqual(env.calls.noteSynced, [['222@c.us', (1000 + 305) * 1000]]);
    assert.equal(env.wa.getSyncState().gaps, 0);
  } finally { env.cleanup(); }
});

test('a chat too far behind for one catch-up is reported as a gap and not ticked off', async () => {
  const { env, fetched } = catchUpEnv(3000, 100);
  try {
    await linked(env);
    const r = await env.wa.catchUp();
    assert.equal(r.ok, true);
    assert.deepEqual(fetched, [80, 320, 1280]);
    assert.equal(env.calls.noteSynced.length, 0);
    assert.equal(env.wa.getSyncState().gaps, 1);
  } finally { env.cleanup(); }
});

// ---------- dash1-10: stopping an import ----------
test('a history import can be stopped; it keeps what it saved and is marked cancelled', async () => {
  let env;
  const chats = [1, 2, 3].map((n) => ({ id: { _serialized: `30${n}@c.us`, user: '30' + n }, name: 'Chat ' + n, isGroup: false,
    fetchMessages: async () => { if (n === 2) env.wa.cancelBackfill(); return bigChat(3).map((m) => ({ ...m, id: { _serialized: `false_30${n}@c.us_${m.id._serialized}` } })); } }));
  env = load({ clientExtra: { getChats: async () => chats } });
  try {
    await linked(env);
    assert.equal(env.wa.cancelBackfill().ok, false, 'nothing to stop yet');
    const b = await env.wa.runBackfill(10);
    assert.equal(b.running, false);
    assert.equal(b.cancelled, true);
    assert.equal(b.totalChats, 3);
    assert.ok(b.doneChats < 3);
    assert.deepEqual(env.calls.noteSynced.map((x) => x[0]), ['301@c.us']);
    assert.equal(env.calls.addMany.length, 3);
  } finally { env.cleanup(); }
});

test('missing media during a history import does not count against capture health', async () => {
  const chat = { id: { _serialized: '444@c.us', user: '444' }, name: 'Old', isGroup: false,
    fetchMessages: async () => [1, 2, 3, 4].map((n) => photo({ id: { _serialized: '444@c.us' } }, { id: { _serialized: 'false_444@c.us_H' + n } })) };
  const env = load({ page: { evaluate: async () => null }, clientExtra: { getChats: async () => [chat] } });
  try {
    await linked(env);
    await env.wa.runBackfill(10);
    const h = env.wa.getHealth().health;
    assert.equal(h.consecutiveFailures, 0);
    assert.equal(h.ok, true);
  } finally { env.cleanup(); }
});

// ---------- data-05: a database that refuses ----------
test('a catch-up whose batch the database refuses does not tick the chat off', async () => {
  const msgs = bigChat(10);
  const chat = { id: { _serialized: '222@c.us', user: '222' }, name: 'Shop', isGroup: false, fetchMessages: async () => msgs };
  const env2 = load({
    clientExtra: { getChatById: async () => chat },
    messages: { chatsNeedingSync: () => [{ id: '222@c.us', synced_ts: 0, last_ts: 2000 * 1000 }],
      addManyDetailed: (rows) => ({ saved: 0, failed: rows.length, fatal: true, error: 'database or disk is full' }) },
  });
  try {
    await linked(env2);
    await env2.wa.catchUp();
    assert.equal(env2.calls.noteSynced.length, 0);
    assert.match(env2.wa.getSyncState().lastError, /disk is full/);
  } finally { env2.cleanup(); }
});

// ---------- wa-13 / wa-08: changes made while the PC was off ----------
test('catch-up applies edits and deletions to held messages and links a file found later', async () => {
  const updates = [], revoked = [];
  const msgs = [
    { id: { _serialized: 'false_222@c.us_E1' }, timestamp: 1001, type: 'chat', body: 'pay 3,500', latestEditSenderTimestampMs: 1001500, from: '222@c.us', to: 'me@c.us' },
    { id: { _serialized: 'false_222@c.us_R1' }, timestamp: 1002, type: 'revoked', body: '', from: '222@c.us', to: 'me@c.us' },
    { id: { _serialized: 'false_222@c.us_P1' }, timestamp: 1003, type: 'image', hasMedia: true, body: '', from: '222@c.us', to: 'me@c.us' },
  ];
  const held = { 'false_222@c.us_E1': { body: 'pay 4,500' }, 'false_222@c.us_R1': { body: 'x', revoked: 0 }, 'false_222@c.us_P1': { body: '' } };
  const chat = { id: { _serialized: '222@c.us', user: '222' }, name: 'Shop', isGroup: false, fetchMessages: async () => msgs };
  const env = load({
    clientExtra: { getChatById: async () => chat },
    page: { evaluate: async (fn, key) => (typeof key === 'string' ? { data: JPEG, mimetype: 'image/jpeg' } : []) },
    messages: { chatsNeedingSync: () => [{ id: '222@c.us', synced_ts: 0, last_ts: 1003000 }], getById: (k) => held[k] || null,
      updateBody: (...a) => updates.push(a), markRevoked: (id) => revoked.push(id) },
  });
  try {
    await linked(env);
    await env.wa.catchUp();
    assert.deepEqual(updates.map((u) => u.slice(0, 2)), [['false_222@c.us_E1', 'pay 3,500']]);
    assert.deepEqual(revoked, ['false_222@c.us_R1']);
    assert.equal(env.calls.linkMedia.length, 1);
    assert.equal(env.calls.linkMedia[0][0], 'false_222@c.us_P1');
    assert.equal(env.calls.addMany.length, 0, 'held messages are not inserted again');
  } finally { env.cleanup(); }
});

// ---------- wa-15: group changes ----------
test('a burst of group changes reads the chat list once', async () => {
  let reads = 0;
  const env = load({ page: { evaluate: async (fn) => { if (String(fn).includes('formattedTitle')) reads++; return []; } } });
  try {
    const c = await linked(env);
    reads = 0;
    for (let i = 0; i < 20; i++) c.emit('group_update', {});
    assert.equal([...env.timers.active].filter((t) => t.delay === 60000 && String(t.callback).includes('syncChatList')).length, 1);
    const t = [...env.timers.active].find((x) => String(x.callback).includes('syncChatList'));
    env.timers.active.delete(t);
    await t.callback();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    assert.equal(reads, 1);
  } finally { env.cleanup(); }
});

// ---------- review: a link lost in the middle of a catch-up ----------
test('a catch-up interrupted by a lost link does not tick the chat off', async () => {
  let env;
  const msgs = [
    { id: { _serialized: 'false_222@c.us_L1' }, timestamp: 1001, type: 'image', hasMedia: true, body: '', from: '222@c.us', to: 'me@c.us' },
    { id: { _serialized: 'false_222@c.us_L2' }, timestamp: 1002, type: 'chat', body: 'hi', from: '222@c.us', to: 'me@c.us' },
  ];
  const chat = { id: { _serialized: '222@c.us', user: '222' }, name: 'Shop', isGroup: false,
    fetchMessages: async () => { env.clients[0].pupBrowser.emit('disconnected'); return msgs; } };
  env = load({
    browser: fakeBrowser(),
    clientExtra: { getChatById: async () => chat },
    messages: { chatsNeedingSync: () => [{ id: '222@c.us', synced_ts: 0, last_ts: 1002000 }] },
  });
  try {
    await linked(env);
    await env.wa.catchUp();
    assert.equal(env.wa.getState().status, 'disconnected');
    assert.deepEqual(env.calls.noteSynced, [], 'the chat is read again once the link is back');
  } finally { env.cleanup(); }
});

// ---------- review: Unlink while the watchdog closes a stalled start ----------
test('Unlink pressed while the watchdog closes a stalled start builds one client', async () => {
  const env = load();
  env.config.AUTH_DIR = env.tmp;
  try {
    env.wa.startClient({ retry: true });
    const first = env.clients[0];
    let release;
    first.destroyImpl = () => new Promise((r) => { release = r; });
    const watchdog = env.timers.find(4 * 60 * 1000);
    env.timers.active.delete(watchdog);
    const running = watchdog.callback();
    await tick();
    env.wa.reconnectNow();                         // asks for a start right after the close
    const unlinked = env.wa.unlink();
    release();
    await running;
    if (env.timers.find(0)) await env.timers.run(0);
    const r = await unlinked;
    assert.equal(r.ok, true);
    for (const t of [...env.timers.active]) if (t.delay < 4 * 60 * 1000 && t.delay !== 20000) { env.timers.active.delete(t); await t.callback(); }
    assert.equal(env.clients.length, 2, 'one fresh client, not two on the same session');
  } finally { env.cleanup(); }
});

// ---------- start-up: the library is read when it is needed ----------
test('the WhatsApp library is loaded for the first client and the QR library for the first code, not at start-up', async () => {
  const env = load();
  const loaded = () => env.required.filter((n) => ['./wwebjs-patches', 'whatsapp-web.js', 'qrcode'].includes(n));
  const before = process.env.WB_NO_WHATSAPP;
  try {
    env.wa.getState(); env.wa.getHealth();
    process.env.WB_NO_WHATSAPP = '1';
    env.wa.startClient({ retry: true });
    assert.deepEqual(loaded(), [], 'neither at load time nor without a link');
    if (before === undefined) delete process.env.WB_NO_WHATSAPP; else process.env.WB_NO_WHATSAPP = before;
    env.wa.startClient({ retry: true });
    assert.deepEqual(loaded(), ['./wwebjs-patches', 'whatsapp-web.js'], 'the corrections come first');
    env.clients[0].emit('qr', 'code'); await tick(); await tick();
    assert.equal(loaded().at(-1), 'qrcode');
    assert.equal(env.wa.getState().qr, 'data:qr');
  } finally { if (before === undefined) delete process.env.WB_NO_WHATSAPP; else process.env.WB_NO_WHATSAPP = before; env.cleanup(); }
});

test('a WhatsApp library that cannot be loaded is reported, and Reconnect tries it again', () => {
  const env = load();
  const real = env.overrides['whatsapp-web.js'];
  Object.defineProperty(env.overrides, 'whatsapp-web.js', { configurable: true, get() { throw new Error("Cannot find module 'puppeteer'"); } });
  try {
    assert.equal(env.wa.startClient({ retry: true }), null);
    assert.equal(env.wa.getState().status, 'error');
    assert.match(env.wa.getState().lastError, /Cannot find module/);
    Object.defineProperty(env.overrides, 'whatsapp-web.js', { value: real });
    env.wa.reconnectNow();
    assert.equal(env.clients.length, 1);
    assert.equal(env.wa.getState().status, 'starting');
  } finally { env.cleanup(); }
});

// ---------- names, reasons, edits ----------
test('a chat name in letters that take two code units is never cut in the middle of one', async () => {
  const env = load({ page: { evaluate: async (fn, key) => (typeof key === 'string' ? { data: JPEG, mimetype: 'image/jpeg' } : []) } });
  try {
    env.wa.startClient({ retry: true });
    const fancy = { id: { _serialized: '9@g.us', user: '9' }, name: 'A ' + '\u{1D4DC}'.repeat(20) + ' ' + '\u{1D4D6}'.repeat(20), isGroup: true };
    await send(env.clients[0], photo(fancy, { author: '1@c.us' }));
    await send(env.clients[0], photo({ ...alice, name: 'x'.repeat(59) + '\u05D0\u05D1' }));
    assert.equal(env.calls.addRecord.length, 2);
    assert.equal(env.wa.getHealth().health.ok, true);
    const [cut, whole] = env.calls.addRecord.map((r) => r.filename.split('__')[2]);
    assert.ok(cut.isWellFormed()); assert.equal(cut, 'A ' + '\u{1D4DC}'.repeat(20) + ' ' + '\u{1D4D6}'.repeat(8));
    assert.equal(whole, 'x'.repeat(59) + '\u05D0', 'other names are cut where they always were');
  } finally { env.cleanup(); }
});

test('a start that fails with a plain string still says why', async () => {
  const env = load({ clientExtra: { initializeImpl: () => Promise.reject('auth timeout') } });
  try {
    env.wa.startClient({ retry: true });
    for (let i = 0; i < 10; i++) await tick();
    assert.equal(env.wa.getState().status, 'error');
    assert.equal(env.wa.getState().lastError, 'auth timeout');
    assert.ok(env.timers.find(5000), 'and it is tried again');
  } finally { env.cleanup(); }
});

test('an edit saves the new text, and never picture data in place of it', () => {
  const bodies = [];
  const env = load({ messages: { updateBody: (id, body) => bodies.push([id, body]) } });
  try {
    env.wa.startClient({ retry: true });
    const msg = { id: { _serialized: 'false_111@c.us_E1' }, body: 'old' }, c = env.clients[0];
    c.emit('message_edit', msg, 'new words');
    c.emit('message_edit', msg, '/9j/' + 'A'.repeat(400));
    c.emit('message_edit', msg, '');
    c.emit('message_edit', msg);
    assert.deepEqual(bodies.map((b) => b[1]), ['new words', '', 'old']);
  } finally { env.cleanup(); }
});

// ---------- cloud copies: whole files only, and never over another file ----------
// A cloud drive that writes half a file and then fails.
function cloudEnv(options = {}) {
  const cloud = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-wa-cloud-'));
  const disk = { cutOff: false };
  const promises = { ...fs.promises,
    writeFile: async (file, data, opts) => {
      if (!disk.cutOff || !String(file).startsWith(cloud)) return fs.promises.writeFile(file, data, opts);
      await fs.promises.writeFile(file, data.subarray(0, data.length >> 1), opts);
      throw Object.assign(new Error('the drive went away'), { code: 'EIO' });
    } };
  const env = load({ ...options, deps: { fs: { ...fs, promises } }, cfg: { CLOUD_ROOT: cloud, CLOUD_AVAILABLE: true, CLOUD_LAYOUT: 'content', ...options.cfg },
    page: { evaluate: async (fn, key) => (typeof key !== 'string' ? [] : { data: JPEG, mimetype: key.includes('VID') ? 'video/mp4' : 'image/jpeg' }) } });
  const files = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)) : []);
  return { env, disk, cloud, files, cleanup() { env.cleanup(); fs.rmSync(cloud, { recursive: true, force: true }); } };
}
const clip = (n) => photo(alice, { type: 'video', id: { _serialized: 'false_111@c.us_VID' + n } });

test('a cloud write cut off half-way leaves nothing behind under any name, for a video and for the copy of a photo', async () => {
  const h = cloudEnv({ settings: { mirrorImages: true } });
  const { env, disk, cloud, files } = h;
  try {
    env.wa.startClient({ retry: true });
    const c = env.clients[0];
    disk.cutOff = true;
    await send(c, clip(1)); await send(c, photo(alice));
    assert.deepEqual(files(cloud), []);
    const [video, image] = env.calls.addRecord;
    assert.equal(video.cloud, false); assert.equal(video.cloudFile, undefined); assert.equal(image.cloudFile, undefined);
    assert.equal(fs.readFileSync(path.join(env.config.LOCAL_VIDEO_DIR, video.filename), 'utf8'), 'fake picture');
    assert.equal(fs.readFileSync(path.join(env.config.IMAGES_DIR, image.filename), 'utf8'), 'fake picture');

    disk.cutOff = false;
    await send(c, clip(2)); await send(c, photo(alice));
    const [, , video2, image2] = env.calls.addRecord;
    assert.equal(video2.cloud, true);
    assert.deepEqual(files(cloud).sort(), [video2, image2].map((r) => path.join(cloud, r.cloudFile)).sort());
    for (const f of files(cloud)) assert.equal(fs.readFileSync(f, 'utf8'), 'fake picture');
  } finally { h.cleanup(); }
});

test('a media folder that is itself on a cloud drive gets no half file, and keeps the whole one it has', async () => {
  const h = cloudEnv();
  const { env, disk, cloud, files } = h;
  // The folder for media can be chosen freely, so it can be on the same drive.
  Object.assign(env.config, { IMAGES_DIR: path.join(cloud, 'media', 'images'), LOCAL_VIDEO_DIR: path.join(cloud, 'media', 'videos') });
  try {
    env.wa.startClient({ retry: true });
    const c = env.clients[0], both = [photo(alice), clip(1)];
    disk.cutOff = true;
    for (const m of both) await send(c, m);
    assert.deepEqual(files(cloud), []); assert.equal(env.calls.addRecord.length, 0); assert.equal(env.wa.getHealth().health.storageOk, false);

    env.config.CLOUD_AVAILABLE = false; disk.cutOff = false;
    for (const m of both) await send(c, m);
    const saved = files(cloud).sort();
    assert.equal(saved.length, 2); assert.equal(env.calls.addRecord.length, 2);
    // The list of saved files was lost, so both are fetched once more, and the drive goes away again.
    disk.cutOff = true;
    for (const m of both) await send(c, m);
    assert.deepEqual(files(cloud).sort(), saved);
    for (const f of saved) assert.equal(fs.readFileSync(f, 'utf8'), 'fake picture');
    // What an older version left half-way is still replaced, not reported as a full disk for ever.
    disk.cutOff = false;
    for (const f of saved) fs.writeFileSync(f, 'fake p');
    for (const m of both) await send(c, m);
    assert.deepEqual(files(cloud).sort(), saved);
    for (const f of saved) assert.equal(fs.readFileSync(f, 'utf8'), 'fake picture');
    assert.equal(env.wa.getHealth().health.storageOk, true);
  } finally { h.cleanup(); }
});

test('a cloud name another file already has is left alone', async () => {
  const h = cloudEnv({ settings: { mirrorImages: true } });
  const { env, cloud, files } = h;
  try {
    env.wa.startClient({ retry: true });
    const c = env.clients[0], again = [clip(1), photo(alice)];
    for (const m of again) await send(c, m);
    const taken = files(cloud);
    assert.equal(taken.length, 2);
    for (const f of taken) fs.writeFileSync(f, 'someone else');
    for (const m of again) await send(c, m);               // the same messages, so the same names
    assert.deepEqual(files(cloud).sort(), taken.sort());
    for (const f of taken) assert.equal(fs.readFileSync(f, 'utf8'), 'someone else');
    const [, , video, image] = env.calls.addRecord;
    assert.equal(video.cloud, false); assert.equal(image.cloudFile, undefined);
  } finally { h.cleanup(); }
});

// ---------- one message, one save; a slow save still reaches its conversation ----------
// A store and a conversation table that remember, and chats that catch-up is told about until they are ticked off.
function archive(chat, msgs, options = {}) {
  const records = new Map(), rows = new Map(), ticks = {};
  const lastTs = Math.max(...msgs.map((m) => m.timestamp)) * 1000;
  chat.fetchMessages = async () => msgs;
  const env = load({ browser: fakeBrowser(), ...options, clientExtra: { getChatById: async () => chat, getChats: async () => [chat], ...options.clientExtra },
    store: { has: (id) => records.has(id), get: (id) => records.get(id) || null,
      addRecord: (rec) => { if (records.has(rec.id)) return false; records.set(rec.id, rec); env.calls.addRecord.push(rec); return true; }, ...options.store },
    messages: { getById: (id) => rows.get(id) || null,
      addMessage: (r) => { if (!rows.has(r.id)) rows.set(r.id, r); return true; },
      addManyDetailed: (list) => { for (const r of list) if (!rows.has(r.id)) rows.set(r.id, r); return { saved: list.length }; },
      linkMedia: (id, kind, serve, mediaId) => { const r = rows.get(id); if (r) Object.assign(r, { mediaKind: kind, mediaServe: serve, mediaId }); },
      chatsNeedingSync: () => ((ticks.at || 0) < lastTs ? [{ id: chat.id._serialized, synced_ts: ticks.at || 0, last_ts: lastTs }] : []),
      noteSynced: (id, ts) => { ticks.at = Math.max(ticks.at || 0, ts); env.calls.noteSynced.push([id, ts]); }, ...options.messages } });
  return { env, records, rows, ticks };
}
const settle = async (n = 60) => { for (let i = 0; i < n; i++) await tick(); await new Promise((r) => setTimeout(r, 40)); };

test('live capture and catch-up at the same new video download it once, and both conversations rows show it', async () => {
  const chat = { ...alice }, msg = photo(chat, { type: 'video' });
  let release, downloads = 0; const gate = new Promise((r) => { release = r; });
  const { env, rows } = archive(chat, [msg], { page: { evaluate: async (fn, key) => { if (typeof key !== 'string') return []; downloads++; await gate; return { data: JPEG, mimetype: 'video/mp4' }; } } });
  try {
    const c = await linked(env);
    const live = send(c, msg), caught = env.wa.catchUp();
    await settle(); release(); await live; await caught;
    assert.equal(downloads, 1); assert.equal(env.calls.addRecord.length, 1);
    assert.equal(rows.size, 1); assert.ok([...rows.values()][0].mediaServe);
    const h = env.wa.getHealth().health;
    assert.equal(h.ok, true); assert.equal(h.silentMisses, 0, 'waiting for the other one is not a miss');
  } finally { env.cleanup(); }
});

test('when the first save of a message fails, the one that waited for it tries itself', async () => {
  const chat = { ...alice }, msg = photo(chat);
  let n = 0;
  const { env } = archive(chat, [msg], { page: { evaluate: async (fn, key) => { if (typeof key !== 'string') return []; await tick(); return n++ ? { data: JPEG, mimetype: 'image/jpeg' } : { unavailable: 'download failed — TypeError: Failed to fetch' }; } } });
  try {
    const c = await linked(env);
    await Promise.all([send(c, msg), env.wa.catchUp()]);
    assert.equal(n, 2); assert.equal(env.calls.addRecord.length, 1);
  } finally { env.cleanup(); }
});

for (const way of ['catchUp', 'runBackfill']) {
  test(`a video that takes longer than the time allowed is still shown in its conversation (${way})`, async () => {
    const chat = { ...alice }, msg = photo(chat, { type: 'video' }), after = photo(chat, { type: 'chat', hasMedia: false, body: 'nice' });
    const noted = [];
    for (const lateBy of ['after the text was saved', 'before the text was saved']) {
      let release, slowText; const gate = new Promise((r) => { release = r; }), text = new Promise((r) => { slowText = r; });
      const { env, rows } = archive(chat, [msg, photo(chat), after], { deps: { './ai': stub({ noteNewMedia: (rec) => noted.push(rec.kind) }) },
        page: { evaluate: async (fn, key) => { if (typeof key !== 'string') return []; if (key === msg.id._serialized) { await gate; return { data: JPEG, mimetype: 'video/mp4' }; } await text; return { data: JPEG, mimetype: 'image/jpeg' }; } } });
      try {
        await linked(env);
        const run = env.wa[way]();
        await settle();
        await env.timers.run(90000);
        if (lateBy.startsWith('after')) { slowText(); await run; release(); await settle(); } else { release(); await settle(); slowText(); await run; }
        assert.equal(rows.get(msg.id._serialized).mediaKind, 'video');
        assert.ok(rows.get(msg.id._serialized).mediaServe, lateBy);
        assert.equal(noted.filter((k) => k === 'video').length, 1, 'and AI hears of it once');
        noted.length = 0;
      } finally { env.cleanup(); }
    }
  });
}

// ---------- a download that fails is asked for again, a few times ----------
const MINUTE = 60000, HOUR = 60 * MINUTE;
// One chat with photos from the last hour. `answer(n, key)` is what the n-th download gives.
function retryEnv(answer, { count = 2, ageMs = HOUR, meta = new Map(), msgs = null, ...options } = {}) {
  const chat = { ...alice }, clock = { now: new Date(2026, 5, 10, 12).getTime() };
  const list = msgs || Array.from({ length: count }, () => photo(chat, { timestamp: Math.floor((clock.now - ageMs) / 1000) + seq % 60 }));
  let reads = 0, asked = 0;
  const h = archive(chat, list, { clock, page: { evaluate: async (fn, key) => (typeof key === 'string' ? answer(++asked, key) : []) }, ...options,
    messages: { getMeta: (k) => meta.get(k) || null, setMeta: (k, v) => meta.set(k, v), ...options.messages } });
  chat.fetchMessages = async ({ limit }) => { reads++; return list.slice(-limit); };
  // Catch-up every twenty minutes for this long.
  const pass = async (ms) => { for (const end = clock.now + ms; clock.now < end; clock.now += 20 * MINUTE) await h.env.wa.catchUp(); };
  return { ...h, chat, clock, list, meta, pass, reads: () => reads, asked: () => asked };
}
const good = { data: JPEG, mimetype: 'image/jpeg' };

test('photos whose download failed once arrive with a later catch-up, and their chat is ticked off then', async () => {
  const h = retryEnv((n) => (n <= 2 ? { unavailable: 'download failed — TypeError: Failed to fetch' } : good));
  try {
    await linked(h.env);
    await h.env.wa.catchUp();
    assert.equal(h.ticks.at, undefined, 'the chat stays on the list'); assert.equal(h.rows.size, 2, 'the text is kept at once');
    assert.match(h.env.wa.getSyncState().lastError, /Failed to fetch/);
    await h.pass(HOUR);
    assert.equal(h.records.size, 2); assert.ok([...h.rows.values()].every((r) => r.mediaServe));
    assert.ok(h.ticks.at); assert.equal(h.reads(), 2);
    assert.equal(h.env.wa.getSyncState().lastError, null);
  } finally { h.env.cleanup(); }
});

test('a photo that never downloads costs its chat three extra reads, over a restart too, and then no more', async () => {
  const meta = new Map(), never = () => ({ unavailable: 'not retrievable (stage INIT)' });
  const h = retryEnv(never, { meta });
  try {
    await linked(h.env);
    await h.pass(3 * HOUR);
    assert.equal(h.reads(), 3, 'at once, after 15 minutes, after 2 hours more');
    assert.equal(h.ticks.at, undefined);
    const again = retryEnv(never, { meta, msgs: h.list });               // the app was started again
    try {
      await linked(again.env); again.clock.now = h.clock.now;
      await again.pass(4 * 24 * HOUR);
      assert.equal(again.reads(), 1, 'the last try, 12 hours later');
      assert.ok(again.ticks.at); assert.equal(meta.get('catchup_retries'), '{}');
      assert.equal(again.env.wa.getSyncState().gaps, 1, 'and it is not kept quiet that they are missing');
    } finally { again.env.cleanup(); }
  } finally { h.env.cleanup(); }
});

test('media WhatsApp says is gone, and media too old to come back, is not asked for again', async () => {
  for (const [why, ageMs] of [['expired (WhatsApp no longer has the file)', HOUR], ['not retrievable (stage ERROR_MISSING)', HOUR], ['not retrievable (stage INIT)', 15 * 24 * HOUR]]) {
    const h = retryEnv(() => ({ unavailable: why }), { ageMs });
    try {
      await linked(h.env); await h.pass(HOUR);
      assert.equal(h.reads(), 1, why); assert.ok(h.ticks.at);
    } finally { h.env.cleanup(); }
  }
});

test('an old photo that cannot be had does not hold a chat again each time something new arrives', async () => {
  const h = retryEnv((n, key) => (key === h.list[0].id._serialized ? { unavailable: 'not retrievable (stage INIT)' } : good), { count: 1 });
  try {
    await linked(h.env);
    await h.pass(4 * 24 * HOUR);
    const before = h.reads(); assert.equal(before, 4);
    for (let i = 0; i < 3; i++) {
      const next = photo(h.chat, { timestamp: Math.floor(h.clock.now / 1000) }); h.list.push(next);
      h.env.overrides['./messages'].chatsNeedingSync = () => (h.ticks.at < next.timestamp * 1000 ? [{ id: h.chat.id._serialized, synced_ts: h.ticks.at, last_ts: next.timestamp * 1000 }] : []);
      await h.pass(HOUR);
      assert.equal(h.reads(), before + i + 1, 'one read for one new message');
    }
    assert.equal(h.records.size, 3);
  } finally { h.env.cleanup(); }
});

test('while capture itself is broken a chat is not given up', async () => {
  let broken = true;
  const h = retryEnv(() => (broken ? { unavailable: 'download failed — InvalidMediaFileType: x' } : good));
  try {
    const c = await linked(h.env);
    for (let i = 0; i < 3; i++) await send(c, photo(h.chat));           // live photos fail as well
    assert.equal(h.env.wa.getHealth().health.ok, false);
    await h.pass(5 * 24 * HOUR);
    assert.equal(h.ticks.at, undefined); assert.ok(h.reads() <= 4 + 2 * 5, 'about twice a day');
    broken = false;
    await h.pass(13 * HOUR);
    assert.equal(h.records.size, 2); assert.ok(h.ticks.at);
  } finally { h.env.cleanup(); }
});

test('a chat that is held for another try and was not read back far enough is still reported as a gap', async () => {
  const chat = { ...alice }, now = new Date(2026, 5, 10, 12).getTime() / 1000;
  const msgs = Array.from({ length: 2000 }, (_, i) => photo(chat, { timestamp: now - 4000 + i, type: 'chat', hasMedia: false, body: 'm' + i }));
  msgs[1999] = photo(chat, { timestamp: now - 1 });
  const h = retryEnv((n) => (n < 2 ? { unavailable: 'download failed — x' } : good), { msgs });
  h.env.overrides['./messages'].chatsNeedingSync = () => (h.ticks.at ? [] : [{ id: chat.id._serialized, synced_ts: (now - 5000) * 1000, last_ts: (now - 1) * 1000 }]);
  try {
    await linked(h.env);
    await h.env.wa.catchUp();
    assert.equal(h.env.wa.getSyncState().gaps, 1);
    await h.pass(HOUR);
    assert.equal(h.records.size, 1); assert.equal(h.env.wa.getSyncState().gaps, 1, 'the older messages are still missing');
  } finally { h.env.cleanup(); }
});

test('a PC clock that was ahead when a download failed does not hold up the next tries once it is right again', async () => {
  const h = retryEnv(failsUntil(2));
  try {
    await linked(h.env);
    const right = h.clock.now;
    h.clock.now = right + 10 * 24 * HOUR;
    await h.env.wa.catchUp();
    assert.equal(h.records.size, 0);
    h.clock.now = right;
    await h.env.wa.catchUp();
    assert.equal(h.records.size, 2); assert.ok(h.ticks.at);
  } finally { h.env.cleanup(); }
  // A wait that is only long, twelve hours, is still kept.
  const dead = retryEnv(() => ({ unavailable: 'not retrievable (stage INIT)' }));
  try {
    await linked(dead.env); await dead.pass(3 * HOUR);
    const reads = dead.reads(); await dead.pass(11 * HOUR);
    assert.equal(dead.reads(), reads);
  } finally { dead.env.cleanup(); }
});

// ---------- a start that fails before there is anything to watch ----------
test('a WhatsApp library that cannot be loaded for a moment is loaded again by itself, with a growing wait', async () => {
  const env = load(), real = env.overrides['whatsapp-web.js']; let locked = true;
  Object.defineProperty(env.overrides, 'whatsapp-web.js', { get() { if (locked) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); return real; } });
  const waits = () => [...env.timers.active].map((t) => t.delay);
  try {
    env.wa.startClient({ retry: true });
    assert.equal(env.wa.getState().status, 'error'); assert.match(env.wa.getState().lastError, /EBUSY/);
    assert.deepEqual(waits(), [5000]);
    await env.timers.run(5000); assert.deepEqual(waits(), [10000]);
    env.wa.reconnectNow();                                               // pressed meanwhile: still one start waiting
    assert.deepEqual(waits(), [15000]);
    for (let wait = 15000; wait < 5 * MINUTE; wait += 5000) await env.timers.run(wait);
    await env.timers.run(5 * MINUTE); assert.deepEqual(waits(), [5 * MINUTE], 'never more than five minutes');
    locked = false;
    await env.timers.run(5 * MINUTE);
    assert.equal(env.clients.length, 1); assert.equal(env.wa.getState().status, 'starting');
  } finally { env.cleanup(); }

  // Nothing starts any more once the app is closing.
  const closing = load();
  Object.defineProperty(closing.overrides, 'whatsapp-web.js', { get() { throw new Error('EBUSY'); } });
  try {
    closing.wa.startClient({ retry: true });
    await closing.wa.shutdown();
    assert.equal(closing.timers.active.size, 0);
  } finally { closing.cleanup(); }
});

// A group in which `total` messages arrived while the PC was off, one of them a photo; everything before was read.
function groupEnv(answer, { total = 200, photoAt = 10, before = null, ...options } = {}) {
  const now = new Date(2026, 5, 10, 12).getTime() / 1000;
  before = before === null ? (now - 3001) * 1000 : before;                  // 0: a chat never ticked off
  const text = (ts) => photo(alice, { timestamp: ts, type: 'chat', hasMedia: false, body: 'm' + ts });
  const msgs = Array.from({ length: total }, (_, i) => (i === photoAt ? photo(alice, { timestamp: now - 3000 + i }) : text(now - 3000 + i)));
  let h;
  const chatRow = () => ({ id: alice.id._serialized, synced_ts: h.ticks.at || before, last_ts: h.list.at(-1).timestamp * 1000 });
  h = retryEnv(answer, { msgs, ...options, messages: { getChat: chatRow, chatsNeedingSync: () => (chatRow().last_ts > chatRow().synced_ts ? [chatRow()] : []) } });
  const key = msgs[photoAt].id._serialized;
  // Messages that live capture saved as they came in.
  const arrive = (n) => { for (let i = 0; i < n; i++) { const m = text(h.list.at(-1).timestamp + 1); h.list.push(m); h.rows.set(m.id._serialized, { id: m.id._serialized, body: m.body }); } };
  // Messages that came in while the PC was off.
  const missed = (n) => { for (let i = 0; i < n; i++) h.list.push(text(h.list.at(-1).timestamp + 1)); };
  return { ...h, key, before, arrive, missed, saved: () => h.records.has(key), gaps: () => h.env.wa.getSyncState().gaps, warned: () => h.env.calls.log.filter((l) => /could not be downloaded after several tries/.test(l)).length };
}
const failsUntil = (n) => (k) => (k <= n ? { unavailable: 'download failed — TypeError: Failed to fetch' } : good);

test('a photo that failed further back than the newest messages is still asked for again', async () => {
  for (const [label, options, later] of [['190 messages back', { total: 200 }, 0], ['pushed back by messages that came in since', { total: 60 }, 400]]) {
    const h = groupEnv(failsUntil(2), options);
    try {
      await linked(h.env);
      await h.env.wa.catchUp();
      assert.equal(h.saved(), false); assert.equal(h.ticks.at, undefined);
      h.arrive(later);
      await h.pass(4 * HOUR);
      assert.equal(h.saved(), true, label); assert.equal(h.asked(), 3); assert.ok(h.rows.get(h.key).mediaServe);
      assert.ok(h.ticks.at); assert.equal(h.gaps(), 0); assert.equal(h.meta.get('catchup_retries'), '{}');
    } finally { h.env.cleanup(); }
  }
});

test('a photo that is given up is reported as a gap, until it arrives after all or an import has asked for it', async () => {
  let comes = false;
  const h = groupEnv(() => (comes ? good : { unavailable: 'not retrievable (stage INIT)' }));
  try {
    await linked(h.env);
    await h.pass(5 * 24 * HOUR);
    assert.equal(h.asked(), 4, 'the first time and three more'); assert.ok(h.ticks.at, 'the chat itself is up to date');
    assert.equal(h.gaps(), 1); assert.equal(h.warned(), 1);
    assert.ok(!h.env.calls.log.some((l) => /Alice|111@/.test(l)), 'no name in the log');

    // Something new costs one read of the newest messages; the photo is still missing.
    const reads = h.reads(); h.arrive(1);
    await h.pass(HOUR);
    assert.equal(h.reads(), reads + 1); assert.equal(h.gaps(), 1);

    // The app was started again: it still knows.
    const again = groupEnv(() => ({ unavailable: 'not retrievable (stage INIT)' }), { meta: h.meta });
    try {
      again.ticks.at = h.ticks.at; again.clock.now = h.clock.now;
      await linked(again.env); await again.env.wa.catchUp();
      assert.equal(again.gaps(), 1);
      await again.env.wa.runBackfill(20);
      assert.equal(again.gaps(), 1, 'an import that did not read back that far changes nothing');
      await again.env.wa.runBackfill(500);
      assert.equal(again.gaps(), 0, 'one that did has asked for it once more, and says itself what it skipped');
      assert.equal(again.meta.get('catchup_retries'), '{}');
    } finally { again.env.cleanup(); }

    comes = true;
    await h.env.wa.syncChat(h.chat.id._serialized, 1000);
    assert.equal(h.saved(), true); assert.equal(h.gaps(), 0);
  } finally { h.env.cleanup(); }
});

test('a photo further back than one catch-up reads is given up after the same number of tries, and reported', async () => {
  const h = groupEnv(failsUntil(1), { total: 60 });
  try {
    await linked(h.env);
    await h.env.wa.catchUp();
    for (let i = 0; i < 25; i++) { h.arrive(60); await h.env.wa.catchUp(); }
    assert.equal(h.reads(), 1 + 25, 'the new messages alone');
    await h.pass(5 * 24 * HOUR);
    assert.equal(h.reads(), 1 + 25 + 3 * 3, 'then three tries: 80, 320 and 1280 messages each');
    assert.equal(h.gaps(), 1); assert.equal(h.warned(), 1); assert.ok(h.ticks.at); assert.equal(h.meta.get('catchup_retries'), '{}');
    await h.env.wa.runBackfill(2000);
    assert.equal(h.saved(), true); assert.equal(h.gaps(), 0);
  } finally { h.env.cleanup(); }
});

test('opening the chat, or a small import, does not make the app forget a photo it still has to ask for', async () => {
  for (const small of [(h) => h.env.wa.syncChat(h.chat.id._serialized, 20), (h) => h.env.wa.runBackfill(20)]) {
    const h = groupEnv(failsUntil(1));
    try {
      await linked(h.env);
      await h.env.wa.catchUp();
      await small(h);
      assert.equal(h.ticks.at, undefined, 'the chat stays on the list'); assert.match(h.meta.get('catchup_retries'), /oldest/);
      await h.pass(HOUR);
      assert.equal(h.saved(), true); assert.ok(h.ticks.at);
    } finally { h.env.cleanup(); }
  }
  // They were the first to meet it: the next catch-up goes back that far as well.
  for (const first of [(h) => h.env.wa.syncChat(h.chat.id._serialized, 1000), (h) => h.env.wa.runBackfill(1000)]) {
    const h = groupEnv(failsUntil(1));
    try {
      await linked(h.env);
      await first(h);
      assert.equal(h.saved(), false);
      await h.env.wa.catchUp();
      assert.equal(h.saved(), true); assert.ok(h.ticks.at); assert.equal(h.gaps(), 0);
    } finally { h.env.cleanup(); }
  }
});

test('a photo that could not be written is fetched again once the folder works, however far back it is by then', async () => {
  const h = groupEnv(() => good);
  const add = h.env.overrides['./store'].addRecord; let full = true;
  h.env.overrides['./store'].addRecord = (rec) => { if (full) throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); return add(rec); };
  try {
    await linked(h.env);
    await h.pass(2 * 24 * HOUR);
    assert.equal(h.saved(), false); assert.equal(h.ticks.at, undefined); assert.equal(h.gaps(), 0, 'a full disk uses up no tries');
    full = false;
    await h.env.wa.catchUp();
    assert.equal(h.saved(), true); assert.ok(h.ticks.at);
  } finally { h.env.cleanup(); }
});

test('a read that comes back empty is not taken for one in which the photo was there', async () => {
  const h = groupEnv(failsUntil(1)), read = h.chat.fetchMessages;
  try {
    await linked(h.env);
    await h.env.wa.catchUp();
    h.chat.fetchMessages = async () => [];                               // the page is still loading its messages
    h.clock.now += 20 * MINUTE; await h.env.wa.catchUp();
    h.chat.fetchMessages = read;
    await h.pass(3 * HOUR);
    assert.equal(h.saved(), true); assert.ok(h.ticks.at); assert.equal(h.gaps(), 0);
  } finally { h.env.cleanup(); }
});

test('while the folder cannot be written, a chat full of photos is not downloaded over and over', async () => {
  const chat = { ...alice }, now = new Date(2026, 5, 10, 12).getTime() / 1000;
  const h = retryEnv(() => good, { msgs: Array.from({ length: 70 }, (_, i) => photo(chat, { timestamp: now - 3000 + i })) });
  const add = h.env.overrides['./store'].addRecord; let full = true;
  h.env.overrides['./store'].addRecord = (rec) => { if (full) throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); return add(rec); };
  try {
    await linked(h.env);
    await h.env.wa.catchUp();
    assert.equal(h.asked(), 3, 'three in a row are enough to know'); assert.equal(h.rows.size, 70, 'the text is kept all the same');
    assert.equal(h.env.wa.getHealth().health.storageError, 'The disk is full.'); assert.equal(h.ticks.at, undefined);
    full = false;
    await h.env.wa.catchUp();
    assert.equal(h.records.size, 70); assert.ok(h.ticks.at);
    // One file that cannot be written does not hold up the others.
    const one = retryEnv(() => good, { count: 9 }), addOne = one.env.overrides['./store'].addRecord, bad = one.list[0].id._serialized;
    one.env.overrides['./store'].addRecord = (rec) => { if (rec.id === bad) throw Object.assign(new Error('name'), { code: 'EINVAL' }); return addOne(rec); };
    try { await linked(one.env); await one.env.wa.catchUp(); assert.equal(one.records.size, 8); } finally { one.env.cleanup(); }
  } finally { h.env.cleanup(); }
});

// ---------- a chat is ticked off only when a read connects to the last tick-off ----------
const ID = alice.id._serialized;
const partial = { 'a chat updated on request': (h) => h.env.wa.syncChat(ID, 200), 'a small import': (h) => h.env.wa.runBackfill(200) };

for (const [what, read] of Object.entries(partial)) {
  test(`${what} that did not read back to the last tick-off leaves the rest to the next catch-up`, async () => {
    for (const later of [0, 100]) {
      const h = groupEnv(() => good, { total: 500 });
      try {
        await linked(h.env);
        await read(h);
        assert.equal(h.rows.size, 200); assert.equal(h.ticks.at || h.before, h.before, 'not ticked off'); assert.equal(h.gaps(), 0);
        h.arrive(later);
        await h.env.wa.catchUp();
        assert.equal(h.rows.size, 500 + later); assert.equal(h.saved(), true);
        assert.equal(h.ticks.at, h.list.at(-1).timestamp * 1000); assert.equal(h.gaps(), 0);
        const reads = h.reads(); await h.env.wa.catchUp(); assert.equal(h.reads(), reads, 'and it is not read again');
      } finally { h.env.cleanup(); }
    }
  });

  test(`${what} that did read back that far ticks the chat off, with no extra read`, async () => {
    const h = groupEnv(() => good, { total: 150 });
    try {
      await linked(h.env);
      await read(h);
      assert.equal(h.rows.size, 150); assert.equal(h.ticks.at, h.list.at(-1).timestamp * 1000);
      await h.env.wa.catchUp();
      assert.equal(h.reads(), 1);
    } finally { h.env.cleanup(); }
  });

  test(`${what} does not hide that more is missing than one catch-up reads`, async () => {
    const h = groupEnv(() => good, { total: 2000 });
    try {
      await linked(h.env);
      await read(h);
      await h.env.wa.catchUp();
      assert.equal(h.rows.size, 1280); assert.equal(h.gaps(), 1);
      await read(h);
      assert.equal(h.gaps(), 1, 'nor does a second one');
      await h.env.wa.runBackfill(3000);
      assert.equal(h.rows.size, 2000); assert.equal(h.gaps(), 0);
    } finally { h.env.cleanup(); }
  });

  test(`${what} while a photo is still to come: both the photo and the older messages arrive`, async () => {
    // The photo failed in a catch-up; 500 messages came in while the PC was off again.
    const h = groupEnv(failsUntil(1), { total: 60 });
    try {
      await linked(h.env);
      await h.env.wa.catchUp();
      assert.match(h.meta.get('catchup_retries'), /oldest/);
      h.missed(500);
      await read(h);
      assert.match(h.meta.get('catchup_retries'), /oldest/);
      await h.pass(HOUR);
      assert.equal(h.rows.size, 560); assert.equal(h.saved(), true); assert.equal(h.gaps(), 0); assert.ok(h.ticks.at >= h.list.at(-1).timestamp * 1000);
    } finally { h.env.cleanup(); }
  });
}

test('an import that closes a gap and misses one photo does not bring the gap back', async () => {
  const h = groupEnv(failsUntil(1), { total: 2000, photoAt: 100 });
  try {
    await linked(h.env);
    await h.env.wa.catchUp();
    assert.equal(h.gaps(), 1);
    await h.env.wa.runBackfill(3000);
    assert.equal(h.rows.size, 2000); assert.equal(h.saved(), false); assert.equal(h.gaps(), 0);
    h.missed(5);
    // The photo is further back than a catch-up reads: that is what is reported once the tries are used up, not the text.
    await h.pass(20 * MINUTE);
    assert.equal(h.gaps(), 0); assert.equal(h.rows.size, 2005);
    await h.env.wa.runBackfill(3000);
    assert.equal(h.saved(), true); assert.equal(h.gaps(), 0); assert.ok(h.ticks.at);
  } finally { h.env.cleanup(); }
});

test('messages received live after the PC was off do not hide the ones it missed', async () => {
  for (const [missed, live, held, gaps] of [[500, 100, 600, 0], [100, 300, 400, 0], [2000, 100, 1280, 1]]) {
    const h = groupEnv(() => good, { total: missed });
    try {
      await linked(h.env);
      h.arrive(live);                                                      // before the first catch-up gets to this chat
      await h.env.wa.catchUp();
      assert.equal(h.rows.size, held); assert.equal(h.gaps(), gaps);
    } finally { h.env.cleanup(); }
  }
});

test('a chat that waits for a photo is not read back to the last tick-off for each new message', async () => {
  const h = groupEnv(() => ({ unavailable: 'not retrievable (stage INIT)' }), { total: 1000 });
  try {
    await linked(h.env);
    await h.env.wa.catchUp();
    assert.equal(h.rows.size, 1000);
    h.clock.now += 20 * MINUTE; await h.env.wa.catchUp();                  // the second try; the next is two hours away
    const reads = h.reads();
    for (let i = 0; i < 4; i++) { h.missed(1); h.clock.now += 20 * MINUTE; await h.env.wa.catchUp(); }
    assert.equal(h.reads() - reads, 4); assert.equal(h.rows.size, 1004);
  } finally { h.env.cleanup(); }
});

test('a chat never ticked off is read back to the day the link was set up, and no further', async () => {
  const day = 24 * HOUR, start = new Date(2026, 5, 10, 12).getTime();
  // Old chats at the first link: the newest messages only, as before. Older ones are for an import.
  const old = groupEnv(() => good, { total: 500, before: 0 });
  try {
    await linked(old.env); await old.env.wa.catchUp();
    assert.equal(old.reads(), 1); assert.equal(old.rows.size, 80); assert.ok(old.ticks.at); assert.equal(old.gaps(), 0);
    // The same for one that is opened first.
    const first = groupEnv(() => good, { total: 500, before: 0 });
    try { await linked(first.env); await partial['a chat updated on request'](first); assert.ok(first.ticks.at); assert.equal(first.rows.size, 200); } finally { first.env.cleanup(); }
  } finally { old.env.cleanup(); }
  // A new group, made after that while the PC was off.
  for (const read of [async () => {}, ...Object.values(partial)]) {
    const h = groupEnv(() => good, { total: 500, before: 0, meta: new Map([['catchup_since', String(start - day)]]) });
    try {
      await linked(h.env); await read(h); h.arrive(90); await h.env.wa.catchUp();
      assert.equal(h.rows.size, 590); assert.ok(h.ticks.at); assert.equal(h.gaps(), 0);
    } finally { h.env.cleanup(); }
  }
});

test('a catch-up cut off half-way through a chat is finished by the next one', async () => {
  const h = groupEnv(() => good, { total: 500, photoAt: 300 });
  try {
    const c = await linked(h.env), real = c.pupPage.evaluate;
    c.pupPage.evaluate = async (fn, key) => { if (typeof key !== 'string') return real(fn, key); c.pupPage.evaluate = real; c.emit('disconnected', 'NAVIGATION'); throw new Error('Target closed'); };
    await h.env.wa.catchUp();
    assert.ok(h.rows.size > 0 && h.rows.size < 500); assert.equal(h.ticks.at, undefined);
    c.emit('ready'); await settle();
    await h.env.wa.catchUp();
    assert.equal(h.rows.size, 500); assert.equal(h.saved(), true); assert.ok(h.ticks.at); assert.equal(h.gaps(), 0);
  } finally { h.env.cleanup(); }
});

// ---------- an import whose link goes away ----------
test('an import stops when the link is lost: nothing is ticked off, and it does not count as done', async () => {
  let env, n = 0;
  const chats = [1, 2, 3].map((k) => { const chat = { id: { _serialized: `40${k}@c.us`, user: '40' + k }, name: 'Chat ' + k, isGroup: false }; chat.fetchMessages = async () => { chat.read = true; return [photo(chat), photo(chat), photo(chat)]; }; return chat; });
  env = load({ browser: fakeBrowser(), clientExtra: { getChats: async () => chats },
    page: { evaluate: async (fn, key) => { if (typeof key !== 'string') return []; if (++n === 5) env.clients[0].pupBrowser.emit('disconnected'); if (n >= 5) throw new Error('Protocol error (Runtime.callFunctionOn): Target closed'); return good; } } });
  try {
    await linked(env);
    const b = await env.wa.runBackfill(10);
    assert.equal(b.running, false); assert.equal(b.saved, 4); assert.equal(b.doneChats, 1); assert.equal(b.cancelled, false);
    assert.match(b.error, /connection to WhatsApp was lost/);
    assert.deepEqual(env.calls.noteSynced.map((x) => x[0]), ['401@c.us']);
    assert.equal(n, 5, 'the rest is not even tried'); assert.equal(chats[2].read, undefined);
    assert.equal(env.calls.addMany.length, 5, 'the text that was read is kept');
    assert.deepEqual(env.calls.settings, [], 'an automatic import is due again');
  } finally { env.cleanup(); }

  // The same when the chat list or a chat cannot be read because the link went.
  const gone = load({ browser: fakeBrowser(), clientExtra: { getChats: async () => { gone.clients[0].pupBrowser.emit('disconnected'); return chats; } } });
  try {
    await linked(gone);
    const b = await gone.wa.runBackfill(10);
    assert.match(b.error, /connection to WhatsApp was lost/); assert.equal(b.doneChats, 0);
  } finally { gone.cleanup(); }
  const unread = load({ browser: fakeBrowser(), clientExtra: { getChats: async () => { unread.clients[0].pupBrowser.emit('disconnected'); throw new Error('Target closed'); } } });
  try {
    await linked(unread);
    unread.clients[0].pupPage.evaluate = async () => { throw new Error('Target closed'); };
    assert.match((await unread.wa.runBackfill(10)).error, /Couldn't read your chat list/);
    assert.deepEqual(unread.calls.settings, []);
  } finally { unread.cleanup(); }
});

test('an import leaves a chat with a photo that failed for the moment to the next catch-up', async () => {
  const h = retryEnv((n) => (n === 1 ? { unavailable: 'download failed — TypeError: Failed to fetch' } : good));
  try {
    await linked(h.env);
    const b = await h.env.wa.runBackfill(10);
    assert.equal(b.error, null); assert.equal(b.doneChats, 1); assert.equal(h.ticks.at, undefined);
    assert.equal(h.env.calls.settings.length, 1);
    await h.env.wa.catchUp();
    assert.equal(h.records.size, 2); assert.ok(h.ticks.at);
  } finally { h.env.cleanup(); }
});

// ---------- a page that still answers but no longer hands messages over ----------
function hooksEnv(answers) {
  let last = [];
  const env = load({ browser: fakeBrowser(), clientExtra: { getState: async () => 'CONNECTED' },
    page: { evaluate: async (fn) => { if (!/typeof window\.WWebJS/.test(String(fn))) return []; last = answers.length ? answers.shift() : last; if (last instanceof Error) throw last; return last; } } });
  return { env, async beats(n) { for (let i = 0; i < n; i++) { if (!env.timers.find(60000)) return; await env.timers.run(60000); } } };
}

test('a page that lost the library after a reload is noticed on the third check and the link is started again', async () => {
  const h = hooksEnv([true, false, false, true, false, false, false]);
  try {
    const c = await linked(h.env);
    await h.beats(6);
    assert.equal(h.env.wa.getState().status, 'ready', 'two in a row are not enough');
    await h.beats(1);
    assert.equal(h.env.wa.getState().status, 'disconnected');
    assert.match(h.env.wa.getState().lastError, /reloaded/);
    await h.env.timers.run(5000);
    assert.deepEqual(c.lifecycle, ['start', 'close', 'start']);
  } finally { h.env.cleanup(); }
});

test('only a plain "it is not there", after it was there, counts against the page', async () => {
  // Never seen: an answer this version does not understand must not restart a working link.
  const never = hooksEnv([false]);
  try { await linked(never.env); await never.beats(30); assert.equal(never.env.wa.getState().status, 'ready'); } finally { never.env.cleanup(); }
  const odd = hooksEnv([true, undefined]);
  try { await linked(odd.env); await odd.beats(30); assert.equal(odd.env.wa.getState().status, 'ready'); } finally { odd.env.cleanup(); }
  // An error belongs to the other count, and ends a row in this one.
  const mixed = hooksEnv([true, false, false, new Error('Execution context was destroyed'), false, false, undefined, false, false, true]);
  try { await linked(mixed.env); await mixed.beats(12); assert.equal(mixed.env.wa.getState().status, 'ready'); } finally { mixed.env.cleanup(); }
  const dead = hooksEnv([true, new Error('Target closed')]);
  try { await linked(dead.env); await dead.beats(4); assert.equal(dead.env.wa.getState().lastError, 'the WhatsApp page stopped answering'); } finally { dead.env.cleanup(); }
});

test('a missing library counts only on WhatsApp Web itself, and only once that has loaded', async () => {
  const whatsapp = 'https://web.whatsapp.com', world = (origin, readyState, window = {}) => ({ window, location: { origin }, document: { readyState } });
  for (const [what, now, status] of [
    ["Chrome's own page for a PC that is offline", world('null', 'complete'), 'ready'],
    ['WhatsApp Web, still loading', world(whatsapp, 'interactive'), 'ready'],
    ['WhatsApp Web, loaded', world(whatsapp, 'complete'), 'disconnected'],
  ]) {
    let page = world(whatsapp, 'complete', { WWebJS: {} });
    // The function as it is sent to the page, run in a page like that one.
    const env = load({ browser: fakeBrowser(), clientExtra: { getState: async () => 'CONNECTED' },
      page: { evaluate: async (fn) => (/typeof window\.WWebJS/.test(String(fn)) ? vm.runInNewContext(`(${fn})()`, page) : []) } });
    try {
      await linked(env);
      await env.timers.run(60000);
      page = now;
      for (let i = 0; i < 10 && env.timers.find(60000); i++) await env.timers.run(60000);
      assert.equal(env.wa.getState().status, status, what);
    } finally { env.cleanup(); }
  }
});

// ---------- Chrome ending while a code is on the screen ----------
test('a QR code is taken away when the browser behind it closes, and a new one is asked for', async () => {
  for (const stage of ['qr', 'authenticated']) {
    const env = load({ browser: fakeBrowser() });
    try {
      env.wa.startClient({ retry: true });
      const c = env.clients[0];
      c.emit('qr', 'code'); await tick(); await tick();
      assert.equal(env.wa.getState().qr, 'data:qr');
      if (stage === 'authenticated') c.emit('authenticated');
      c.emit('qr', 'the next code');                            // still being drawn when Chrome ends
      if (stage === 'authenticated') c.emit('authenticated');
      c.pupBrowser.connected = false; c.pupBrowser.emit('disconnected'); c.pupPage.emit('close');
      await tick(); await tick();
      assert.equal(env.wa.getState().status, 'disconnected'); assert.equal(env.wa.getState().qr, null);
      await env.timers.run(5000);
      assert.deepEqual(c.lifecycle, ['start', 'close', 'start'], 'one restart');
      c.emit('qr', 'new code'); await tick(); await tick();
      assert.equal(env.wa.getState().status, 'qr'); assert.equal(env.wa.getState().qr, 'data:qr');
    } finally { env.cleanup(); }
  }
});

// ---------- the log ends up in the problem report: no names, no numbers ----------
const family = { id: { _serialized: '32470123456@c.us', user: '32470123456' }, name: "משפחת ווייס's", isGroup: false };
const SECRETS = /משפחת|ווייס|32470123456|שלום|Dovid/;

test('a saved photo is logged with its kind, direction, size and a count, and without whose it is', async () => {
  const env = load({ clientExtra: { info: { pushname: 'Dovid W', wid: { user: '32470999999' } } }, page: { evaluate: async (fn, key) => (typeof key === 'string' ? good : []) } });
  try {
    const c = await linked(env);
    await send(c, photo(family, { body: 'שלום' }));
    await send(c, photo(family, { fromMe: true, type: 'video' }));
    assert.equal(env.calls.addRecord.length, 2); assert.match(env.calls.addRecord[0].chat, /ווייס/);
    const lines = env.calls.log.filter((l) => l.startsWith('[capture]'));
    assert.match(lines[0], /IMAGE ←recv  \(\d+ KB\)  1 since the app was started$/);
    assert.match(lines[1], /VIDEO →sent  \(\d+ KB\)  2 since the app was started$/);
    assert.doesNotMatch(env.calls.log.join('\n'), SECRETS);
  } finally { env.cleanup(); }
});

test('no failure writes a name into the log either: not a file that cannot be saved, a chat that cannot be read, or one too far behind', async () => {
  const wrong = (file) => Object.assign(new Error(`ENOSPC: no space left on device, open '${file}'`), { code: 'ENOSPC', syscall: 'open', path: file });
  const full = { promises: { ...fs.promises, writeFile: async (file) => { throw wrong(file); } } };
  const disk = new Proxy(fs, { get: (t, k) => (k in full ? full[k] : t[k]) });
  const env = load({ deps: { fs: disk }, page: { evaluate: async (fn, key) => (typeof key === 'string' ? good : []) },
    clientExtra: { getChats: async () => [family], getChatById: async () => family },
    messages: { chatsNeedingSync: () => [{ id: family.id._serialized, synced_ts: 1, last_ts: Date.now() }] } });
  try {
    const c = await linked(env);
    family.fetchMessages = async () => [photo(family)];
    await send(c, photo(family));
    await env.wa.catchUp(); await env.wa.runBackfill(10);
    assert.match(env.calls.log.join('\n'), /could not save the file: ENOSPC: no space left on device/);
    // The dashboard, which only the owner sees, still names the file.
    assert.match(env.wa.getHealth().health.lastStorageError, /ווייס/);

    family.fetchMessages = async () => bigChat(5000).slice(-1280).map((m) => ({ ...m, timestamp: 1750000000 + m.timestamp }));
    await env.wa.catchUp();
    assert.match(env.calls.log.join('\n'), /more new messages than one catch-up reads/);

    // A chat that never answers.
    family.fetchMessages = () => new Promise(() => {});
    for (const [way, ms] of [['catchUp', 45000], ['runBackfill', 30000]]) {
      const run = env.wa[way](10);
      await settle(10); await env.timers.run(ms); await run;
    }
    assert.match(env.calls.log.join('\n'), /\[history\] a chat was skipped \(timeout/);
    assert.match(env.wa.getSyncState().lastError, /timeout/);
    assert.doesNotMatch(env.calls.log.join('\n'), SECRETS);
  } finally { env.cleanup(); delete family.fetchMessages; }
});

// ---------- a status that failed: was WhatsApp ever asked? ----------
test('a status that fails is marked "not sent" only when WhatsApp was certainly never asked to send it', async () => {
  let answer;
  const env = load({ clientExtra: { sendMessage: async () => { if (answer instanceof Error || typeof answer === 'string') throw answer; return answer; } } });
  env.overrides['whatsapp-web.js'].MessageMedia = { fromFilePath(f) { return { data: fs.readFileSync(f, 'base64') }; } };
  const fails = async (content = { type: 'text', text: 'Hello' }) => { try { await env.wa.sendStatus(content); } catch (e) { return { notSent: !!(e && e.notSent), message: String((e && e.message) || e) }; } return assert.fail('it was sent'); };
  try {
    assert.deepEqual(await fails(), { notSent: true, message: 'Not running' });
    await linked(env);
    answer = { id: { _serialized: 'true_status@broadcast_A' }, timestamp: 1700000000 };
    assert.equal((await env.wa.sendStatus({ type: 'text', text: 'Hello' })).id, 'true_status@broadcast_A');
    assert.equal((await fails({ type: 'text', text: '  ' })).notSent, true);
    const missing = await fails({ type: 'image', filePath: path.join(env.tmp, 'gone.jpg') });
    assert.equal(missing.notSent, true); assert.match(missing.message, /ENOENT/);

    // Puppeteer's own words for a page that was gone before the call was made …
    for (const m of ['Protocol error (Runtime.callFunctionOn): Session closed. Most likely the page has been closed.', 'Connection closed.', "Attempted to use detached Frame 'A1'.",
      'Execution context was destroyed', 'Execution context is not available in detached frame or worker "https://web.whatsapp.com/" (are you trying to evaluate?)']) {
      answer = new Error(m); assert.deepEqual(await fails(), { notSent: true, message: m });
    }
    // … and for one that went away while the call was running, next to errors from inside WhatsApp's page.
    for (const m of ['Protocol error (Runtime.callFunctionOn): Target closed', 'Protocol error (Runtime.callFunctionOn): Target crashed', 'Protocol error (Runtime.callFunctionOn): Promise was collected',
      'Protocol error (Runtime.callFunctionOn): Internal error', 'Execution context was destroyed, most likely because of a navigation.', 'findLinks is not a function', 'Connection closed while uploading', 'r']) {
      answer = new Error(m); assert.deepEqual(await fails(), { notSent: false, message: m });
    }
    answer = 'a bare text'; assert.equal((await fails()).notSent, false);
    // null: the library refused the type and asked nothing. undefined: the page was asked and gave no message back.
    answer = null; assert.equal((await fails()).notSent, true);
    answer = undefined; assert.equal((await fails()).notSent, false);
  } finally { env.cleanup(); }
});

// ---------- part of a chat cannot be read ----------
// Reads of more than 200 messages fail while `broken.on`; the number of them is counted.
function deepReadFails(h, why) {
  const read = h.chat.fetchMessages, broken = { on: true, deep: 0 };
  h.chat.fetchMessages = async (o) => { if (o.limit > 200) { broken.deep++; if (broken.on) throw new Error(why); } return read(o); };
  return broken;
}
test('when the older part of a chat cannot be read, the newer part is kept, and after three runs it counts as a gap', async () => {
  for (const why of ['r', 'timeout: reading a chat']) {
    const h = groupEnv(() => good, { photoAt: 195 });
    try {
      const broken = deepReadFails(h, why);
      await linked(h.env);
      await h.env.wa.catchUp();
      assert.equal(h.rows.size, 80, 'what was read is kept: ' + why); assert.equal(h.saved(), true);
      assert.equal(h.ticks.at, undefined); assert.equal(h.gaps(), 0); assert.ok(h.env.wa.getSyncState().lastError);
      await h.pass(5 * 24 * HOUR);
      assert.equal(broken.deep, 3); assert.equal(h.gaps(), 1, 'it is not kept quiet'); assert.equal(h.reads(), 3, 'and it is not read again for nothing');
      h.arrive(1); await h.pass(HOUR);
      assert.equal(broken.deep, 3, 'a new message costs one short read'); assert.equal(h.reads(), 4);
    } finally { h.env.cleanup(); }
  }
});

test('a deeper read that fails twice and then works leaves nothing out and no gap', async () => {
  const h = groupEnv(() => good);
  try {
    const broken = deepReadFails(h, 'r');
    await linked(h.env);
    await h.env.wa.catchUp(); await h.env.wa.catchUp();
    broken.on = false;
    await h.env.wa.catchUp();
    assert.equal(h.rows.size, 200); assert.equal(h.saved(), true); assert.ok(h.ticks.at); assert.equal(h.gaps(), 0);
  } finally { h.env.cleanup(); }
});

test('a photo in the part of a chat that cannot be read is given up after its tries, and new messages keep coming', async () => {
  // The last read text is within reach of a short read, or is not.
  for (const [later, tickedOff] of [[74, true], [200, false]]) {
    const h = groupEnv(failsUntil(1), { total: 60 });
    try {
      await linked(h.env);
      await h.env.wa.catchUp();
      h.arrive(later); const broken = deepReadFails(h, 'r');
      h.missed(5); await h.env.wa.catchUp();
      assert.equal(h.rows.size, 65 + later, 'the new messages are there at once');
      await h.pass(5 * 24 * HOUR);
      assert.ok(broken.deep <= 6, `${broken.deep} deep reads`); assert.equal(h.gaps(), 1); assert.equal(h.warned(), 1); assert.equal(!!h.ticks.at, tickedOff);
      assert.equal(h.meta.get('catchup_retries'), '{}');
    } finally { h.env.cleanup(); }
  }
});

// ---------- files that cannot be saved ----------
// Several chats side by side. `lists` holds the messages of each, `refuse(id)` says whether writing that file fails now.
function townEnv(lists, { answer = () => good, refuse = () => false, meta = new Map() } = {}) {
  const clock = { now: new Date(2026, 5, 10, 12).getTime() }, start = clock.now / 1000 - 3000, ticks = new Map(), rows = new Map(), records = new Map();
  const deep = [], asked = [];
  const chats = lists.map((list, i) => { const id = `${i}@g.us`, chat = { id: { _serialized: id, user: String(i) }, name: 'Group ' + i, isGroup: true };
    chat.msgs = list.map((hasMedia, n) => photo(chat, { timestamp: start + n, hasMedia, type: hasMedia ? 'image' : 'chat', body: hasMedia ? '' : 'm' + n }));
    chat.fetchMessages = async ({ limit }) => { if (limit > 80) deep.push([clock.now, id]); return chat.msgs.slice(-limit); }; return chat; });
  const row = (c) => ({ id: c.id._serialized, synced_ts: ticks.get(c.id._serialized) || (start - 1) * 1000, last_ts: c.msgs.at(-1).timestamp * 1000 });
  const env = load({ browser: fakeBrowser(), clock, clientExtra: { getChatById: async (id) => chats.find((c) => c.id._serialized === id), getChats: async () => chats },
    page: { evaluate: async (fn, key) => { if (typeof key !== 'string') return []; asked.push(key); return answer(key); } },
    store: { has: (id) => records.has(id), get: (id) => records.get(id) || null, addRecord: (r) => { if (refuse(r.id)) throw Object.assign(new Error('open'), { code: 'UNKNOWN' }); records.set(r.id, r); return true; } },
    messages: { getMeta: (k) => meta.get(k) || null, setMeta: (k, v) => meta.set(k, v), getById: (id) => rows.get(id) || null, getChat: (id) => row(chats.find((c) => c.id._serialized === id)),
      addMessage: (r) => rows.set(r.id, r), addManyDetailed: (l) => { for (const r of l) rows.set(r.id, r); return { saved: l.length }; },
      chatsNeedingSync: () => chats.map(row).filter((r) => r.last_ts > r.synced_ts), noteSynced: (id, ts) => ticks.set(id, Math.max(ticks.get(id) || 0, ts)) } });
  const live = async (i, hasMedia = true) => { const c = chats[i], m = photo(c, { timestamp: Math.max(clock.now / 1000, c.msgs.at(-1).timestamp + 1), hasMedia, type: hasMedia ? 'image' : 'chat', body: hasMedia ? '' : 'live' }); c.msgs.push(m); await send(env.clients.at(-1), m); return m.id._serialized; };
  const pass = async (ms, each = async () => {}) => { for (const end = clock.now + ms; clock.now < end; clock.now += 20 * MINUTE) { await env.wa.catchUp(); await each(); } };
  return { env, clock, chats, records, rows, ticks, meta, deep, asked, live, pass, key: (i, n) => chats[i].msgs[n].id._serialized, gaps: () => env.wa.getSyncState().gaps };
}
// `n` messages, the ones at these places with a photo.
const chatOf = (n, ...photos) => Array.from({ length: n }, (_, i) => photos.includes(i));

test('a file that can never be written has the tries of a failed download, and is then reported - it is not fetched at every run', async () => {
  for (const [what, lists, each] of [['other photos come in while the app runs', [chatOf(20, 5)], (h) => async () => { if (h.clock.now % (4 * HOUR) === 0) await h.live(0); }],
    ['another chat has one in the same run', [chatOf(1, 0), chatOf(20, 5)], () => async () => {}], ['its chat goes on without photos', [chatOf(20, 5), chatOf(1, 0)], (h) => async () => { await h.live(0, false); }]]) {
    let bad = null; const h = townEnv(lists, { refuse: (id) => id === bad }), at = lists[0].length === 20 ? 0 : 1;
    bad = h.key(at, 5);
    try {
      await linked(h.env);
      await h.pass(6 * 24 * HOUR, each(h));
      assert.equal(h.records.size > 1 ? 1 : 0, h.gaps(), what + ': given up only when some other file was written since');
      await h.live(at ? 0 : lists.length - 1); await h.pass(13 * HOUR);
      const n = h.asked.filter((k) => k === bad).length;
      assert.ok(n <= 18, `${what}: fetched ${n} times`); assert.equal(h.gaps(), 1, what); assert.equal(h.meta.get('catchup_retries'), '{}'); assert.ok(h.ticks.get(at + '@g.us'));
      assert.ok(h.deep.length <= 18, `${what}: ${h.deep.length} deep reads`);
    } finally { h.env.cleanup(); }
  }
});

test('while no file can be written one chat per run goes back for its photos, and every photo comes once writing works', async () => {
  let down = true; const h = townEnv(Array.from({ length: 8 }, () => chatOf(200, 5, 150)), { refuse: () => down });
  try {
    await linked(h.env);
    await h.env.wa.catchUp();
    assert.equal(h.rows.size, 1600, 'the text is kept'); assert.equal(h.asked.length, 3, 'three in a row are enough to know');
    h.clock.now += 20 * MINUTE; h.deep.length = 0; h.asked.length = 0;
    await h.pass(2 * 24 * HOUR, async () => { await h.live(1, false); });
    const perRun = new Map(); for (const [at, id] of h.deep) perRun.set(at, (perRun.get(at) || new Set()).add(id));
    assert.ok([...perRun.values()].every((s) => s.size === 1)); assert.equal(new Set(h.deep.map((d) => d[1])).size, 8, 'each has its turn');
    assert.equal(h.asked.length, 144, 'and one file is tried'); assert.equal(h.gaps(), 0, 'no tries are used up');
    down = false;
    await h.pass(HOUR);
    assert.equal(h.records.size, 16); assert.equal(h.gaps(), 0); assert.equal(h.ticks.size, 8); assert.equal(h.meta.get('catchup_retries'), '{}');
  } finally { h.env.cleanup(); }
});

test('three files that can never be written do not keep the photos of other chats waiting', async () => {
  const bad = new Set(), h = townEnv([chatOf(20, 1, 2, 3), chatOf(20, 5), chatOf(20, 5)], { refuse: (id) => bad.has(id) });
  for (const n of [1, 2, 3]) bad.add(h.key(0, n));
  try {
    await linked(h.env);
    await h.pass(2 * HOUR);
    assert.equal(h.records.size, 2);
  } finally { h.env.cleanup(); }
});

test('a photo that is given up does not take a newer one with it that has had only one try', async () => {
  const h = groupEnv((n, key) => (key === h.key ? { unavailable: 'not retrievable (stage INIT)' } : fresh ? (fresh = false, { unavailable: 'download failed — TypeError: Failed to fetch' }) : good), { total: 60 });
  let fresh = true;
  try {
    await linked(h.env);
    await h.pass(10 * HOUR);
    const next = JSON.parse(h.meta.get('catchup_retries'))[ID].next;
    h.clock.now = next;                                                // the last try for the first photo is due, and there is a second one
    const later = photo(alice, { timestamp: Math.floor(next / 1000) - 60 }); h.list.push(later);
    await h.env.wa.catchUp();
    assert.equal(h.warned(), 1); assert.equal(h.gaps(), 1); assert.equal(h.records.size, 0);
    await h.pass(HOUR);
    assert.ok(h.records.has(later.id._serialized)); assert.ok(h.ticks.at); assert.equal(h.gaps(), 1, 'the first one is still missing'); assert.equal(h.warned(), 1);
  } finally { h.env.cleanup(); }
});

test('a photo that is given up is on record before its chat is ticked off', async () => {
  const h = groupEnv(() => ({ unavailable: 'not retrievable (stage INIT)' }));
  const tick = h.env.overrides['./messages'].noteSynced; let known = null;
  h.env.overrides['./messages'].noteSynced = (...a) => { known = h.meta.get('catchup_lost_files'); return tick(...a); };
  try {
    await linked(h.env);
    await h.pass(2 * 24 * HOUR);
    assert.ok(h.ticks.at); assert.match(known || '', /oldest/);
  } finally { h.env.cleanup(); }
});

test('a PC clock that was ahead at the first catch-up does not hide what a new chat missed later', async () => {
  const meta = new Map([['catchup_since', String(new Date(2027, 5, 10).getTime())]]), now = new Date(2026, 5, 10, 12).getTime();
  const h = groupEnv(() => good, { before: 0, meta });
  h.env.overrides['./messages'].allChats = () => [{ id: 'other@c.us', synced_ts: now - 24 * HOUR }, { id: ID, synced_ts: 0 }];
  try {
    await linked(h.env);
    await h.env.wa.catchUp();
    assert.equal(h.rows.size, 200); assert.equal(h.saved(), true); assert.equal(Number(meta.get('catchup_since')), now - 24 * HOUR);
  } finally { h.env.cleanup(); }
});

test('a read that ends too soon, because the page is still loading the chat, does not tick it off', async () => {
  const h = groupEnv(() => good), read = h.chat.fetchMessages;
  h.env.overrides['./messages'].getThread = () => [{ id: 'older' }];     // what the archive holds from before the last tick-off
  h.list.unshift(photo(alice, { timestamp: h.list[0].timestamp - 60, type: 'chat', hasMedia: false, body: 'older' }));
  try {
    await linked(h.env);
    h.chat.fetchMessages = async () => h.list.slice(-3);
    await h.env.wa.catchUp();
    assert.equal(h.rows.size, 3); assert.equal(h.ticks.at, undefined);
    await h.env.wa.runBackfill(500);
    assert.equal(h.ticks.at, undefined, 'nor does an import');
    h.chat.fetchMessages = read;
    await h.env.wa.catchUp();
    assert.equal(h.rows.size, 201); assert.ok(h.ticks.at);
    // The older messages may really be gone, because someone cleared the chat.
    h.arrive(1); h.chat.fetchMessages = async () => { reads++; return h.list.slice(-1); }; let reads = 0; const at = h.ticks.at;
    await h.pass(24 * HOUR);
    assert.equal(reads, 3); assert.ok(h.ticks.at > at); assert.equal(h.gaps(), 0);
  } finally { h.env.cleanup(); }
});

test('an import that could not download a missing photo for the moment leaves it on record as missing', async () => {
  let why = 'not retrievable (stage INIT)';
  const h = groupEnv(() => ({ unavailable: why }));
  try {
    await linked(h.env);
    await h.pass(2 * 24 * HOUR);
    assert.equal(h.gaps(), 1);
    why = 'download failed — TypeError: Failed to fetch'; await h.env.wa.runBackfill(500);
    assert.equal(h.gaps(), 1);
    why = 'expired (WhatsApp no longer has the file)'; await h.env.wa.runBackfill(500);
    assert.equal(h.gaps(), 0);
  } finally { h.env.cleanup(); }
});

test('when three downloads in a row never end, the rest of that run is not waited for, and all of them come later', async () => {
  let offline = true; const open = [], h = townEnv(Array.from({ length: 6 }, () => chatOf(20, 3, 5)), { answer: () => (offline ? new Promise((_, end) => open.push(end)) : good) });
  const run = async () => { for (const end of open.splice(0)) end(new Error('Runtime.callFunctionOn timed out')); await settle(); let over = false; const p = h.env.wa.catchUp().then(() => { over = true; }); while (!over) { await settle(20); if (h.env.timers.find(90000)) await h.env.timers.run(90000); } await p; };
  try {
    await linked(h.env);
    await run();
    assert.equal(h.asked.length, 3); assert.equal(h.rows.size, 120, 'the text is there');
    h.clock.now += 20 * MINUTE; await run();
    assert.equal(h.asked.length, 4, 'one is enough to see that it still does not work');
    offline = false; for (const end of open.splice(0)) end(new Error('Runtime.callFunctionOn timed out'));
    await h.pass(3 * HOUR);
    assert.equal(h.records.size, 12); assert.equal(h.gaps(), 0); assert.equal(h.ticks.size, 6); assert.equal(h.meta.get('catchup_retries'), '{}');
  } finally { h.env.cleanup(); }
});

test('files whose download never ends are given up after a few tries each, also when nothing else is saved meanwhile', async () => {
  const h = townEnv([chatOf(20, 3), chatOf(20, 3), chatOf(20, 3), chatOf(20, 3, 5)], { answer: () => { throw new Error('timeout: download'); } });
  try {
    await linked(h.env);
    await h.pass(5 * 24 * HOUR);
    assert.ok(h.asked.length <= 25, `asked ${h.asked.length} times`); assert.equal(h.gaps(), 4); assert.equal(h.ticks.size, 4);
  } finally { h.env.cleanup(); }
});

test('a WhatsApp message links to an exact match from Drive and only downloads once', async t => {
  const bytes = Buffer.from(JPEG,'base64');
  const row = {id:'drive-item',kind:'image',source:'googledrive',filename:'same.jpg',size:bytes.length,serve:'/media/images/same.jpg'};
  const aliases = new Map();
  let transfers = 0;
  const env = load({
    page:{evaluate:async (fn,key)=>{ if (typeof key !== 'string') return []; transfers++; return {data:JPEG,mimetype:'image/jpeg'}; }},
    store:{everyRecord:()=>[row], get:id=>id===row.id ? row : null, setField:(id,k,v)=>{row[k]=v;},
      importMatch:id=>aliases.get(id),rememberImport:(r,id)=>aliases.set(id,r)},
  });
  t.after(()=>env.cleanup());
  fs.mkdirSync(env.config.IMAGES_DIR,{recursive:true});
  fs.writeFileSync(path.join(env.config.IMAGES_DIR,row.filename),bytes);
  env.wa.startClient({retry:true});
  const c = env.clients[0], msg = photo(alice);
  await send(c,msg); await send(c,msg);
  assert.equal(transfers,1);
  assert.equal(env.calls.addRecord.length,0);
  assert.equal(env.calls.addMessage[0].mediaId,row.id);
  assert.equal(env.calls.addMessage[0].mediaServe,row.serve);
  assert.equal(env.calls.addMessage[0].id,msg.id._serialized);
  assert.ok(Object.hasOwn(row.alsoFrom,'whatsapp'));
});

test('manual connection checks consult WhatsApp Web without restarting a busy or offline phone', async () => {
  let answer = 'CONNECTED';
  const env = load({clientExtra:{ getState:async () => answer }});
  try {
    assert.equal(await env.wa.checkLink(), false);
    await linked(env);
    assert.equal(await env.wa.checkLink(), true);
    answer = 'TIMEOUT';
    assert.equal(await env.wa.checkLink(), false);
    assert.equal(env.wa.getState().status, 'ready');
    assert.equal(env.clients.length, 1);
  } finally { env.cleanup(); }
});

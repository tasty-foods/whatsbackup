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

function load({ settings = {}, store = {}, messages = {}, contacts = {}, cfg = {}, page = {}, browser = null, clientExtra = {} } = {}) {
  const timers = fakeTimers();
  const clients = [];
  const calls = { addRecord: [], addMessage: [], noteNewMessages: [], noteSynced: [], addMany: [], fetch: [], linkMedia: [] };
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
    './settings': { read: () => ({ ...s }), write() {} },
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
    './content/message-text': (b) => String(b || ''),
  };
  const requireModule = (name) => {
    if (Object.hasOwn(overrides, name)) return overrides[name];
    if (name.startsWith('./')) return require(path.join(SRC, name));
    return require(name);
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(SRC, 'whatsapp.js'), 'utf8'), {
    module, process, Buffer, console: { log() {}, warn() {}, error() {} }, setImmediate,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, require: requireModule,
  });
  return { wa: module.exports, timers, clients, calls, tmp, config, settings: s,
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

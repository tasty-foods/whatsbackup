'use strict';
// The ChatGPT connection comes back by itself after a crash, but a key that
// was refused is never offered again, and Disconnect means disconnected.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createConnection, health } = require('../electron/mcp-connection');

const SEC = 1000, MIN = 60 * SEC;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };

async function connected(t, { dialog = async () => ({ response: 1 }) } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-shell-tunnel-'));
  const h = { answer: 'ready', clients: [], starts: [], dialog };
  const engine = { postMessage: msg => { if (msg.type === 'mcp-start') h.starts.push(msg.session); } };
  const session = createConnection({
    home, resources: home, check: async () => h.answer,
    safeStorage: { isEncryptionAvailable: () => true, encryptString: str => Buffer.from(str), decryptString: buf => buf.toString() },
    dialog: { showMessageBox: options => h.dialog(options) },
    startClient: () => { if (h.launch) throw h.launch; const client = Object.assign(new EventEmitter(), { kill() {} }); h.clients.push(client); return client; },
  });
  t.after(() => { session.detach(); fs.rmSync(home, { recursive: true, force: true }); });
  const profile = { tunnelId: 'tunnel_123456789000', key: 'private-fake-fixture', write: false, phone: false };
  h.session = session;
  h.pass = async ms => { for (let left = ms; left > 0; left -= SEC) { t.mock.timers.tick(Math.min(left, SEC)); await settle(); } };
  h.status = () => session.configure('status');
  h.connect = () => session.configure('connect', profile);
  h.engineReady = () => session.message(engine, { type: 'mcp-ready', session: h.starts.at(-1), secret: '1'.repeat(64), url: 'http://127.0.0.1:1234/mcp', count: 23 });
  h.crash = async () => { h.clients.at(-1).emit('exit', 1); await settle(); };
  // How long until it is started again; Infinity when it is not within the hour.
  h.restartedAfter = async () => {
    const before = h.starts.length;
    for (let s = 1; s <= 3600; s++) { await h.pass(SEC); if (h.starts.length > before) return s; }
    return Infinity;
  };
  session.attach(engine);
  h.engine = engine;
  assert.equal((await h.connect()).saved, true);
  return h;
}

test('a tunnel that worked is started again after a crash, with growing waits, and then given up', async t => {
  const h = await connected(t);
  const waits = [];
  for (let i = 0; i < 6; i++) {
    await h.engineReady();
    await h.pass(10 * SEC);
    await h.crash();
    if (i === 0) assert.deepEqual([(await h.status()).state, (await h.status()).error], ['offline', '']);
    waits.push(await h.restartedAfter());
  }
  assert.deepEqual(waits, [5, 30, 120, 600, 1800, Infinity]);
  const over = await h.status();
  assert.equal(over.state, 'off');
  assert.match(over.error, /The connection stopped/);
});

test('one that ran well for a while starts over from the shortest wait', async t => {
  const h = await connected(t);
  for (let i = 0; i < 8; i++) {
    await h.engineReady();
    await h.pass(7 * MIN);
    await h.crash();
    assert.equal(await h.restartedAfter(), 5);
  }
});

test('a refused key is never offered again', async t => {
  const h = await connected(t);
  h.answer = 'refused';
  await h.engineReady();
  await h.pass(10 * SEC);
  assert.equal((await h.status()).state, 'offline', 'the dashboard knows no other word for it');
  await h.crash();
  assert.match((await h.status()).error, /Check your tunnel ID and runtime key/);
  assert.equal(await h.restartedAfter(), Infinity);
});

test('nor one that worked before and was withdrawn, nor one that was never accepted', async t => {
  const h = await connected(t);
  await h.engineReady();
  await h.pass(2 * MIN);
  h.answer = 'refused';
  await h.pass(2 * MIN);
  await h.crash();
  assert.equal(await h.restartedAfter(), Infinity);
  h.answer = 'waiting';
  await h.connect();
  await h.engineReady();
  await h.pass(3 * SEC);
  await h.crash();
  assert.match((await h.status()).error, /The connection stopped/);
  assert.equal(await h.restartedAfter(), Infinity);
});

test('a restarted engine always connects again: the refusal may have come from a hotel page', async t => {
  const h = await connected(t);
  await h.engineReady();
  h.answer = 'refused';
  await h.pass(2 * MIN);
  h.session.detach(); h.session.attach(h.engine);
  assert.equal(h.starts.length, 2);
  h.answer = 'ready';
  await h.engineReady();
  await h.pass(10 * SEC);
  assert.deepEqual([(await h.status()).state, (await h.status()).error], ['ready', '']);
  await h.crash();
  assert.equal(await h.restartedAfter(), 5, 'and the key counts as accepted again');
});

test('Disconnect ends the retries', async t => {
  const h = await connected(t);
  await h.engineReady();
  await h.pass(10 * SEC);
  await h.crash();
  await h.session.configure('disconnect');
  assert.equal((await h.status()).state, 'off');
  assert.equal(await h.restartedAfter(), Infinity);
});

test('an engine too busy to answer in time is asked again; a program that is not ours is not', async t => {
  const h = await connected(t);
  await h.pass(25 * SEC);
  assert.equal(h.starts.length, 1);
  assert.equal(await h.restartedAfter(), 5);
  h.launch = Error('Runtime mismatch');
  await h.engineReady();
  assert.match((await h.status()).error, /The connection stopped/);
  assert.equal(await h.restartedAfter(), Infinity);
});

test('a retry does not cancel the question that is open for a new connection', async t => {
  const h = await connected(t);
  await h.engineReady();
  await h.pass(10 * SEC);
  await h.crash();
  const answer = Promise.withResolvers();
  h.dialog = () => answer.promise;
  const pending = h.connect();
  await h.pass(20 * SEC);
  answer.resolve({ response: 1 });
  assert.equal((await pending).error, '');
  assert.equal(h.starts.length, 2);
});

test('the health page tells a refused key from a bad connection', async t => {
  let details;
  const server = http.createServer((req, res) => res.end(JSON.stringify({ ready: true, components: { 'control-plane': { details } } })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-shell-health-')), 'health.txt');
  t.after(() => { server.closeAllConnections(); server.close(); fs.rmSync(path.dirname(file), { recursive: true, force: true }); });
  fs.writeFileSync(file, 'http://127.0.0.1:' + server.address().port + '\n');
  const now = new Date().toISOString();
  // As tunnel-client-runtime v0.0.23 answers them.
  for (const [answer, value] of [
    ['refused', { last_error: now, consecutive_failures: 7, failure_category: 'http_error', http_status: 401 }],
    ['refused', { last_error: now, last_success: now, consecutive_failures: 1, failure_category: 'http_error', http_status: 403 }],
    ['offline', { last_error: now, consecutive_failures: 7, failure_category: 'http_error', http_status: 503 }],
    ['offline', { last_error: now, consecutive_failures: 2 }],
    ['ready', { last_success: now, consecutive_failures: 0 }],
  ]) { details = value; assert.equal(await health(file), answer); }
});

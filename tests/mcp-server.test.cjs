'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { createConnection } = require('../electron/mcp-connection');
const { listen, registry } = require('../src/mcp/server');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-mcp-server-'));
process.env.WB_HOME = home;
process.env.WB_NO_WHATSAPP = '1';
delete process.env.WA_CLOUD_DIR;
const store = require('../src/store');
store.ensureDirs();
after(() => {
  require('../src/messages').close();
  assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
  fs.rmSync(home, { recursive: true, force: true });
});

const auth = endpoint => ({ 'X-WhatsBackUp-Session': endpoint.secret });
async function open(t, options = {}) {
  const server = await listen({ port: 1, ...options });
  t.after(() => server.close());
  const client = new Client({ name: 'test-client', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: auth(server) } }));
  t.after(() => client.close());
  return { server, client };
}

test('loopback MCP is separate, session authenticated and read-only by default, even for direct calls', async t => {
  const { server, client } = await open(t);
  assert.equal(new URL(server.url).hostname, '127.0.0.1');
  const { tools } = await client.listTools();
  assert.equal(tools.length, 23);
  assert.ok(tools.every(tool => tool.annotations.readOnlyHint && !tool.name.startsWith('keyphone_')));
  assert.ok(tools.some(tool => tool.name === 'fetch'));
  assert.ok((await client.callTool({ name: 'update_preferences', arguments: { uiTheme: 'dark' } })).isError);
  assert.ok((await client.callTool({ name: 'keyphone_sms', arguments: {} })).isError);
  const status = async (headers, route = server.url) => (await fetch(route, { headers })).status;
  assert.equal(await status({}), 401);
  assert.equal(await status({ 'X-WhatsBackUp-Session': 'z'.repeat(64) }), 401);
  assert.equal(await status({ ...auth(server), Origin: 'http://localhost' }), 403);
  assert.equal(await status(auth(server), new URL('/api/settings', server.url)), 404);
  assert.equal(await status(auth(server)), 405);
  const rebinding = await new Promise((resolve, reject) => {
    const request = http.get(server.url, { headers: { ...auth(server), Host: 'example.invalid' } }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    request.on('error', reject);
  });
  assert.equal(rebinding, 403);
});

test('full catalogue validates before prompting, never changes a denied selection, and round-trips private image IDs', async t => {
  const approvals = [];
  const { client } = await open(t, {
    phone: true, write: true,
    approve: async request => { approvals.push(request); return approvals.length === 2; },
  });
  const { tools } = await client.listTools();
  assert.equal(tools.length, 51);
  assert.equal(tools.find(t => t.name === 'inspect_photo').annotations.openWorldHint, true);
  assert.ok(tools.every(t => t.inputSchema.additionalProperties === false && t.description));
  assert.equal(tools.find(t => t.name === 'queue_status').annotations.openWorldHint, true);
  assert.equal(tools.find(t => t.name === 'cleanup_files').annotations.destructiveHint, true);
  const run = (name, args) => client.callTool({ name, arguments: args });
  for (const [name, args] of [
    ['update_preferences', { cloudRoot: 'X:\\' }], ['keyphone_backup', { action: 'pair' }],
    ['set_favorites', { ids: ['a'], favorite: 'yes' }], ['run_import', { source: '../reset', action: 'start' }],
    ['export_local', { ids: ['a'], destination: 'anything' }], ['read_thread', { chatId: 'a', limit: 10000 }],
  ]) assert.equal((await run(name, args)).isError, true);
  const long = await run('set_favorites', { ids: [1,2,3,4,5].map(n => 'x'.repeat(490) + n), favorite: true });
  assert.match(long.content[0].text, /smaller selection/);
  assert.equal(approvals.length, 0);
  const id = 'gemini_privateimagecomponent';
  store.addRecord({ id, source: 'gemini', kind: 'image', filename: 'cafe.jpg', chat: 'Gemini', ts: Date.now() });
  const list = await run('browse_library', { source: 'gemini' });
  const item = JSON.parse(list.content[0].text).items[0];
  assert.match(item.id, /^media:wbimg_[0-9a-f]{64}$/);
  const fetched = await run('fetch', { id: item.id });
  assert.ok(!fetched.isError);
  assert.ok(!JSON.stringify([list, fetched]).includes(id));
  const args = { ids: [item.id], favorite: true };
  assert.equal((await run('set_favorites', args)).isError, true);
  assert.deepEqual(require('../src/library').read().favorites, []);
  assert.ok(!(await run('set_favorites', args)).isError);
  assert.deepEqual(require('../src/library').read().favorites, [id]);
  assert.deepEqual(approvals[1].args, args);
});

test('Keyphone is separately scoped, projected and approval cannot survive revocation', async () => {
  const actions = [];
  let live = true;
  const state = { paired: true, messages: 3, files: 1, usb: true, pc: 'never disclose' };
  const tools = registry({
    phone: true, write: true, active: () => live, approve: async () => true,
    phoneRequest: async action => {
      actions.push(action);
      return action === 'files' ? [{ name: 'C:\\private\\x.pdf', folder: 'USB / secret', size: 6 }] : state;
    },
  });
  const files = await tools.call({ name: 'keyphone_files' });
  assert.deepEqual(JSON.parse(files.content[0].text).items[0], { name: 'x.pdf', source: 'USB', bytes: 6, time: null });
  const backup = await tools.call({ name: 'keyphone_backup', arguments: { action: 'scan_usb' } });
  assert.ok(!backup.isError && !JSON.stringify(backup).includes('never disclose'));
  assert.deepEqual(actions, ['files', 'state', 'usbscan']);
  const waiter = Promise.withResolvers();
  const session = registry({
    phone: true, active: () => live, approve: () => waiter.promise,
    phoneRequest: async () => { actions.push('unexpected'); return []; },
  });
  const pending = session.call({ name: 'keyphone_sms' });
  assert.equal((await session.call({ name: 'keyphone_sms' })).isError, true);
  live = false;
  waiter.resolve(true);
  assert.equal((await pending).isError, true);
  assert.equal(actions.length, 3);
});

test('engine failures are opaque and the bridge refuses arbitrary destinations', async () => {
  const tool = {
    name: 'fixture', description: 'Fixture', inputSchema: { type: 'object', additionalProperties: false },
    run: async () => { throw Error('C:\\temp\\private Bearer accidental-secret'); },
  };
  const { call } = registry({ tools: [tool], active: () => true });
  const result = await call({ name: 'fixture' });
  assert.ok(result.isError);
  assert.doesNotMatch(JSON.stringify(result), /temp|private|accidental-secret/);
  const ctx = require('../src/mcp/context').context({ port: 1, active: () => true });
  for (const route of ['//example.invalid/api/state', '/media/test', '/api/../reset']) {
    await assert.rejects(ctx.api('GET', route), /Unsupported action/);
  }
});

function fixture(t) {
  const folder = fs.mkdtempSync(path.join(home, 'profile-'));
  const runtime = new EventEmitter();
  const requests = [];
  let killed = 0, prompts = 0;
  const child = { postMessage: msg => requests.push(msg) };
  const profile = { tunnelId: 'tunnel_123456789000', key: 'private-fake-fixture', write: false, phone: false };
  const setup = {
    home: folder, resources: folder,
    safeStorage: {
      isEncryptionAvailable: () => true, encryptString: str => Buffer.from(str).reverse(),
      decryptString: buf => buf.reverse().toString(),
    },
    dialog: { showMessageBox: async () => { prompts++; return { response: 1 }; } },
    startClient: () => Object.assign(runtime, { kill() { killed++; } }), check: async () => 'ready',
  };
  const session = createConnection(setup);
  session.attach(child);
  t.after(() => session.detach());
  return { session, child, requests, profile, setup, prompts: () => prompts, killed: () => killed };
}

test('desktop activation is opt-in, restores only the saved grant and never exposes the key to the engine', async t => {
  const f = fixture(t);
  const { session, child, requests, profile } = f;
  assert.equal((await session.configure('status')).state, 'off');
  assert.deepEqual(requests, []);
  assert.ok((await session.configure('connect', { ...profile, tunnelId: '../invalid' })).error);
  assert.equal(f.prompts(), 0);
  const saved = await session.configure('connect', profile);
  assert.ok(saved.saved && !JSON.stringify([saved, requests]).includes(profile.key));
  assert.equal(requests[0].write, false);
  const ready = { type: 'mcp-ready', session: requests[0].session, secret: '1'.repeat(64), url: 'http://127.0.0.1:1234/mcp', count: 23 };
  await session.message(child, ready);
  assert.equal((await session.configure('status')).state, 'ready');
  await session.message(child, { type: 'mcp-phone', action: 'messages', session: ready.session, id: 2 });
  assert.equal(requests.at(-1).ok, false);
  session.detach();
  assert.equal(f.killed(), 1);
  session.attach(child);
  assert.notEqual(requests.at(-1).session, ready.session);
  assert.equal(requests.at(-1).phone, false);
  await session.message(child, ready);
  assert.equal((await session.configure('status')).state, 'waiting');
  await session.configure('disconnect');
  session.attach(child);
  assert.equal((await session.configure('status')).saved, false);
});

test('a disconnect while the Windows permission prompt is open cancels setup', async t => {
  const f = fixture(t);
  const wait = Promise.withResolvers();
  f.setup.dialog.showMessageBox = () => wait.promise;
  const pending = f.session.configure('connect', f.profile);
  await f.session.configure('disconnect');
  wait.resolve({ response: 1 });
  assert.ok((await pending).error);
  assert.equal(f.requests.length, 0);
});

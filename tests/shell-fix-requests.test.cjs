'use strict';
// The shell's own requests to the engine: names arrive undamaged, and every
// request settles, also when the engine stalls or dies halfway an answer.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

function shell(t) {
  const channels = new Map(), copied = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-shell-requests-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = new EventEmitter();
  Object.assign(app, { isPackaged: false, getVersion: () => '2.5.0', setPath() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), quit() {}, exit() {} });
  const context = vm.createContext({
    module: { exports: {} }, __dirname: path.resolve(__dirname, '../electron'), console, Buffer, URL,
    process: { env: { LOCALAPPDATA: root }, resourcesPath: root, argv: [] },
    setTimeout: () => ({ unref() {} }), clearTimeout() {}, setInterval: () => ({ unref() {} }), setImmediate,
    require: name => name === 'electron' ? { app, nativeImage: { createEmpty() {}, createFromPath() {} }, ipcMain: { handle: (name, fn) => channels.set(name, fn) }, clipboard: { writeText: text => copied.push(text) }, Notification: { isSupported: () => false } }
      : name === './migrate' ? { findOldInstall: () => null }
      : name.endsWith('src' + path.sep + 'settings.js') ? { read: () => ({}) }
      : name.startsWith('./') ? require(path.resolve(__dirname, '../electron', name)) : require(name),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../electron/main.js'), 'utf8') + `
    registerIpc();
    module.exports = { get, post, setPort: port => { serverPort = port; } };
  `, context);
  return { ...context.module.exports, copied, call: name => channels.get(name)({}) };
}

async function engine(t, answer) {
  const server = http.createServer(answer);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const h = shell(t);
  h.setPort(server.address().port);
  return h;
}

// Whether the promise settles while we watch, and with what.
const outcome = promise => Promise.race([promise.then(value => ({ value })), new Promise(resolve => setTimeout(resolve, 1500, 'still waiting'))]);

test('an answer that is cut off or stalls halfway gives null instead of waiting for ever', async t => {
  const h = await engine(t, (req, res) => {
    if (req.url === '/never') return;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('[{"name":');
    if (req.url === '/dies') setTimeout(() => res.socket.destroy(), 50);
  });
  const seen = await Promise.all([h.get('/dies'), h.get('/stalls', 200), h.get('/never', 200), h.post('/dies', {}), h.post('/stalls', {}, 200), h.post('/never', {}, 200)].map(outcome));
  assert.deepEqual(seen, Array(6).fill({ value: null }));
});

test('a slow answer is still waited for, and a sign-in has no limit at all', async t => {
  const h = await engine(t, (req, res) => setTimeout(() => res.end('{"ok":true}'), 400));
  assert.equal((await h.post('/api/backfill', {})).ok, true);
  const source = fs.readFileSync(path.join(__dirname, '../electron/main.js'), 'utf8');
  for (const call of ["post('/api/gmail/connect',{},0)", "post('/api/google-photos/picker/'+route,{},0)"]) assert.ok(source.includes(call), call);
  // 0 is Node's "no timeout": this one outlives the answer above it.
  assert.equal((await h.post('/api/gmail/connect', {}, 0)).ok, true);
  assert.ok(Number(/const POST_TIMEOUT_MS = (\d+) \* 60 \* 1000/.exec(source)[1]) >= 5);
});

test('only a real report reaches the clipboard', async t => {
  let status = 200, body = '{"logTail":"[x] fine"}';
  const h = await engine(t, (req, res) => { res.statusCode = status; res.end(body); });
  assert.equal(await h.call('wb:copyDiagnostics'), true);
  assert.deepEqual(h.copied.map(text => JSON.parse(text)), [{ logTail: '[x] fine' }]);
  status = 500; body = '{"ok":false,"error":"The diagnostic report could not be made."}';
  await assert.rejects(h.call('wb:copyDiagnostics'), /could not be made/);
  body = 'not json';
  await assert.rejects(h.call('wb:copyDiagnostics'), /could not be made/);
  assert.equal(h.copied.length, 1);
});

test('a name split over two network chunks arrives whole', async t => {
  const body = Buffer.from(JSON.stringify([{ name: 'אסתר ווייס' }, { name: 'Zoë Müller' }]));
  // Every byte in a chunk of its own: each letter outside ASCII is split.
  const h = await engine(t, async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    for (const byte of body) { res.write(Buffer.from([byte])); await new Promise(setImmediate); }
    res.end();
  });
  const names = rows => Array.from(rows, row => row.name);
  assert.deepEqual(names(await h.post('/api/contacts/directory', {})), ['אסתר ווייס', 'Zoë Müller']);
  assert.deepEqual(names(await h.get('/api/health')), ['אסתר ווייס', 'Zoë Müller']);
});

// The order in which the engine gets going. The shell is told first, so it can
// open its window while the archive is read; but no request may be answered
// before the archive is there, or the dashboard would show an empty one.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function start({ shell = true, startClient = () => {} } = {}) {
  const said = [], errors = [], server = new EventEmitter(), stopped = [];
  const part = (name, extra = {}) => new Proxy(extra, { get: (o, key) => (key in o ? o[key] : (...args) => { said.push(name + '.' + String(key)); return key === 'init' ? Promise.resolve() : undefined; }) });
  let listening;
  const app = { listen: (port, host, done) => { assert.equal(host, '127.0.0.1'); listening = done; return server; } };
  const imports = {
    './settings': { read: () => ({}) }, './logger': { init() {} }, './store': part('store'), './web': () => app,
    './config': { PORT: 8788, APP_HOME: 'home', CLOUD_ROOT: '', CLOUD_CONFIGURED: false },
    './whatsapp': part('whatsapp', { startClient: () => { said.push('startClient'); return startClient(); } }),
    './messages': part('messages', { unknownChatIds: () => [], close: () => stopped.push('messages') }),
    './shell': { accept: () => false, prepareStop: async (parts, { finish }) => { for (const p of parts) await p(); finish(); } },
    './gmail': part('gmail'), './google-photos/picker': part('picker'),
    './drive-import': { all: () => [part('pcloud', { remote:null })] },
  };
  const port = new EventEmitter();
  port.postMessage = (m) => said.push('to shell: ' + m.type);
  const proc = Object.assign(new EventEmitter(), { env: {}, stderr: { write() {} }, exit: (code) => { throw new Error('exit ' + code); } }, shell ? { parentPort: port } : {});
  const load = Object.assign((name) => imports[name] || (name.startsWith('./') ? part(name.slice(2)) : require(name)), { resolve: (name) => name, cache: { './whatsapp': 1, './messages': 1 } });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'index.js'), 'utf8'), {
    require: load, process: proc, setInterval: () => ({ unref() {} }), setTimeout, setImmediate, clearTimeout,
    console: { log() {}, warn: (...a) => errors.push(a.join(' ')), error: (...a) => errors.push(a.join(' ')) },
  });
  return { said, errors, port, stopped, server, listen: () => listening() };
}

test('the shell is told first, and the archive is read before anything can be asked', () => {
  const e = start();
  assert.deepEqual(e.said.filter((s) => /shell|startClient/.test(s)), []);
  e.listen();                                                    // everything below happened in this one turn
  assert.deepEqual(e.errors, []);
  assert.deepEqual(e.said.filter((s) => /to shell|startClient|maintenance|scheduler|backup/.test(s)),
    ['to shell: listening', 'startClient', 'maintenance.fixDocNamesOnce', 'status/scheduler.init', 'backup.init', 'archive-backup.init']);
});

test('without a shell the engine starts just the same', () => {
  const e = start({ shell: false });
  e.listen();
  assert.ok(e.said.indexOf('startClient') >= 0 && e.said.indexOf('startClient') < e.said.indexOf('maintenance.fixDocNamesOnce'));
});

test('a stop asked for right at the start still closes every part and answers the shell', async () => {
  const e = start();
  e.listen();
  e.port.emit('message', { data: { type: 'prepare-stop' } });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(e.said.includes('whatsapp.shutdown'));
  assert.ok(e.said.includes('pcloud.shutdown'));
  assert.ok(e.said.includes('content/documents.stopAuto'));
  assert.deepEqual(e.stopped, ['messages']);
  assert.equal(e.said.at(-1), 'to shell: prepared-stop');
});

test('a port that is taken, or that Windows keeps for itself, is put to the owner as a question', () => {
  for (const code of ['EADDRINUSE', 'EACCES']) {
    const e = start();
    assert.throws(() => e.server.emit('error', Object.assign(new Error('listen ' + code), { code })), /^Error: exit 0$/, code);
    assert.deepEqual(e.said.filter((s) => /to shell/.test(s)), ['to shell: port-in-use'], code);
    assert.throws(() => start({ shell: false }).server.emit('error', Object.assign(new Error('x'), { code })), /^Error: exit 0$/);
  }
  // Anything else is still a failed start.
  const e = start();
  assert.throws(() => e.server.emit('error', Object.assign(new Error('x'), { code: 'EADDRNOTAVAIL' })), /^Error: exit 1$/);
  assert.deepEqual(e.said.filter((s) => /to shell/.test(s)), []);
});

test('a link that cannot start leaves the engine able to stop properly', async () => {
  const e = start({ startClient: () => { throw new Error('no browser'); } });
  assert.throws(() => e.listen(), /no browser/);
  e.port.emit('message', { data: { type: 'prepare-stop' } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(e.said.at(-1), 'to shell: prepared-stop');
});

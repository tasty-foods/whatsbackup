'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createService, launchMode } = require('../electron/keyphone-service');

const profile = {
  root: path.resolve('synthetic', 'app'), platform: 'win32', packaged: true,
  userHome: 'C:\\Users\\Sample', env: { LOCALAPPDATA: 'C:\\Users\\Sample\\AppData\\Local', SECRET: 'private' },
};

function harness(t, options = profile) {
  const processes = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const service = createService(options, (file, args, opts) => {
    const child = new EventEmitter();
    Object.assign(child, {
      file, args, opts, stdin: new PassThrough(), stdout: new PassThrough(), requests: [], kills: 0,
      kill() { this.kills++; },
      reply(id, result) { this.stdout.write(JSON.stringify({ id, result }) + '\r\n'); },
    });
    child.stdin.on('data', data => child.requests.push(JSON.parse(data.toString())));
    processes.push(child);
    return child;
  });
  t.after(() => {
    service.stop();
    for (const proc of processes) proc.emit('close');
  });
  return { service, processes };
}

test('Keyphone requires a real installed Windows profile except for explicit dev and synthetic runs', () => {
  const mode = env => launchMode({ ...profile, env: { ...profile.env, ...env } });
  assert.deepEqual(mode({}), []);
  assert.equal(mode({ WB_NO_WHATSAPP: '1' }), null);
  assert.equal(mode({ LOCALAPPDATA: 'C:\\test-data' }), null);
  assert.equal(launchMode({ ...profile, packaged: false }), null);
  assert.deepEqual(launchMode({ ...profile, packaged: false, env: { ...profile.env, WB_KEYPHONE_DEV: '1' } }), []);
  assert.deepEqual(mode({ WB_NO_WHATSAPP: '1', WB_KEYPHONE_TEST: '1' }), ['--test-profile']);
  assert.equal(launchMode({ ...profile, platform: 'linux', env: { WB_KEYPHONE_TEST: '1' } }), null);
});

test('Keyphone uses private pipes with validated fields and independent UTF8 requests', async t => {
  const { service, processes } = harness(t);
  service.start();
  service.start();
  assert.equal(processes.length, 1);
  const host = processes[0];
  assert.equal(host.file, path.join(profile.root, 'native', 'KeyphoneHost.exe'));
  assert.equal(host.opts.env.SECRET, undefined);
  assert.equal(host.opts.windowsHide, true);
  assert.equal(host.opts.shell, false);
  assert.deepEqual(host.opts.stdio, ['pipe', 'pipe', 'ignore']);
  for (const [action, fields] of [['startup'], ['photo'], ['open'], ['constructor'], ['messages', { offset: -1 }],
    ['files', { offset: 1.25 }], ['files', { query: 'x'.repeat(257) }], ['receive', {}], ['automatic', { enabled: 1 }],
    ['usb', { enabled: true, id: 1 }], ['state', { path: 'C:\\private' }]]) {
    assert.match((await service.request(action, fields)).error, /Invalid/);
  }
  assert.equal(host.requests.length, 0);
  const messages = service.request('messages', { query: 'שלום\nworld', offset: 20 });
  const usb = service.request('usb', { enabled: false });
  assert.deepEqual(host.requests, [
    { id: 1, action: 'messages', query: 'שלום\nworld', offset: 20 },
    { id: 2, action: 'usb', enabled: false },
  ]);
  const bytes = Buffer.from('\ufeff{"id":2,"result":{"usb":false}}\r\n{"id":1,"result":[{"Body":"שלום"}]}\n');
  const cut = bytes.indexOf(Buffer.from('שלום')) + 1;
  host.stdout.write(bytes.subarray(0, cut));
  host.stdout.write(bytes.subarray(cut));
  assert.deepEqual(await messages, [{ Body: 'שלום' }]);
  assert.deepEqual(await usb, { usb: false });
  const pending = service.request('state');
  const stopping = service.stop();
  assert.equal(host.stdin.writableEnded, true);
  assert.ok((await pending).error);
  host.emit('close');
  await stopping;
  t.mock.timers.tick(120000);
  assert.equal(host.kills, 0);
  assert.equal(processes.length, 1);
});

test('Keyphone retries crashes without replaying commands and bounds bad or stalled responses', async t => {
  const { service, processes } = harness(t);
  service.start();
  const waiting = service.request('sync');
  processes[0].emit('close', 1);
  assert.ok((await waiting).error);
  t.mock.timers.tick(999);
  assert.equal(processes.length, 1);
  t.mock.timers.tick(1);
  assert.equal(processes.length, 2);
  assert.equal(processes[1].requests.length, 0);
  const queue = Array.from({ length: 16 }, () => service.request('state'));
  assert.match((await service.request('state')).error, /busy/);
  processes[1].stdout.write('private raw text\n');
  for (const response of await Promise.all(queue)) assert.doesNotMatch(response.error, /private/);
  assert.equal(processes[1].stdin.writableEnded, true);
  t.mock.timers.tick(4000);
  assert.equal(processes[1].kills, 1);
  processes[1].emit('close');
  t.mock.timers.tick(2000);
  assert.equal(processes.length, 3);
  const timeout = service.request('state');
  t.mock.timers.tick(20000);
  assert.ok((await timeout).error);
  const stopped = service.stop();
  t.mock.timers.tick(6000);
  await stopped;
  assert.equal(processes[2].kills, 1);
  processes[2].emit('close');
  t.mock.timers.tick(60000);
  assert.equal(processes.length, 3);
});

// Exercise the same session, quit and IPC wiring used in the tray app, without
// opening a real desktop window, starting the capture engine or a phone host.
test('Keyphone IPC belongs to the dashboard main frame and stops for shutdown even without capture', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-test-keyphone-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('wb-test-keyphone-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dir = path.resolve(__dirname, '../electron');
  const handler = new Map();
  let starts = 0, stops = 0, quits = 0, active = true;
  const fake = {
    active: () => active,
    start: () => { starts++; active = true; },
    stop: async () => { stops++; active = false; },
    request: async (action, fields) => ({ action, enabled: fields.enabled }),
  };
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, getVersion: () => '2.6.0', requestSingleInstanceLock: () => true,
    setPath() {}, setAppUserModelId() {}, whenReady: () => ({ then() {} }), quit: () => { quits++; },
  });
  const url = 'http://127.0.0.1:8799/';
  const frame = { url, parent: null };
  const webContents = { mainFrame: frame };
  const context = {
    __dirname: dir, Buffer, console, setTimeout, clearTimeout, setInterval,
    process: { env: { LOCALAPPDATA: root }, argv: [] },
    testWin: { isDestroyed: () => false, webContents },
    require: name => {
      if (name === 'electron') return { app, ipcMain: { handle: (channel, fn) => handler.set(channel, fn) } };
      if (name.endsWith('keyphone-service.js')) return { createService: () => fake };
      if (name.endsWith('settings.js')) return { read: () => ({}) };
      if (name === './migrate') return {};
      return require(name.startsWith('./') ? path.join(dir, name) : name);
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(dir, 'main.js'), 'utf8') +
    '\nregisterIpc();win=testWin;dashboardOrigin="http://127.0.0.1:8799";startEngine=()=>{};', context);
  const invoke = handler.get('wb:keyphone');
  for (const event of [{}, { senderFrame: frame, sender: {} },
    { senderFrame: { url, parent: frame }, sender: webContents },
    { senderFrame: { url }, sender: webContents }]) assert.throws(() => invoke(event, 'state'));
  const event = { senderFrame: frame, sender: webContents };
  for (frame.url of [url + 'media/file', 'http://127.0.0.1:3000/', 'https://example.org/'])
    assert.throws(() => invoke(event, 'state'));
  frame.url = url;
  let desktop;
  vm.runInNewContext(fs.readFileSync(path.join(dir, 'preload.js'), 'utf8'), {
    require: () => ({
      contextBridge: { exposeInMainWorld: (name, api) => { if (name === 'desktop') desktop = api; } },
      ipcRenderer: { invoke: (channel, ...args) => handler.get(channel)(event, ...args) },
    }),
  });
  assert.deepEqual(await desktop.keyphone('usb', { enabled: true }), { action: 'usb', enabled: true });
  vm.runInNewContext('suspended=true; child=null; sessionIsEnding();sessionIsEnding();', context);
  assert.equal(stops, 1);
  t.mock.timers.tick(60000);
  assert.equal(starts, 1);
  assert.equal(vm.runInNewContext('suspended', context), true, 'phone resume must not restart a suspended import');
  let prevented = 0;
  app.emit('before-quit', { preventDefault() { prevented++; } });
  await new Promise(setImmediate);
  assert.equal(prevented, 1);
  assert.equal(stops, 2);
  assert.equal(quits, 1);
});

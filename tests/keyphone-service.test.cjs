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
function dashboardHarness(t, phone, dialog = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-test-keyphone-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('wb-test-keyphone-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dir = path.resolve(__dirname, '../electron');
  const handler = new Map();
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, getVersion: () => '2.6.0', requestSingleInstanceLock: () => true,
    setPath() {}, setAppUserModelId() {}, whenReady: () => ({ then() {} }), quits: 0, quit() { this.quits++; },
  });
  const url = 'http://127.0.0.1:8799/';
  const frame = { url, parent: null };
  const webContents = { mainFrame: frame };
  const context = {
    __dirname: dir, Buffer, console, setTimeout, clearTimeout, setInterval,
    process: { env: { LOCALAPPDATA: root }, argv: [] },
    testWin: { isDestroyed: () => false, isVisible: () => true, isFocused: () => true, webContents },
    require: name => {
      if (name === 'electron') return { app, dialog, ipcMain: { handle: (channel, fn) => handler.set(channel, fn) } };
      if (name.endsWith('keyphone-service.js')) return { createService: () => phone };
      if (name.endsWith('settings.js')) return { read: () => ({}) };
      if (name === './migrate') return {};
      return require(name.startsWith('./') ? path.join(dir, name) : name);
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(dir, 'main.js'), 'utf8') +
    '\nregisterIpc();win=testWin;dashboardOrigin="http://127.0.0.1:8799";startEngine=()=>{};', context);
  const event = { senderFrame: frame, sender: webContents };
  let desktop, listener;
  const recipient = { textContent: "+12025550123", getClientRects: () => [1] };
  const input = { id: "sms-text", value: "", getClientRects: () => [1] };
  vm.runInNewContext(fs.readFileSync(path.join(dir, 'preload.js'), 'utf8'), {
    performance,
    window: { addEventListener: (type, fn) => { listener = fn; } },
    document: { hidden: false, getElementById: id => id === "sms-recipient" ? recipient : input },
    require: () => ({
      contextBridge: { exposeInMainWorld: (name, api) => { if (name === 'desktop') desktop = api; } },
      ipcRenderer: { invoke: (channel, ...args) => handler.get(channel)(event, ...args) },
    }),
  });
  return { handler, app, context, desktop, frame, url, webContents, event, win: context.testWin,
    press(text, trusted = true) { input.value = text; listener({key:"Enter", type:"keydown", target:input, isTrusted:trusted}); } };
}

test('Keyphone IPC belongs to the dashboard main frame and stops for shutdown even without capture', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let starts = 0, stops = 0, active = true;
  const fake = {
    active: () => active,
    start: () => { starts++; active = true; },
    stop: async () => { stops++; active = false; },
    request: async (action, fields) => ({ action, enabled: fields.enabled }),
  };
  const { handler, app, context, desktop, frame, url, webContents, event } = dashboardHarness(t, fake);
  const invoke = handler.get('wb:keyphone');
  for (const event of [{}, { senderFrame: frame, sender: {} },
    { senderFrame: { url, parent: frame }, sender: webContents },
    { senderFrame: { url }, sender: webContents }]) assert.throws(() => invoke(event, 'state'));
  for (frame.url of [url + 'media/file', 'http://127.0.0.1:3000/', 'https://example.org/'])
    assert.throws(() => invoke(event, 'state'));
  frame.url = url;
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
  assert.equal(app.quits, 1);
});

// All SMS tests use the in-memory PassThrough host. The dialog and IPC tests
// run the real main/preload scripts against that same host and a stub window.
const draft = Object.freeze({ recipient: '+12025550123', text: '  Test\nשלום 👋  ' });
const available = { paired: true, smsUpload: true, working: false, sending: false };
const flush = () => new Promise(resolve => setImmediate(resolve));
function replyState(host, overrides = {}) {
  const last = host.requests.at(-1);
  assert.equal(last.action, 'state');
  host.reply(last.id, { ...available, ...overrides });
}

test('file transfers require approval and stop a batch on the first refusal or cancellation', async t => {
  const { service, processes } = harness(t);
  service.start();
  const host = processes[0], progress = [];
  const batch = ['A','B','C'].map(name => ({ file: 'C:\\media\\' + name + '.jpg', mime: 'image/jpeg', bytes: 100 }));
  const send = (confirm = () => true) => service.sendFiles(batch, confirm, (n, total) => progress.push([n,total]));
  assert.match((await service.request('sendFile', batch[0])).error, /Invalid/);
  assert.match((await service.request('cancelFile')).error, /Invalid/);
  for (const info of [{ paired: false }, { working: true }, { sending: true }, { contactBusy: true }]) {
    const attempt = send(() => assert.fail('not ready'));
    replyState(host, info);
    assert.ok((await attempt).error);
  }
  const declined = send(name => { assert.equal(name, 'KP1'); return false; });
  replyState(host, { deviceName: 'KP1' });
  assert.equal((await declined).cancelled, true);
  assert.ok(host.requests.every(row => row.action === 'state'));
  const attempt = send();
  replyState(host);
  await flush();
  assert.equal(host.requests.at(-1).file, batch[0].file);
  assert.ok((await send()).error);
  host.reply(host.requests.at(-1).id, { offered: true });
  await flush();
  assert.equal(host.requests.at(-1).file, batch[1].file);
  host.reply(host.requests.at(-1).id, { error: 'declined' });
  assert.deepEqual(await attempt, { count: 1, error: 'declined' });
  assert.deepEqual(progress, [[0,3],[1,3]]);
  const cancelled = send();
  replyState(host);
  await flush();
  const packet = host.requests.at(-1);
  const stopping = service.stopFiles();
  assert.equal(host.requests.at(-1).action, 'cancelFile');
  host.reply(host.requests.at(-1).id, { stopped: true });
  await stopping;
  host.reply(packet.id, { error: 'unconfirmed' });
  assert.deepEqual(await cancelled, { stopped: true, count: 0 });
  assert.deepEqual(host.requests.filter(r => r.action === 'sendFile').map(r => r.file),
    [batch[0].file,batch[1].file,batch[0].file]);
});

test('SMS has no generic command and rejects invalid recipients or text before querying the host', async t => {
  const { service, processes } = harness(t);
  service.start();
  assert.match((await service.request('sendSms', draft)).error, /Invalid/);
  assert.match((await service.request('state', { ...draft, action: 'sendSms' })).error, /Invalid/);
  const invalid = [
    null, {}, ...[123456789, '8850', '0479000000', '+012345678', '+1234567', '+1234567890123456',
      '+12025550123\n', '+12025550123,+12025550124'].map(recipient => ({ ...draft, recipient })),
    ...[null, 42, '', ' \n ', 'x'.repeat(481), 'a\u0000b', '\u202eabc', 'a\r\nb', 'a\ud800',
      'abc\nEnD:MsG\nxyz'].map(text => ({ ...draft, text })),
  ];
  for (const item of invalid) assert.ok((await service.sendSms(item, () => assert.fail('unexpected prompt'))).error);
  assert.deepEqual(processes[0].requests, []);
});

test('only a ready KP1 and explicit approval of the exact text allow a send', async t => {
  const { service, processes } = harness(t);
  service.start();
  const host = processes[0];
  for (const state of [{ error: 'offline' }, { paired: false }, { paired: 'false' }, { smsUpload: false },
    { smsUpload: null }, { smsUpload: 'true' }, { working: true }, { sending: true }]) {
    const attempt = service.sendSms(draft, () => assert.fail('unexpected prompt'));
    replyState(host, state);
    assert.ok((await attempt).error);
  }
  for (const answer of [false, undefined, 1, 'yes']) {
    const attempt = service.sendSms(draft, () => answer);
    replyState(host);
    assert.deepEqual(await attempt, { cancelled: true });
  }
  const refused = service.sendSms(draft, () => { throw new Error('dialog closed'); });
  replyState(host);
  await assert.rejects(refused, /dialog closed/);
  assert.ok(host.requests.every(r => r.action === 'state'));
});

test('confirmation covers an immutable draft and the overlap guard lasts through the host reply', async t => {
  const { service, processes } = harness(t);
  service.start();
  const host = processes[0];
  const approval = Promise.withResolvers();
  const input = { ...draft, action: 'state', id: 123, confirmed: true };
  const prompts = [];
  const pending = service.sendSms(input, (...args) => { prompts.push(args); return approval.promise; });
  const overlap = async () => {
    const count = host.requests.length;
    assert.ok((await service.sendSms(draft, () => assert.fail('second prompt'))).error);
    assert.equal(host.requests.length, count);
  };
  input.recipient = '+12025550124';
  input.text = 'changed after request';
  await overlap();
  replyState(host);
  await flush();
  assert.deepEqual(prompts, [[draft.recipient, draft.text]]);
  assert.equal(host.requests.length, 1);
  await overlap();
  approval.resolve(true);
  await flush();
  assert.deepEqual(host.requests[1], { id: 2, action: 'sendSms', ...draft });
  await overlap();
  host.reply(2, { submitted: true });
  assert.deepEqual(await pending, { submitted: true });
  const next = service.sendSms(draft, () => false);
  replyState(host);
  assert.deepEqual(await next, { cancelled: true });
});

test('a replaced host cannot inherit a pending approval', async t => {
  const { service, processes } = harness(t);
  service.start();
  const decision = Promise.withResolvers();
  const attempt = service.sendSms(draft, () => decision.promise);
  replyState(processes[0]);
  await flush();
  processes[0].emit('close', 1);
  t.mock.timers.tick(1000);
  assert.equal(processes.length, 2);
  decision.resolve(true);
  assert.ok((await attempt).error);
  assert.deepEqual(processes[0].requests.map(r => r.action), ['state']);
  assert.deepEqual(processes[1].requests, []);
});

for (const interruption of ['crash', 'timeout']) {
  test('SMS ' + interruption + ' after submission warns to check Sent and never automatically resends', async t => {
    const { service, processes } = harness(t);
    service.start();
    const host = processes[0];
    const result = service.sendSms(draft, () => true);
    replyState(host);
    await flush();
    assert.deepEqual(host.requests.map(r => r.action), ['state', 'sendSms']);
    if (interruption === 'timeout') {
      t.mock.timers.tick(120000);
      assert.equal(host.stdin.writableEnded, true);
    }
    host.emit('close', 1);
    const reply = await result;
    assert.match(reply.error, /check sent/i);
    assert.equal(reply.submitted, undefined);
    t.mock.timers.tick(180000);
    assert.equal(processes.length, 2);
    assert.deepEqual(processes[1].requests, []);
  });
}

test('one trusted SMS gesture sends once without a second confirmation and only in a focused dashboard', async t => {
  const { service, processes } = harness(t);
  service.start();
  const host = processes[0], prompts = [];
  let respond = () => ({ response: 0 });
  const { handler, desktop, frame, webContents, win, url, context, press } = dashboardHarness(t, service, {
    showMessageBox: (parent, options) => {
      assert.equal(parent, win);
      prompts.push(options);
      return respond();
    },
  });
  const invoke = handler.get('wb:sendSms');
  assert.equal(typeof invoke, 'function');
  for (const event of [{}, { senderFrame: frame, sender: {} },
    { senderFrame: { url, parent: frame }, sender: webContents },
    { senderFrame: { url }, sender: webContents }]) assert.throws(() => invoke(event, draft));
  const direct = () => desktop.sendSms(draft.recipient, draft.text);
  const send = () => { press(draft.text); return direct(); };
  assert.equal((await direct()).cancelled, true);
  press(draft.text, false);
  assert.equal((await direct()).cancelled, true);
  press("other body");
  assert.equal((await direct()).cancelled, true);
  for (frame.url of [url + 'media/file', 'http://127.0.0.1:3000/', 'https://example.org/']) assert.throws(send);
  frame.url = url;
  assert.match((await desktop.keyphone('sendSms', draft)).error, /Invalid/);
  assert.deepEqual(host.requests, []);
  function trySending() {
    const result = send();
    replyState(host);
    return result;
  }
  for (const field of ['isVisible', 'isFocused']) {
    win[field] = () => false;
    assert.deepEqual(await trySending(), { cancelled: true });
    win[field] = () => true;
  }
  assert.equal(prompts.length, 0);
  const result = trySending();
  await flush();
  const sent = host.requests.at(-1);
  assert.deepEqual(sent, { action: 'sendSms', ...draft, id: sent.id });
  host.reply(sent.id, { submitted: true });
  assert.deepEqual(await result, { submitted: true });
  vm.runInNewContext('quitting=true;', context);
  assert.deepEqual(await trySending(), { cancelled: true });
  assert.equal(prompts.length, 0);
  assert.equal((await direct()).cancelled, true);
  assert.equal(host.requests.filter(r => r.action === 'sendSms').length, 1);
});

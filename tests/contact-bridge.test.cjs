'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

// Both halves of the desktop bridge run here. No Google account or phone
// is opened. Stop at the contact center and inspect only accepted requests.
function fixture(t) {
  const dir = path.resolve(__dirname, '../electron');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-contact-bridge-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const handlers = new Map(), listeners = {}, requests = [];
  const f = { requests, focused:true, hidden:false, time:0 };
  const frame = { url:'http://127.0.0.1:8799/' }, sender = { mainFrame:frame };
  const electron = {
    app: { isPackaged:true, getVersion:() => '2.19.0', setPath() {}, setAppUserModelId() {}, requestSingleInstanceLock:() => false, exit() {}, quit() {} },
    ipcMain: { handle:(key, fn) => handlers.set(key, fn) },
    contextBridge: { exposeInMainWorld:(_, api) => { f.call = api.contactBooks; } },
    ipcRenderer: { invoke:(key, ...args) => handlers.get(key)({ sender, senderFrame:frame }, ...args) },
  };
  const center = { request:(action, input) => { requests.push([action, input]); return { ok:true }; } };
  vm.runInNewContext(fs.readFileSync(path.join(dir, 'main.js'), 'utf8') +
    '\nwin=testWin;dashboardOrigin=originOf(win.webContents.mainFrame.url);registerIpc();', {
    __dirname:dir, console, Buffer, setTimeout, clearTimeout, setInterval, setImmediate,
    process: { env:{LOCALAPPDATA:root}, resourcesPath:root, argv:[] },
    testWin: { webContents:sender, isDestroyed:() => false, isVisible:() => true, isFocused:() => f.focused },
    require: name => {
      if (name === 'electron') return electron;
      if (name.endsWith('contact-center.js')) return { createCenter:() => center };
      if (name.endsWith('settings.js')) return { read:() => ({}) };
      if (name === './migrate') return {};
      return require(name.startsWith('./') ? path.join(dir, name) : name);
    },
  });
  vm.runInNewContext(fs.readFileSync(path.join(dir, 'preload.js'), 'utf8'), {
    window: { addEventListener(type, fn) { (listeners[type] ||= []).push(fn); } },
    document:f, performance: { now:() => f.time }, require:() => electron,
  });
  f.blur = () => listeners.blur.forEach(fn => fn());
  f.click = ({token, keys}, trusted = true, open = true) => {
    const button = {
      dataset: { token, keys:JSON.stringify(keys) }, getClientRects:() => [1],
      closest: selector => open && selector === 'dialog#book-confirm[open]',
    };
    const target = { closest: selector => selector.startsWith('#contact-approve') ? button : null };
    listeners.click.forEach(fn => fn({ target, type:'click', isTrusted:trusted }));
  };
  return f;
}

test('contact bridge forwards selected Google targets and opaque comparison keys only', async t => {
  const f = fixture(t), accountId = 'work';
  for (const action of ['plan','merge']) assert.ok((await f.call(action, {accountId})).ok);
  assert.ok((await f.call('merge')).ok);
  const keys = ['home-row','work-row'];
  assert.ok((await f.call('plan', {accountId,keys})).ok);
  assert.deepEqual(f.requests.at(-1), ['plan', { accountId,keys }]);
  for (const bad of [null, [], ['a'], ['a','a'], ['a',''], ['a',{}], Array.from({length:11}, (_,i) => String(i))])
    assert.ok((await f.call('plan', {accountId,keys:bad})).error);
  for (const action of ['plan','merge']) {
    assert.ok((await f.call(action, {accountId, email:'changed@example.test'})).error);
    assert.ok((await f.call(action, {accountId:''})).error);
  }
  for (const action of ['add','enrich','scheduled']) assert.ok((await f.call(action, {accountId})).error);
  f.focused = false;
  assert.ok((await f.call('plan', {accountId,keys})).error);
  assert.equal(f.requests.length, 4);
});

test('applying a preview requires the exact approved rows and one fresh click in Contacts', async t => {
  const f = fixture(t), selection = {token:'review', keys:['merged-person']};
  const blocked = async (input = selection) => assert.ok((await f.call('apply', input)).error);
  await blocked();
  f.click(selection, false); await blocked();
  f.click(selection, true, false); await blocked();
  f.click(selection); f.blur(); await blocked();
  f.click(selection); f.time += 1001; await blocked();
  f.click(selection); f.hidden = true; await blocked(); f.hidden = false;
  f.click(selection); await blocked({...selection, keys:['other']});
  f.click(selection); await blocked({...selection, token:'other'});
  f.click(selection); await blocked({...selection, accountId:'other'});
  await blocked();
  f.click(selection);
  assert.ok((await f.call('apply', selection)).ok);
  await blocked();
  assert.deepEqual(f.requests, [['apply',selection]]);
});

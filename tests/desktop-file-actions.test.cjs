'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const { createFileActions, writeFileDropList, FILE_CLIPBOARD_SCRIPT } = require('../electron/file-actions');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-file-actions-'));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    assert.ok(path.basename(root).startsWith('wb-file-actions-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const media = path.join(root, 'media'), cloud = path.join(root, 'cloud'), sibling = path.join(root, 'media-other');
  for (const directory of [media, cloud, sibling]) fs.mkdirSync(directory);
  const first = path.join(media, "offer [1] # résumé's.png"), second = path.join(cloud, 'video.mp4'), outside = path.join(sibling, 'private.txt');
  for (const file of [first, second, outside]) fs.writeFileSync(file, 'fixture');
  const writes = [], fileWrites = [];
  const actions = createFileActions({ getRoots: () => [media, cloud, path.join(root, 'disconnected')], writeText: text => writes.push(text), writeFiles: files => fileWrites.push(files), platform: 'win32' });
  return { root, media, cloud, first, second, outside, writes, fileWrites, actions };
}

test('desktop clipboard copies unique paths, encoded file links, and file references without reading their contents', async t => {
  const f = fixture(t), realFirst = fs.realpathSync(f.first), realSecond = fs.realpathSync(f.second);
  assert.deepEqual(await f.actions.copyPaths([f.first, f.second, f.first]), { ok: true, count: 2 });
  assert.equal(f.writes.pop(), [realFirst, realSecond].join('\r\n'));
  assert.deepEqual(await f.actions.copyFileLinks(f.first), { ok: true, count: 1 });
  assert.equal(f.writes.pop(), pathToFileURL(realFirst).href);
  assert.ok(pathToFileURL(realFirst).href.includes('%23'));
  assert.deepEqual(await f.actions.copyFiles([f.first, f.second]), { ok: true, count: 2 });
  assert.deepEqual(f.fileWrites, [[realFirst, realSecond]]);
});

test('sharing resolves archive IDs, validates the whole selection and never sends files to external URLs', async t => {
  const f = fixture(t), calls = [];
  const share = require('../electron/share-files').createSharing({
    validate: f.actions.validate, copyFiles: f.actions.copyFiles,
    get: async route => ({ preferred: new Map([
      ['/api/media/a%2Fb/where?preferred=1', f.first],
      ['/api/media/second/where?preferred=1', f.second],
      ['/api/media/other/where?preferred=1', f.outside],
    ]).get(route) }),
    picker: files => calls.push(files),
    openExternal: url => calls.push(url),
    keyphone: { sendFiles: async (files, confirm) => {
      if (await confirm('KP1')) calls.push(files);
    } },
  });
  const ui = { focused: () => true, confirm: (phone, names) => {
    assert.equal(phone, 'KP1');
    assert.deepEqual(names, [path.basename(f.first), path.basename(f.second)]);
    return true;
  } };
  const ids = ['a/b','second','a/b'];
  for (const action of ['windows','bluetooth','whatsapp','email']) {
    for (const bad of [[f.first], [], ['a/b',null], ['a/b','other'], ['a/b','missing']])
      assert.ok((await share(action, bad, ui)).error);
    assert.ok((await share(action, ids, { focused: () => false })).cancelled);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(f.fileWrites, []);
  const paths = [f.first,f.second].map(file => fs.realpathSync(file));
  await share('windows', ids, ui);
  assert.deepEqual(calls.pop(), paths);
  await share('bluetooth', ids, ui);
  assert.deepEqual(calls.pop(), paths.map((file,i) => ({file, mime:i ? 'video/mp4' : 'image/png', bytes:7})));
  for (const [action, url] of [['whatsapp','https://web.whatsapp.com/'], ['email','mailto:']]) {
    assert.equal((await share(action, ids, ui)).copied, true);
    assert.deepEqual(f.fileWrites.pop(), paths);
    assert.equal(calls.pop(), url);
  }
});

test('clipboard validation rejects the entire selection before writing if any file is invalid or outside the archive', async t => {
  const f = fixture(t);
  for (const targets of [[], [null], ['relative.png'], [f.first + '\0bad'], [f.media], [f.first, f.outside], [f.first, path.join(f.cloud, 'missing.png')], Array(1001).fill(f.first)]) {
    const result = await f.actions.copyPaths(targets);
    assert.equal(result.ok, false, JSON.stringify(targets));
    assert.equal(result.count, 0);
  }
  assert.deepEqual(f.writes, []);
});

test('clipboard validation follows links and rejects a directory junction escaping the archive', async t => {
  const f = fixture(t), junction = path.join(f.media, 'escape');
  fs.symlinkSync(path.dirname(f.outside), junction, process.platform === 'win32' ? 'junction' : 'dir');
  const result = await f.actions.copyFiles([path.join(junction, path.basename(f.outside))]);
  assert.equal(result.ok, false);
  assert.deepEqual(f.fileWrites, []);
});

test('drag offers all distinct originals to Electron together or rejects the entire group', async t => {
  const f = fixture(t), drags = [];
  const drag = targets => f.actions.dragFiles(targets, item => drags.push(item));
  const first = fs.realpathSync(f.first), second = fs.realpathSync(f.second);
  assert.deepEqual(await drag([f.first, f.second, f.first]), { ok: true, count: 2 });
  assert.deepEqual(await drag([f.second]), { ok: true, count: 1 });
  for (const invalid of [f.outside, f.media, path.join(f.cloud, 'gone.jpg')]) {
    assert.equal((await drag([f.first, invalid])).ok, false);
  }
  assert.deepEqual(drags, [{ file: first, files: [first, second] }, { file: second, files: [second] }]);
  assert.deepEqual(f.fileWrites, []);
});

test('unsupported file-paste platforms and OS clipboard failures return actionable errors instead of success', async t => {
  const f = fixture(t);
  const unix = createFileActions({ getRoots: () => [f.media], writeText() {}, platform: 'linux' });
  assert.match((await unix.copyFiles(f.first)).error, /Windows desktop/);
  const failed = createFileActions({ getRoots: () => [f.media], writeText: () => { throw Error('Clipboard busy'); } });
  assert.deepEqual(await failed.copyPaths(f.first), { ok: false, count: 0, error: 'Clipboard busy' });
});

test('Windows file attachment command is hidden and keeps Unicode, wildcard and shell-like names out of executable code', async () => {
  const files = ["C:\\media\\[one] résumé's $(whoami).png", 'P:\\archive\\תמונה.png'];
  let invocation, payload;
  await writeFileDropList(files, {
    systemRoot: 'C:\\Windows',
    execFile: (executable, args, options, callback) => {
      invocation = { executable, args, options };
      const stdin = new EventEmitter();
      stdin.end = value => { payload = value; queueMicrotask(() => callback(null, 'ok')); };
      return { stdin };
    },
  });
  assert.equal(invocation.executable, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(invocation.options.windowsHide, true);
  assert.equal(invocation.args.at(-1), FILE_CLIPBOARD_SCRIPT);
  assert.ok(invocation.args.includes('-STA'));
  assert.ok(FILE_CLIPBOARD_SCRIPT.includes('Set-Clipboard -LiteralPath $files'));
  assert.ok(!FILE_CLIPBOARD_SCRIPT.includes('whoami'));
  assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64').toString('utf8')), files);
  await assert.rejects(writeFileDropList(files, { execFile: (_exe, _args, _opts, callback) => { const stdin = new EventEmitter(); stdin.end = () => queueMicrotask(() => callback(Error('busy'), '')); return { stdin }; } }), /could not copy/);
});

test('Windows PowerShell preserves each attachment and rejects a different file list of the same size', { skip: process.platform !== 'win32' }, () => {
  // Exercise the shipped script with a private in-memory file drop, never the user's clipboard.
  const script = `
    Add-Type -AssemblyName System.Windows.Forms
    $drop = [Windows.Forms.DataObject]::new()
    function Set-TestClipboard([string[]]$LiteralPath) {
      $list = [Collections.Specialized.StringCollection]::new()
      $list.AddRange($LiteralPath)
      $drop.SetFileDropList($list)
    }
    function Get-TestClipboard {
      $paths = $drop.GetFileDropList()
      if ($env:WB_TEST_MISMATCH -eq '1') { $paths[0] = 'C:\\different.jpg' }
      $json = ConvertTo-Json -InputObject ([string[]]$paths) -Compress
      [Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
      return $paths
    }
    ${FILE_CLIPBOARD_SCRIPT.replaceAll('-Clipboard', '-TestClipboard')}`;
  const execute = (files, mismatch = false) => require('node:child_process').spawnSync(
    path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
    { windowsHide: true, encoding: 'utf8', timeout: 15000, env: { ...process.env, WB_TEST_MISMATCH: mismatch ? '1' : '0' },
      input: Buffer.from(JSON.stringify(files)).toString('base64') },
  );
  const files = ["C:\\media\\[one] résumé's $(whoami).png", 'P:\\archive\\תמונה.png', 'C:\\media\\third photo.jpg'];
  for (const selection of [files.slice(0, 1), files]) {
    const result = execute(selection);
    assert.equal(result.status, 0, result.stderr);
    const [payload, status] = result.stdout.trim().split(/\r?\n/);
    assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64').toString('utf8')), selection);
    assert.equal(status, 'ok');
  }
  const mismatch = execute(files, true);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /clipboard is unavailable/);
});

test('preload file actions require fresh drag and share gestures and reject out-of-scope paths', async t => {
  const f = fixture(t), handlers = new Map();
  const listeners = {}, drags = [];
  const frame = { url: 'http://127.0.0.1:8799/' };
  const dialogs = [], progress = [];
  const sender = { mainFrame: frame, startDrag: item => drags.push(item),
    isDestroyed: () => false, send: (...args) => progress.push(args) };
  const event = { sender, senderFrame: frame };
  const clipboard = { writeText: text => f.writes.push(text) };
  const electron = {
    dialog: { showMessageBox: async (_window, options) => { dialogs.push(options); return { response: dialogs.length === 1 ? 1 : 0 }; } },
    app: { isPackaged: true, getVersion: () => '2.1.1', setPath() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => false, exit() {}, quit() {} },
    ipcMain: { handle: (name, callback) => handlers.set(name, callback) }, clipboard,
    nativeImage: { createEmpty: () => ({ resize: () => 'icon' }), createFromPath: () => ({ resize: () => 'icon' }) },
    Notification: { isSupported: () => false },
  };
  const mainDirectory = path.resolve(__dirname, '../electron');
  vm.runInNewContext(fs.readFileSync(path.join(mainDirectory, 'main.js'), 'utf8') + '\nwin = testWindow; get = mockGet; dashboardOrigin = originOf(testWindow.webContents.mainFrame.url); registerIpc();', {
    testWindow: { webContents: sender, isDestroyed: () => false, isVisible: () => true, isFocused: () => true },
    mockGet: route => ({ preferred: route === '/api/media/photo/where?preferred=1' ? f.first : f.outside }),
    __dirname: mainDirectory, console, process: { env: { LOCALAPPDATA: f.root }, resourcesPath: f.root },
    setTimeout, clearTimeout, setInterval, setImmediate, Buffer,
    require: name => name === 'electron' ? electron
      : name.endsWith('keyphone-service.js') ? { createService: () => ({
        sendFiles: async (files, confirm, update) => {
          if (!await confirm('Test KP1')) return { cancelled: true };
          update(0, files.length);
          return { ok: true, count: files.length };
        },
      }) }
      : name === './updates' ? require('../electron/updates')
      : name === './migrate' ? { findOldInstall: () => null }
      : name.endsWith('src' + path.sep + 'settings.js') ? { read: () => ({ mediaRoot: f.media, cloudRoot: f.cloud }) }
      : require(name),
  });
  let desktop;
  vm.runInNewContext(fs.readFileSync(path.join(mainDirectory, 'preload.js'), 'utf8'), {
    window: { addEventListener: (type, fn) => { listeners[type] = fn; } }, document: { hidden: false }, performance,
    require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { desktop = value; } }, ipcRenderer: { invoke: (name, ...args) => handlers.get(name)(event, ...args) } }),
  });
  assert.deepEqual(await desktop.copyPaths([f.first]), { ok: true, count: 1 });
  assert.deepEqual(await desktop.copyFileLinks([f.second]), { ok: true, count: 1 });
  assert.equal((await desktop.copyFiles([f.outside])).ok, false);
  assert.equal(f.writes.length, 2);
  const gesture = { isTrusted: true, target: { closest: () => true } };
  listeners.dragstart({ ...gesture, isTrusted: false });
  assert.equal((await desktop.dragFiles([f.first])).ok, false);
  listeners.dragstart(gesture);
  listeners.mouseup();
  assert.equal((await desktop.dragFiles([f.first])).ok, false);
  listeners.dragstart(gesture);
  assert.equal((await desktop.dragFiles([f.first, f.outside])).ok, false);
  listeners.dragstart(gesture);
  assert.equal((await desktop.dragFiles([f.first, f.second])).count, 2);
  assert.equal((await desktop.dragFiles([f.first])).ok, false);
  assert.equal(drags.length, 1);
  assert.deepEqual(drags[0].files, [fs.realpathSync(f.first), fs.realpathSync(f.second)]);
  assert.throws(() => handlers.get('wb:dragFiles')({ ...event, senderFrame: { ...frame, parent: frame } }, [f.first]), /desktop bridge/);
  assert.throws(() => handlers.get('wb:shareFiles')({ ...event, senderFrame: { ...frame, parent: frame } }, 'bluetooth', ['photo']), /desktop bridge/);
  const option = { dataset: { shareVia: 'bluetooth', ids: '["photo"]' }, getClientRects: () => [1], closest: () => true };
  const click = () => listeners.click({ isTrusted:true, target:{ closest: sel => sel.includes('data-share-via') ? option : null } });
  const share = () => desktop.shareFiles('bluetooth', ['photo']);
  assert.equal((await share()).cancelled, true);
  click();
  assert.equal((await desktop.shareFiles('bluetooth', ['other'])).cancelled, true);
  assert.equal((await share()).cancelled, true);
  assert.equal(dialogs.length, 0);
  click();
  assert.equal((await share()).cancelled, true);
  assert.match(dialogs[0].message, /1 file to Test KP1/);
  assert.ok(dialogs[0].detail.includes(path.basename(f.first)) && !dialogs[0].detail.includes(f.root));
  assert.equal(dialogs[0].defaultId, dialogs[0].cancelId);
  assert.deepEqual(progress, []);
  click();
  assert.equal((await share()).count, 1);
  assert.deepEqual(progress, [['wb:shareProgress',0,1]]);
  assert.equal((await share()).cancelled, true);
});

'use strict';
// Opt in with "node tests/keyphone-native-smoke.cjs" after building the native host.
// Real Electron window, preload, IPC and JSON lines to a synthetic-only host.
// No live WhatsApp engine, phone profile, updater, login registration or tray.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');

if (!process.versions.electron) {
  assert.equal(process.platform, 'win32');
  assert.ok(fs.existsSync(path.resolve(__dirname, '../native/KeyphoneHost.exe')));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-keyphone-ipc-'));
  try {
    const { spawnSync } = require('node:child_process');
    const env = { ...process.env, LOCALAPPDATA: tmp, APPDATA: tmp, WB_HOME: path.join(tmp, 'WhatsBackUp'),
      WB_KEYPHONE_TEST: '1', WB_NO_WHATSAPP: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), ['--disable-background-networking', '--disable-component-update',
      '--disable-sync', '--disable-gpu', '--user-data-dir=' + path.join(tmp, 'browser'), __filename], {
      env, timeout: 40000, windowsHide: true, stdio: 'inherit',
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0);
    assert.equal(fs.readFileSync(path.join(tmp, 'outcome'), 'utf8'), 'passed');
    assert.equal(fs.existsSync(path.join(tmp, 'KeyphoneDesk')), false);
    console.log('Keyphone Electron IPC and native synthetic smoke passed');
  } finally {
    assert.equal(path.dirname(tmp), path.resolve(os.tmpdir()));
    assert.ok(path.basename(tmp).startsWith('wb-keyphone-ipc-'));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  }
} else {
  assert.equal(process.env.WB_KEYPHONE_TEST, '1');
  assert.equal(process.env.WB_NO_WHATSAPP, '1');
  assert.ok(path.basename(process.env.LOCALAPPDATA).startsWith('wb-keyphone-ipc-'));
  const { app, ipcMain, BrowserWindow } = require('electron');
  const { createRequire } = require('node:module');
  const vm = require('node:vm');
  const http = require('node:http');
  const dir = path.resolve(__dirname, '../electron');
  const localRequire = createRequire(path.join(dir, 'main.js'));
  const fakeApp = {
    isPackaged: false, getVersion: () => 'test', getPath: p => app.getPath(p),
    requestSingleInstanceLock: () => false, exit() {}, quit() {}, setPath() {}, setAppUserModelId() {},
  };
  app.whenReady().then(async () => {
    const server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!DOCTYPE html><html><body>Local test</body></html>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const testWindow = new BrowserWindow({ show: false, webPreferences: {
      preload: path.join(dir, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false,
    } });
    const service = vm.runInNewContext(fs.readFileSync(path.join(dir, 'main.js'), 'utf8') +
      '\nwin=testWindow;dashboardOrigin=origin;registerIpc();keyphone;', {
      __dirname: dir, testWindow, origin, console, process, Buffer, setTimeout, clearTimeout, setImmediate,
      require: name => name === 'electron' ? { app: fakeApp, ipcMain } : localRequire(name),
    });
    try {
      service.start();
      await testWindow.loadURL(origin);
      const checks = await testWindow.webContents.executeJavaScript(
        '(async () => { const call = window.desktop.keyphone; const state = await call("state");' +
        'if (state.pc !== "SAMPLE-PC") return false;' +
        'const [files, text] = await Promise.all([call("files"),call("messages",{query:"שלום"})]);' +
        'return state.paired && state.smsUpload && state.messages === 2 && !state.usb && files[0].name === "Sample.jpg" && ' +
        'text.length === 1 && text[0].Body === "שלום" && text[0].Name === "Example contact" && text[0].Id.length === 64 && (await call("usb",{enabled:true})).usb && ' +
        '(await call("state")).usb && !!(await call("unknown")).error; })()');
      assert.equal(checks, true);
      // This isolated --test-profile host cannot open a Bluetooth connection.
      // An invisible dashboard cannot display a trusted send confirmation.
      const draft = { recipient: '+12025550123', text: 'שלום' };
      assert.equal((await testWindow.webContents.executeJavaScript(
        'window.desktop.sendSms("+12025550123","שלום")')).cancelled, true);
      assert.equal((await service.request('sendSms', draft)).error, 'Invalid phone request.');
      assert.equal((await service.sendSms(draft, () => true)).submitted, true);
      const file = { file: 'C:\\Example\\Sunny שלום.jpg', mime: 'image/jpeg', bytes: 1777 };
      assert.ok((await service.request('sendFile', file)).error);
      assert.equal((await service.sendFiles([file], name => name === 'Example phone', () => {})).count, 1);
    } finally {
      await service.stop();
      testWindow.destroy();
      server.close();
    }
    assert.equal(service.active(), false);
    fs.writeFileSync(path.join(process.env.LOCALAPPDATA, 'outcome'), 'passed');
    app.exit(0);
  }).catch(error => { console.error(error.name, error.message); app.exit(1); });
}

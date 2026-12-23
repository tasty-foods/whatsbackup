'use strict';
// Real Electron window, DPAPI, engine utility process, MCP SDK client and
// synthetic-only KP1 host. Stand in for the consent dialog and remote relay.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { EventEmitter, once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');
const workspace = path.resolve(__dirname, '..');
const root = process.env.WB_SMOKE_RESOURCES ? path.resolve(process.env.WB_SMOKE_RESOURCES, 'app') : workspace;
if (!process.versions.electron) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-mcp-window-'));
  try {
    const home = path.join(tmp, 'WhatsBackUp');
    fs.mkdirSync(path.join(home, 'data'), { recursive: true });
    fs.writeFileSync(path.join(home, 'data/settings.json'), JSON.stringify({ setupComplete: true, autoUpdate: false }));
    const env = { ...process.env, LOCALAPPDATA: tmp, APPDATA: tmp, WB_HOME: home,
      WB_KEYPHONE_TEST: '1', WB_NO_WHATSAPP: '1', WA_CLOUD_DIR: '', WA_MIRROR_IMAGES: '' };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = require('node:child_process').spawnSync(require('electron'), [
      '--disable-background-networking', '--disable-component-update', '--disable-sync',
      '--disable-gpu', '--user-data-dir=' + path.join(tmp, 'browser'), __filename,
    ], { env, timeout: 60000, windowsHide: true, stdio: 'inherit' });
    if (result.error) throw result.error;
    assert.equal(result.status, 0);
    assert.ok(fs.existsSync(path.join(tmp, 'passed')));
    assert.equal(fs.existsSync(path.join(tmp, 'KeyphoneDesk')), false);
    console.log('WhatsBackUp MCP window, encryption, engine and KP1 IPC passed');
  } finally {
    assert.ok(path.basename(tmp).startsWith('wb-mcp-window-'));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  }
} else {
  const { app, BrowserWindow, safeStorage, ipcMain, utilityProcess } = require('electron');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const home = process.env.WB_HOME;
  assert.equal(process.env.WB_NO_WHATSAPP, '1');
  assert.equal(process.env.WB_KEYPHONE_TEST, '1');
  assert.ok(path.basename(path.dirname(home)).startsWith('wb-mcp-window-'));
  const keyphone = require(path.join(root, 'electron/keyphone-service')).createService({ platform: 'win32', env: process.env, root });
  const responses = [1, 0, 1, 1];
  let endpoint, killed = false;
  const connection = require(path.join(root, 'electron/mcp-connection')).createConnection({
    home, resources: process.env.WB_SMOKE_RESOURCES || path.join(root, 'build'), safeStorage, keyphone,
    dialog: { showMessageBox: async () => ({ response: responses.shift() }) },
    startClient: (_binary, _profile, msg) => {
      endpoint = msg;
      return Object.assign(new EventEmitter(), { kill() { killed = true; } });
    },
    check: async () => 'ready',
  });
  const wait = async fn => {
    for (let i = 0; i < 120; i++) { if (await fn()) return; await pause(100); }
    throw Error('Timed out waiting for ' + fn.toString());
  };
  app.whenReady().then(async () => {
    const socket = require('node:net').createServer();
    socket.listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
    const engine = utilityProcess.fork(path.join(root, 'src/index.js'), [], {
        env: { ...process.env, PORT: String(port), WB_VERSION: require(path.join(root, 'package.json')).version }, stdio: 'pipe',
    });
    const win = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: {
      preload: path.join(root, 'electron/preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    } });
    const js = code => win.webContents.executeJavaScript(code);
    const client = new Client({ name: 'desktop-test', version: '1' });
    try {
      let listening = false;
      engine.stdout.resume();
      engine.stderr.on('data', data => console.error(data.toString().slice(0, 300)));
      engine.on('message', msg => {
        if (msg.type === 'listening') { connection.attach(engine); listening = true; }
        if (msg.type === 'mcp-error') console.error('Engine could not start the listener');
        if (msg.type.startsWith('mcp-')) void connection.message(engine, msg);
      });
      ipcMain.handle('wb:mcp', (_, action, args) => connection.configure(action, args));
      const version = require(path.join(root, 'package.json')).version;
      ipcMain.handle('wb:info', () => ({ version, packaged: true }));
      ipcMain.handle('wb:updateStatus', () => ({ status: 'idle', current: version }));
      ipcMain.handle('wb:getStartup', () => false);
      ipcMain.handle('wb:keyphone', (_, action, input) => keyphone.request(action, input));
      const accountCalls = [];
      ipcMain.handle('wb:pcloudLinks', (_, action) => {
        accountCalls.push(action);
        return { connected: action === 'check', verified: action === 'check' };
      });
      keyphone.start();
      await wait(() => listening);
      await win.loadURL('http://127.0.0.1:' + port + '/');
      await wait(() => js('document.querySelector("#desk-services").textContent.includes("pCloud")'));
      await js('Find.ask("Am I connected to pCloud?")');
      await wait(() => js('document.querySelector("#desk-answer").textContent.includes("pCloud confirmed access")'));
      assert.ok(accountCalls.includes('state') && accountCalls.includes('check'));
      await js('document.querySelector("#desk-appearance").click(); document.querySelector("[data-mode=cobalt]").click()');
      await wait(() => js('document.documentElement.dataset.palette==="cobalt"'));
      assert.equal(await js('document.documentElement.dataset.theme'), 'dark');
      assert.equal(await js('document.querySelector("#set-uiTheme").value'), 'cobalt');
      await js('document.querySelector("#open-settings").click(); document.querySelector("#settab-mcp").click()');
      await wait(() => js('document.querySelector("#mcp-state").textContent==="Off"'));
      const shot = async name => {
        win.webContents.invalidate();
        await pause(500);
        assert.ok(await js('document.querySelector("#setpane-mcp").scrollWidth <= document.querySelector("#setpane-mcp").clientWidth + 1'));
        await win.webContents.capturePage();
        await pause(150);
        fs.writeFileSync(path.join(workspace, 'build/mcp-' + name + '.png'), (await win.webContents.capturePage()).toPNG());
      };
      await shot('desktop');
      win.setContentSize(410, 740);
      await js('document.documentElement.dataset.theme="dark"');
      await shot('narrow');
      win.setContentSize(1140, 740);
      await js('document.querySelector("#mcp-id").value="tunnel_00000000000000000000000000000000";' +
        'document.querySelector("#mcp-key").value="fake-fixture-value-only";' +
        'document.querySelector("#mcp-write").click();document.querySelector("#mcp-phone").click();' +
        'document.querySelector("#mcp-connect").click()');
      await wait(() => endpoint);
      assert.ok(!fs.readFileSync(path.join(home, 'chatgpt-connection.bin')).includes('fake-fixture'));
      await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), {
        requestInit: { headers: { 'X-WhatsBackUp-Session': endpoint.secret } },
      }));
      const { tools } = await client.listTools();
      assert.equal(tools.length, endpoint.count);
      assert.ok(tools.some(t => t.name === 'inspect_photo'));
      const call = (name, args = {}) => client.callTool({ name, arguments: args });
      const read = async (name, args) => {
        const r = await call(name, args);
        assert.ok(!r.isError, r.content[0].text);
        return JSON.parse(r.content[0].text);
      };
      assert.equal((await read('keyphone_status')).smsCount, 2);
      assert.equal((await call('keyphone_sms')).isError, true);
      const sms = await read('keyphone_sms', { query: 'שלום' });
      assert.equal(sms.items[0].text, 'שלום');
      assert.equal((await read('keyphone_files')).items[0].name, 'Sample.jpg');
      assert.equal(responses.length, 0);
      await wait(() => js('document.querySelector("#mcp-state").textContent==="Tunnel ready"'));
      await shot('connected');
      await js('window.confirm=()=>true;document.querySelector("#mcp-disconnect").click()');
      await wait(() => killed);
      assert.equal(fs.existsSync(path.join(home, 'chatgpt-connection.bin')), false);
      await wait(async () => {
        try { await fetch(endpoint.url); return false; } catch { return true; }
      });
      fs.writeFileSync(path.join(path.dirname(home), 'passed'), 'yes');
    } finally {
      connection.detach();
      await client.close().catch(() => {});
      engine.kill();
      await keyphone.stop();
      win.destroy();
    }
    app.exit(0);
  }).catch(error => { console.error(error); app.exit(1); });
}

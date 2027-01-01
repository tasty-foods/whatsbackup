'use strict';
// WhatsBackUp — desktop shell.
//
// The capture engine (Express + whatsapp-web.js + its own Chrome) runs in a
// utilityProcess so a crash there can't take the window with it; this process
// owns the window, the tray, startup registration, updates, and supervision.
const { app, BrowserWindow, BaseWindow, Tray, Menu, dialog, ipcMain, shell, session, Notification, nativeImage, safeStorage, utilityProcess } = require('electron');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { pathToFileURL, URL: NodeURL } = require('url');

const APP_NAME = 'WhatsBackUp';
const HOME = path.join(process.env.LOCALAPPDATA || app.getPath('appData'), APP_NAME);
fs.mkdirSync(HOME, { recursive: true });
// Set before anything requires src/paths.js: both this process and the engine
// must agree on where settings and data live.
process.env.WB_HOME = HOME;
app.setPath('userData', path.join(HOME, 'shell'));   // Electron's own cache, kept apart from user data
app.setAppUserModelId('be.tastyfoods.whatsbackup');  // Windows needs this for notifications + taskbar identity
// Take the lock before loading the engine, updater or native image dependencies.
// Double-clicks during an update must not create several half-started shells.
const ownsInstance = app.requestSingleInstanceLock();
if (!ownsInstance) app.exit(0);

const ROOT = path.join(__dirname, '..');
const RESOURCES = process.resourcesPath || ROOT;
const isPackaged = app.isPackaged;
const keyphone = require(path.join(__dirname, 'keyphone-service.js')).createService({
  root: ROOT, platform: process.platform, packaged: isPackaged, env: process.env,
  userHome: process.platform === 'win32' ? app.getPath('home') : null,
});
const mcp = require(path.join(__dirname, 'mcp-connection.js')).createConnection({
  home: HOME, resources: isPackaged ? RESOURCES : path.join(ROOT, 'build'), safeStorage, dialog, keyphone,
});

const settings = require(path.join(ROOT, 'src', 'settings.js'));
// Use Windows trust settings for desktop-only providers. No browser cookies or cached responses.
const desktopFetch = (url, options) => require('electron').net.fetch(url, { ...options, credentials: 'omit', cache: 'no-store' });
const phoneContacts = require(path.join(__dirname, 'phone-contacts.js')).createContacts({ home: HOME, settings, safeStorage, shell, keyphone, fetchImpl: desktopFetch });
const books = require(path.join(__dirname, 'contact-books.js')).createBooks({
  home:HOME, settings, safeStorage, shell, legacy:phoneContacts, fetchImpl:desktopFetch,
  pickClient:() => require(path.join(__dirname, 'personal-client.js')).pickClient(dialog, win),
});
const contactHistory = require(path.join(__dirname, 'contact-history.js')).createHistory({home:HOME, safeStorage});
const office = require(path.join(__dirname, 'controlgrid-contacts.js')).createOffice({
  home:HOME, safeStorage, session, BrowserWindow, parent:() => win,
});
const automatic = require(path.join(__dirname, 'phone-auto-copy.js')).createAutoCopy({ home:HOME, safeStorage, keyphone, books, history:contactHistory });
const contactCenter = require(path.join(__dirname, 'contact-center.js')).createCenter({
  home:HOME, safeStorage, shell, legacy:phoneContacts, keyphone, post, books, automatic, office, history:contactHistory,
});
const pcloudLinks = require(path.join(__dirname, 'pcloud-links.js')).createLinks({ home: HOME, safeStorage, shell, settings, get, fetchImpl: desktopFetch });
const spacePass = require(path.join(__dirname, 'space-pass.js')).createPass({
  home: HOME, settings, links:pcloudLinks, get: route => get(route, 120000),
  trashItem: file => shell.trashItem(file),
  releaseCopy: input => require(path.join(__dirname, 'pcloud-space.js')).releaseCopy(input),
  isOpen: () => !!win && !win.isDestroyed() && win.isVisible() && !quitting,
});
const migrate = require('./migrate');
const trayState = require(path.join(__dirname, 'tray-state'));
const { isInside } = require(path.join(__dirname, 'file-actions'));

let win = null;
let tray = null;
let child = null;
let childRestarts = 0;
let quitting = false;
let suspended = false;      // engine deliberately stopped (migration) — don't auto-restart
let serverPort = null;
let engineHasStarted = false;
let dashboardRequested = false;
let dashboardReady = Promise.resolve();
let notificationTarget = null;
let lastHealthy = true;
let restartTimer = null;    // pending crash-restart backoff timer, so it can be cancelled
let portConflict = 0;       // the port the engine can't bind — surface the dialog only once for it
let portQuestion = null;    // aborting it closes that dialog

// What the engine last said about itself, for the tray and the alerts.
let lastFailures = 0;       // downloads that failed in a row
let lastStorageOk = true;   // false while new files cannot be written to the media folder
let lastStorageError = '';
let lastLink = null;        // { status, needsRelink, disabled } — the WhatsApp link, when the engine reports it
let linkDownSince = 0;      // when the link was first seen not ready; 0 while it is ready
let healthSeen = false;     // this engine has answered a health check since it got ready
let healthMisses = 0;       // health checks in a row without an answer
let failedStarts = 0;       // engine exits in a row before it got ready, or soon after
let engineStartedAt = 0;
let slowStart = false;      // the engine has been starting for minutes
let lastWatchdogRestart = 0;
let healthTimer = null;     // the health check loop; null until the app is ready
let healthPolling = false;
let healthSoon = false;     // a check was asked for while one was running
const HEALTH_POLL_MS = 30000;
const HEALTH_FIRST_MS = 1500;                  // first look at an engine that just got ready
const HEALTH_MISSES_WARN = 3;                  // unanswered checks before the tray says so
const HEALTH_MISSES_RESTART = 20;              // ten minutes of silence before the engine is restarted
const WATCHDOG_GAP_MS = 60 * 60 * 1000;        // and never more often than this
const SETTLED_MS = 5 * 60 * 1000;              // an engine that lived this long since it got ready had started well
const START_SLOW_MS = 3 * 60 * 1000;           // not ready after this: say so
const START_KILL_MS = 15 * 60 * 1000;          // not ready after this: end it, the normal restart takes over
let dashboardUrl = null;    // where the dashboard lives right now
let dashboardOrigin = null; // its origin — the window may not leave it, and only it may use the bridge

// ---------- the shell's own log ----------
// An installed build has no console. What the shell sees of the engine — exit
// codes, restarts, the last lines it printed before dying — goes to a small
// file next to the engine's log, so there is something to send to support.
function fileLog(file) {
  return (level, ...args) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024) {
        fs.copyFileSync(file, file + '.previous');
        fs.writeFileSync(file, '');
      }
      fs.appendFileSync(file, new Date().toISOString() + ' [' + level + '] ' + args.map(String).join(' ') + '\n');
    } catch (_) {} // A locked log must not break the app.
  };
}
const shellLog = fileLog(path.join(HOME, 'logs', 'shell.log'));

// ---------- the program folder ----------
// An update removes the program folder and everything in it. Media kept there
// would go with it, so the engine refuses such a folder and updates wait while
// one is still configured.
const installFolder = () => (isPackaged && process.execPath ? path.dirname(process.execPath) : '');
function foldersAtRisk() {
  const dir = installFolder();
  if (!dir) return [];
  const s = settings.read();
  return [s.mediaRoot, s.cloudRoot].filter(v => typeof v === 'string' && v.trim() && isInside(dir, v));
}
function updateBlocked() {
  const risky = foldersAtRisk();
  return risky.length
    ? `Updates are on hold. ${risky.join(' and ')} is inside the WhatsBackUp program folder, and an update replaces that folder. Choose another folder in Settings - Where, move your files there, then restart the app.`
    : null;
}

// ---------- the Chrome we ship ----------
// Packaged builds carry their own Chrome so the target machine needs nothing
// installed; from source, puppeteer uses whatever it downloaded.
function bundledChrome() {
  if (!isPackaged) return null;
  const base = path.join(RESOURCES, 'chromium');
  const stack = [base];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name.toLowerCase() === 'chrome.exe') return p;
    }
  }
  return null;
}

// ---------- icons ----------
function icon(name) {
  for (const dir of [path.join(RESOURCES, 'icons'), path.join(ROOT, 'build', 'icons')]) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return nativeImage.createFromPath(p);
  }
  return nativeImage.createEmpty();
}

// ---------- trusting the network's own certificate authority ----------
// Plenty of machines sit behind software that inspects HTTPS — a school or
// company filter, some antivirus. It re-signs every certificate with a root of
// its own, which Windows is told to trust. Electron carries its own certificate
// store and never asks Windows, so to the engine every request to an AI
// provider looks like a forgery and dies as UNABLE_TO_GET_ISSUER_CERT_LOCALLY —
// which reads, wrongly, like the provider being broken.
//
// So: export what Windows trusts to a PEM once, and point the engine's Node at
// it. Cached for a week, because it changes about never, and failure here is
// non-fatal — a machine with no interception works either way.
const CA_BUNDLE = path.join(HOME, 'system-roots.pem');
const CA_MAX_AGE = 7 * 24 * 3600 * 1000;

let caRenewing = false;

function refreshCaBundle() {
  const target = CA_BUNDLE + '.new';
  const ps = '$out = @(); Get-ChildItem Cert:\\LocalMachine\\Root, Cert:\\CurrentUser\\Root '
    + '-ErrorAction SilentlyContinue | Sort-Object Thumbprint -Unique | ForEach-Object { '
    + "$out += '-----BEGIN CERTIFICATE-----'; "
    + "$out += [Convert]::ToBase64String($_.RawData, 'InsertLineBreaks'); "
    + "$out += '-----END CERTIFICATE-----' }; "
    // The path is handed over beside the command, not in it: a user name may
    // hold a quote, and PowerShell knows several kinds.
    + 'Set-Content -LiteralPath $env:WB_CA_TARGET -Value $out -Encoding ascii';
  const command = ['powershell', ['-NoProfile', '-NonInteractive', '-Command', ps],
    { timeout: 30000, windowsHide: true, env: { ...process.env, WB_CA_TARGET: target } }];
  // Put in place in one step: an engine that is starting never reads half a file.
  const place = () => {
    const size = fs.statSync(target).size;
    if (size <= 1000) throw new Error('the export came out empty');
    fs.renameSync(target, CA_BUNDLE);
    console.log('[ca] exported the system certificate roots (' + Math.round(size / 1024) + ' KB)');
  };
  const failed = (e) => {
    console.error('[ca] could not export system roots:', e.message);
    try { fs.rmSync(target, { force: true }); } catch (_) {}
  };
  try {
    fs.mkdirSync(path.dirname(CA_BUNDLE), { recursive: true });
    const st = fs.existsSync(CA_BUNDLE) ? fs.statSync(CA_BUNDLE) : null;
    if (st && st.size > 1000) {
      // Seconds of work that nobody has to wait for: an old copy will do until then.
      if (Date.now() - st.mtimeMs >= CA_MAX_AGE && !caRenewing) {
        caRenewing = true;
        require('child_process').execFile(...command, (error) => {
          caRenewing = false;
          try { if (error) throw error; place(); } catch (e) { failed(e); }
        });
      }
      return CA_BUNDLE;
    }
    require('child_process').execFileSync(...command);
    place();
    return CA_BUNDLE;
  } catch (e) {
    caRenewing = false;
    failed(e);
    return fs.existsSync(CA_BUNDLE) ? CA_BUNDLE : null;
  }
}

// ---------- capture engine ----------
function startEngine() {
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (child) return;   // never run two engines at once — they'd fight over the port and the session folder
  const chrome = bundledChrome();
  const env = {
    ...process.env,
    WB_HOME: HOME,
    WB_VERSION: app.getVersion(),
  };
  // The engine refuses a media or cloud folder inside the program folder.
  if (installFolder()) env.WB_INSTALL_DIR = installFolder();
  // Node reads this at startup, so it has to be in place before the fork.
  const caBundle = refreshCaBundle();
  if (caBundle) env.NODE_EXTRA_CA_CERTS = caBundle;
  if (chrome) env.WB_CHROME = chrome;

  child = utilityProcess.fork(path.join(ROOT, 'src', 'index.js'), [], {
    env,
    stdio: 'pipe',
    // Trust the Windows certificate store as well as Node's bundled roots, so
    // an AI provider stays reachable on a network that inspects HTTPS.
    execArgv: ['--use-system-ca'],
  });
  let listenedAt = 0;          // when this engine got ready; 0 until it did
  const tail = [];             // the last lines it printed, for the log if it dies
  engineStartedAt = Date.now();
  slowStart = false;
  healthSeen = false;
  healthMisses = 0;

  // The engine logs to its own rotating file; mirror to stdout for `npm run dev`.
  if (child.stdout) child.stdout.on('data', (d) => process.stdout?.write(d));
  if (child.stderr) child.stderr.on('data', (d) => {
    process.stderr?.write(d);
    for (const line of String(d).split(/\r?\n/)) {
      if (!line.trim()) continue;
      tail.push(line.slice(0, 2000));
      if (tail.length > 40) tail.shift();
    }
  });

  const owner = child;
  child.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (typeof msg.type === 'string' && msg.type.startsWith('mcp-')) {
      void mcp.message(owner, msg);
      return;
    }
    const vaultFields = { 'gmail-vault':'gmailTokensEnc', 'googlephotos-vault':'googlePhotosTokensEnc',
      'googledrive-vault':'googleDriveTokensEnc', 'dropbox-vault':'dropboxTokensEnc' };
    if(Object.hasOwn(vaultFields, msg.type)) {
      const type=msg.type,field=vaultFields[type];
      require('./gmail-vault').createVault({settings,safeStorage,field})(msg.action,msg.tokens).then(result=>{try{child?.postMessage({type:type+'-done',id:msg.id,...result});}catch(_){}}).catch(()=>{try{child?.postMessage({type:type+'-done',id:msg.id,ok:false,error:'Secure Google credential storage failed.'});}catch(_){}});
      return;
    }
    if (msg.type === 'archive-activity') {
      if (child === owner && !quitting) activity(msg.counts);
      return;
    }
    if (msg.type === 'listening') {
      listenedAt = Date.now();
      if (failedStarts) shellLog('info', 'capture engine is running again on port ' + msg.port);
      portConflict = 0;
      portQuestion?.abort();
      sendAiKey();
      engineListening(msg.port);
      mcp.attach(owner);
    }
    // The engine has no image decoder of its own: a utilityProcess gets only
    // { net, systemPreferences } out of require('electron'). Chromium's is here,
    // so shrinking a photo before it is sent to a vision model happens here and
    // the result goes straight back. A failure answers ok:false rather than
    // going quiet, so the engine falls back to the original bytes instead of
    // waiting out its timeout.
    if (msg.type === 'shrink') {
      let reply = { type: 'shrunk', id: msg.id, ok: false };
      try {
        const img = nativeImage.createFromBuffer(Buffer.from(msg.data));
        const size = img.getSize();
        const max = Math.max(64, Math.min(4096, msg.max || 1024));
        const longest = Math.max(size.width, size.height);
        if (!img.isEmpty() && longest > max) {
          const scaled = size.width >= size.height
            ? img.resize({ width: max, quality: 'good' })
            : img.resize({ height: max, quality: 'good' });
          const jpeg = scaled.toJPEG(82);
          if (jpeg && jpeg.length) reply = { type: 'shrunk', id: msg.id, ok: true, data: new Uint8Array(jpeg) };
        }
      } catch (_) {}
      try { child.postMessage(reply); } catch (_) {}
    }
    // A perceptual fingerprint of a picture (difference hash over a 9x8
    // grey version), so the engine can tell "the same design, edited" from
    // "a different picture" without sending anything anywhere.
    if (msg.type === 'fingerprint') {
      let reply = { type: 'fingerprint-done', id: msg.id, ok: false };
      try {
        const img = nativeImage.createFromBuffer(Buffer.from(msg.data));
        const size = img.getSize();
        if (!img.isEmpty()) {
          const small = img.resize({ width: 9, height: 8, quality: 'good' });
          const bmp = small.toBitmap();                       // BGRA, 9x8
          const gray = new Uint8Array(72);
          for (let i = 0; i < 72; i++) gray[i] = Math.round(0.114 * bmp[i * 4] + 0.587 * bmp[i * 4 + 1] + 0.299 * bmp[i * 4 + 2]);
          let bits = '';
          for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += gray[y * 9 + x] > gray[y * 9 + x + 1] ? '1' : '0';
          let hex = '';
          for (let i = 0; i < 64; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
          reply = { type: 'fingerprint-done', id: msg.id, ok: true, hash: hex, width: size.width, height: size.height };
        }
      } catch (_) {}
      try { child.postMessage(reply); } catch (_) {}
    }
    // Frames out of a video, drawn by a hidden window — the fallback for a
    // clip the engine's own ffmpeg could not read. One at a time, with a deadline.
    if (msg.type === 'frames') {
      extractFrames(msg.file, msg.count || 3, msg.max || 768)
        .then((frames) => { try { child.postMessage({ type: 'frames-done', id: msg.id, ok: !!(frames && frames.length), frames: frames || [] }); } catch (_) {} })
        .catch(() => { try { child.postMessage({ type: 'frames-done', id: msg.id, ok: false }); } catch (_) {} });
    }
    if (msg.type === 'restart-requested') restartEngine();
    if (msg.type === 'port-in-use') {
      shellLog('error', `port ${msg.port} is already in use, so the dashboard cannot start`);
      if (portConflict !== msg.port) {
        portConflict = msg.port;
        portTaken(msg.port).catch(e => shellLog('error', 'the port question failed: ' + e.message));
      }
    }
  });

  child.on('exit', (code) => {
    mcp.detach();
    child = null;
    serverPort = null;
    healthSeen = false;
    lastLink = null;            // whatever the old engine said about the link is stale now
    if (quitting || suspended) { shellLog('info', `capture engine stopped (code ${code})`); return; }
    // Getting ready proves little: an engine that dies a moment later, every
    // time, is as broken as one that never starts.
    const settled = listenedAt > 0 && Date.now() - listenedAt >= SETTLED_MS;
    if (settled) { failedStarts = 0; childRestarts = 0; } else failedStarts++;
    // Back off so a permanently broken engine doesn't spin the CPU.
    const delay = Math.min(60000, 2000 * Math.pow(2, childRestarts));
    childRestarts++;
    console.error(`[shell] capture engine exited (code ${code}) — restarting in ${Math.round(delay / 1000)}s`);
    shellLog('error', `capture engine exited (code ${code})${settled ? '' : listenedAt ? ' soon after it was ready' : ' before it was ready'} - restarting in ${Math.round(delay / 1000)}s`);
    if (code !== 0 && tail.length) shellLog('error', 'the last lines the engine printed:\n' + tail.join('\n'));
    announce();
    if (restartTimer) clearTimeout(restartTimer);
    // Re-check state when the timer fires, not just when it's set: a migration
    // may have suspended the engine during the backoff window, and launching it
    // then would run Chrome onto the session folder mid-copy.
    restartTimer = setTimeout(() => { restartTimer = null; if (!quitting && !suspended) startEngine(); }, delay);
  });
}

// ---------- the port is taken ----------
// True only when the answer shows that it is another program. Silence may be a
// frozen copy of WhatsBackUp, and two engines must never share one WhatsApp session.
function otherProgramOn(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 3000 }, (res) => {
      let page = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { page += c; if (page.length > 2e6) req.destroy(); });
      res.on('end', () => resolve(!/whatsbackup|whatsapp/i.test(page)));
      res.on('error', () => resolve(false));
      res.on('close', () => resolve(false));   // after 'end' this changes nothing
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => req.destroy());
  });
}

// Why nothing can listen on a port, or null when it is free. EACCES: Windows
// keeps it for itself (Hyper-V, WSL). A second WhatsBackUp gives EADDRINUSE.
function portError(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', (e) => resolve(e.code || e.message));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(null)));
  });
}

// Reserved ranges are a hundred wide and lie side by side, so look well past them.
async function freePort(from) {
  const last = Math.min(65535, from + 1000);
  for (let port = Math.max(1024, from); port <= last; port++) if (!await portError(port)) return port;
  return null;
}

async function portTaken(port) {
  const reserved = await portError(port) === 'EACCES';
  const message = `Port ${port} is ${reserved ? 'reserved by Windows' : 'already in use'}, so the dashboard can't start.`;
  const detail = reserved ? 'Restarting Windows can free it.' : 'Close the other copy of WhatsBackUp or the program that uses this port. Then right-click the WhatsBackUp tray icon and choose Try again now.';
  // A port given from outside goes before the one in Settings, so saving another would not help.
  const free = !process.env.PORT && (reserved || await otherProgramOn(port)) ? await freePort(port + 1) : null;
  if (portConflict !== port || quitting) return;
  if (!free) return dialog.showErrorBox(APP_NAME, message + '\n\n' + detail);
  const question = portQuestion = new AbortController();
  const { response } = await dialog.showMessageBox({
    type: 'error', title: APP_NAME, message,
    detail: detail + `\n\nOr let WhatsBackUp use port ${free} from now on. You can change it later in Settings.`,
    buttons: ['Close', `Use port ${free} instead`], defaultId: 0, cancelId: 0, noLink: true, signal: question.signal,
  });
  if (response !== 1 || question.signal.aborted || quitting || suspended) return;
  try { settings.write({ port: free }); }
  catch (e) { return dialog.showErrorBox(APP_NAME, e.message); }
  shellLog('info', `the owner chose port ${free} instead of ${port}`);
  failedStarts = childRestarts = 0;
  startEngine();
  updateTray();
}

let restartWork=null;
function restartEngine() {
  return restartWork ||= stopEngine().then(()=>{suspended=false;if(!quitting)startEngine();}).finally(()=>{restartWork=null;});
}

// Stop the engine and wait for it to actually be gone. Chrome takes a moment to
// release the session folder, hence the grace period after exit.
//
// The engine is asked first and gets time to close its browsers properly: a
// WhatsApp profile cut off in mid-write is how a link ends up asking for a new
// QR code. It answers within 10 seconds; the grace below allows a little more.
const STOP_GRACE_MS = 12000;   // wait this long for the engine's "ready to stop"
const STOP_CAP_MS = 20000;     // never hang the UI on a stuck child
function stopEngine() {
  mcp.detach();
  return new Promise((resolve) => {
    // Set suspended (and cancel any pending crash-restart) up front, even if the
    // engine already died — otherwise a restart timer armed before this call
    // could relaunch it while a migration copies over the session folder.
    suspended = true;
    failedStarts = childRestarts = 0;             // stopped on purpose: what comes next starts with a clean slate
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (!child) return resolve();
    const c = child;
    const done = () => setTimeout(resolve, 1500);
    c.once('exit', done);
    let killed=false;
    const finishStop=()=>{if(killed)return;killed=true;c.removeListener('message',onPrepared);clearTimeout(grace);try{c.kill();}catch(_){done();}};
    const onPrepared=msg=>{if(msg?.type==='prepared-stop')finishStop();};
    const grace=setTimeout(finishStop,STOP_GRACE_MS);grace.unref?.();
    c.on('message',onPrepared);c.once('exit',()=>{clearTimeout(grace);c.removeListener('message',onPrepared);});
    try { c.postMessage({type:'prepare-stop'}); } catch (_) { finishStop(); }
    setTimeout(() => resolve(), STOP_CAP_MS);     // never hang the UI on a stuck child
  });
}

// ---------- video frames for the engine ----------
// A hidden window that loads nothing remote: it is handed a local file path,
// seeks a <video> to a few moments and hands back JPEG frames. Reuse it during
// a burst, then release Chromium's decoder and renderer while it's idle.
let framesWin = null;
let framesReady = null;
let framesIdleTimer = null;
let framesQueue = Promise.resolve();
const FRAMES_TIMEOUT_MS = 40000;
const FRAMES_IDLE_MS = 5000;

function framesWindow() {
  if (framesWin && !framesWin.isDestroyed()) return framesWin;
  framesWin = new BrowserWindow({
    show: false, width: 800, height: 600,
    webPreferences: {
      offscreen: true, backgroundThrottling: false,
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      // The page is our own data: URL and the only thing it loads is the
      // local file it is asked for; file:// from a data: page needs this.
      webSecurity: false,
    },
  });
  framesWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  framesWin.webContents.on('will-navigate', (e) => e.preventDefault());   // it shows one page of ours and never leaves it
  framesWin.webContents.setFrameRate(5);
  framesReady = framesWin.loadURL('data:text/html,<!doctype html><title>frames</title>');
  return framesWin;
}

function closeFramesWindow(w) {
  if (framesWin !== w) return;
  clearTimeout(framesIdleTimer);
  framesIdleTimer = null;
  framesWin = framesReady = null;
  if (!w.isDestroyed()) w.destroy();
}

function extractFrames(file, count, max) {
  const run = async () => {
    if (quitting || !file || !fs.existsSync(file)) return null;
    clearTimeout(framesIdleTimer);
    framesIdleTimer = null;
    const w = framesWindow();
    const url = pathToFileURL(file).href;
    const script = `(async () => {
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'auto';
      v.src = ${JSON.stringify(url)};
      await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = () => rej(new Error('cannot decode')); setTimeout(() => rej(new Error('metadata timeout')), 15000); });
      let d = isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
      // A clip recorded without a length header reports Infinity until it is
      // seeked past its end; then it knows.
      if (!d) { v.currentTime = 1e9; await new Promise((r) => { v.onseeked = r; setTimeout(r, 3000); }); d = isFinite(v.duration) ? v.duration : 0; }
      const want = ${Math.max(1, Math.min(6, count))};
      let times = d <= 1.5 ? [Math.min(0.3, d / 2)] : want === 1 ? [Math.min(1.0, d * 0.1)] : Array.from({ length: want }, (_, i) => Math.min(d - 0.2, 0.6 + (d - 1.2) * i / (want - 1)));
      const scale = Math.min(1, ${Math.max(1, Math.min(4096, Number(max) || 768))} / Math.max(v.videoWidth || 1, v.videoHeight || 1));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round((v.videoWidth || 320) * scale)); c.height = Math.max(1, Math.round((v.videoHeight || 240) * scale));
      const ctx = c.getContext('2d');
      const out = [];
      for (const t of times) {
        await new Promise((res, rej) => { v.onseeked = res; v.onerror = () => rej(new Error('seek failed')); v.currentTime = t; setTimeout(res, 6000); });
        ctx.drawImage(v, 0, 0, c.width, c.height);
        out.push(c.toDataURL('image/jpeg', 0.8).split(',')[1]);
      }
      v.removeAttribute('src'); v.load();
      return out;
    })()`;
    let deadline;
    try {
      const result = await Promise.race([
        framesReady.then(() => w.webContents.executeJavaScript(script, true)),
        new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('frames timeout')), FRAMES_TIMEOUT_MS); }),
      ]);
      framesIdleTimer = setTimeout(() => closeFramesWindow(w), FRAMES_IDLE_MS);
      framesIdleTimer.unref();
      return (result || []).map((b64) => new Uint8Array(Buffer.from(b64, 'base64')));
    } catch (error) {
      closeFramesWindow(w);
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  };
  const job = framesQueue.then(run, run);
  framesQueue = job.catch(() => {});
  return job;
}

// ---------- window ----------
const DASHBOARD_IDLE_MS = 30000;
let dashboardSession = null, dashboardBounds = null;

const originOf = (address) => { try { return new NodeURL(String(address)).origin; } catch (_) { return null; } };

// Links that leave the dashboard open in the real browser or the mail app.
// Nothing else: a page must not be able to start another program by naming it.
function openExternally(address) {
  let protocol = '';
  try { protocol = new NodeURL(String(address)).protocol; } catch (_) { return false; }
  if (protocol !== 'http:' && protocol !== 'https:' && protocol !== 'mailto:') return false;
  shell.openExternal(String(address));
  return true;
}

function engineListening(port) {
  serverPort = port;
  dashboardUrl = `http://127.0.0.1:${port}/`;
  dashboardOrigin = originOf(dashboardUrl);
  const showOnLaunch = !engineHasStarted && !(settings.read().startMinimized && process.argv.includes('--hidden'));
  engineHasStarted = true;
  updateTray();
  if (healthTimer) watchHealth(HEALTH_FIRST_MS);   // ask the new engine how it is doing straight away
  // A window left open across a port change still points at the old address,
  // where nothing answers any more. Bring it along.
  if (win && !win.isDestroyed() && originOf(win.webContents.getURL()) !== dashboardOrigin) {
    dashboardReady = win.loadURL(dashboardUrl).catch(error => console.warn('[dashboard]', error.message));
  }
  // A hidden launch and an engine restart can both run without a dashboard.
  if (showOnLaunch || dashboardRequested) openWindow();
}

function watchDashboardIdle(w) {
  let timer, generation = 0;
  const cancel = () => {
    clearTimeout(timer);
    generation++;
  };
  const inactive = () => !quitting && !w.isDestroyed() && (!w.isVisible() || w.isMinimized());
  const schedule = () => {
    cancel();
    const scheduled = generation;
    timer = setTimeout(async () => {
      if (!inactive()) return;
      const url = dashboardUrl;
      // Not showing the dashboard at all: there is nothing to save, let it go.
      if (originOf(w.webContents.getURL()) !== dashboardOrigin) {
        dashboardBounds = { ...w.getNormalBounds(), maximized: w.isMaximized() };
        w.destroy();
        return;
      }
      if (w.webContents.getURL() !== url) { schedule(); return; }
      let snapshot;
      try { snapshot = await w.webContents.executeJavaScript('window.DashboardResume?.snapshot()'); }
      catch (_) { /* Page is reloading or closing. Recheck on the next idle interval. */ }
      if (scheduled !== generation || !inactive()) return;
      if (snapshot === undefined || snapshot?.stayOpen) { schedule(); return; }
      dashboardSession = snapshot;
      dashboardBounds = { ...w.getNormalBounds(), maximized: w.isMaximized() };
      w.destroy();
    }, DASHBOARD_IDLE_MS);
    timer.unref();
  };
  w.on('hide', schedule);
  w.on('minimize', schedule);
  w.on('show', cancel);
  w.on('restore', cancel);
  w.once('closed', cancel);
}

function openWindow() {
  if (quitting) return;
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (notificationTarget) deliverNotification(win);
    return;
  }
  if (!serverPort) { dashboardRequested = true; return; }
  dashboardRequested = false;
  const url = dashboardUrl = `http://127.0.0.1:${serverPort}/`;
  dashboardOrigin = originOf(url);
  const { maximized, ...bounds } = dashboardBounds || {};
  const snapshot = dashboardSession;

  const w = win = new BrowserWindow({
    width: 1280, height: 860, ...bounds, minWidth: 900, minHeight: 600,
    show: false,
    backgroundColor: settings.read().uiTheme === 'light' ? '#f7f8f5' : '#0b0f0e',
    title: APP_NAME,
    icon: icon('app.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  watchDashboardIdle(w);
  // The window shows the dashboard and nothing else. A file dropped on it, a
  // link without a new-tab mark or a redirect would otherwise replace the
  // dashboard with a page that inherits the desktop bridge and has no way back.
  w.webContents.on('will-navigate', (event, target) => {
    const to = event.url || target;
    if (originOf(to) === dashboardOrigin) return;
    event.preventDefault();
    openExternally(to);          // a web or mail link still opens, outside
  });
  w.webContents.on('will-redirect', (event, target) => {
    if (originOf(event.url || target) !== dashboardOrigin) event.preventDefault();
  });
  // Closed to the tray means out of sight: nothing in it should still be heard.
  w.on('hide', () => w.webContents.setAudioMuted(true));
  w.on('show', () => w.webContents.setAudioMuted(false));
  w.once('closed', () => { if (win === w) win = null; });
  w.once('ready-to-show', () => {
    if (maximized) w.maximize();
    w.show();
  });
  dashboardReady = w.loadURL(url).then(async () => {
    if (snapshot && !w.isDestroyed() && w.webContents.getURL() === url) {
      await w.webContents.executeJavaScript(`window.DashboardResume?.restore(${JSON.stringify(snapshot)})`);
      if (dashboardSession === snapshot) dashboardSession = null;
    }
  }).catch(error => { if (!w.isDestroyed()) console.warn('[dashboard]', error.message); });
  if (notificationTarget) deliverNotification(w);

  // Links to anywhere else open in the real browser, never in this window.
  w.webContents.setWindowOpenHandler(({ url }) => { openExternally(url); return { action: 'deny' }; });

  w.on('close', (e) => {
    if (quitting || !settings.read().closeToTray) return;
    e.preventDefault();
    w.hide();
    notifyOnce('closeToTray', APP_NAME, 'Still running in the background - find it in the system tray.');
  });
}

// ---------- tray ----------
// The facts the tray is drawn from. Until a freshly started engine has
// answered its first health check the link counts as connecting: that is what
// it is doing, and "Capturing" would be a guess.
function trayFacts() {
  const engineUp = !!child && serverPort !== null;
  const link = lastLink;
  return {
    engineUp,
    failedStarts,
    slowStart,
    unresponsive: healthMisses >= HEALTH_MISSES_WARN,
    status: link ? link.status : (engineUp && healthTimer && !healthSeen ? 'starting' : undefined),
    needsRelink: !!(link && link.needsRelink),
    linkDisabled: !!(link && link.disabled),
    healthy: lastHealthy,
    storageOk: lastStorageOk,
    downMs: linkDownSince ? Math.max(0, Date.now() - linkDownSince) : 0,
  };
}

let trayKey;
function updateTray() {
  const facts = trayFacts();
  const state = trayState.describe(facts);
  if (!tray) return state;
  const update = updates.status();
  const updateReady = update.status === 'ready' && !update.blocked ? update.version : '';
  const stuck = !facts.engineUp && failedStarts > 0;
  const key = [state.label, state.icon, updateReady, stuck].join('|');
  if (key === trayKey) return state;
  trayKey = key;
  tray.setToolTip(`${APP_NAME} - ${state.label}` + (updateReady ? ` - update ${updateReady} is ready` : ''));
  tray.setImage(icon(state.icon));
  const menu = [{ label: `${APP_NAME} - ${state.label}`, enabled: false }, { type: 'separator' }];
  if (updateReady) menu.push({ label: `Install update ${updateReady} and restart`, click: () => installUpdateNow() }, { type: 'separator' });
  if (stuck) {
    menu.push(
      { label: 'Try again now', click: () => { shellLog('info', 'starting the capture engine again on request'); failedStarts = 0; childRestarts = 0; trayKey = undefined; startEngine(); updateTray(); } },
      { label: 'Open logs folder', click: () => shell.openPath(currentPaths().logs) },
      { type: 'separator' },
    );
  }
  menu.push(
    { label: 'Open dashboard', click: () => openWindow() },
    { label: 'Import history now', click: () => { post('/api/backfill'); openWindow(); } },
    { label: 'Reconnect', click: () => post('/api/reconnect') },
    { type: 'separator' },
    { label: 'Open media folder', click: () => shell.openPath(currentPaths().images) },
    { label: 'Check for updates', click: () => checkForUpdates(true) },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  );
  tray.setContextMenu(Menu.buildFromTemplate(menu));
  return state;
}

// Windows matches login items by the exact command line, so the same path and
// args have to go into the read as went into the write — otherwise it reports
// "off" for an entry it just wrote, and the settings toggle flips itself back.
const LOGIN_ITEM = { path: process.execPath, args: ['--hidden'] };
const startupEnabled = () => {
  try { return app.getLoginItemSettings(LOGIN_ITEM).openAtLogin; } catch (_) { return false; }
};
const setStartup = (enabled) => {
  app.setLoginItemSettings({ ...LOGIN_ITEM, openAtLogin: !!enabled });
  return startupEnabled();
};

function currentPaths() {
  const s = settings.read();
  const mediaRoot = (s.mediaRoot && s.mediaRoot.trim()) || path.join(HOME, 'media');
  return { home: HOME, mediaRoot, images: path.join(mediaRoot, 'images'), logs: path.join(HOME, 'logs') };
}

// ---------- the AI key ----------
// Stored only as DPAPI ciphertext, and handed to the engine in memory. The
// plaintext never reaches settings.json, the log, or the diagnostic report.
// A chain needs a key per provider, not one key. Each is encrypted separately
// and stored under its provider's name; the old single-key field is still read
// so an existing install keeps working without being asked to paste anything
// again — it belongs to whichever provider was configured when it was saved.
function saveAiKey(plain, provider) {
  const who = (provider || settings.read().aiProvider || '').trim();
  if (!who) return { ok: false, message: 'Choose a provider before saving its key.' };
  const keys = { ...(settings.read().aiKeysEnc || {}) };
  if (!plain) {
    delete keys[who];
    const patch = { aiKeysEnc: keys };
    if (who === settings.read().aiProvider) patch.aiKeyEnc = '';   // clear the legacy slot too
    settings.write(patch);
    sendAiKey();
    return { ok: true, cleared: true };
  }
  if (!safeStorage.isEncryptionAvailable()) return { ok: false, message: 'Windows could not provide secure storage for the key.' };
  keys[who] = safeStorage.encryptString(plain).toString('base64');
  settings.write({ aiKeysEnc: keys });
  sendAiKey();
  return { ok: true };
}

const decrypt = (enc) => {
  if (!enc) return '';
  try { return safeStorage.decryptString(Buffer.from(enc, 'base64')); }
  catch (_) { return ''; }   // a different machine or Windows profile can't decrypt it
};

// provider -> plaintext key, decrypted only here and only into memory.
function readAiKeys() {
  const s = settings.read();
  const out = {};
  for (const [who, enc] of Object.entries(s.aiKeysEnc || {})) {
    const k = decrypt(enc);
    if (k) out[who] = k;
  }
  // The pre-chain single key, attributed to the provider it was saved under.
  if (s.aiKeyEnc && s.aiProvider && !out[s.aiProvider]) {
    const k = decrypt(s.aiKeyEnc);
    if (k) out[s.aiProvider] = k;
  }
  return out;
}

const readAiKey = () => readAiKeys()[settings.read().aiProvider] || '';

// This key is only for Yiddish Tools. Keep it out of the provider chain,
// including any user-configured, OpenAI-compatible endpoint.
function sendYiddishToolsKey(key) {
  try { child?.postMessage({ type: 'yiddish-tools-key', key }); } catch (_) {}
}

let yiddishKeyChange = 0;
async function saveYiddishToolsKey(value) {
  if (typeof value !== 'string' || (value !== '' && !/^[!-~]{1,4096}$/.test(value.trim()))) {
    return { ok: false, message: 'Paste the Yiddish Tools API key without spaces.' };
  }
  const key = value.trim();
  const change = ++yiddishKeyChange;
  try {
    if (key) {
      if (!safeStorage.isEncryptionAvailable()) return { ok: false, message: 'Windows secure storage is unavailable.' };
      const { verifyYiddishTools } = require('../src/ai/yiddish-tools');
      try {
        // The engine starts with --use-system-ca, the desktop shell does
        // not. Use Electron's Windows-aware HTTPS stack for the key check.
        await verifyYiddishTools({ apiKey: key, signal: AbortSignal.timeout(15000) }, {
          fetch: (url, options) => require('electron').net.fetch(url, { ...options, credentials: 'omit', cache: 'no-store' }),
        });
      } catch (error) {
        return { ok: false, message: [401, 403].includes(error?.status)
          ? 'Yiddish Tools rejected this key. Check the key for your team.'
          : 'Could not verify the key with Yiddish Tools. Check your connection and try again.' };
      }
      // A removal or a newer save during verification supersedes this request.
      if (change !== yiddishKeyChange) return { ok: false, message: 'A newer key change replaced this request.' };
    }
    settings.write({ yiddishToolsKeyEnc: key ? safeStorage.encryptString(key).toString('base64') : '' });
    sendYiddishToolsKey(key);
    return { ok: true };
  } catch (_) {
    return { ok: false, message: 'Windows could not update the saved Yiddish Tools key. Try again.' };
  }
}

function sendAiKey() {
  if (!child) return;
  try { child.postMessage({ type: 'ai-keys', keys: readAiKeys() }); } catch (_) {}
  const s = settings.read();
  sendYiddishToolsKey(decrypt(s.yiddishToolsKeyEnc));
  try { child.postMessage({ type:'gmail-secret',secret:decrypt(s.gmailClientSecretEnc) }); } catch (_) {}
}

// ---------- helpers ----------
// One request to the engine. It always settles: null stands for no usable
// answer, also when the engine dies or freezes halfway one.
function ask(options, data) {
  return new Promise((resolve) => {
    if (!serverPort) return resolve(null);
    const req = http.request({ host: '127.0.0.1', port: serverPort, ...options }, (res) => {
      let b = '';
      res.setEncoding('utf8');        // a letter can be split over two chunks
      res.on('data', (c) => (b += c));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (_) { resolve(null); } });
      res.on('error', () => resolve(null));
      res.on('close', () => resolve(null));   // after 'end' this changes nothing
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => req.destroy());
    req.end(data);
  });
}

const POST_TIMEOUT_MS = 5 * 60 * 1000;   // silence, not length: some of these do real work first
// A timeout of 0 waits for as long as it takes: the owner may be signing in.
function post(route, body, timeout = POST_TIMEOUT_MS) {
  const data = JSON.stringify(body || {});
  return ask({ path: route, method: 'POST', timeout, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, data);
}

function get(route, timeout = 8000) {
  return ask({ path: route, timeout });
}

const notified = new Set();
function notifyOnce(key, title, body) {
  if (notified.has(key) || !Notification.isSupported()) return;
  notified.add(key);
  new Notification({ title, body, silent: true, icon: icon('app.ico') }).show();
}

const activity = require(path.join(__dirname, 'activity.js')).createActivity({
  read: () => settings.read(),
  schedule: setTimeout, cancel: clearTimeout,
  background: () => !quitting && (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()),
  show: (title, body, target, { silent }) => notify(title, body, { force: true, target, silent }),
});

// Opening a notification from the tray may recreate a retired window. Wait
// until the saved view has finished restoring, or it can replace the action.
async function deliverNotification(w) {
  await dashboardReady;
  if (!notificationTarget || quitting || w !== win || w.isDestroyed()) return;
  const target = notificationTarget;
  notificationTarget = null;
  if (!dashboardOrigin || originOf(w.webContents.getURL()) !== dashboardOrigin) return;
  try { w.webContents.send('wb:notification', target); } catch (_) {}
}

function notify(title, body, { force = false, target, silent = false } = {}) {
  // `force` bypasses the notifyOnProblem setting - an update being ready is
  // not a problem, and switching problem alerts off shouldn't hide it.
  if ((!force && !settings.read().notifyOnProblem) || !Notification.isSupported()) return;
  try {
    const n = new Notification({ title, body, silent, icon: icon('app.ico') });
    n.on('click', () => {
      notificationTarget = target || null;
      openWindow();
    });
    n.show();
  } catch (_) { shellLog('warn', 'Windows notifications are unavailable.'); }
}

// ---------- telling the owner ----------
// One alert per problem, when it starts. While it lasts it is repeated twice a
// day at most; a problem that comes and goes is not announced every time.
// Nothing is shown while the dashboard is in front: it says the same thing
// there, and the first-run wizard legitimately sits waiting for a QR scan.
const ALERT_REPEAT_MS = 12 * 60 * 60 * 1000;
const ALERT_QUIET_MS = 10 * 60 * 1000;
const alerts = new Map();   // key -> { at: when it was last shown, over: the problem went away since }

function alertText(key) {
  if (key === 'relink') return ['WhatsApp needs linking again', 'Open the app and scan the QR code with your phone. Nothing is saved until then.'];
  if (key === 'link-down') {
    const minutes = Math.max(1, Math.round((Date.now() - linkDownSince) / 60000));
    return ['WhatsApp is not connected', `Nothing has been saved for ${minutes} minutes. Open the app to check the connection.`];
  }
  if (key === 'storage') {
    return ['new files cannot be saved', 'Free up disk space or check the media folder.'];
  }
  if (key === 'capture-broken') return ['capture may be broken', `${lastFailures || 'Several'} downloads failed in a row. WhatsApp may have changed - check for an update.`];
  if (key === 'engine-failing') return ['capture cannot start', 'The capture engine stopped several times in a row. Right-click the tray icon to try again or to open the logs.'];
  return null;
}

function raiseAlert(key) {
  // An engine that got ready again is no proof that it stays: the crashes are over when their count is.
  for (const [other, shown] of alerts) if (other !== key && !(other === 'engine-failing' && failedStarts)) shown.over = true;
  if (!key) return false;
  const text = alertText(key);
  if (!text || !settings.read().notifyOnProblem) return false;
  const now = Date.now(), shown = alerts.get(key);
  if (shown) {
    const wait = !shown.over ? ALERT_REPEAT_MS : key === 'relink' ? 0 : ALERT_QUIET_MS;
    if (now - shown.at < wait) { shown.over = false; return false; }
  }
  // Held back, not dropped: it is shown once the window is no longer in front.
  const w = win;
  if (w && !w.isDestroyed() && w.isVisible() && typeof w.isFocused === 'function' && w.isFocused()) return false;
  alerts.set(key, { at: now, over: false });
  const target = key === 'storage' ? 'storage' : ['relink', 'link-down'].includes(key) ? 'connection' : null;
  notify(`${APP_NAME}: ${text[0]}`, text[1], { target });
  return true;
}

// Redraw the tray and say so when the picture got worse.
function announce() {
  const state = updateTray();
  raiseAlert(state.alertKey);
  return state;
}

// Watch the engine's own health report. This is the safety net for the failure
// that already bit once: WhatsApp changes something, downloads start failing,
// and nothing tells anyone for weeks. The same report carries the WhatsApp
// link and whether files can still be written, so "Capturing" is only shown
// when all of it is true.
async function pollHealth() {
  if (quitting) return;
  const engine = child, port = serverPort;
  if (!engine) return;
  if (port === null) {
    // Started, but not ready. The engine is given a long time before anything
    // drastic: it may be waiting for a slow drive.
    if (suspended) return;
    const waited = Date.now() - engineStartedAt;
    if (waited >= START_SLOW_MS && !slowStart) {
      slowStart = true;
      shellLog('warn', `capture engine has not finished starting after ${Math.round(waited / 60000)} minutes`);
      updateTray();
    }
    if (waited >= START_KILL_MS) {
      shellLog('error', `capture engine never finished starting (${Math.round(waited / 60000)} minutes) - ending it so it can start again`);
      try { engine.kill(); } catch (_) {}
    }
    return;
  }
  const st = await get('/api/health');
  if (quitting || child !== engine || serverPort !== port) return;   // a different engine by now
  if (!st) {
    if (suspended) return;
    healthMisses++;
    if (healthMisses === HEALTH_MISSES_WARN) {
      shellLog('warn', `capture engine did not answer ${healthMisses} health checks in a row`);
      updateTray();
    }
    // Restarting is the last resort and never a loop: ten minutes of silence,
    // and at most once an hour.
    if (healthMisses >= HEALTH_MISSES_RESTART && Date.now() - lastWatchdogRestart >= WATCHDOG_GAP_MS) {
      lastWatchdogRestart = Date.now();
      healthMisses = 0;
      shellLog('error', 'capture engine stopped answering - restarting it');
      restartEngine();
    }
    return;
  }
  if (healthMisses >= HEALTH_MISSES_WARN) shellLog('info', 'capture engine answers again');
  healthMisses = 0;
  healthSeen = true;
  const health = st.health && typeof st.health === 'object' ? st.health : null;
  lastHealthy = !health || health.ok !== false;
  lastFailures = health ? Number(health.consecutiveFailures) || 0 : 0;
  lastStorageOk = !health || health.storageOk !== false;
  lastStorageError = health && typeof health.storageError === 'string' ? health.storageError : '';
  // An engine that does not report the link is treated as before: only a
  // dropped device is known about.
  const link = st.link && typeof st.link === 'object' ? st.link : null;
  lastLink = link
    ? { status: String(link.status || ''), needsRelink: !!(link.needsRelink || st.needsRelink), disabled: !!link.disabled }
    : st.needsRelink ? { status: 'error', needsRelink: true, disabled: false } : null;
  if (!lastLink || lastLink.disabled || lastLink.status === 'ready') linkDownSince = 0;
  else if (!linkDownSince) linkDownSince = Math.min(Date.now(), Number(link && link.since) || Date.now());
  announce();
}

// One loop, re-armed after each check, so a slow answer can never stack up.
function watchHealth(delay = HEALTH_POLL_MS) {
  if (healthPolling) { if (delay < HEALTH_POLL_MS) healthSoon = true; return; }
  clearTimeout(healthTimer);
  healthTimer = setTimeout(async () => {
    healthPolling = true;
    try { await pollHealth(); } catch (error) { shellLog('warn', 'health check failed: ' + (error && error.message || error)); }
    healthPolling = false;
    if (quitting) return;
    const soon = healthSoon;
    healthSoon = false;
    watchHealth(soon ? HEALTH_FIRST_MS : HEALTH_POLL_MS);
  }, delay);
  healthTimer.unref?.();
}

// ---------- updates ----------
// Persist desktop updater diagnostics; these requests run outside the capture
// engine, so its log cannot explain an update failure.
const writeUpdateLog = fileLog(path.join(HOME, 'logs', 'updates.log'));
const updateLogger = Object.fromEntries(['info', 'warn', 'error', 'debug'].map(level => [level, (...args) => writeUpdateLog(level, ...args)]));
const updates = require('./updates').createUpdates({
  getUpdater: () => require('electron-updater').autoUpdater,
  packaged: isPackaged,
  current: app.getVersion(),
  logger: updateLogger,
  // Said again once a day while it waits: one toast is easily missed in the tray.
  notify: version => { if (!updateBlocked() && settings.read().notifyUpdates !== false) notify(`${APP_NAME} ${version} is ready`, 'Right-click the tray icon and choose Install update, or choose Install and restart in the app.', { force: true }); },
  // The health loop stops itself once quitting is set, so it is started again too.
  onInstallError: () => { quitting = false; suspended = false; keyphone.start(); startEngine(); watchHealth(); },
  // The tray shows a waiting update and offers to install it.
  onChange: () => { updateTray(); },
  blocked: updateBlocked,
});

// Stop capture, then hand over to the installer. Used by the dashboard button
// and by the tray, so a waiting update is one click away without the window.
async function installUpdateNow() {
  if (updates.status().status !== 'ready') return false;
  if (await updates.install(async () => { await Promise.all([stopEngine(), keyphone.stop()]); quitting = true; })) return true;
  quitting = false;
  suspended = false;
  keyphone.start();
  startEngine();
  watchHealth();
  return false;
}

async function checkForUpdates(interactive) {
  const u = await updates.check();
  if (!interactive) return;
  if (u.status === 'error') return dialog.showErrorBox(APP_NAME, 'Could not check for updates: ' + u.error);
  const message = !u.packaged ? 'Updates apply to the installed Windows app.'
    : u.status === 'ready' && u.blocked ? `Version ${u.version} is ready, but it will not be installed yet. ${u.blocked}`
    : u.status === 'ready' ? `Version ${u.version} is ready. Choose Install and restart in the app, or quit to install it.`
    : u.status === 'downloading' ? `Version ${u.version} is downloading (${u.percent}%). The app will show when it is ready.`
    : u.status === 'current' ? `No newer compatible update is available. Installed version: ${u.current}. Latest release: ${u.latestVersion}.`
    : 'An update is being installed.';
  return dialog.showMessageBox({ title: APP_NAME, message, buttons: ['OK'] });
}

// ---------- IPC exposed to the dashboard ----------
// The bridge belongs to the dashboard's own page, in the top frame of the
// dashboard window. Anything else that manages to load in there is refused.
function trustedSender(event) {
  const frame = event ? event.senderFrame : undefined;
  if (frame === undefined) return true;         // a direct call, not a message from a page
  if (!frame || frame.parent) return false;     // the page is gone, or it is a frame inside another page
  if (win && !win.isDestroyed() && event.sender && event.sender !== win.webContents) return false;
  return !!dashboardOrigin && originOf(frame.url) === dashboardOrigin;
}
function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!trustedSender(event)) throw new Error('This page may not use the desktop bridge.');
    return fn(event, ...args);
  });
}

// The previous installation, looked for only while first-run setup is still
// open: that is the only place it is offered, and looking walks whole folders.
const oldInstallForSetup = () => (settings.read().setupComplete ? null : migrate.findOldInstall(ROOT));

function requireDashboard(event) {
  if (!event?.senderFrame || !win || win.isDestroyed() || event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      !['/', '/index.html'].includes(new NodeURL(event.senderFrame.url).pathname))
    throw new Error('Only the WhatsBackUp dashboard can use this feature.');
}
// A preview can identify a destination and existing people. Only the desktop
// process resolves the Google account and fields, and binds them to the token.
function validContactReview(action, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const id = value => typeof value === 'string' && value.length <= 128 && !!value.trim();
  const only = (...fields) => Object.keys(input).every(key => fields.includes(key));
  const selected = (min, max) => Array.isArray(input.keys) && input.keys.length >= min && input.keys.length <= max &&
    new Set(input.keys).size === input.keys.length && Array.from(input.keys).every(id);
  if (action === 'merge') return only('accountId') && (!Object.hasOwn(input, 'accountId') || id(input.accountId));
  if (action === 'plan') return only('accountId', 'keys') && id(input.accountId) &&
    (!Object.hasOwn(input, 'keys') || selected(2, 10));
  return action === 'apply' && only('token', 'keys') && id(input.token) && selected(1, 50);
}
function registerIpc() {
  handle('wb:mcp', (event, action, input) => {
    requireDashboard(event);
    return mcp.configure(action, input);
  });
  handle('wb:keyphone', (event, action, input) => {
    requireDashboard(event);
    if (['sendContact','syncContacts'].includes(action) && (!win.isVisible() || !win.isFocused() || quitting))
      return { error: 'Open Phone to manage contacts.' };
    if (action === 'sendContact') return keyphone.request(action, input).then(result => {
      if (result?.offered) contactHistory.record({name:input.name,action:'Card offered',from:'Contacts',
        to:'Keyphone',method:'Bluetooth',numbers:[input.number]});
      return result;
    });
    return keyphone.request(action, input);
  });
  handle('wb:phoneContacts', (event, action, input) => {
    requireDashboard(event);
    if (!['state','list'].includes(action))
      return { error: 'Open Phone to manage contacts.' };
    return phoneContacts.request(action, input);
  });
  handle('wb:contactBooks', (event, action, input) => {
    requireDashboard(event);
    if (!['state','list','sms','plan','apply','primary','connect','cancel','disconnect','merge','auto','setupPersonal',
        'officeConnect','officeDisconnect','officeOpen','history','fixes'].includes(action) ||
        !trustedSender(event) || (!['state','list','sms','cancel'].includes(action) && (!win.isVisible() || !win.isFocused() || quitting)))
      return { error:'Open Contacts on this PC.' };
    if (['plan','merge','apply'].includes(action) && !validContactReview(action, input))
      return { error:'Review the selected contacts and Google account again.' };
    if (['officeConnect','officeDisconnect','history','fixes'].includes(action) &&
        (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length))
      return {error:'Open Contacts and try again.'};
    if (action === 'setupPersonal') return shell.openExternal('https://console.cloud.google.com/auth/overview/personal').then(() => ({ opened:true }));
    return contactCenter.request(action, input);
  });
  handle('wb:spacePass', (event, action, token) => {
    requireDashboard(event);
    if (action !== 'status' && action !== 'stop' && (!win.isVisible() || !win.isFocused() || quitting))
      return {error:'Open Storage & copies on this PC.'};
    return spacePass.request(action, token);
  });
  handle('wb:pcloudLinks', (event, action, input) => {
    requireDashboard(event);
    if (!['state', 'check', 'connect', 'disconnect', 'cancel', 'create', 'setup'].includes(action) ||
        !trustedSender(event) || !win.isVisible() || !win.isFocused() || quitting)
      return { error: 'Open the desktop app to manage pCloud links.' };
    if (action === 'setup') return shell.openExternal('https://docs.pcloud.com/my_apps/').then(() => ({ ok: true }));
    return pcloudLinks.request(action, input);
  });
  handle('wb:sendSms', (event, input) => {
    requireDashboard(event);
    return keyphone.sendSms(input, () => {
      requireDashboard(event);
      return trustedSender(event) && win.isVisible() && win.isFocused() && !quitting;
    });
  });
  handle('wb:gmailConfigure', (_event, options) =>
    require(path.join(__dirname, 'gmail-vault.js')).configureGoogle({ settings, safeStorage, get, post, sendAiKey }, options));
  handle('wb:driveConnect', async (_event, source) => {
    const hosts = { googledrive:'accounts.google.com', dropbox:'www.dropbox.com' };
    if (!Object.hasOwn(hosts, source)) return { ok:false, error:'Unknown provider.' };
    const result = await post('/api/drives/' + source + '/connect', {}, 0);
    if (!result?.ok || !result.authUrl) return result || { ok:false, error:'The capture engine is unavailable.' };
    const url = new URL(result.authUrl);
    if (url.protocol !== 'https:' || url.host !== hosts[source] || url.username || url.password) return { ok:false, error:'Unexpected sign-in address.' };
    await shell.openExternal(url.href);
    return { ok:true };
  });
  handle('wb:watchFolder', async (_event, source) => {
    const names = { pcloud:'pCloud Drive', googledrive:'Google Drive', dropbox:'Dropbox', photofolder:'camera or exported photos' };
    if (!Object.hasOwn(names, source)) return { ok:false, error:'Unknown folder type.' };
    const prefs = settings.read();
    const result = await dialog.showOpenDialog(win || undefined, {
      title: 'Import from your ' + names[source] + ' folder and its subfolders',
      defaultPath: prefs[source + 'Folder'] || (source === 'pcloud' ? path.parse(prefs.cloudRoot || 'P:/').root : undefined),
      properties: ['openDirectory'],
    });
    if (result.canceled) return { ok:true, cancelled:true };
    return post('/api/drives/' + source + '/folder', { directory: result.filePaths[0] });
  });
  handle('wb:gmailConnect',async()=>{
    const result=await post('/api/gmail/connect',{},0);
    if(!result?.ok||!result.authUrl)return result||{ok:false,error:'The capture engine is unavailable.'};
    const url=new URL(result.authUrl);
    if(url.protocol!=='https:'||url.hostname!=='accounts.google.com')return {ok:false,error:'Unexpected Google sign-in address.'};
    await shell.openExternal(url.href);return {ok:true};
  });
  for(const [action,route,key,host]of [['connectGooglePhotos','connect','authUrl','accounts.google.com'],['chooseGooglePhotos','session','pickerUri','photos.google.com']])handle('wb:'+action,async()=>{
    const result=await post('/api/google-photos/picker/'+route,{},0);if(!result?.ok||!result[key])return result||{ok:false,error:'The capture engine is unavailable.'};
    const url=new URL(result[key]);if(url.protocol!=='https:'||url.hostname!==host)return {ok:false,error:'Unexpected Google Photos address.'};
    await shell.openExternal(url.href);return {ok:true};
  });
  const fileActions = require(path.join(__dirname, 'file-actions')).createFileActions({
    // Do not expose the sibling session/key directories under HOME to copying.
    getRoots: () => { const s = settings.read(); return [path.join(HOME, 'media'), s.mediaRoot, s.cloudRoot]; },
    writeText: text => require('electron').clipboard.writeText(text),
  });
  for (const action of ['copyPaths', 'copyFileLinks', 'copyFiles']) {
    handle('wb:' + action, (_event, targets) => fileActions[action](targets));
  }
  const share = require(path.join(__dirname, 'share-files')).createSharing({
    get, validate: fileActions.validate, keyphone, copyFiles: fileActions.copyFiles, openExternal: url => shell.openExternal(url),
  });
  handle('wb:shareFiles', (event, action, ids) => {
    requireDashboard(event);
    if (action === 'stop') return keyphone.stopFiles();
    const focused = () => {
      requireDashboard(event);
      return !quitting && win.isVisible() && win.isFocused();
    };
    if (!focused()) return { cancelled: true };
    return share(action, ids, {
      focused,
      confirm: async (device, names) => {
        const safe = text => text.replace(/[\p{Cc}\p{Cf}]/gu, '');
        const count = names.length === 1 ? '1 file' : names.length + ' files';
        const list = names.slice(0, 6).map(safe).join('\n') + (names.length > 6 ? '\n… and ' + (names.length - 6) + ' more' : '');
        const result = await dialog.showMessageBox(win, {
          type: 'question', title: 'Share via Bluetooth', message: 'Send ' + count + ' to ' + safe(device) + '?',
          detail: list + '\n\nAccept each file on the phone when prompted.',
          buttons: ['Send', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
        });
        return result.response === 0 && !quitting && win && !win.isDestroyed() && win.webContents === event.sender;
      },
      progress: (done, total) => {
        if (!event.sender.isDestroyed()) event.sender.send('wb:shareProgress', done, total);
      },
    });
  });
  handle('wb:dragFiles', (event, targets) => {
    requireDashboard(event);
    return fileActions.dragFiles(targets, item => {
      // The dashboard may have closed while a mounted drive was being checked.
      requireDashboard(event);
      event.sender.startDrag({ ...item, icon: icon('app.ico').resize({ width: 32, height: 32 }) });
    });
  });
  handle('wb:info', () => ({
    version: app.getVersion(),
    packaged: isPackaged,
    home: HOME,
    paths: currentPaths(),
    startWithWindows: startupEnabled(),
    oldInstall: oldInstallForSetup(),
  }));
  handle('wb:findOldInstall', () => oldInstallForSetup());
  // What Windows itself has registered, not what was last saved.
  handle('wb:getStartup', () => ({ enabled: startupEnabled() }));

  handle('wb:pickFolder', async (_e, { title, defaultPath } = {}) => {
    const r = await dialog.showOpenDialog(win || undefined, {
      title: title || 'Choose a folder',
      defaultPath: defaultPath || undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    return r.canceled ? null : r.filePaths[0];
  });

  // Opens a folder in Explorer. Folders only: handed a file, Windows would run
  // it, and a page must never be able to start a program by naming it. Network
  // paths are refused too - looking at one already signs in to that computer.
  handle('wb:openPath', async (_e, target) => {
    if (typeof target !== 'string' || !target.trim() || /^[\\/]{2}/.test(target.trim())) return false;
    let real;
    try {
      real = fs.realpathSync(target.trim());
      if (!fs.statSync(real).isDirectory()) return false;
    } catch (_) { return false; }
    await shell.openPath(real);
    return true;
  });

  // Opens Explorer with the file selected. Only for files inside this app's
  // own folder or its cloud folder: the page asks, the shell checks.
  handle('wb:showInFolder', async (_e, target) => {
    if (typeof target !== 'string' || !target) return false;
    const fsx = require('fs');
    let real;
    try { real = fsx.realpathSync(target); } catch (_) { return false; }
    const inside = (root) => {
      if (!root) return false;
      let r; try { r = fsx.realpathSync(root); } catch (_) { r = path.resolve(root); }
      const rel = path.relative(r.toLowerCase(), real.toLowerCase());
      return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    const s = settings.read();
    if (!inside(HOME) && !inside(s.cloudRoot) && !inside(s.mediaRoot)) return false;
    shell.showItemInFolder(real);
    return true;
  });

  handle('wb:setStartup', (_e, enabled) => {
    const now = setStartup(enabled);
    settings.write({ startWithWindows: now });
    return now;
  });

  handle('wb:restart', () => { restartEngine(); return true; });
  // The header button reads the result itself; only the tray asks for a dialog.
  handle('wb:checkUpdates', (_e, quiet) => { checkForUpdates(!quiet); return true; });
  handle('wb:updateStatus', () => updates.status());
  // Waiting for the next quit is fine by default, but someone who has just been
  // told an update is ready should be able to take it now.
  handle('wb:installUpdate', () => installUpdateNow());
  handle('wb:quit', () => { quitting = true; app.quit(); return true; });

  // Copies the previous installation into this one. Only first-run setup may
  // ask, and only for the copy this app found by itself - the page does not
  // get to name a folder. An archive that already has something in it is never
  // replaced without a second, explicit yes ({ force: true }).
  //
  // Chrome holds the session folder open, so the engine has to stand down
  // before anything copies a session on top of it.
  handle('wb:migrate', async (_e, options) => {
    if (settings.read().setupComplete) return { ok: false, message: 'This PC is already set up, so nothing was imported.' };
    const old = migrate.findOldInstall(ROOT);
    if (!old) return { ok: false, message: 'No previous installation was found.' };
    const force = !!(options && typeof options === 'object' && options.force === true);
    if (!force) {
      const held = migrate.needsConfirm(old, HOME);
      if (held) return held;                     // nothing touched, capture keeps running
    }
    await stopEngine();
    try {
      return await migrate.run(old.path, HOME, (m) => {
        if (win && !win.isDestroyed()) win.webContents.send('wb:migrate-progress', m);
      }, { force });
    } finally {
      suspended = false;
      startEngine();
    }
  });

  // The renderer can set or clear the key and ask whether one is stored — it
  // can never read it back.
  handle('wb:setAiKey', (_e, plain, provider) => {
    // A provider is a short plain name. Anything else is not stored as a key name.
    const who = provider == null ? '' : provider;
    if (typeof who !== 'string' || (who.trim() && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(who.trim()))) return { ok: false, message: 'Choose a provider before saving its key.' };
    return saveAiKey(typeof plain === 'string' ? plain.trim() : '', who);
  });
  handle('wb:hasAiKey', () => {
    const keys = readAiKeys();
    return {
      stored: !!settings.read().aiKeyEnc || Object.keys(settings.read().aiKeysEnc || {}).length > 0,
      usable: !!readAiKey(),
      // Which providers in the chain actually have a working key behind them.
      providers: Object.keys(keys),
    };
  });
  handle('wb:setYiddishToolsKey', (_e, key) => saveYiddishToolsKey(key));
  handle('wb:yiddishToolsKeyStatus', () => {
    const enc = settings.read().yiddishToolsKeyEnc;
    return { stored: !!enc, usable: !!decrypt(enc) };
  });

  handle('wb:copyDiagnostics', async () => {
    const d = await get('/api/diagnostics');
    if (!d || d.ok === false) throw new Error(d?.error || 'The diagnostic report could not be made. Open the logs folder instead.');
    const { clipboard } = require('electron');
    clipboard.writeText(JSON.stringify(d, null, 2));
    return true;
  });
}

// ---------- Windows shutting down ----------
// Shutdown, restart and sign-out do not go through quit: Windows tells every
// window and ends the process a few seconds later. A small window that is
// never shown is there to hear it, because the dashboard window is usually
// released by then. This is best effort - there may not be enough time - but
// the linked browsers get the chance to close instead of being cut off.
const SESSION_END_RESUME_MS = 60000;
let sessionWatcher = null;
let sessionEnding = false;
function sessionIsEnding() {
  if (quitting || sessionEnding || (!child && !keyphone.active())) return;
  const resumeEngine = !!child && !suspended;
  sessionEnding = true;
  shellLog('info', 'Windows is ending the session - stopping capture');
  keyphone.stop();
  if (resumeEngine) stopEngine();
  // A shutdown can still be called off. If the app is still here in a minute,
  // capture starts again.
  const again = setTimeout(() => {
    sessionEnding = false;
    if (quitting) return;
    shellLog('info', 'the session did not end - starting capture again');
    keyphone.start();
    if (resumeEngine) {
      suspended = false;
      startEngine();
    }
  }, SESSION_END_RESUME_MS);
  again.unref?.();
}
function watchSessionEnd() {
  if (typeof BaseWindow !== 'function' || sessionWatcher) return;
  try {
    sessionWatcher = new BaseWindow({ show: false, width: 1, height: 1, skipTaskbar: true, focusable: false });
    sessionWatcher.on('query-session-end', sessionIsEnding);
    sessionWatcher.on('session-end', sessionIsEnding);
  } catch (error) { sessionWatcher = null; shellLog('warn', 'cannot watch for Windows shutting down: ' + error.message); }
}

// The dashboard needs the clipboard, full-screen video and, for a spoken
// request in Ask anything, the microphone: sound alone, and only for the
// dashboard's own page in its own window. Nothing in it asks for the camera
// or the location, so nothing gets them.
function permissionAllowed(contents, permission, details) {
  if (permission === 'clipboard-sanitized-write' || permission === 'fullscreen') return true;
  if (permission !== 'media') return false;
  const kinds = (details && details.mediaTypes) || [];
  const from = originOf((details && (details.securityOrigin || details.requestingUrl)) || '');
  const ownPage = !!dashboardOrigin && from === dashboardOrigin && !!win && !win.isDestroyed() && contents === win.webContents && (!details || details.isMainFrame !== false);
  return ownPage && kinds.length > 0 && kinds.every((kind) => kind === 'audio');
}

// ---------- lifecycle ----------
if (!ownsInstance) {
  app.quit();
} else {
  app.on('second-instance', () => openWindow());

  app.whenReady().then(() => {
    registerIpc();
    if (isPackaged && process.platform === 'win32' && !process.env.WB_NO_WHATSAPP) {
      phoneContacts.start();
      contactCenter.start();
    }

    tray = new Tray(icon('tray-off.ico'));
    tray.on('click', () => openWindow());
    updateTray();

    // Keep the login-item registration in step with the saved setting, in case
    // the app was moved or reinstalled. Not when the settings file could not be
    // read: the values in hand are then defaults, and following them would
    // switch "start with Windows" off behind the owner's back.
    const s = settings.read();
    if (!settings.unreadable?.() && s.startWithWindows !== startupEnabled()) setStartup(s.startWithWindows);

    try {
      session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => callback(permissionAllowed(contents, permission, details)));
    } catch (error) { shellLog('warn', 'permission handler not set: ' + error.message); }

    // Media inside the program folder would be deleted by the next update.
    const risky = foldersAtRisk();
    if (risky.length) {
      shellLog('warn', 'updates are on hold: ' + risky.join(', ') + ' is inside the program folder ' + installFolder());
      dialog.showMessageBox({
        type: 'warning', title: APP_NAME, buttons: ['OK'],
        message: 'Your files are inside the WhatsBackUp program folder',
        detail: `${risky.join('\n')}\n\nAn update replaces the program folder and everything in it. Updates are on hold until you choose another folder in Settings - Where, move your files there and restart the app.`,
      }).catch(() => {});
    }

    watchSessionEnd();
    keyphone.start();
    startEngine();
    watchHealth();
    updates.startAutomatic(() => settings.read().autoUpdate);
  });

  app.on('window-all-closed', (e) => { /* tray app: keep running */ });

  let exitPrepared=false;
  let preparingExit;
  app.on('before-quit', event => {
    quitting = true;
    clearTimeout(healthTimer);
    if (framesWin) closeFramesWindow(framesWin);
    updates.applyHold();      // decided now, not when the update was downloaded
    updates.stopAutomatic();
    if (!exitPrepared && (child || keyphone.active() || preparingExit)) {
      event.preventDefault();
      preparingExit ||= Promise.all([stopEngine(), keyphone.stop()]).finally(() => {
        exitPrepared = true;
        app.quit();
      });
    }
  });
}

'use strict';
// Until the dashboard is listening, an uncaught error means this engine can
// never get ready: say why in the log file and exit with an error, so the shell
// counts a failed start instead of waiting on a process that does nothing.
// The log's own writer is asynchronous and process.exit would drop the line,
// so it is appended directly. After 'listening' the engine stays up as before.
const fs = require('fs');
let booting = true;
const describeError = e => (e && (e.stack || e.message)) || String(e);
function writeFatal(text) {
  const line = new Date().toISOString() + ' error ' + text + '\n';
  try { process.stderr.write(line); } catch (_) {}
  try {
    const file = require('./logger').FILE;
    fs.mkdirSync(require('path').dirname(file), { recursive: true });
    fs.appendFileSync(file, line);
  } catch (_) {}
}
process.on('uncaughtException', (e) => {
  if (booting) { writeFatal('[startup] could not start: ' + describeError(e)); process.exit(1); }
  console.error('[uncaughtException]', describeError(e));
});
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', describeError(e)));

const settings = require('./settings');
const logger = require('./logger');
logger.init({ maxMB: settings.read().logMaxMB });

const cfg = require('./config');
const store = require('./store');
const createApp = require('./web');
const { startClient } = require('./whatsapp');
const gmail = require('./gmail');
const photosPicker=require('./google-photos/picker');
// In standalone mode there is no desktop credential store. Leaving it
// unconfigured keeps a missing bridge from looking like a revoked account.
const googleVault = type => !process.parentPort ? null : ({
  load:async()=>{const r=await require('./shell').request(type,{action:'load'});if(!r)throw Error('Desktop secure storage is unavailable. Open the installed app.');return r.tokens;},
  save:async tokens=>{const r=await require('./shell').request(type,{action:'save',tokens});if(!r)throw Error('Google credentials could not be saved securely.');},
  clear:async()=>{const r=await require('./shell').request(type,{action:'clear'});if(!r)throw Error('Google credentials could not be cleared.');},
});
gmail.setVault(googleVault('gmail-vault'));photosPicker.setVault(googleVault('googlephotos-vault'));

const drives = require('./drive-import').all();
for (const drive of drives) {
  if (drive.remote) drive.remote.setVault(googleVault(drive.getState().source + '-vault'));
}

store.ensureDirs();

const app = createApp();
// Bind to loopback only — this dashboard exposes your private WhatsApp media,
// so it must not be reachable from other devices on the network.
const server = app.listen(cfg.PORT, '127.0.0.1', () => {
  booting = false;
  console.log('====================================================');
  console.log('  WhatsBackUp');
  console.log('  Open:    http://localhost:' + cfg.PORT);
  console.log('  Home:    ' + cfg.APP_HOME);
  console.log('  Images:  ' + cfg.IMAGES_DIR);
  console.log('  Videos:  ' + cfg.VIDEO_DIR + (cfg.CLOUD_AVAILABLE ? '  (cloud folder)' : cfg.CLOUD_CONFIGURED ? '  (LOCAL — cloud drive not found)' : '  (local)'));
  console.log('====================================================');
  // Tell the Electron shell we're up, so it can show the window on the right port.
  // It is told before the archive is read, which takes a moment: the window opens
  // meanwhile, and its first request is answered once everything below has run.
  if (process.parentPort) {
    try { process.parentPort.postMessage({ type: 'listening', port: cfg.PORT, home: cfg.APP_HOME }); } catch (_) {}
    // The shell holds the AI key: it decrypts it and hands it over in memory,
    // so the plaintext never lands in settings.json, a log, or this repo.
    process.parentPort.on('message', (e) => {
      const msg = e && e.data;
      // Replies to what the engine asked the shell for (resized pictures,
      // video frames, fingerprints) are matched up by id in src/shell.js.
      if (require('./shell').accept(msg)) return;
      if (msg?.type === 'mcp-start' || msg?.type === 'mcp-stop') {
        void require('./mcp/engine').configure(msg, cfg.PORT);
        return;
      }
      if(msg?.type==='prepare-stop'){prepareStop().then(()=>{try{process.parentPort.postMessage({type:'prepared-stop'});}catch(_){}});return;}
      if(msg?.type==='gmail-secret'){gmail.setClientSecret(msg.secret||'');photosPicker.setClientSecret(msg.secret||'');require('./drive-import').get('googledrive').remote.setClientSecret(msg.secret||'');}
      if (msg?.type === 'yiddish-tools-key') require('./ai').setYiddishToolsKey(msg.key || '');
      if (msg && msg.type === 'ai-keys') {
        const keys = msg.keys || {};
        require('./ai').setKeys(keys);
        const n = Object.keys(keys).length;
        console.log('[ai] ' + (n ? n + ' provider key(s) received: ' + Object.keys(keys).join(', ') : 'keys cleared'));
      }
      if (msg && msg.type === 'ai-key') {          // older shell, single key
        require('./ai').setKey(msg.key || '');
        console.log('[ai] key ' + (msg.key ? 'received' : 'cleared'));
      }
    });
  }

  startClient();
  try { require('./people').init(); } catch (e) { console.warn('[people] Could not open the local photo index.', e.message); }
  try { require('./maintenance').fixDocNamesOnce(); } catch (e) { console.warn('[files]', e.message); }

  // New captures trickle through the labeller when the user asked for that.
  setInterval(() => { try { require('./ai').kick(); } catch (_) {} }, 60000);

  // The status scheduler: armed always, inert until enabled + consented.
  try { require('./status/scheduler').init(); } catch (e) { console.error('[status] failed to start:', e.message); }

  // The second source. Inert until connected and enabled.
  try { require('./chatgpt').init(); } catch (e) { console.error('[chatgpt] failed to start:', e.message); }
  try { require('./gemini').init(); } catch (e) { console.error('[gemini] failed to start:', e.message); }
  try { require('./google-photos').init(); } catch (e) { console.error('[google-photos] failed to start:', e.message); }
  try { require('./keyphone-import').init(); } catch (e) { console.error('[keyphone] failed to start:', e.message); }
  require('./content/documents').startAuto();
  for (const drive of drives) drive.init().catch(error => console.error('[drive] startup:',error.message));
  gmail.init().catch(error=>console.error('[gmail] startup:',error.message));
  photosPicker.init().catch(error=>console.error('[google-photos-picker] startup:',error.message));

  // Chats whose newer rows say "unknown" while older ones carry the name are
  // put right from the database alone, before the phone link is even up.
  try {
    const messages = require('./messages');
    const store = require('./store');
    const pairs = [];
    for (const id of messages.unknownChatIds()) { const name = messages.bestNameFor(id); if (name) { messages.renameChat(id, name); pairs.push({ chatId: id, name }); } }
    // One pass over the index and at most one rewrite for all of them.
    if (pairs.length && typeof store.renameChats === 'function') store.renameChats(pairs, { onlyUnknown: true });
    else for (const p of pairs) store.renameChat(p.chatId, p.name);
    const n = pairs.length;
    if (n) console.log('[names] start: ' + n + ' chats named from their own history');
  } catch (e) { console.warn('[names] start failed:', e.message); }

  // What is on pCloud is checked, not assumed; what is not gets copied.
  try {
    const backup = require('./backup');
    if (cfg.CLOUD_ROOT) require('./ai/store').onMediaChanged(backup.labelReady);
    backup.init();
  } catch (e) { console.error('[backup] failed to start:', e.message); }
  // The conversations and the index follow, once a day, when that is switched on.
  try { require('./archive-backup').init(); } catch (e) { console.error('[archive-backup] failed to start:', e.message); }
  // Defer duplicate detection until capture has loaded and imports are quiet.
  // Scanning never moves a file. Only an explicit confirmation can do that.
  require('./cleanup').init({ busy: () => {
    const wa = require('./whatsapp').getState();
    return wa.backfill.running || wa.sync.running || require('./keyphone-import').status().running ||
      [gmail, photosPicker, ...drives, require('./chatgpt'), require('./gemini'), require('./google-photos')].some(source => source.getState().busy);
  } });

  // Run the history import on a schedule when one is set. Checked every ten
  // minutes rather than timed exactly: the machine sleeps, and a missed hour
  // should mean "run it now", not "wait for the next tick a day later".
  setInterval(() => {
    try {
      const wa = require('./whatsapp');
      const s = require('./settings').read();
      const every = (s.autoImportHours || 0) * 3600000;
      if (!every) return;
      const st = wa.getState();
      if (st.status !== 'ready' || st.backfill.running) return;
      const last = s.lastImportAt || 0;
      if (Date.now() - last < every) return;
      console.log('[history] scheduled import (every ' + s.autoImportHours + 'h)');
      Promise.resolve(wa.runBackfill(s.backfillLimit || 400))
        .catch((e) => console.error('[history] scheduled import failed:', e.message));
    } catch (_) {}
  }, 600000);

  // Reflect cloud-drive drops/reappearance in the UI health status.
  if (cfg.CLOUD_CONFIGURED) {
    setInterval(async () => {
      if (await cfg.recheckCloud()) {
        console.log('[cloud] availability changed → ' + (cfg.CLOUD_AVAILABLE ? 'available' : 'UNAVAILABLE'));
        // AI jobs set aside while the drive was away can run again.
        if (cfg.CLOUD_AVAILABLE) {
          try { const ai = require('./ai'); if (typeof ai.unpark === 'function') ai.unpark(); } catch (_) {}
        }
      }
    }, 15000).unref();
  }
});

// Single-instance guard: if the dashboard is already running, don't start a
// second copy (which would fight over the WhatsApp session and the port).
server.on('error', (err) => {
  // EACCES: Windows keeps ranges of ports for itself (Hyper-V, WSL). For the
  // owner it comes to the same: this port cannot be had, another one can.
  if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
    console.log('[startup] Port ' + cfg.PORT + (err.code === 'EACCES' ? ' is reserved by Windows' : ' is already in use') + ' — this copy will exit.');
    if (process.parentPort) {
      try { process.parentPort.postMessage({ type: 'port-in-use', port: cfg.PORT }); } catch (_) {}
    }
    process.exit(0);
  }
  writeFatal('[startup] the dashboard could not start on port ' + cfg.PORT + ': ' + (err.code ? err.code + ' ' : '') + err.message);
  process.exit(1);
});

// Before the shell ends this process: close every browser and page properly
// (a WhatsApp profile cut off mid-write is how a link asks for a new QR code),
// stop the imports, then close the message database. Parts that are not loaded
// are left alone; a part without shutdown() is skipped.
function prepareStop() {
  require('./cleanup').shutdown();
  require('./mcp/engine').stop();
  const loaded = name => { try { return require.cache[require.resolve(name)] ? require(name) : null; } catch (_) { return null; } };
  const parts = [() => require('./content/documents').stopAuto(), () => gmail.shutdown(), () => photosPicker.shutdown(), ...drives.map(drive => () => drive.shutdown())];
  for (const name of ['./people', './whatsapp', './chatgpt', './gemini', './google-photos', './keyphone-import', './status/renderer', './ai']) {
    const mod = loaded(name);
    if (mod && typeof mod.shutdown === 'function') parts.push(() => mod.shutdown());
  }
  return require('./shell').prepareStop(parts, {
    timeoutMs: 10000,
    finish: () => {
      store.flushFields();
      loaded('./import-screen')?.close?.();
      const messages = loaded('./messages'); if (messages && typeof messages.close === 'function') messages.close();
    },
  });
}

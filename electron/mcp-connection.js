'use strict';
// The desktop shell owns consent and the encrypted tunnel profile. Neither
// the dashboard API nor the archive engine receives the OpenAI runtime key.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const runtimeHash = 'a247a5b2fb67c18ea9633932ef61d001c451e73a49af51aaf164a0b77d24bc72';
const validId = id => typeof id === 'string' && /^tunnel_[A-Za-z0-9_-]{8,128}$/.test(id);
const validKey = key => typeof key === 'string' && /^[\x21-\x7e]{16,1024}$/.test(key);
const searches = new Set(['keyphone_sms', 'keyphone_files']);
const commands = new Set(['state', 'sync', 'usbscan', 'cancel', 'messages', 'files']);
const RETRY_MS = [5000, 30000, 2 * 60000, 10 * 60000, 30 * 60000];   // waits after a connection stopped by itself; then it is up to the owner
const SETTLED_MS = 5 * 60000;      // one that worked this long starts again from the shortest wait

function launch(binary, profile, msg, healthFile) {
  const hash = createHash('sha256').update(fs.readFileSync(binary)).digest('hex');
  if (hash !== runtimeHash) throw Error('Runtime mismatch');
  const env = {
    CONTROL_PLANE_TUNNEL_ID: profile.tunnelId, CONTROL_PLANE_API_KEY: profile.key,
    CONTROL_PLANE_POLL_CHANNELS: 'main', CONTROL_PLANE_MAX_INFLIGHT_REQUESTS: '6',
    MCP_SERVER_URL: msg.url, MCP_OAUTH_DISCOVERY: 'disabled',
    MCP_EXTRA_HEADERS: 'X-WhatsBackUp-Session: env:WB_MCP_SESSION', WB_MCP_SESSION: msg.secret,
    HEALTH_LISTEN_ADDR: '127.0.0.1:0', HEALTH_URL_FILE: healthFile,
  };
  for (const name of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA', 'USERPROFILE']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return spawn(binary, ['run'], { cwd: path.dirname(binary), stdio: 'ignore', windowsHide: true, shell: false, env });
}

async function health(file) {
  try {
    const base = (await fs.promises.readFile(file, 'utf8')).trim();
    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(base)) return 'waiting';
    const r = await fetch(base + '/health?details=true', { redirect: 'error', signal: AbortSignal.timeout(1500) });
    const snapshot = await r.json();
    const poll = snapshot.components?.['control-plane']?.details;
    // The client keeps polling with a key or tunnel that is not accepted, so this is the only sign of it.
    if (poll?.consecutive_failures > 0 && [401, 403, 404].includes(poll.http_status)) return 'refused';
    if (poll?.consecutive_failures > 0 || snapshot.components?.mcp?.details?.startup_probe?.state === 'failed') return 'offline';
    if (snapshot.ready && poll?.last_success && Date.now() - Date.parse(poll.last_success) < 90000) return 'ready';
  } catch { /* The client creates its health endpoint during startup. */ }
  return 'waiting';
}

function requestDetail(args) {
  // Escape controls including bidi overrides so the requested text and
  // argument names can't visually replace the action being approved.
  return JSON.stringify(args, null, 2).replace(/[\u2028-\u202e\u2066-\u2069]/g,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

function createConnection({ home, resources, safeStorage, dialog, keyphone, startClient = launch, check = health }) {
  const file = path.join(home, 'chatgpt-connection.bin');
  const binary = path.join(resources, 'mcp-runtime', 'tunnel-client-runtime.exe');
  let engine, session, profile, configuring = false, problem = '', generation = 0;
  let retry = null, attempts = 0;
  let verdict = 'unknown';         // what OpenAI said of the saved key: 'accepted' or 'refused'
  const valid = p => validId(p?.tunnelId) && validKey(p?.key) && typeof p.write === 'boolean' && typeof p.phone === 'boolean';
  function read() {
    if (!fs.existsSync(file)) return null;
    const p = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
    if (!valid(p)) throw Error('Invalid profile');
    return p;
  }
  function save(p) {
    if (!safeStorage.isEncryptionAvailable()) throw Error('Windows encryption unavailable');
    const temp = file + '.' + randomUUID();
    try {
      fs.writeFileSync(temp, safeStorage.encryptString(JSON.stringify(p)), { flag: 'wx' });
      fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
  }
  function stop() {
    generation++;
    clearTimeout(retry);
    retry = null;
    const old = session;
    session = null;
    if (!old) return;
    old.dialog?.abort();
    clearTimeout(old.timer);
    try { engine?.postMessage({ type: 'mcp-stop' }); } catch {}
    try { old.runtime?.kill(); } catch {}
    fs.rm(old.healthFile, { force: true }, () => {});
  }
  // The client is gone once it has stopped, so what it knows about the key is
  // noted while it runs.
  async function look(s) {
    const seen = s.seen = await check(s.healthFile);
    if (session !== s) return seen;
    if (seen === 'ready') { verdict = 'accepted'; s.readyAt ||= Date.now(); }
    if (seen === 'refused') verdict = 'refused';
    return seen;
  }
  function watch(s) {
    s.timer = setTimeout(async () => { await look(s); if (session === s) watch(s); }, !s.seen || s.seen === 'waiting' ? 5000 : 60000);
    s.timer.unref?.();
  }
  function failed(s, again = true) {
    if (session !== s) return;
    if (s.readyAt && Date.now() - s.readyAt >= SETTLED_MS) attempts = 0;
    stop();
    // Only a key that is known to work is offered again. Without a client the
    // key was not used at all: then it was the engine that did not answer.
    const wait = again && (verdict === 'accepted' || (verdict === 'unknown' && !s.runtime)) ? RETRY_MS[attempts++] : 0;
    if (wait) later(wait);
    else problem = 'The connection stopped. Check your tunnel ID and runtime key, then reconnect.';
  }
  function later(wait) {
    // Starting would cancel a question that is open in Connect.
    retry = setTimeout(() => { if (configuring) later(RETRY_MS[0]); else start(); }, wait);
    retry.unref?.();
  }
  function start() {
    stop();
    if (!engine || !profile) return;
    problem = '';
    const id = randomUUID();
    const s = session = { id, healthFile: path.join(home, 'tunnel-' + id + '.txt'), since: Date.now() };
    s.timer = setTimeout(() => failed(s), 25000);
    s.timer.unref?.();
    try { engine.postMessage({ type: 'mcp-start', session: id, write: profile.write, phone: profile.phone }); }
    catch { failed(s); }
  }
  function attach(child) {
    stop();
    engine = child;
    problem = '';
    attempts = 0;
    try { profile = read(); start(); }
    catch {
      profile = null;
      problem = 'Windows could not open the saved connection. Disconnect it or enter the tunnel details again.';
    }
  }
  function detach() { stop(); engine = null; profile = null; }

  async function confirm(s, { name, description, args }) {
    if (s.dialog || (searches.has(name) ? !profile.phone : !profile.write)) return false;
    const details = requestDetail(args);
    // Never approve a partial/truncated presentation of a batch.
    if (details.length > 1800) return false;
    const abort = s.dialog = new AbortController();
    const timer = setTimeout(() => abort.abort(), 50000);
    try {
      const result = await dialog.showMessageBox({
        type: 'warning', title: 'WhatsBackUp · ChatGPT', message: 'Allow ' + name.replaceAll('_', ' ') + ' once?',
        detail: description + '\n\n' + details + '\n\nOnly allow requests you recognise from your chat.',
        buttons: ['Decline', 'Allow once'], defaultId: 0, cancelId: 0, signal: abort.signal,
      });
      return session === s && !abort.signal.aborted && result.response === 1;
    } finally { clearTimeout(timer); s.dialog = null; }
  }
  async function message(child, msg) {
    const s = session;
    if (!s || engine !== child || msg.session !== s.id) return;
    const reply = fields => {
      if (session === s) {
        try { child.postMessage({ type: msg.type + '-done', id: msg.id, ...fields }); } catch {}
      }
    };
    if (msg.type === 'mcp-ready' && !s.runtime) {
      if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp$/.test(msg.url) || !/^[a-f0-9]{64}$/.test(msg.secret)) return failed(s, false);
      clearTimeout(s.timer);
      try {
        s.count = msg.count;
        s.runtime = startClient(binary, profile, msg, s.healthFile);
        s.runtime.once('error', () => failed(s));
        s.runtime.once('exit', () => failed(s));
        watch(s);
      } catch { failed(s, false); }
    } else if (msg.type === 'mcp-error') failed(s);
    else if (msg.type === 'mcp-used') s.last = { name: msg.name, at: Date.now() };
    else if (msg.type === 'mcp-approve') {
      try { reply({ ok: true, approved: await confirm(s, msg.request) }); }
      catch { reply({ ok: false }); }
    } else if (msg.type === 'mcp-phone') {
      if (!profile.phone || !commands.has(msg.action) || (['sync','cancel','usbscan'].includes(msg.action) && !profile.write))
        return reply({ ok: false });
      try { reply({ ok: true, result: await keyphone.request(msg.action, msg.input) }); }
      catch { reply({ ok: false }); }
    }
  }
  async function status() {
    const s = session;
    let state = s?.runtime ? await look(s) : s ? 'waiting' : retry ? 'offline' : 'off';
    if (s !== session) return status();
    if (state === 'refused') state = 'offline';
    if (state === 'waiting' && Date.now() - s.since > 90000) state = 'offline';
    return {
      state, error: problem, saved: fs.existsSync(file), tunnelId: profile?.tunnelId || '',
      write: !!profile?.write, phone: !!profile?.phone, count: s?.count || 0, last: s?.last || null,
    };
  }
  async function configure(action, input) {
    if (action === 'status') return status();
    if (action === 'disconnect') {
      stop();
      profile = null;
      verdict = 'unknown';
      problem = '';
      try { fs.rmSync(file, { force: true }); }
      catch { problem = 'Stopped for now. Windows could not remove the saved connection. Try disconnecting again before restarting.'; }
      return status();
    }
    if (action !== 'connect' || !engine || configuring) return { error: 'Wait until WhatsBackUp is ready.' };
    configuring = true;
    const owner = engine, attempt = generation;
    try {
      const p = {
        tunnelId: input?.tunnelId?.trim(), key: input?.key?.trim(),
        phone: input?.phone === true, write: input?.write === true,
      };
      if (!p.key && p.tunnelId === profile?.tunnelId) p.key = profile?.key;
      if (!valid(p)) return { error: 'Enter a valid tunnel ID and a restricted runtime API key.' };
      const result = await dialog.showMessageBox({
        type: 'warning', title: 'WhatsBackUp', message: 'Connect this archive to ChatGPT?',
        detail: 'Anyone allowed to use this tunnel can read messages, contacts, indexed documents, transcripts, imported photos and other Library previews. Use a private tunnel only you control.\n\n' +
          p.tunnelId + '\n\n' +
          (p.write ? 'Changes, paid AI tasks and full-resolution photo requests require approval here each time.' : 'Read-only access.') +
          (p.phone ? '\nPhone backup counts are visible. Each SMS or file search needs your approval.' : '\nPrivate Phone backups stay off.') +
          '\n\nThis connection resumes when WhatsBackUp starts. Disconnect in Settings to revoke access.',
        buttons: ['Cancel', 'Connect'], defaultId: 0, cancelId: 0,
      });
      if (result.response !== 1 || engine !== owner || attempt !== generation) return { error: 'Connection cancelled.' };
      save(p);
      profile = p;
      verdict = 'unknown';
      attempts = 0;
      start();
      return status();
    } catch { return { error: 'Could not secure the connection. Check Windows secure storage and try again.' }; }
    finally { configuring = false; }
  }
  return { attach, detach, configure, message };
}
module.exports = { createConnection, health, launch };

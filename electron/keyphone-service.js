'use strict';
// The native backup engine has no HTTP endpoint. Its private pipes belong to
// the Electron main process. Do not forward requests or replies to logging.
const path = require('node:path');
const { spawn } = require('node:child_process');

const NO_INPUT = new Set(['state', 'devices', 'usbDevices', 'enroll', 'syncContacts', 'pair', 'usbscan', 'sync', 'cancel', 'folder', 'usbfolder']);
const SWITCH = new Set(['usb', 'whatsbackup', 'automatic', 'receive']);
const SEARCH = new Set(['messages', 'files', 'contacts']);
const MAX_REPLY = 16 * 1024 * 1024;
const unavailable = () => ({ error: 'Phone service unavailable. Reopen WhatsBackUp or try again shortly.' });
const unconfirmed = () => ({ error: 'No reply. Check Sent on the phone before sending again.' });

// This command never passes through the generic keyphone IPC or the MCP.
// Preview exactly what we pass to the private native pipe.
function smsFields(input) {
  const { recipient, text } = input || {};
  if (typeof recipient !== 'string' || !/^\+[1-9]\d{7,14}$/.test(recipient) ||
      typeof text !== 'string' || !text.trim() || text.length > 480 ||
      /[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ud800-\udfff]|END:MSG/iu.test(text)) return null;
  return { action: 'sendSms', recipient, text };
}

function validate(action, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const keys = Object.keys(input);
  if (NO_INPUT.has(action) && !keys.length) return { action };
  if (typeof input.device === 'string' && /^[a-f0-9]{64}$/.test(input.device)) {
    if (action === 'enroll' && keys.length === 1) return { action, device: input.device };
    if (action === 'usb' && keys.length === 2 && input.enabled === true) return { action, device: input.device, enabled: true };
  }
  if (action === 'sendContact' && keys.length === 2 && typeof input.number === 'string' &&
      /^\+[1-9]\d{7,14}$/.test(input.number) && typeof input.name === 'string' && /[^\s\u200c\u200d]/.test(input.name) &&
      input.name.length <= 100 && !/[\p{Cc}\p{Cs}]|(?![\u200c\u200d])\p{Cf}/u.test(input.name))
    return { action, name: input.name.trim(), number: input.number };
  if (SWITCH.has(action) && keys.length === 1 && keys[0] === 'enabled' && typeof input.enabled === 'boolean')
    return { action, enabled: input.enabled };
  if (SEARCH.has(action) && keys.every(k => k === 'query' || k === 'offset')) {
    const { query = '', offset = 0 } = input;
    if (typeof query === 'string' && query.length <= 256 &&
        Number.isInteger(offset) && offset >= 0 && offset <= 10000000) return { action, query, offset };
  }
  return null;
}

// Never touch a real phone from an isolated app profile or an ordinary dev run.
// The explicit test mode runs only the native program's synthetic data path.
function launchMode({ platform, packaged, env, userHome }) {
  if (platform !== 'win32') return null;
  if (env.WB_KEYPHONE_TEST === '1') return ['--test-profile'];
  if ((!packaged && env.WB_KEYPHONE_DEV !== '1') || env.WB_NO_WHATSAPP === '1') return null;
  if (!userHome || !env.LOCALAPPDATA) return null;
  const same = (a, b) => path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase();
  if (!same(env.LOCALAPPDATA, path.win32.join(userHome, 'AppData', 'Local'))) return null;
  return [];
}

function createService(options, spawnHost = spawn) {
  const args = launchMode(options);
  const executable = path.join(options.root, 'native', 'KeyphoneHost.exe');
  const env = {};
  // Only Windows profile and OS paths are needed by the .NET service.
  for (const key of ['SystemRoot', 'WINDIR', 'SystemDrive', 'PATH', 'PATHEXT', 'COMSPEC', 'TEMP', 'TMP',
    'USERPROFILE', 'USERNAME', 'USERDOMAIN', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'APPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)']) {
    if (options.env[key]) env[key] = options.env[key];
  }
  let active = false, current = null, restart, backoff = 1000, nextId = 1;

  function retry() {
    if (!active || restart) return;
    restart = setTimeout(() => { restart = null; launch(); }, backoff);
    restart.unref?.();
    backoff = Math.min(60000, backoff * 2);
  }

  function complete(state, id, result) {
    const request = state.requests.get(id);
    if (!request) return;
    state.requests.delete(id);
    clearTimeout(request.timer);
    request.resolve(result);
  }

  function failPending(state) {
    for (const [id, pending] of state.requests) complete(state, id, pending.sms ? unconfirmed() :
      pending.file ? { error: 'Transfer unconfirmed. Check your phone before trying again.' } : unavailable());
  }

  function finish(state) {
    if (current !== state) return;
    current = null;
    clearTimeout(state.killTimer);
    clearTimeout(state.deadline);
    failPending(state);
    state.resolveClosed();
    retry();
  }

  function close(state) {
    if (current !== state || state.closing) return;
    state.closing = true;
    failPending(state);
    // EOF lets the service cancel readers, release Bluetooth and flush writes.
    state.killTimer = setTimeout(() => {
      if (current !== state) return;
      try { state.child.kill(); } catch {}
    }, 4000);
    state.deadline = setTimeout(() => {
      // Never spawn a second writer if Windows fails to close this process.
      state.resolveClosed();
    }, 6000);
    try { state.child.stdin.end(); } catch {}
  }

  function consume(state, data) {
    if (state.closing || current !== state) return;
    for (let pos = 0; pos < data.length;) {
      const newline = data.indexOf('\n', pos);
      const text = data.slice(pos, newline < 0 ? data.length : newline);
      state.bytes += Buffer.byteLength(text);
      if (state.bytes > MAX_REPLY) return close(state);
      state.text += text;
      if (newline < 0) return;
      let message;
      try { message = JSON.parse(state.text.trim()); }
      catch { return close(state); }
      pos = newline + 1;
      state.text = '';
      state.bytes = 0;
      if (!Number.isSafeInteger(message?.id) || !state.requests.has(message.id) ||
          !message.result || typeof message.result !== 'object') return close(state);
      backoff = 1000;
      complete(state, message.id, message.result);
    }
  }

  function launch() {
    if (!active || current || restart) return;
    let child;
    try {
      child = spawnHost(executable, args, {
        windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'], cwd: path.dirname(executable), env,
      });
    } catch { retry(); return; }
    const state = current = { child, requests: new Map(), text: '', bytes: 0 };
    state.closed = new Promise(resolve => { state.resolveClosed = resolve; });
    child.once('close', () => finish(state));
    child.on('error', () => close(state));
    child.stdin.on('error', () => close(state));
    child.stdout.on('error', () => close(state));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => consume(state, data));
    child.stdout.on('end', () => close(state));
  }

  function start() {
    if (!args) return;
    active = true;
    launch();
  }

  function stop() {
    active = false;
    clearTimeout(restart);
    restart = null;
    const state = current;
    if (!state) return Promise.resolve();
    close(state);
    return state.closed;
  }

  async function request(action, input) {
    const fields = validate(action, input);
    if (!fields) return { error: 'Invalid phone request.' };
    return dispatch(fields);
  }

  let composing = false;
  // File paths only come from main's checked archive selection. There is no
  // generic keyphone request for either of these private pipe commands.
  let transfer;
  async function sendFiles(files, confirm, progress) {
    if (transfer) return { error: 'Finish the current file transfer first.' };
    const job = transfer = { host: current, stopped: false, sending: false };
    let count = 0;
    try {
      const info = await request('state');
      if (info.error) return info;
      if (info.paired !== true) return { setup: true, error: 'Connect your Keyphone in Phone, then try again.' };
      if (info.working || info.sending || info.contactBusy) return { error: 'Wait for the current Bluetooth transfer to finish.' };
      if (job.stopped || await confirm(info.deviceName || 'your paired Keyphone') !== true) return { cancelled: true };
      for (const file of files) {
        if (job.stopped) return { stopped: true, count };
        if (current !== job.host) return { count, error: 'Phone disconnected. Check the phone before trying again.' };
        progress(count, files.length);
        job.sending = true;
        const result = await dispatch({ action: 'sendFile', ...file });
        job.sending = false;
        if (result.offered === true) count++;
        else if (job.stopped) return { stopped: true, count };
        else return { count, error: result.error || 'Check your phone before trying again.' };
      }
      return { ok: true, count };
    } finally { transfer = null; }
  }
  function stopFiles() {
    if (!transfer) return { stopped: false };
    transfer.stopped = true;
    if (transfer.sending && transfer.host === current) return dispatch({ action: 'cancelFile' });
    return { stopped: true };
  }
  async function sendSms(input, confirm) {
    if (composing) return { error: 'Finish the current SMS first.' };
    const fields = smsFields(input);
    if (!fields) return { error: 'Use a full international number and plain text up to 480 characters. Remove special control characters.' };
    composing = true;
    const host = current;
    try {
      const info = await request('state');
      if (info.error) return info;
      if (info.paired !== true || info.smsUpload !== true) return { error: 'Connect your phone and back up SMS first.' };
      if (info.working || info.sending) return { error: 'Wait for the current SMS operation to finish.' };
      if (await confirm(fields.recipient, fields.text) !== true) return { cancelled: true };
      if (host !== current) return unavailable();
      return await dispatch(fields);
    } finally { composing = false; }
  }

  function dispatch(fields) {
    const { action } = fields;
    const state = current;
    if (!active || !state || state.closing) return unavailable();
    if (state.requests.size >= 16) return { error: 'Phone is busy. Try again shortly.' };
    const id = nextId++;
    if (nextId > 2147483647) nextId = 1;
    return new Promise(resolve => {
      const sms = action === 'sendSms';
      const timeout = action === 'sendFile' ? 660000 : action === 'syncContacts' ? 160000 : sms || action === 'sendContact' ? 120000 :
        ['devices','usbDevices','enroll','receive'].includes(action) ? 70000 : 20000;
      const timer = setTimeout(() => close(state), timeout);
      state.requests.set(id, { resolve, timer, sms, file: action === 'sendFile' });
      try { state.child.stdin.write(JSON.stringify({ id, ...fields }) + '\n'); }
      catch { close(state); }
    });
  }

  return { start, stop, request, sendSms, sendFiles, stopFiles, active: () => active || !!current };
}

module.exports = { createService, launchMode };

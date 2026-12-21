'use strict';

// Desktop process only. The archive server supplies file locations and never
// receives OAuth credentials, passwords or public URLs.
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { inside } = require('../src/cloud-io');

const redirect = new URL('http://127.0.0.1:48241/pcloud/callback');
const regions = new Map([['1', 'api.pcloud.com'], ['2', 'eapi.pcloud.com']]);
const clientKey = /^[a-zA-Z0-9_-]{1,128}$/;
const bearer = /^[a-zA-Z0-9._~+/-]{1,8192}={0,2}$/;
class LinkError extends Error {}
function check(condition, message) { if (!condition) throw new LinkError(message); }
function explain(error) {
  return error instanceof LinkError ? error.message : 'Could not complete the pCloud request. Check the drive and connection, then try again.';
}

async function boundedText(stream, limit) {
  const parts = [];
  for await (const part of stream) {
    limit -= part.length;
    if (limit < 0) throw new Error();
    parts.push(part);
  }
  return Buffer.concat(parts).toString('utf8');
}

// pCloud's client-only flow returns credentials in the fragment. Clear it
// immediately, forwarding it only in a POST to this short-lived listener.
function callbackPage(nonce) {
  return `<!doctype html><meta charset="utf-8"><title>WhatsBackUp</title>
<p id="status">Finishing your pCloud connection…</p>
<script nonce="${nonce}">
const fragment = location.hash.slice(1);
history.replaceState(null, '', location.pathname);
const message = document.getElementById('status');
function failed() { message.textContent = 'Could not connect. Return to WhatsBackUp to try again.'; }
if (!fragment) failed();
else fetch(location.pathname, {
  method:'POST', body:fragment, credentials:'omit', redirect:'error',
  headers:{'Content-Type':'application/x-www-form-urlencoded', 'X-WhatsBackUp':'pcloud'}
}).then(response => {
  if (response.ok) message.textContent = 'Connected to pCloud. Close this tab and return to WhatsBackUp.';
  else failed();
}, failed);
</script>`;
}

function authorize({ clientId, shell, save, signal }) {
  const state = randomBytes(32).toString('base64url');
  const auth = new URL('https://my.pcloud.com/oauth2/authorize');
  auth.search = new URLSearchParams({ client_id: clientId, response_type: 'token', state, redirect_uri: redirect.href });
  return new Promise((resolve, reject) => {
    let done = false;
    const stop = () => finish(new LinkError('pCloud sign-in was cancelled.'));
    const timer = setTimeout(() => finish(new LinkError('pCloud sign-in timed out. Try again.')), 300000);
    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      server.close();
      server.closeIdleConnections();
      if (error) reject(error);
      else resolve();
    }
    const server = http.createServer(async (req, res) => {
      const nonce = randomBytes(20).toString('base64');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`);
      res.setHeader('Connection', 'close');
      const deny = () => { res.writeHead(400); res.end(); };
      if (done || req.headers.host !== redirect.host || req.url !== redirect.pathname) return deny();
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(callbackPage(nonce));
      }
      if (req.method !== 'POST' || req.headers.origin !== redirect.origin ||
          req.headers['x-whatsbackup'] !== 'pcloud' || req.headers['content-type'] !== 'application/x-www-form-urlencoded') return deny();
      try {
        const form = new URLSearchParams(await boundedText(req, 16384));
        const incoming = Buffer.from(form.get('state') || '');
        if (done || form.size !== new Set(form.keys()).size || incoming.length !== state.length ||
            !timingSafeEqual(incoming, Buffer.from(state))) return deny();
        const hostname = form.get('hostname'), token = form.get('access_token');
        check(!form.has('error') && hostname && regions.get(form.get('locationid')) === hostname &&
          form.get('token_type')?.toLowerCase() === 'bearer' && token && bearer.test(token),
          'pCloud did not grant access. Check your app key and sign in again.');
        save({ clientId, hostname, token });
        res.writeHead(204);
        res.end();
        finish();
      } catch (error) {
        deny();
        if (error instanceof LinkError) finish(error);
      }
    });
    server.maxConnections = 8;
    server.setTimeout(10000);
    server.on('error', () => finish(new LinkError('Could not start pCloud sign-in. Check that port 48241 is available.')));
    signal.addEventListener('abort', stop, { once: true });
    server.listen({ host: redirect.hostname, port: Number(redirect.port), signal }, async () => {
      if (done) return;
      try { await shell.openExternal(auth.href); }
      catch { finish(new LinkError('Could not open your browser for pCloud sign-in.')); }
    });
  });
}

function validId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 1024 && id !== '.' && id !== '..' && !/[\0-\x1f\x7f]/.test(id);
}

const unavailable = 'A selected file is unavailable. Check that it is backed up and the pCloud drive is connected.';
const mismatch = 'The pCloud file does not match your archive. Check your account and wait for the upload to finish.';
async function checkedFile(root, file) {
  check(typeof root === 'string' && typeof file === 'string' && path.isAbsolute(root) && path.isAbsolute(file) &&
    inside(root, file), unavailable);
  const [actualRoot, actual, stat] = await Promise.all([fs.promises.realpath(root), fs.promises.realpath(file), fs.promises.lstat(file)]);
  check(stat.isFile() && inside(actualRoot, actual) && !path.relative(file, actual), unavailable);
  return { file: actual, size: stat.size };
}

function apiPath(file) {
  const root = path.parse(file).root;
  const relative = file.slice(root.length);
  // Keep the configured backup subfolder. Only the mounted drive letter
  // disappears from a pCloud API path. Never map UNC or device paths.
  check((process.platform !== 'win32' || /^[A-Za-z]:\\$/.test(root)) &&
    !relative.includes(':') && !relative.split(path.sep).some(p => !p || p === '.' || p === '..'), unavailable);
  return '/' + relative.split(path.sep).join('/');
}

function asDate(value) {
  const milliseconds = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))
    ? Number(value) * 1000 : typeof value === 'string' ? Date.parse(value) : NaN;
  check(Number.isFinite(milliseconds) && milliseconds > Date.now(), 'pCloud returned an invalid expiration date.');
  return new Date(milliseconds).toISOString();
}

function linkUrl(reply, share) {
  const invalid = 'pCloud returned an unexpected link. Check your shared links in pCloud.';
  if (share) {
    check(typeof reply.link === 'string' && /^https:\/\//i.test(reply.link) && !/[\\\s\0-\x1f]/.test(reply.link), invalid);
    const url = new URL(reply.link);
    check(url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      /^(?:(?:e?my|www)\.pcloud\.com|(?:[eu]\d*\.)?pcloud\.link)$/.test(url.hostname), invalid);
    return url.href;
  }
  const host = reply.hosts?.[0], target = reply.path;
  check(Array.isArray(reply.hosts) && typeof host === 'string' &&
    /^[a-z0-9-]+\.(?:pcloud\.com|pcloudusercontent\.com)$/i.test(host) &&
    typeof target === 'string' && /^\/[^/]/.test(target) && !/[\\\s#\0-\x1f]/.test(target), invalid);
  return new URL('https://' + host + target).href;
}

function createLinks({ home, safeStorage, shell, settings, get, fetchImpl = fetch }) {
  const file = path.join(home, 'pcloud-links.bin');
  let active;
  function read() {
    if (!fs.existsSync(file)) return null;
    try {
      const saved = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
      if (typeof saved.clientId === 'string' && clientKey.test(saved.clientId) && [...regions.values()].includes(saved.hostname) &&
          typeof saved.token === 'string' && bearer.test(saved.token)) return saved;
    } catch {}
    throw new LinkError('Could not unlock the pCloud connection. Disconnect and sign in again.');
  }
  function save(account) {
    const temp = file + '.' + randomBytes(10).toString('hex');
    try {
      const encrypted = safeStorage.encryptString(JSON.stringify(account));
      fs.writeFileSync(temp, encrypted, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, file);
    } catch {
      throw new LinkError('Windows could not save your encrypted pCloud connection.');
    } finally { try { fs.unlinkSync(temp); } catch {} }
  }
  function state() {
    // A damaged vault (e.g. copied from another PC) must still let the UI
    // show the callback address and offer a fresh sign-in.
    let saved;
    try { saved = read(); } catch { saved = null; }
    return { connected: !!saved, clientId: saved?.clientId || '', redirectUri: redirect.href };
  }
  function session() {
    const account = read();
    check(account, 'Connect your pCloud account first.');
    return async (method, fields) => {
      const response = await fetchImpl('https://' + account.hostname + '/' + method, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(method === 'userinfo' ? 7000 : 60000),
        headers: { Authorization: 'Bearer ' + account.token, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
      });
      const reply = JSON.parse(await boundedText(response.body, 256 * 1024));
      check(![1000, 2000].includes(reply.result) && response.status !== 401, 'Sign in to pCloud again.');
      check(reply.result !== 2014, 'Verify your email address in pCloud before sharing files.');
      check(reply.result !== 2026, 'You can only share files that you own in pCloud.');
      check(reply.result !== 2009 && reply.result !== 2002, unavailable);
      check(response.ok && reply.result === 0, 'pCloud could not complete the request. Check your account and link settings.');
      if (method === 'getfilepublink' || method === 'getfilelink') {
        const value = method === 'getfilepublink' ? reply.link : reply.path;
        const decoded = decodeURIComponent(String(value));
        check(!decoded.includes(account.token) && !/[?&#](?:access_token|auth|token|linkpassword|password)=/i.test(decoded),
          'pCloud returned an unexpected link. Check your shared links in pCloud.');
      }
      return reply;
    };
  }

  async function verified(id, api) {
    check(validId(id), 'Choose a saved archive file.');
    const where = await get('/api/media/' + encodeURIComponent(id) + '/where');
    const { mediaRoot, cloudRoot } = settings.read();
    const cloud = await checkedFile(cloudRoot, where?.cloud);
    const local = where?.local ? await checkedFile(mediaRoot || path.join(home, 'media'), where.local) : null;
    const original = local || cloud;
    const remote = await api('checksumfile', { path: apiPath(cloud.file) });
    const meta = remote.metadata;
    check(meta && !meta.isfolder && Number.isSafeInteger(meta.fileid) && meta.fileid > 0 &&
      meta.size === original.size && cloud.size === original.size &&
      (!meta.name || meta.name === path.basename(cloud.file)), mismatch);
    // Europe supplies SHA-256. US servers supply SHA-1, as does Europe.
    const algorithm = remote.sha256 ? 'sha256' : 'sha1';
    const hash = createHash(algorithm);
    for await (const chunk of fs.createReadStream(original.file)) hash.update(chunk);
    check(typeof remote[algorithm] === 'string' && hash.digest('hex') === remote[algorithm].toLowerCase(), mismatch);
    const current = settings.read();
    check(current.cloudRoot === cloudRoot && current.mediaRoot === mediaRoot, 'Your storage folders changed. Try again.');
    return { local: local?.file || null, cloud: cloud.file, fileid: meta.fileid, owned: meta.ismine !== false };
  }

  async function create({ ids, type, days = 0, password = '' }, links) {
    const share = type === 'share';
    check(Array.isArray(ids) && ids.length >= 1 && ids.length <= 20 && ids.every(validId) &&
      new Set(ids).size === ids.length, 'Choose 1 to 20 different archive files.');
    check((share || type === 'direct') && [0, 1, 7, 30].includes(days) &&
      typeof password === 'string' && password.length <= 128 && !/[\0\r\n]/.test(password) &&
      (share || (!days && !password)), 'Check your link type, expiration and password.');
    const api = session();
    for (const id of ids) {
      const { cloud, fileid, owned } = await verified(id, api);
      check(!share || owned, 'You can only share files that you own in pCloud.');
      // Use the verified remote ID so replacing the path cannot redirect a
      // link to another file between checksumfile and the creation request.
      const expire = days && Math.floor(Date.now() / 1000) + days * 86400;
      const reply = await api(share ? 'getfilepublink' : 'getfilelink', {
        fileid, ...(expire && { expire }), ...(password && { linkpassword: password }),
        ...(!share && { forcedownload: 1 }),
      });
      const url = linkUrl(reply, share);
      const expires = share && !expire && !reply.expires ? undefined : asDate(reply.expires ?? expire);
      links.push({ name: path.basename(cloud), url, ...(expires && { expires }) });
    }
    return { links };
  }

  async function exclusive(action, fn) {
    check(!active, 'A pCloud operation is already in progress.');
    active = { action, controller: new AbortController() };
    try { return await fn(active.controller.signal); }
    finally { active = null; }
  }
  async function request(action, input = {}) {
    const links = [];
    try {
      if (action === 'state') return state();
      if (action === 'cancel') {
        if (active?.action === 'connect') active.controller.abort();
        return state();
      }
      return await exclusive(action, async signal => {
        // A mounted folder and a saved credential are independent. Check the
        // account on demand, and keep the userinfo reply inside this process.
        if (action === 'check') {
          if (!read()) return { connected: false, verified: false };
          const info = await session()('userinfo', {});
          check(Number.isSafeInteger(info.userid) && info.userid > 0, 'Could not verify the pCloud account.');
          return { connected: true, verified: true };
        }
        if (action === 'create') return create(input, links);
        if (action === 'disconnect') fs.rmSync(file, { force: true });
        else if (action === 'connect') {
          const clientId = typeof input?.clientId === 'string' ? input.clientId.trim() : '';
          check(clientKey.test(clientId), 'Enter a valid pCloud app key.');
          check(safeStorage.isEncryptionAvailable(), 'Windows secure storage is unavailable.');
          check(!state().connected, 'Disconnect the current pCloud account before signing in again.');
          await authorize({ clientId, shell, save, signal });
        } else throw new LinkError('Unknown pCloud request.');
        return state();
      });
    } catch (error) {
      return { ...(action === 'create' && { links }), error: explain(error) };
    }
  }
  // Main-process only. Never expose paths through request() or IPC.
  async function verify(id) {
    try {
      return await exclusive('verify', async () => {
        const { local, cloud } = await verified(id, session());
        return { local, cloud };
      });
    } catch (error) { throw new Error(explain(error)); }
  }
  return { request, verify };
}

module.exports = { createLinks };

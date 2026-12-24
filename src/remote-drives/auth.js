'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

const providers = {
  googledrive: {
    title: 'Google Drive', setting: 'gmailClientId', validId: /^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/,
    setup: 'Save a Google Desktop app client ID in Google connection setup first.',
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token',
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    options: { access_type: 'offline', prompt: 'select_account consent' },
  },
  dropbox: {
    title: 'Dropbox', setting: 'dropboxAppKey', validId: /^[A-Za-z0-9_-]{5,128}$/,
    setup: 'Save the app key from the Dropbox App Console first.',
    authorize: 'https://www.dropbox.com/oauth2/authorize', token: 'https://api.dropboxapi.com/oauth2/token',
    scope: 'account_info.read files.metadata.read files.content.read',
    options: { token_access_type: 'offline' },
    // Dropbox requires an exact, pre-registered redirect. Bind only to loopback.
    port: 53683, host: 'localhost',
  },
};

async function readJson(response, limit, touch) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body || []) {
    touch?.();
    bytes += chunk.length;
    if (bytes > limit) throw new Error('The drive returned too much metadata in one response.');
    chunks.push(Buffer.from(chunk));
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch (_) {}
  throw new Error('The drive returned an unreadable response. Try again later.');
}

function reconnect(message) {
  return Object.assign(new Error(message), { reconnect: true });
}

async function tokenRequest(provider, fields, { fetchImpl, signal, clientSecret }) {
  const { title, scope } = provider;
  const body = new URLSearchParams(fields);
  if (provider === providers.googledrive && clientSecret) body.set('client_secret', clientSecret);
  const response = await fetchImpl(provider.token, {
    method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(), signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
  });
  const data = await readJson(response, 256 * 1024);
  if (!response.ok) {
    if (data.error === 'invalid_grant') throw reconnect('Authorization expired or was revoked. Connect ' + title + ' again.');
    if (data.error === 'invalid_client') throw reconnect(title + ' rejected this app. Check the connection setup and connect again.');
    throw new Error(title + ' could not complete sign-in. Check the setup and try again.');
  }
  if (typeof data.access_token !== 'string' || !data.access_token || data.access_token.length > 16384 ||
      (data.token_type && String(data.token_type).toLowerCase() !== 'bearer')) throw reconnect('Connect ' + title + ' again to renew access.');
  if (data.scope && !scope.split(' ').every(s => String(data.scope).split(/\s+/).includes(s))) {
    throw reconnect('Connect ' + title + ' again and allow read-only access to your files.');
  }
  const refreshToken = data.refresh_token || fields.refresh_token;
  if (typeof refreshToken !== 'string' || !refreshToken || refreshToken.length > 16384) {
    throw reconnect('Offline access is missing. Connect ' + title + ' again to allow automatic imports.');
  }
  return {
    clientId: fields.client_id, accessToken: data.access_token, refreshToken,
    expiresAt: Date.now() + Math.min(86400, Math.max(60, Number(data.expires_in) || 3600)) * 1000,
  };
}

// One short-lived callback server per consent flow. No code, token, client
// secret or third-party error text goes back to the page or the app's logs.
async function startLoopback({ provider, clientId, clientSecret, fetchImpl, signal, onTokens }) {
  const { title } = provider;
  const state = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const timeout = AbortSignal.timeout(5 * 60000);
  signal = AbortSignal.any([signal, timeout]);
  signal.throwIfAborted();
  let exchanging = false, redirectUri, resolve, reject;
  const result = new Promise((yes, no) => { resolve = yes; reject = no; });
  result.catch(() => {});
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    let url;
    try { url = new URL(req.url, redirectUri); } catch (_) {}
    if (!redirectUri || req.method !== 'GET' || req.headers.host !== redirectUri.host ||
        url?.origin !== redirectUri.origin || url.pathname !== redirectUri.pathname) {
      res.writeHead(404).end('Not found.'); return;
    }
    const supplied = Buffer.from(url.searchParams.get('state') || '');
    if (supplied.length !== state.length || !crypto.timingSafeEqual(supplied, Buffer.from(state))) {
      res.writeHead(400).end('This sign-in response could not be verified.'); return;
    }
    if (exchanging || signal.aborted) { res.writeHead(409).end('Sign-in already handled.'); return; }
    exchanging = true;
    try {
      if (url.searchParams.has('error')) throw new Error(title + ' sign-in was cancelled or denied.');
      const code = url.searchParams.get('code');
      if (!code || code.length > 8192) throw new Error('No authorization code. Connect ' + title + ' again.');
      const tokens = await tokenRequest(provider, {
        client_id: clientId, code, code_verifier: verifier, grant_type: 'authorization_code', redirect_uri: redirectUri.href,
      }, { fetchImpl, signal, clientSecret });
      signal.throwIfAborted();
      await onTokens(tokens, signal);
      res.end('<!doctype html><title>WhatsBackUp</title><h1>' + title + ' connected</h1><p>Return to WhatsBackUp. Your original files stay on ' + title + '.</p>');
      resolve();
    } catch (error) {
      res.writeHead(400).end('Return to WhatsBackUp to check the connection.');
      reject(error);
    }
  });
  server.headersTimeout = 10000;
  server.requestTimeout = 15000;
  server.maxConnections = 8;
  await new Promise((yes, no) => {
    server.once('error', no);
    server.listen(provider.port || 0, '127.0.0.1', yes);
  });
  const stop = () => {
    // An in-flight exchange must finish before a concurrent disconnect can
    // clear the vault. In particular, never race a pending vault save.
    if (!exchanging) reject(signal.reason);
  };
  server.on('error', reject);
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  const close = () => {
    signal.removeEventListener('abort', stop);
    server.close();
    server.closeIdleConnections();
  };
  result.then(close, close);
  redirectUri = new URL('http://' + (provider.host || '127.0.0.1') + ':' + server.address().port + '/oauth2callback');
  const url = new URL(provider.authorize);
  url.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri.href, response_type: 'code', scope: provider.scope,
    state, code_challenge: challenge, code_challenge_method: 'S256', ...provider.options,
  }).toString();
  return { authUrl: url.href, result, expiresAt: Date.now() + 5 * 60000 };
}

module.exports = { providers, readJson, reconnect, tokenRequest, startLoopback };

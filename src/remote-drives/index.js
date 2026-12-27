'use strict';

const { providers, reconnect, startLoopback, tokenRequest } = require('./auth');
const { createClient } = require('./client');
const { listFiles } = require('./files');

function createDrive({ source, settings, onLinked = () => {}, fetchImpl = fetch, delay, idleMs }) {
  if (!Object.hasOwn(providers, source)) throw new Error('Unknown drive.');
  const provider = providers[source], google = source === 'googledrive';
  const title = provider.title;
  const clientId = () => String(settings.read()[provider.setting] || '').trim();
  const storageError = 'Open the installed app to manage the secure ' + title + ' connection.';
  let vault, tokens, loading, refreshing, auth, connecting, clientSecret = '';
  let lastError = null, revoked = false, closing = false, forgetting = false;
  let transfers = new AbortController();
  const ready = () => ['load', 'save', 'clear'].every(key => typeof vault?.[key] === 'function');
  const changed = () => !!tokens && tokens.clientId !== clientId();
  const plain = error => error instanceof TypeError ? 'Could not reach ' + title + '. Check your internet connection.'
    : error?.code === 'EADDRINUSE' ? 'The ' + title + ' sign-in port is in use. Close other sign-ins and try again.'
    : error?.name === 'TimeoutError' ? title + ' did not respond in time. Try again.'
    : String(error?.message || 'Could not connect to ' + title + '.');
  function status() {
    const mismatch = changed(), needsReconnect = revoked || mismatch;
    const linked = !!tokens && !needsReconnect;
    return {
      linked, needsReconnect, account: tokens?.account || null,
      configured: provider.validId.test(clientId()), vaultConfigured: ready(),
      busy: !!connecting || forgetting, status: connecting ? 'connecting' : linked ? 'linked' : 'unlinked',
      lastError: mismatch ? 'App settings changed. Connect ' + title + ' again.' : lastError,
    };
  }
  function setVault(value) { vault = value; tokens = null; lastError = null; revoked = false; }
  function setClientSecret(value) { if (google) clientSecret = typeof value === 'string' ? value.slice(0, 16384) : ''; }
  async function init() {
    closing = false;
    if (!ready()) return status();
    if (!loading) loading = (async () => {
      const saved = await vault.load();
      if (saved && (saved.source !== source || !saved.clientId || !saved.account || !saved.refreshToken)) {
        throw reconnect('The saved connection is incomplete. Connect ' + title + ' again.');
      }
      tokens = saved;
    })().catch(error => {
      revoked = true;
      lastError = 'The saved connection could not be opened. Connect ' + title + ' again.';
    }).finally(() => { loading = null; });
    await loading;
    return status();
  }
  async function save(value, signal) {
    signal.throwIfAborted();
    if (value.clientId !== clientId()) throw reconnect('The app settings changed. Connect ' + title + ' again.');
    const result = await vault.save({ ...value, source });
    if (result === false || result?.ok === false) throw new Error('Could not save the secure ' + title + ' connection.');
    tokens = value;
    revoked = false;
    lastError = null;
  }
  async function access(signal, force) {
    if (!tokens || revoked || changed()) throw reconnect('Connect ' + title + ' before importing.');
    if (!force && tokens.accessToken && tokens.expiresAt > Date.now() + 60000) return tokens.accessToken;
    if (!refreshing) refreshing = (async () => {
      const fresh = await tokenRequest(provider, {
        client_id: tokens.clientId, grant_type: 'refresh_token', refresh_token: tokens.refreshToken,
      }, { fetchImpl, signal, clientSecret });
      await save({ ...tokens, ...fresh }, signal);
      return fresh.accessToken;
    })().finally(() => { refreshing = null; });
    return refreshing;
  }
  const client = createClient({ provider, access, fetchImpl, delay, idleMs });
  async function beginConnect() {
    if (connecting || forgetting || closing || refreshing) return { ok: false, error: title + ' is already busy.' };
    if (!ready()) return { ok: false, error: storageError };
    const id = clientId();
    if (!provider.validId.test(id)) return { ok: false, error: provider.setup };
    const controller = connecting = new AbortController();
    lastError = null;
    const start = startLoopback({
      provider, clientId: id, clientSecret, fetchImpl, signal: controller.signal,
      onTokens: async (fresh, signal) => {
        const account = await client.account(fresh.accessToken, signal);
        await save({ ...fresh, account }, signal);
      },
    });
    auth = start.then(session => session.result).then(() => {
      connecting = null;
      if (!controller.signal.aborted) Promise.resolve().then(() => onLinked(source)).catch(error => { lastError = plain(error); });
    }, error => {
      connecting = null;
      if (!controller.signal.aborted) lastError = plain(error);
    });
    try {
      const { authUrl, expiresAt } = await start;
      controller.signal.throwIfAborted();
      return { ok: true, authUrl, expiresAt };
    } catch (error) { return { ok: false, error: plain(error) }; }
  }
  function transferSignal(signal) {
    if (forgetting || closing || connecting) throw new Error(title + ' is busy.');
    return signal ? AbortSignal.any([signal, transfers.signal]) : transfers.signal;
  }
  function failed(error, signal) {
    signal.throwIfAborted();
    if (error.reconnect) { revoked = true; lastError = plain(error); }
    if (error instanceof TypeError) throw new Error(plain(error));
    throw error;
  }
  async function checkLink(signal) {
    signal = transferSignal(signal);
    const account = tokens?.account;
    if (!status().linked) return false;
    try {
      // Use the normal refresh path on 401, without listing any files.
      const actual = await client.account(null, signal);
      signal.throwIfAborted();
      if (tokens?.account !== account || changed()) return false;
      if (actual !== account.toLowerCase()) throw reconnect('The signed-in account changed. Connect ' + title + ' again.');
      return true;
    } catch (error) { failed(error, signal); }
  }
  async function* list({ signal } = {}) {
    signal = transferSignal(signal);
    try { yield* listFiles(client, google, signal); }
    catch (error) { failed(error, signal); }
  }
  async function download(item, destination, { signal, maxBytes } = {}) {
    signal = transferSignal(signal);
    try { return await client.download(item, destination, { signal, maxBytes }); }
    catch (error) { failed(error, signal); }
  }
  function stop() {
    connecting?.abort();
    transfers.abort();
    transfers = new AbortController();
    return { ok: true };
  }
  async function disconnect() {
    if (forgetting || closing) return { ok: false, error: title + ' is busy.' };
    forgetting = true;
    try {
      stop();
      await Promise.allSettled([auth, loading, refreshing]);
      if (!ready()) throw new Error(storageError);
      const result = await vault.clear();
      if (result === false || result?.ok === false) throw new Error('Could not clear the saved ' + title + ' connection.');
      tokens = null; revoked = false; lastError = null;
      return { ok: true };
    } catch (error) { lastError = plain(error); return { ok: false, error: lastError }; }
    finally { forgetting = false; }
  }
  async function shutdown() {
    closing = true;
    stop();
    await Promise.allSettled([auth, loading, refreshing]);
  }
  return { setVault, setClientSecret, init, status, checkLink, beginConnect, stop, disconnect, shutdown, list, download };
}

module.exports = { createDrive };

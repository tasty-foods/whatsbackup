'use strict';
const fs = require('node:fs/promises');
const nativeFs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { startLoopback, tokenRequest, SCOPE } = require('./auth');
const { createApi } = require('./client');
const mime = require('./mime');
const files = require('./files');
const { createIndex } = require('./junk');
const clamp = (value, low, high, fallback) => Math.max(low, Math.min(high, Number(value) || fallback));
// One bad email must not hold up the rest of the mailbox. Every run an email
// fails on earns it strikes, and at STRIKES_OUT it is set aside: two strikes
// for a fault in the email itself (three runs), one for a fault that may lie
// elsewhere (six runs).
const STRIKES_OUT = 6;
// Earlier imports did not recognise some unnamed and inline documents.
// Revisit that older list once. Already saved files still pass the journal check.
const PARTS_VERSION = 2;
const reconnectError = message => Object.assign(new Error(message), { reconnect: true });
// A failure that may say nothing about the email: the line dropped, Gmail had
// a bad moment, or the disk refused a write. Three of these in a row end the
// run, and then none of them earns a strike.
const passing = error => error?.name === 'TimeoutError' || error?.name === 'AbortError' || error instanceof TypeError || error?.status >= 500 || (typeof error?.code === 'string' && !!error.syscall);
const plain = error => error instanceof TypeError ? 'Gmail could not be reached - check the internet connection.' : String(error?.message || error);

function createConnector({ settings, cfg, paths, store, history, screen, fetchImpl = fetch, noteNewMedia = () => {}, nudgeBackup = () => {}, cloudPathsFor = () => [] }) {
  const catalog = require('../import-catalog').create({ cfg, store, cloudPathsFor });
  const journalFile = path.join(paths.DATA_DIR, 'gmail-attachments.ndjson');
  const checkpointFile = path.join(paths.DATA_DIR, 'gmail-checkpoint.json');
  const skippedFile = path.join(paths.DATA_DIR, 'gmail-skipped.json');
  const readFile = path.join(paths.DATA_DIR, 'gmail-read.ndjson');
  const state = { status: 'off', linked: false, connectionVerified: false, needsReconnect: false, account: null, busy: false, stopping: false, lastError: null, lastRun: null, lastScanAt: null, nextScanAt: null, progress: null, resumable: false, skippedEmails: 0 };
  let vault = null, tokens = null, loaded = false, loading = null, refreshing = null, clientSecret = '', session = null, timer = null, controller = null, activeRun = null, closing = false;
  let replaying = null;
  function setVault(value) {
    vault = value; tokens = null; loaded = false; loading = null;
    state.linked = state.connectionVerified = state.needsReconnect = false; state.account = null;
  }
  function requireReconnect(message) {
    state.linked = state.connectionVerified = false; state.needsReconnect = true;
    state.status = 'unlinked'; state.lastError = message;
  }
  function verifiedAccount(account) {
    state.linked = state.connectionVerified = true; state.needsReconnect = false;
    state.account = account; state.lastError = null;
  }
  function setClientSecret(value) { clientSecret = typeof value === 'string' ? value.slice(0, 16384) : ''; }
  const readyVault = () => !!vault && ['load', 'save', 'clear'].every(key => typeof vault[key] === 'function');
  async function loadTokens() {
    if (loaded) return tokens;
    if (!readyVault()) throw new Error('Gmail requires the installed desktop app to save its connection securely.');
    if (!loading) loading = (async () => {
      const value = await vault.load();
      tokens = value && typeof value === 'object' && typeof value.clientId === 'string' && (typeof value.refreshToken === 'string' || typeof value.accessToken === 'string') ? value : null;
      loaded = true; state.linked = !!tokens; state.account = tokens?.account || null;
      return tokens;
    })().finally(() => { loading = null; });
    return loading;
  }
  async function persistTokens(value) {
    if (!readyVault()) throw new Error('Secure Gmail storage is unavailable. Restart the desktop app.');
    const result = await vault.save(value);
    if (result === false || result?.ok === false) throw new Error('Gmail credentials could not be saved securely. Restart the desktop app and connect again.');
    tokens = value; loaded = true; state.linked = true; state.account = value.account || null;
  }
  async function refreshToken(signal) {
    await loadTokens();
    if (!tokens?.refreshToken) throw reconnectError('Connect Gmail again to renew authorization.');
    const clientId = String(settings.read().gmailClientId || '').trim();
    if (clientId !== tokens.clientId) throw reconnectError('The Google OAuth client changed. Connect Gmail again.');
    if (!refreshing) refreshing = (async () => {
      const fields = { client_id: clientId, grant_type: 'refresh_token', refresh_token: tokens.refreshToken };
      if (clientSecret) fields.client_secret = clientSecret;
      const fresh = await tokenRequest(fields, { fetchImpl, signal });
      signal?.throwIfAborted();
      await persistTokens({ ...tokens, ...fresh, refreshToken: fresh.refreshToken || tokens.refreshToken });
      return fresh.accessToken;
    })().finally(() => { refreshing = null; });
    return refreshing;
  }
  async function getAccessToken(signal) {
    await loadTokens();
    if (!tokens) throw new Error('Connect Gmail first.');
    if (String(settings.read().gmailClientId || '').trim() !== tokens.clientId) throw reconnectError('The Google OAuth client changed. Connect Gmail again.');
    return tokens.accessToken && Number(tokens.expiresAt) > Date.now() + 60000 ? tokens.accessToken : refreshToken(signal);
  }
  const api = createApi({ getAccessToken, refreshToken, fetchImpl });
  function status() {
    const s = settings.read();
    return { ...state, hasSavedConnection: !!tokens, progress: state.progress ? { ...state.progress } : null, enabled: !!s.gmailEnabled, configured: !!String(s.gmailClientId || '').trim(), vaultConfigured: readyVault(), query: String(s.gmailQuery || 'has:attachment'), syncMinutes: Number(s.gmailSyncMinutes) || 0, maxAttachmentMB: clamp(s.gmailMaxAttachmentMB, 1, 100, 25), maxMessagesPerSync: clamp(s.gmailMaxMessagesPerSync, 1, 5000, 500) };
  }
  async function beginConnect() {
    if (state.busy || session) return { ok: false, error: 'Stop the Gmail import or current sign-in before connecting again.' };
    if (!readyVault()) return { ok: false, error: 'Connect Gmail from the installed desktop app so credentials can be stored securely.' };
    clearTimeout(timer); state.nextScanAt = null; state.lastError = null; state.status = 'connecting'; state.busy = true;
    try {
      session = await startLoopback({ clientId: String(settings.read().gmailClientId || '').trim(), clientSecret, fetchImpl,
        onTokens: async (fresh, signal) => {
          const profile = await api.profile({ token: fresh.accessToken, signal });
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(profile.emailAddress || ''))) throw new Error('Google returned no Gmail account identity. Connect again.');
          const account = profile.emailAddress.toLowerCase();
          const [checkpoint, skipped] = await Promise.all([readCheckpoint(), readSkipped()]);
          signal.throwIfAborted();
          await persistTokens({ ...fresh, account, scope: fresh.scope || SCOPE, authorizedAt: Date.now() });
          verifiedAccount(account);
          state.resumable = checkpoint?.account === account;
          state.skippedEmails = skipped.filter(row => row.account === account && !row.retry).length;
          return { account: state.account };
        },
      });
      const current = session;
      let connected = false;
      current.result.then(() => {
        connected = true; state.status = 'linked'; state.lastError = null;
      }, error => {
        state.status = state.linked ? 'linked' : 'unlinked'; state.lastError = error.message;
      }).finally(() => {
        if (session === current) session = null;
        state.busy = false; schedule({ connected });
      });
      return { ok: true, authUrl: current.authUrl, expiresAt: current.expiresAt };
    } catch (error) { state.busy = false; state.status = state.linked ? 'linked' : 'unlinked'; state.lastError = error.message; schedule(); return { ok: false, error: error.message }; }
  }
  async function readCheckpoint() {
    try {
      const raw = JSON.parse(await fs.readFile(checkpointFile, 'utf8'));
      return raw && typeof raw.account === 'string' && Array.isArray(raw.pending) ? raw : null;
    } catch (_) { return null; }
  }
  async function writeCheckpoint(value) {
    await fs.mkdir(paths.DATA_DIR, { recursive: true });
    if (!value) { await fs.unlink(checkpointFile).catch(error => { if (error.code !== 'ENOENT') throw error; }); state.resumable = false; return; }
    await fs.writeFile(checkpointFile + '.tmp', JSON.stringify(value), { mode: 0o600 });
    await fs.rename(checkpointFile + '.tmp', checkpointFile); state.resumable = true;
  }
  // Emails set aside after failing on three runs: [{ id, account, sender, subject, error, at, retry }].
  async function readSkipped() {
    try {
      const rows = JSON.parse(await fs.readFile(skippedFile, 'utf8'));
      return Array.isArray(rows) ? rows.filter(row => row && typeof row.id === 'string' && typeof row.account === 'string') : [];
    } catch (_) { return []; }
  }
  async function writeSkipped(rows) {
    await fs.mkdir(paths.DATA_DIR, { recursive: true });
    if (!rows.length) await fs.unlink(skippedFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
    else { await fs.writeFile(skippedFile + '.tmp', JSON.stringify(rows.slice(-5000)), { mode: 0o600 }); await fs.rename(skippedFile + '.tmp', skippedFile); }
    state.skippedEmails = rows.filter(row => row.account === state.account && !row.retry).length;
  }
  async function readRows(file, use) {
    try {
      const input = nativeFs.createReadStream(file, { encoding: 'utf8' });
      const lines = readline.createInterface({ input, crlfDelay: Infinity });
      let inputError;
      input.on('error', error => { inputError = error; lines.close(); });
      for await (const line of lines) {
        if (line.length > 65536) continue;
        try { use(JSON.parse(line)); } catch (_) {}
      }
      if (inputError) throw inputError;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  async function appendRow(file, row) { await fs.mkdir(paths.DATA_DIR, { recursive: true }); await fs.appendFile(file, JSON.stringify(row) + '\n', { mode: 0o600 }); }
  async function readJournal() {
    const aliases = new Map();
    await readRows(journalFile, row => { if (/^gmail_[a-f0-9]{64}$/.test(row.id) && typeof row.recordId === 'string' && /^[a-f0-9]{64}$/.test(row.hash)) aliases.set(row.id, row); });
    return aliases;
  }
  // Rebuild evidence locally even if Gmail is disconnected or the account
  // needs reauthorisation. No message bodies, server requests or cloud reads.
  async function replayAssets() {
    if (!store.setField || closing || state.busy) return;
    const records = (store.everyRecord?.() || store.listRecords({})).filter(record =>
      record.source === 'gmail' && record.kind === 'image' && !record.purged && !store.isHidden?.(record.id));
    if (!records.length) return;
    const assets = createIndex({ cfg, store });
    const hashes = new Set(records.map(record => record.contentHash || record.hash));
    await readRows(journalFile, row => { if (hashes.has(row.hash)) assets.observe(row.hash, row.provenance); });
    const cancelled = () => closing || state.busy;
    for (const record of records) {
      if (cancelled()) break;
      await assets.refresh(record, null, cancelled);
    }
  }
  // Emails that were read to the end, with the items their attachments became:
  // { account, message, records }. An email never changes once it is in Gmail,
  // so it is not asked for again while all of that is still here. One with an
  // attachment over the size limit is not written down: the limit can change.
  async function readFinished(account) {
    const finished = new Map();
    await readRows(readFile, row => { if (row.partsVersion === PARTS_VERSION && row.account === account && typeof row.message === 'string' && Array.isArray(row.records)) finished.set(row.message, row.records); });
    return finished;
  }
  function placesOf(record) {
    if (!record?.filename || /[\\/:\0]/.test(record.filename) || /^\.+$/.test(record.filename)) return [];
    const directories = ['image', 'sticker'].includes(record.kind) ? [cfg.IMAGES_DIR] : record.kind === 'video' ? [cfg.LOCAL_VIDEO_DIR, cfg.VIDEO_DIR] : [cfg.FILES_DIR];
    return new Set([...directories.filter(Boolean).map(dir => path.join(dir, record.filename)), ...cloudPathsFor(record)]);
  }
  async function verifiedRecord(record, expectedHash, signal) {
    if (!expectedHash || (record?.hash !== expectedHash && record?.contentHash !== expectedHash)) return false;
    for (const file of placesOf(record)) {
      try { if (await files.hashFile(file, signal) === expectedHash) return true; }
      catch (_) { signal?.throwIfAborted(); }
    }
    return false;
  }
  async function identify(signal) {
    const profile = await api.profile({ signal });
    signal.throwIfAborted();
    const account = String(profile.emailAddress || '').toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account)) throw reconnectError('Could not identify this Gmail account. Connect again.');
    if (tokens?.account && tokens.account.toLowerCase() !== account) throw reconnectError('The signed-in Gmail account changed. Connect again.');
    return account;
  }

  async function checkLink(signal) {
    if (state.busy || session || closing || !state.linked) return null;
    state.busy = true;
    controller = new AbortController();
    const check = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const task = identify(check);
    activeRun = task;
    try {
      await task;
      state.connectionVerified = true;
      return true;
    } catch (err) {
      state.connectionVerified = false;
      if (!check.aborted && err.reconnect) requireReconnect(err.message);
      throw err;
    } finally {
      activeRun = controller = null;
      state.busy = state.stopping = false;
      schedule();
    }
  }
  async function sync({ reason = 'manual' } = {}) {
    if (state.busy || session) return { ok: false, error: 'Gmail is already busy.' };
    state.busy = true; state.status = 'scanning'; state.lastError = null; state.stopping = false; state.nextScanAt = null; clearTimeout(timer);
    controller = new AbortController(); const signal = controller.signal;
    const run = { saved: 0, held: 0, autoSkipped: 0, review: 0, restored: 0, images: 0, videos: 0, documents: 0, audio: 0, messages: 0, skipped: 0, duplicates: 0, failed: 0, complete: false, cancelled: false, firstError: null, issues: [], at: Date.now(), reason };
    state.progress = { phase: 'messages', messages: 0, saved: 0, held: 0, autoSkipped: 0, review: 0, restored: 0, skipped: 0, duplicates: 0, failed: 0 };
    const task = (async () => {
      let checkpoint;
      const issue = (name, error) => { run.firstError ||= error; if (run.issues.length < 25) run.issues.push({ name: String(name || 'Gmail attachment').slice(0, 300), error }); };
      const progress = () => {
        for (const key of ['messages', 'saved', 'held', 'autoSkipped', 'review', 'restored', 'skipped', 'duplicates', 'failed']) state.progress[key] = run[key];
      };
      try {
        await loadTokens(); signal.throwIfAborted();
        const account = await identify(signal);
        verifiedAccount(account);
        const s = settings.read(), query = String(s.gmailQuery || 'has:attachment').slice(0, 2000), maxMessages = Math.floor(clamp(s.gmailMaxMessagesPerSync, 1, 5000, 500));
        const limitBytes = Math.floor(clamp(s.gmailMaxAttachmentMB, 1, 100, 25) * 1024 * 1024), jsonLimit = Math.ceil(limitBytes / 3) * 4 + 4 * 1024 * 1024;
        const aliases = await readJournal(), candidates = new Map(), verified = new Set(), tried = new Set(), listedPages = new Set();
        const assets = createIndex({ cfg, store });
        for (const row of aliases.values()) {
          if (/^image\//.test(row.provenance?.mimetype) || store.get(row.recordId)?.kind === 'image') assets.observe(row.hash, row.provenance);
        }
        let skipped = await readSkipped(), relisted = false, passingInARow = 0;
        const retry = skipped.filter(row => row.account === account && row.retry).map(row => row.id);
        const skipIds = new Set(skipped.filter(row => row.account === account && !row.retry).map(row => row.id));
        // Set-aside records count too: a file put aside in Clean up is not saved again.
        const hiddenIds = typeof store.hiddenIds === 'function' ? store.hiddenIds() : new Set();
        for (const record of (typeof store.everyRecord === 'function' ? store.everyRecord() : store.listRecords({}))) if (record.source === 'gmail' && /^[a-f0-9]{64}$/.test(record.hash)) { if (!candidates.has(record.hash)) candidates.set(record.hash, []); candidates.get(record.hash).push(record); }
        const finished = await readFinished(account);
        // Explicit restores are independent of the current query, message
        // completion cache and older-mail checkpoint. Re-read each requested
        // message once, and only touch the parts requested by this account.
        const restoreOnly = reason === 'restore', restores = new Map();
        for (const { id, messageId } of screen?.retries?.('gmail', account) || []) {
          if (!/^gmail_[a-f0-9]{64}$/.test(id) || typeof messageId !== 'string' || !/^[\w-]{1,256}$/.test(messageId)) continue;
          if (!restores.has(messageId)) restores.set(messageId, new Set());
          restores.get(messageId).add(id);
        }
        const restoreQueue = restores.entries();
        const isFinished = async id => {
          if (!finished.has(id)) return false;
          for (const recordId of finished.get(id)) {
            const record = store.get(recordId);
            if (!hiddenIds.has(recordId) && !await catalog.available(record, record?.size, signal)) return false;
          }
          return true;
        };
        const idsOf = page => [...new Set((page.messages || []).map(item => String(item.id || '')).filter(id => id && !skipIds.has(id)))];
        checkpoint = await readCheckpoint();
        if (checkpoint?.account !== account || checkpoint?.query !== query) checkpoint = { account, query, pageToken: '', nextPageToken: '', pending: [], atEnd: false };
        const resumed = !!(checkpoint.pageToken || checkpoint.pending.length);
        // How many runs each waiting email has failed on, by message id.
        if (!checkpoint.attempts || typeof checkpoint.attempts !== 'object' || Array.isArray(checkpoint.attempts)) checkpoint.attempts = {};
        // "Retry skipped emails" puts them at the front of the queue with a clean slate.
        if (!restoreOnly) {
          if (retry.length) { checkpoint.pending = [...new Set([...retry, ...checkpoint.pending])]; for (const id of retry) delete checkpoint.attempts[id]; }
          await writeCheckpoint(checkpoint);
          if (retry.length) { skipped = skipped.filter(row => !(row.account === account && row.retry)); await writeSkipped(skipped); }
          else state.skippedEmails = skipped.filter(row => row.account === account && !row.retry).length;
        }
        // The saved place is somewhere in the older mail, and getting to the end
        // of that can take many runs. Mail that arrived since is at the top of
        // the list and goes first. `head` is that top as it was last seen.
        let checkNewMail = resumed;
        const refreshHead = async () => {
          const top = idsOf(await api.list({ query, pageToken: '', maxResults: Math.min(100, maxMessages), signal }));
          const known = new Set([...(Array.isArray(checkpoint.head) ? checkpoint.head : []), ...checkpoint.pending]), arrived = [];
          for (const id of top) if (!known.has(id) && !await isFinished(id)) arrived.push(id);
          checkpoint.pending = [...arrived, ...checkpoint.pending]; checkpoint.head = top;
          await writeCheckpoint(checkpoint);
        };
        const unsure = new Map();
        // Counts a failed run against one email. At STRIKES_OUT the email is
        // set aside, with the reason, so everything behind it can be read.
        // Nothing is lost: "Retry skipped emails" queues it again.
        const strike = async (id, weight, trouble) => {
          const strikes = (Number(checkpoint.attempts[id]) || 0) + weight;
          if (strikes < STRIKES_OUT) { checkpoint.attempts[id] = strikes; return; }
          skipped = skipped.filter(row => !(row.account === account && row.id === id));
          skipped.push({ id, account, sender: trouble.sender.slice(0, 500), subject: trouble.subject.slice(0, 500), error: trouble.error.slice(0, 500), at: Date.now() });
          await writeSkipped(skipped); skipIds.add(id);
          checkpoint.pending = checkpoint.pending.filter(other => other !== id); delete checkpoint.attempts[id];
          run.failed -= trouble.failedHere; run.skipped++; run.skippedEmails = (run.skippedEmails || 0) + 1;
          issue(trouble.subject || 'Email', 'Set aside after failing on every try: ' + trouble.error + ' Choose Retry skipped emails to try it once more.');
        };
        while (tried.size < maxMessages) {
          signal.throwIfAborted();
          const [restoreMessage, requested] = restoreQueue.next().value || [];
          if (!requested && restoreOnly) { run.complete = !run.failed; break; }
          if (!requested && checkNewMail) { await refreshHead(); checkNewMail = false; }
          if (!requested && !checkpoint.pending.length) {
            if (checkpoint.atEnd) { run.complete = true; await writeCheckpoint(null); break; }
            const pageKey = checkpoint.pageToken || 'first';
            if (listedPages.has(pageKey)) throw new Error('Gmail repeated a page token. Retry the import later.');
            listedPages.add(pageKey);
            let page;
            try { page = await api.list({ query, pageToken: checkpoint.pageToken, maxResults: Math.min(100, maxMessages - tried.size), signal }); }
            catch (error) {
              // Gmail no longer accepts the saved place in the list. Start the
              // list again from the top, once; what is already saved is skipped.
              if (error.status !== 400 || !checkpoint.pageToken || relisted) throw error;
              relisted = true; listedPages.clear();
              Object.assign(checkpoint, { pageToken: '', nextPageToken: '', pending: [], atEnd: false });
              await writeCheckpoint(checkpoint); continue;
            }
            const ids = idsOf(page);
            if (!checkpoint.pageToken) checkpoint.head = ids;
            checkpoint.pending = [];
            for (const id of ids) {
              signal.throwIfAborted();
              if (!await isFinished(id)) checkpoint.pending.push(id);
              else if (!tried.has(id) && !restores.has(id)) { run.messages++; run.skipped += finished.get(id).length; }
            }
            progress();
            checkpoint.nextPageToken = String(page.nextPageToken || ''); checkpoint.atEnd = !checkpoint.nextPageToken;
            await writeCheckpoint(checkpoint);
            if (!checkpoint.pending.length) { checkpoint.pageToken = checkpoint.nextPageToken; continue; }
          }
          const messageId = restoreMessage || checkpoint.pending.find(id => !tried.has(id));
          if (!messageId) break; // Failed messages remain queued for the next run.
          if (!requested) tried.add(messageId);
          run.messages++; state.progress.phase = 'messages';
          const became = []; let askAgain = false;           // see readFinished
          let messageComplete = true, failedHere = 0, lastFailure = '', passed = false, sender = '', subject = '';
          const failed = (name, error) => { messageComplete = false; failedHere++; run.failed++; lastFailure = plain(error); if (passing(error)) passed = true; issue(name, lastFailure); };
          // Only hold a receipt while publishing this part. Other requests,
          // including siblings in the same message, remain cancellable.
          const finishRestore = async (id, record) => {
            const item = store.get(record.id);
            if (!item || item.purged || (store.isHidden?.(item.id) ?? store.hiddenIds?.().has(item.id))) return;
            // Preserve completed siblings without marking an unfinished
            // message complete. A retry can reuse a previously saved file.
            const previous = requested && finished.get(messageId);
            if (previous && !previous.includes(item.id)) {
              const records = [...previous, item.id];
              await appendRow(readFile, { partsVersion: PARTS_VERSION, account, message: messageId, records });
              finished.set(messageId, records);
            }
            if (store.isImportHeld?.(item)) {
              if (item.importScreen?.evidence === 'user' || await screen.release(item) === false) return;
            }
            screen.restored(id);
            requested?.delete(id);
            run.restored++;
          };
          try {
            const message = await api.message(messageId, { signal, limit: jsonLimit });
            sender = mime.header(message.payload, 'from'); subject = mime.header(message.payload, 'subject');
            const bulk = !!mime.header(message.payload, 'list-unsubscribe') || /^(bulk|list|junk)\b/i.test(mime.header(message.payload, 'precedence'));
            for (const part of mime.attachments(message.payload)) {
              signal.throwIfAborted();
              const id = mime.recordId(account, messageId, part.partId), alias = aliases.get(id), prior = store.get(alias?.recordId || id);
              if (requested && !requested.has(id)) continue;
              const hidden = store.hiddenIds?.() || new Set();
              if (prior && (prior.purged || hidden.has(prior.id))) { run.skipped++; became.push(prior.id); continue; }
              const original = mime.safeName(part.filename, part.mime);
              let prepared, unlock, releaseClaim;
              try {
                if (prior && await verifiedRecord(prior, alias?.hash || prior.contentHash || prior.hash, signal)) {
                  if (requested) {
                    releaseClaim = screen.claimRetry(id, account);
                    if (releaseClaim) await finishRestore(id, prior);
                    else requested.delete(id);
                  }
                  run.skipped++; became.push(prior.id); continue;
                }
                state.progress.phase = 'attachment'; state.progress.currentFile = original; progress();
                if (part.size > limitBytes) { askAgain = true; run.skipped++; issue(original, 'Larger than the configured attachment limit. Raise the limit to import it on a later scan.'); continue; }
                const kind = mime.mediaKind(part.mime, original);
                const info = { id, source: 'gmail', kind, name: original, mime: part.mime, size: part.size,
                  inline: part.inline, bulk, subject, sender, account, messageId, partId: part.partId, signal };
                // Repairing an older file must never subject it to a new
                // filter. The first pass sees no message body or file bytes.
                const fresh = !prior && !alias;
                const before = fresh || requested ? await screen?.before?.(info, aliases) : null;
                signal.throwIfAborted();
                const restoring = before?.action === 'keep';
                // The queue is a snapshot. A cancellation may already have
                // arrived while fetching this message or an earlier sibling.
                if (requested && !restoring) { requested.delete(id); run.skipped++; continue; }
                if (before?.action === 'skip') { run.autoSkipped++; run.skipped++; continue; }
                const body = part.attachmentId ? await api.attachment(messageId, part.attachmentId, { signal, limit: jsonLimit }) : part;
                const declaredSize = Number.isFinite(Number(body.size)) ? Number(body.size) : part.size;
                if (declaredSize > limitBytes) { askAgain = true; run.skipped++; issue(original, 'Larger than the configured attachment limit.'); continue; }
                // An empty attachment has nothing to save. It is not a failure to try again.
                if (!body.data && !declaredSize) { run.skipped++; issue(original, 'Empty attachment - nothing to save.'); continue; }
                const provenance = mime.provenance({ ...message, id: messageId }, account, part);
                const directory = kind === 'image' ? cfg.IMAGES_DIR : kind === 'video' ? cfg.LOCAL_VIDEO_DIR : cfg.FILES_DIR;
                const filename = new Date(provenance.originalTimestamp).toISOString().slice(0, 19).replace(/[-:T]/g, '') + '__gmail__' + id.slice(6, 38) + '__' + original;
                prepared = await files.saveAttachment({ data: body.data, directory, filename, limitBytes, declaredSize, signal });
                // Serialize the check and save by content across all importers.
                unlock = await catalog.lock(prepared.hash, signal);
                let canonical = null;
                for (const candidate of candidates.get(prepared.hash) || []) {
                  const key = candidate.id + ':' + prepared.hash;
                  // A set-aside copy has left its folder; its hash on the record is enough.
                  if (verified.has(key) || hiddenIds.has(candidate.id) || await verifiedRecord(candidate, prepared.hash, signal)) { verified.add(key); canonical = candidate; break; }
                }
                canonical ||= await catalog.find(prepared, signal);
                // A retry can still be cancelled during download, staging or
                // deduplication. Claim before linking, releasing or committing.
                if (restoring) {
                  releaseClaim = screen.claimRetry(id, account);
                  if (!releaseClaim) { requested?.delete(id); run.skipped++; continue; }
                }
                if (canonical) {
                  await catalog.link(canonical, 'gmail', original);
                  if (kind === 'image' && canonical.source === 'gmail' && !hiddenIds.has(canonical.id)) {
                    assets.observe(prepared.hash, provenance);
                    await assets.refresh(canonical, prepared.temporary);
                  }
                  run.duplicates++; run.skipped++;
                }
                else {
                  canonical = { id, ts: provenance.originalTimestamp, importedAt: Date.now(), dateSource: 'gmail', dir: 'in', kind, source: 'gmail', chat: provenance.sender || 'Gmail', number: '', mimetype: part.mime, filename, docName: part.filename, serve: '/media/' + (kind === 'image' ? 'images/' : kind === 'video' ? 'videos/' : 'files/') + encodeURIComponent(filename), size: prepared.size, caption: provenance.subject, generated: false, cloud: false, hash: prepared.hash, ...provenance };
                  const existing = store.get(id);
                  if (kind === 'image' && !existing) {
                    canonical.gmailAsset = await assets.describe(canonical, prepared.temporary, !restoring && settings.read().gmailHoldJunk !== false);
                  } else if (kind === 'image' && existing.hash === prepared.hash) {
                    // Repairing a missing local file must not move an older
                    // record into the held list, even if the setting changed.
                    assets.observe(prepared.hash, provenance);
                    await assets.refresh(existing, prepared.temporary);
                  }
                  // Only new, distinct bytes reach the second pass. A user
                  // restore outweighs both the model and the legacy rules.
                  let decision;
                  if (restoring) decision = { action: 'keep', restore: true };
                  else if (fresh && !existing) {
                    decision = await screen?.inspect?.({ ...info, file: prepared.temporary, size: prepared.size, hash: prepared.hash, asset: canonical.gmailAsset || null });
                  }
                  // Verify the final file before apply can persist a label.
                  // Documents carry Windows' "downloaded from the internet" mark.
                  await files.commitAttachment(prepared, signal, { fromInternet: kind !== 'image' && kind !== 'video' });
                  let held = !!canonical.gmailAsset?.held;
                  if (decision && screen?.apply) {
                    if (canonical.gmailAsset) canonical.gmailAsset.held = false;
                    held = await screen.apply(canonical, decision);
                  }
                  if (restoring) canonical.importKept = true;
                  const added = store.addRecord(canonical);
                  if (added) {
                    run.saved++; run[kind === 'image' ? 'images' : kind === 'video' ? 'videos' : kind === 'audio' ? 'audio' : 'documents']++;
                    if (held) {
                      run.held++;
                      if (decision?.action === 'skip') run.autoSkipped++;
                      else run.review++;
                    } else {
                      try { noteNewMedia(canonical); } catch (_) {}
                      try { nudgeBackup(canonical); } catch (_) {}
                    }
                  }
                  else { canonical = existing || canonical; run.skipped++; }
                  if (!candidates.has(prepared.hash)) candidates.set(prepared.hash, []); candidates.get(prepared.hash).push(canonical); verified.add(canonical.id + ':' + prepared.hash);
                }
                const row = { id, recordId: canonical.id, hash: prepared.hash, size: prepared.size, provenance, importedAt: Date.now() };
                await appendRow(journalFile, row); aliases.set(id, row); became.push(canonical.id);
                if (restoring) await finishRestore(id, canonical);
              } catch (error) {
                signal.throwIfAborted(); if (error.reconnect || error.status === 401 || error.status === 403 || error.status === 429) throw error;
                failed(original, error);
              } finally { releaseClaim?.(); unlock?.(); if (prepared) await fs.unlink(prepared.temporary).catch(() => {}); progress(); }
            }
          } catch (error) {
            signal.throwIfAborted();
            if (error.reconnect || error.status === 401 || error.status === 403 || error.status === 429) throw error;
            if (error.status === 404) { askAgain = true; run.skipped++; issue('Email no longer available', error.message); }
            else failed('Email attachment scan', error);
          }
          if (requested) {
            if (requested.size && !failedHere) failed('Gmail attachment', new Error('The requested attachment could not be restored. Check that it is available and within your size limit.'));
            progress();
            continue;
          }
          const trouble = { sender, subject, error: lastFailure, failedHere };
          if (messageComplete && !askAgain) { finished.set(messageId, became); await appendRow(readFile, { partsVersion: PARTS_VERSION, account, message: messageId, records: became }); }
          if (messageComplete) { checkpoint.pending = checkpoint.pending.filter(id => id !== messageId); delete checkpoint.attempts[messageId]; passingInARow = 0; }
          else if (passed) { passingInARow++; unsure.set(messageId, trouble); }
          else { passingInARow = 0; await strike(messageId, 2, trouble); }
          if (!checkpoint.pending.length && checkpoint.nextPageToken) { checkpoint.pageToken = checkpoint.nextPageToken; checkpoint.nextPageToken = ''; }
          await writeCheckpoint(checkpoint); progress();
          // Three emails in a row failed for a reason that is not theirs. Stop
          // here rather than fail the whole page; none of them lost a try.
          if (passingInARow >= 3) { run.firstError = 'The import stopped because the connection or the disk kept failing. Nothing was skipped - it carries on at the next import. ' + lastFailure; break; }
        }
        // The run went on past these failures, so they were not a dead line.
        if (passingInARow < 3 && unsure.size) {
          for (const [id, trouble] of unsure) await strike(id, 1, trouble);
          if (!checkpoint.pending.length && checkpoint.nextPageToken) { checkpoint.pageToken = checkpoint.nextPageToken; checkpoint.nextPageToken = ''; }
          await writeCheckpoint(checkpoint); progress();
        }
        if (!restoreOnly && !checkpoint.pending.length && checkpoint.atEnd) { run.complete = true; await writeCheckpoint(null); }
        state.status = run.failed ? 'error' : 'linked'; state.lastError = run.failed ? run.firstError : null;
        return { ok: !run.failed, ...run, resumable: state.resumable };
      } catch (error) {
        run.cancelled = signal.aborted;
        if (!run.cancelled) {
          run.failed++; issue('Gmail import', plain(error)); state.lastError = plain(error);
          state.connectionVerified = false;
          if (error.reconnect) {
            run.needsReconnect = true; run.firstError = plain(error);
            requireReconnect(run.firstError);
          }
          // A broken query or denied API permission needs settings fixed. It
          // should not generate another failed request every few minutes.
          if (error.status === 400 || error.status === 403) run.checkSettings = true;
        }
        state.status = state.linked ? run.cancelled ? 'linked' : 'error' : 'unlinked';
        return { ok: run.cancelled, error: run.cancelled ? undefined : plain(error), ...run, resumable: state.resumable };
      } finally {
        run.finishedAt = Date.now(); state.lastRun = run;
        // Restoring an individual attachment must not delay the next scan.
        if (reason === 'restore') run.lastScanAt = state.lastScanAt;
        else state.lastScanAt = run.finishedAt;
        try { history.write('gmail', run); } catch (_) {}
        state.busy = false; state.stopping = false; state.progress = null; controller = null; activeRun = null;
        schedule();
      }
    })();
    activeRun = task; return task;
  }
  function stop() {
    if (session) { session.cancel(); return { ok: true }; }
    if (!controller) return { ok: false, error: 'No Gmail import is running.' };
    state.stopping = true; controller.abort(new Error('Gmail import stopped. Your progress is saved.')); return { ok: true };
  }
  // Puts every email that was set aside back at the front of the queue and
  // starts an import. Answers at once; the import reports through the state.
  async function retrySkipped() {
    if (state.busy || session) return { ok: false, error: 'Gmail is already busy.' };
    if (!state.linked || !state.account) return { ok: false, error: 'Connect Gmail first.' };
    const rows = await readSkipped(), mine = rows.filter(row => row.account === state.account);
    if (!mine.length) return { ok: false, error: 'No skipped emails to retry.' };
    for (const row of mine) row.retry = true;
    await writeSkipped(rows);
    sync({ reason: 'retry-skipped' }).catch(() => {});
    return { ok: true, started: true, count: mine.length };
  }
  async function disconnect() {
    const pendingSession = session; pendingSession?.cancel();
    controller?.abort(new Error('Gmail disconnected.'));
    await Promise.allSettled([activeRun, pendingSession?.result].filter(Boolean));
    clearTimeout(timer); state.nextScanAt = null;
    try {
      if (!readyVault()) throw new Error('Open the installed desktop app to forget this connection securely.');
      const result = await vault.clear(); if (result === false || result?.ok === false) throw new Error('Could not clear the saved Gmail connection. Retry.');
      tokens = null; loaded = true; session = null; state.linked = state.connectionVerified = state.needsReconnect = false;
      state.account = null; state.status = 'unlinked'; state.lastError = null; state.skippedEmails = 0; state.resumable = false;
      return { ok: true };
    } catch (error) { state.lastError = error.message; return { ok: false, error: error.message }; }
  }
  function schedule({ connected = false } = {}) {
    clearTimeout(timer); timer = null; state.nextScanAt = null;
    const s = settings.read(), minutes = Number(s.gmailSyncMinutes) || 0;
    if (closing || !s.gmailEnabled || !state.linked || state.busy || session || minutes <= 0) return;
    const last = state.lastRun, now = Date.now();
    let interval = clamp(minutes, 5, 10080, 60) * 60000;
    // A batch limit bounds a single run, not how long a large mailbox takes
    // to catch up. An explicit Stop waits for the normal schedule.
    if (!last?.cancelled && !last?.checkSettings) {
      if (last?.failed) interval = Math.min(interval, 5 * 60000);
      else if (state.resumable) interval = 60000;
    }
    // Anchor to the last run so reopening the app or saving settings cannot
    // continually postpone a due check. Leave time for the desktop to start.
    const fresh = connected || !state.lastScanAt || tokens?.authorizedAt > state.lastScanAt;
    const delay = fresh ? 5000 : Math.max(5000, Math.min(interval, state.lastScanAt + interval - now));
    state.nextScanAt = now + delay;
    timer = setTimeout(() => {
      timer = null; state.nextScanAt = null;
      const current = settings.read();
      if (!closing && state.linked && current.gmailEnabled && Number(current.gmailSyncMinutes) > 0) sync({ reason: 'scheduled' }).catch(() => {});
    }, delay);
    timer.unref?.();
  }
  async function init() {
    closing = false; state.lastRun = history.read('gmail');
    state.lastScanAt = state.lastRun?.reason === 'restore' ? state.lastRun.lastScanAt : state.lastRun?.finishedAt || null;
    try {
      await loadTokens();
      state.resumable = !!tokens && (await readCheckpoint())?.account === state.account;
      state.skippedEmails = (await readSkipped()).filter(row => row.account === state.account && !row.retry).length;
      const last = state.lastRun, s = settings.read();
      state.status = state.linked ? 'saved' : s.gmailEnabled ? 'unlinked' : 'off';
      // A failed grant in the previous release left encrypted credentials on
      // disk. They are useful to identify the account, not proof of access.
      if (tokens && tokens.clientId !== String(s.gmailClientId || '').trim()) {
        requireReconnect('The Google OAuth client changed. Connect Gmail again.');
      } else if (tokens && !tokens.refreshToken && !(tokens.accessToken && Number(tokens.expiresAt) > Date.now() + 60000)) {
        requireReconnect('Connect Gmail again to renew authorization.');
      } else if (tokens && last?.failed && !(tokens.authorizedAt > state.lastScanAt)) {
        const message = last.firstError || 'The last Gmail import failed. Retry the import.';
        if (last.needsReconnect || /Google authorization expired or was revoked|Gmail authorization is no longer valid|Connect Gmail again to renew authorization/i.test(message)) requireReconnect(message);
        else { state.status = 'error'; state.lastError = message; }
      }
    }
    catch (error) { state.status = 'unlinked'; state.lastError = error.message; }
    schedule();
    replaying = replayAssets().catch(() => console.warn('[gmail] Local attachment review could not finish.'));
    await replaying;
  }
  async function shutdown() { closing = true; clearTimeout(timer); const current = session; current?.cancel(); controller?.abort(new Error('App closing; import progress is saved.')); await Promise.allSettled([activeRun, current?.result, replaying].filter(Boolean)); }
  return { setVault, setClientSecret, init, checkLink, beginConnect, connect: beginConnect, disconnect, sync, scan: sync, retrySkipped, stop, cancel: stop, schedule, status, getState: status, shutdown };
}

let instance;
function current() {
  if (!instance) instance = createConnector({ settings: require('../settings'), cfg: require('../config'), paths: require('../paths'), store: require('../store'), history: require('../source-history'), screen: require('../import-screen'), noteNewMedia: record => require('../ai').noteNewMedia(record), nudgeBackup: record => require('../backup').nudge(record), cloudPathsFor: record => require('../backup').cloudPathsFor(record) });
  return instance;
}
module.exports = { createConnector };
for (const method of ['setVault', 'setClientSecret', 'init', 'checkLink', 'beginConnect', 'connect', 'disconnect', 'sync', 'scan', 'retrySkipped', 'stop', 'cancel', 'schedule', 'status', 'getState', 'shutdown']) module.exports[method] = (...args) => current()[method](...args);

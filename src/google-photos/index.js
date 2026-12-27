'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const paths = require('../paths');
const cfg = require('../config');
const settings = require('../settings');
const store = require('../store');
const history = require('../source-history');
const { ORIGIN, walkLibrary, photoTime } = require('./library');
const { createDownloader, hashFile } = require('./download');
const auth = require('./auth');
const takeout = require('./takeout');
const lock = require('./lock');
const { create: createCatalog, digestOf } = require('../import-catalog');
const screen = require('../import-screen');
const catalog = createCatalog({ cfg, store, cloudPathsFor: row => require('../backup').cloudPathsFor?.(row) || [] });

const PROFILE_DIR = paths.GOOGLE_PHOTOS_DIR;
const MARKER = path.join(PROFILE_DIR, 'linked.json');
const SEEN_FILE = path.join(paths.DATA_DIR, 'googlephotos-seen.json');
// Items the browser import could not download: { recordId: { attempts, lastError, at, kind } }.
// kind 'unsupported' (a type or a ZIP this app cannot keep) is never downloaded
// again; anything else is passed over on automatic looks after two tries and
// tried again on Import now, or once a week.
const FAILED_FILE = path.join(paths.DATA_DIR, 'googlephotos-failed.json');
const RETRY_FAILED_MS = 7 * 24 * 3600000;
// A web page (a sign-in or error page, also when it arrives named .html) is
// not "unsupported": that item is tried again once the sign-in works.
const unsupportedError = message => /unsupported download type: (?!html?\b)|returned a ZIP/i.test(String(message || ''));
const state = { status: 'off', linked: false, busy: false, lastScanAt: null, lastError: null, lastRun: null, lastBrowserRun: null, lastTakeoutRun: null, nextScanAt: null, progress: null, stopping: false };
let browser = null, closingBrowser = null, timer = null, controller = null, wasEnabled = false;
let closing = false;          // the app is shutting down: nothing new is started
const work = new Set();       // the sign-in, check or import that is running
const CLOSING = { ok: false, error: 'The app is closing.' };
// Remembers the running job, so closing the app can wait for it to wind down.
const tracked = promise => { work.add(promise); promise.then(() => work.delete(promise), () => work.delete(promise)); return promise; };
const log = (...args) => console.log('[google-photos]', ...args);
const hasProfile = () => fs.existsSync(MARKER);
const recordId = mediaId => 'googlephotos_' + crypto.createHash('sha256').update(mediaId).digest('hex');

function markLinked(linked) {
  if (linked) {
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
    fs.writeFileSync(MARKER, JSON.stringify({ at: Date.now() }));
  } else fs.rmSync(MARKER, { force: true });
  state.linked = linked;
}

async function launch({ headed = false } = {}) {
  const profile = require('../browser-profile');
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  profile.forgetTabs(PROFILE_DIR);
  // Google refuses sign-in to, and serves no library to, a browser that
  // announces itself as automated. These are the flags the Gemini and ChatGPT
  // connectors already use; without them this connector could never sign in
  // or read the library, and failed every scan from October 2026 on.
  const args = ['--disable-gpu', '--lang=en-US', ...profile.QUIET_ARGS, '--disable-blink-features=AutomationControlled'];
  if (process.env.WB_NO_SANDBOX === '1') args.push('--no-sandbox', '--disable-setuid-sandbox');
  browser = await require('puppeteer').launch({
    headless: !headed, args, userDataDir: PROFILE_DIR, ignoreDefaultArgs: ['--enable-automation'],
    defaultViewport: headed ? null : { width: 1280, height: 900 }, protocolTimeout: 120000,
    ...(cfg.CHROME_PATH ? { executablePath: cfg.CHROME_PATH } : {}),
  });
  return browser;
}

async function closeBrowser() {
  if (closingBrowser) return closingBrowser;
  const current = browser; browser = null;
  if (current) {
    closingBrowser = current.close().catch(() => {});
    try { await closingBrowser; } finally { closingBrowser = null; }
  }
}

// A headless browser names itself "HeadlessChrome"; Google treats that as a bot.
async function plainAgent(b, page) {
  try { const ua = await b.userAgent(); if (/HeadlessChrome/.test(ua)) await page.setUserAgent(ua.replace('HeadlessChrome', 'Chrome')); } catch (_) {}
}

async function openPage(b, url = ORIGIN + '/?hl=en') {
  const page = await b.newPage();
  await plainAgent(b, page);
  page.setDefaultTimeout(60000);
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  return page;
}

const unreadable = signedIn => signedIn
  ? 'Google showed your account but the photo timeline did not load. Try signing in again.'
  : 'Could not verify the Google Photos browser sign-in. Reconnect the automatic import in Sources. Picker access only covers photos you choose.';

async function requireSignIn(page, signal) {
  // An account redirect may finish on its own. Allow a few seconds before
  // treating a persistent sign-in page as an expired browser session.
  let loginChecks = 0, signedIn = false;
  for (let i = 0; i < 45; i++) {
    signal?.throwIfAborted();
    const current = await auth.inspect(page);
    if (current.closed) throw new Error('The Google Photos browser closed before the timeline loaded.');
    if (current.blocked) { markLinked(false); throw new Error(auth.blockedMessage()); }
    if (current.readable) { markLinked(true); return; }
    signedIn ||= current.ready;
    loginChecks = current.login ? loginChecks + 1 : 0;
    if (loginChecks >= 4) {
      markLinked(false);
      throw new Error('The Google Photos browser is signed out. Sign in again to resume automatic imports. Your Picker connection is separate.');
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(unreadable(signedIn));
}

function connect() { return closing ? Promise.resolve(CLOSING) : tracked(connectNow()); }
async function connectNow() {
  if (state.busy) return { ok: false, error: 'Google Photos is already busy' };
  const release = lock.acquire('browser-sign-in');
  if (!release) return { ok: false, busy: true, error: 'Another Google Photos operation is running.' };
  state.busy = true; state.status = 'connecting'; state.lastError = null;
  controller = new AbortController();
  const signal = controller.signal;
  clearSchedule();
  let signedInAt = 0, connected = false;
  try {
    const b = await launch({ headed: true });
    const page = await openPage(b);
    const until = Date.now() + 10 * 60000;
    while (Date.now() < until && !page.isClosed()) {
      signal.throwIfAborted();
      const current = await auth.inspect(page);
      if (current.blocked) { markLinked(false); throw new Error(auth.blockedMessage()); }
      if (current.readable) {
        markLinked(true); state.status = 'linked'; connected = true;
        return { ok: true };
      }
      if (!current.ready) signedInAt = 0;
      else if (!signedInAt) signedInAt = Date.now();
      else if (Date.now() - signedInAt > 45000) throw new Error(unreadable(true));
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
    throw new Error(page.isClosed() ? 'Sign-in window closed before Google Photos connected. ' + auth.TAKEOUT_HELP : 'No Google Photos sign-in within ten minutes. ' + auth.TAKEOUT_HELP);
  } catch (error) {
    state.linked = false; state.lastError = error.message; state.status = hasProfile() ? 'error' : 'unlinked';
    return { ok: false, error: error.message };
  } finally { await closeBrowser(); state.busy = false; state.stopping = false; controller = null; release(); schedule({ connected }); }
}

function checkLink() { return closing ? Promise.resolve(state.linked) : tracked(checkLinkNow()); }
async function checkLinkNow() {
  if (state.busy) return state.linked;
  if (!hasProfile()) { state.linked = false; state.status = 'unlinked'; return false; }
  const release = lock.acquire('browser-check'); if (!release) return false;
  state.busy = true; clearSchedule(); controller = new AbortController();
  try {
    await requireSignIn(await openPage(await launch()), controller.signal);
    state.status = 'linked'; state.lastError = null;
    return true;
  } catch (error) { state.linked = false; state.lastError = error.message; state.status = hasProfile() ? 'error' : 'unlinked'; return false; }
  finally { await closeBrowser(); state.busy = false; state.stopping = false; controller = null; release(); schedule(); }
}

async function disconnect() {
  if (state.busy) return { ok: false, error: 'Stop the Google Photos import before forgetting this account.' };
  const release = lock.acquire('browser-forget'); if (!release) return { ok: false, busy: true, error: 'Another Google Photos operation is running.' };
  state.busy = true;
  clearSchedule();
  try {
    await closeBrowser();
    // This path is fixed by paths.js and always names this connector's profile.
    if (path.resolve(PROFILE_DIR) !== path.resolve(paths.APP_HOME, 'google-photos-session')) throw new Error('Unexpected Google Photos profile path');
    await fs.promises.rm(PROFILE_DIR, { recursive: true, force: true });
    state.linked = false; state.status = 'unlinked'; state.lastError = null; state.nextScanAt = null;
    return { ok: true };
  } catch (error) { state.lastError = error.message; return { ok: false, error: 'Could not forget Google Photos: ' + error.message }; }
  finally { state.busy = false; release(); schedule(); }
}

function readSeen() {
  try {
    const value = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (_) { return {}; }
}
function readFailed() {
  try {
    const value = JSON.parse(fs.readFileSync(FAILED_FILE, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (_) { return {}; }
}
function writeFailed(failed) {
  try {
    fs.mkdirSync(paths.DATA_DIR, { recursive: true });
    fs.writeFileSync(FAILED_FILE + '.tmp', JSON.stringify(failed));
    fs.renameSync(FAILED_FILE + '.tmp', FAILED_FILE);
  } catch (error) { log('could not save the list of failed items:', error.message); }
}
function writeSeen(seen) {
  fs.mkdirSync(paths.DATA_DIR, { recursive: true });
  fs.writeFileSync(SEEN_FILE + '.tmp', JSON.stringify(seen));
  fs.renameSync(SEEN_FILE + '.tmp', SEEN_FILE);
}

async function savedAlias(alias, signal) {
  if (!alias) return false;
  // Legacy entries held only the ID of another Google Photos record.
  if (typeof alias === 'string') return store.has(alias);
  const row = store.get(alias.recordId);
  if (!row || digestOf(row) !== alias.hash || !await catalog.available(row, row.size, signal)) return false;
  catalog.link(row, 'googlephotos', alias.name);
  return true;
}

// Keep both summaries in a single history write. A Takeout import neither
// verifies the web session nor changes when the next browser scan is due.
function rememberRun(run) {
  run.finishedAt = Date.now();
  state.lastRun = run;
  const isExport = run.method === 'takeout';
  if (isExport) state.lastTakeoutRun = run;
  else { state.lastBrowserRun = run; state.lastScanAt = run.finishedAt; }
  const other = isExport ? state.lastBrowserRun : state.lastTakeoutRun;
  try { history.write('googlephotos', other ? { ...run, other } : run); } catch (_) {}
}

// Timeline scans and whole-folder imports can contain incidental graphics.
// Screen a new file once, after byte deduplication and before committing it.
// Explicit Picker selections take a separate path in picker.js.
async function screenPhoto(rec, file, signal) {
  signal.throwIfAborted();
  const decision = await screen.inspect({
    id: rec.id, source: rec.source, kind: rec.kind, name: rec.docName, mime: rec.mimetype,
    size: rec.size, hash: rec.hash, file, signal,
  });
  signal.throwIfAborted();
  return decision;
}
async function addPhoto(rec, run, decision) {
  // Apply only after the copy succeeds so a failed copy leaves no AI label.
  const held = await screen.apply(rec, decision);
  if (!store.addRecord(rec)) return false;
  if (held) {
    run[decision?.action === 'skip' ? 'autoSkipped' : 'held']++;
    return true;
  }
  run.saved++;
  if (run.method === 'browser' && rec.kind === 'video') run.videos++;
  try { require('../ai').noteNewMedia(rec); } catch (_) {}
  try { require('../backup').nudge(rec); } catch (_) {}
  return true;
}

// Google Takeout is the supported full-library path. Read only the selected,
// extracted directory; leave the export untouched and keep a separate original.
// Checks a chosen Takeout folder without importing anything, so a wrong
// folder is refused at once while the import itself runs in the background.
async function validateTakeoutFolder(folder) {
  try { return { ok: true, root: await takeout.validateFolder(folder, [cfg.IMAGES_DIR, cfg.LOCAL_VIDEO_DIR, cfg.FILES_DIR, paths.DATA_DIR, PROFILE_DIR]) }; }
  catch (error) { return { ok: false, error: error.message }; }
}

function importFolder(options) { return closing ? Promise.resolve(CLOSING) : tracked(importFolderNow(options)); }
async function importFolderNow({ folder, reason = 'takeout' } = {}) {
  if (state.busy) return { ok: false, error: 'Google Photos is already busy' };
  const release = lock.acquire('takeout'); if (!release) return { ok: false, busy: true, error: 'Another Google Photos operation is running.' };
  const previous = { status: state.status, lastError: state.lastError };
  state.busy = true; state.status = 'scanning'; state.lastError = null; state.stopping = false;
  clearSchedule();
  controller = new AbortController();
  const signal = controller.signal;
  const run = { method: 'takeout', images: 0, videos: 0, saved: 0, skipped: 0, autoSkipped: 0, held: 0, ignored: 0, failed: 0, complete: false, cancelled: false, firstError: null, at: Date.now(), reason };
  state.progress = { phase: 'takeout', found: 0, images: 0, videos: 0, saved: 0, skipped: 0, autoSkipped: 0, held: 0, ignored: 0, failed: 0 };
  try {
    const root = await takeout.validateFolder(folder, [cfg.IMAGES_DIR, cfg.LOCAL_VIDEO_DIR, cfg.FILES_DIR, paths.DATA_DIR, PROFILE_DIR]);
    const metadataFor = takeout.metadataReader();
    let consecutiveFailures = 0;
    for await (const item of takeout.walkMedia(root, { signal, onProgress: progress => { Object.assign(state.progress, progress); run.ignored = progress.ignored; } })) {
      signal.throwIfAborted();
      if (item.kind === 'video') run.videos++; else run.images++;
      let unlock;
      try {
        const original = await takeout.inspectFile(item, root, signal);
        const id = recordId('takeout:' + original.hash);
        unlock = await catalog.lock(original.hash, signal);
        const canonical = await catalog.find({ hash: original.hash, size: original.size }, signal);
        if (canonical) {
          catalog.link(canonical, 'googlephotos', item.name);
          run.skipped++; consecutiveFailures = 0; continue;
        }
        const metadata = await metadataFor(item);
        signal.throwIfAborted();
        const dated = takeout.takenTime(metadata, original.mtimeMs);
        const filename = `${new Date(dated.ts).toISOString().slice(0, 19).replace(/[-:T]/g, '')}__googlephotos__${id.slice(-24)}.${item.ext}`;
        const directory = item.kind === 'video' ? cfg.LOCAL_VIDEO_DIR : cfg.IMAGES_DIR;
        await fs.promises.mkdir(directory, { recursive: true });
        const target = path.join(directory, filename);
        const rec = {
          id, ...dated, importedAt: Date.now(), dir: 'in', kind: item.kind, source: 'googlephotos', chat: 'Google Photos', number: '',
          mimetype: item.mime, filename, docName: item.name,
          serve: '/media/' + (item.kind === 'video' ? 'videos/' : 'images/') + encodeURIComponent(filename),
          size: original.size, caption: typeof metadata?.description === 'string' ? metadata.description.slice(0, 3000) : '',
          generated: false, cloud: false, hash: original.hash, importMethod: 'takeout',
        };
        const decision = await screenPhoto(rec, original.file, signal);
        // copyOriginal verifies the size and hash again before the archive
        // index is changed, even when the export changed during inspection.
        await takeout.copyOriginal(original, target, signal);
        if (!await addPhoto(rec, run, decision)) run.skipped++;
        consecutiveFailures = 0;
      } catch (error) {
        if (signal.aborted) throw error;
        run.failed++; run.firstError ||= error.message;
        if (++consecutiveFailures >= 3) throw new Error('Three exported files failed in a row. Import stopped; fix the storage problem and retry. ' + run.firstError);
      } finally {
        unlock?.();
        Object.assign(state.progress, { images: run.images, videos: run.videos, saved: run.saved, skipped: run.skipped, autoSkipped: run.autoSkipped, held: run.held, failed: run.failed });
      }
    }
    if (!run.images && !run.videos) throw new Error('No supported photos or videos were found. Extract every Google Photos Takeout ZIP, then choose its extracted Google Photos folder.');
    run.complete = !run.failed;
    return { ok: run.complete, ...run };
  } catch (error) {
    run.cancelled = signal.aborted;
    if (!run.cancelled) { run.failed = Math.max(1, run.failed); run.firstError ||= error.message; }
    return { ok: run.cancelled, error: run.cancelled ? undefined : error.message, ...run };
  } finally {
    Object.assign(state, previous);
    rememberRun(run);
    state.busy = false; state.progress = null; state.stopping = false; controller = null;
    log(`${reason}: ${run.saved} saved, ${run.skipped} already saved, ${run.failed} failed${run.cancelled ? ', stopped' : ''}`);
    release(); schedule();
  }
}

function scan(options) { return closing ? Promise.resolve(CLOSING) : tracked(scanNow(options)); }
async function scanNow({ reason = 'manual' } = {}) {
  if (state.busy) return { ok: false, error: 'Google Photos is already busy' };
  if (!hasProfile()) { state.linked = false; state.status = 'unlinked'; return { ok: false, error: 'Connect Google Photos first.' }; }
  const release = lock.acquire('browser-import'); if (!release) return { ok: false, busy: true, error: 'Another Google Photos operation is running.' };
  state.busy = true; state.status = 'scanning'; state.lastError = null; state.stopping = false;
  clearSchedule();
  controller = new AbortController();
  const signal = controller.signal;
  const run = { method: 'browser', images: 0, videos: 0, saved: 0, skipped: 0, autoSkipped: 0, held: 0, failed: 0, itemFailures: 0, knownFailures: 0, fatal: false, complete: false, cancelled: false, firstError: null, at: Date.now(), reason };
  state.progress = { phase: 'photos', images: 0, saved: 0, skipped: 0, autoSkipped: 0, held: 0, failed: 0 };
  let staging = null, downloader = null;
  const failedItems = readFailed();
  const automatic = reason === 'scheduled' || reason === 'startup';
  try {
    const aliases = readSeen();
    let consecutiveFailures = 0;
    const b = await launch();
    signal.throwIfAborted();
    const grid = await openPage(b);
    signal.throwIfAborted();
    await requireSignIn(grid, signal);
    await fs.promises.mkdir(paths.DATA_DIR, { recursive: true });
    staging = await fs.promises.mkdtemp(path.join(paths.DATA_DIR, 'googlephotos-download-'));
    downloader = await createDownloader(b, staging, cfg.DOWNLOAD_TIMEOUT_MS || 90000);
    const detail = await b.newPage();
    await plainAgent(b, detail);
    detail.setDefaultTimeout(60000);
    await detail.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
    const walked = await walkLibrary(grid, async item => {
      run.images++; state.progress.images = run.images;
      const id = recordId(item.mediaId);
      // Already here. It also ends a run of failures: the three-in-a-row stop
      // is for files that sit next to each other and all fail.
      if (store.has(id) || await savedAlias(aliases[id], signal)) { run.skipped++; consecutiveFailures = 0; state.progress.skipped = run.skipped; return; }
      // An item that failed before is not downloaded again for nothing.
      const known = failedItems[id];
      if (known && (known.kind === 'unsupported' || (automatic && known.attempts >= 2 && Date.now() - (known.at || 0) < RETRY_FAILED_MS))) {
        run.knownFailures++; state.progress.skipped = run.skipped; return;
      }
      let download = null, unlock;
      try {
        await detail.goto(item.url + '?hl=en', { waitUntil: 'domcontentloaded', timeout: 60000 });
        const destination = new URL(detail.url());
        if (destination.hostname === 'accounts.google.com') { markLinked(false); throw new Error('Google Photos is signed out — connect again.'); }
        if (destination.origin !== ORIGIN) throw new Error('Google Photos did not open the requested photo. Check your browser sign-in.');
        download = await downloader.download(detail, signal);
        const hash = await hashFile(download.file, signal);
        const size = (await fs.promises.stat(download.file)).size;
        unlock = await catalog.lock(hash, signal);
        const canonical = await catalog.find({ hash, size }, signal);
        if (canonical) {
          const name = path.win32.basename(download.filename);
          catalog.link(canonical, 'googlephotos', name);
          aliases[id] = { recordId: canonical.id, hash, name }; writeSeen(aliases);
          if (failedItems[id]) { delete failedItems[id]; writeFailed(failedItems); }
          consecutiveFailures = 0;
          run.skipped++;
          return;
        }
        signal.throwIfAborted();
        const importedAt = Date.now();
        const dated = photoTime(item, importedAt);
        const filename = `${new Date(dated.ts).toISOString().slice(0, 19).replace(/[-:T]/g, '')}__googlephotos__${id.slice(-24)}.${download.ext}`;
        // Video serving and the backup sweep already search this local fallback.
        const directory = download.kind === 'video' ? cfg.LOCAL_VIDEO_DIR : cfg.IMAGES_DIR;
        await fs.promises.mkdir(directory, { recursive: true });
        const target = path.join(directory, filename);
        const rec = {
          id, ...dated, importedAt, dir: 'in', kind: download.kind, source: 'googlephotos', chat: 'Google Photos', number: '',
          mimetype: download.mime, filename, docName: path.win32.basename(download.filename),
          serve: '/media/' + (download.kind === 'video' ? 'videos/' : 'images/') + encodeURIComponent(filename),
          size, caption: '', generated: false, cloud: false, hash, importMethod: 'browser',
        };
        const decision = await screenPhoto(rec, download.file, signal);
        // Staging and the chosen media folder can be on different drives.
        try { await fs.promises.copyFile(download.file, target, fs.constants.COPYFILE_EXCL); }
        catch (error) {
          // Recover a completed copy left by a crash before the index append.
          if (error.code !== 'EEXIST' || await hashFile(target, signal) !== hash) throw error;
        }
        if ((await fs.promises.stat(target)).size !== size) throw new Error('Incomplete Google Photos file. Retry the import.');
        if (await addPhoto(rec, run, decision)) {
          consecutiveFailures = 0;
          if (failedItems[id]) { delete failedItems[id]; writeFailed(failedItems); }
        }
      } catch (error) {
        if (signal.aborted || !state.linked) throw error;
        run.failed++; run.itemFailures++; run.firstError ||= error.message;
        // Remembered, so the next look does not stop at the same place.
        const before = failedItems[id];
        failedItems[id] = { attempts: ((before && before.attempts) || 0) + 1, lastError: String(error.message || error).slice(0, 300), at: Date.now(), kind: unsupportedError(error.message) ? 'unsupported' : 'failed' };
        writeFailed(failedItems);
        // Items already known to fail do not count towards stopping the import.
        if (!before && ++consecutiveFailures >= 3) throw new Error('Three Google Photos files failed in a row. Import stopped; check this error and retry. ' + run.firstError);
      } finally {
        unlock?.();
        if (download) { try { await fs.promises.unlink(download.file); } catch (_) {} }
        Object.assign(state.progress, { saved: run.saved, skipped: run.skipped, autoSkipped: run.autoSkipped, held: run.held, failed: run.failed });
      }
    }, { signal });
    run.complete = walked.complete && !run.failed && !run.knownFailures;
    if (!walked.complete) run.firstError ||= 'The scan reached its scroll limit. Your saved files are safe; this library needs a larger scan limit.';
    // Individual download failures do not invalidate the timeline connection.
    run.fatal = !walked.complete;
    state.status = run.fatal ? 'error' : 'linked';
    state.lastError = run.complete ? null : run.fatal ? run.firstError : warning(run);
    return { ok: !run.fatal, ...run };
  } catch (error) {
    run.cancelled = signal.aborted;
    run.fatal = !run.cancelled;
    if (!run.cancelled) {
      state.linked = false;
      run.failed = Math.max(1, run.failed); run.firstError ||= error.message; state.lastError = error.message;
    }
    state.status = !hasProfile() ? 'unlinked' : !run.cancelled ? 'error' : state.linked ? 'linked' : 'unverified';
    return { ok: run.cancelled, error: run.cancelled ? undefined : error.message, ...run };
  } finally {
    if (downloader) { try { await downloader.close(); } catch (_) {} }
    await closeBrowser();
    if (staging && path.dirname(staging) === path.resolve(paths.DATA_DIR) && path.basename(staging).startsWith('googlephotos-download-')) {
      try { await fs.promises.rm(staging, { recursive: true, force: true }); } catch (_) {}
    }
    run.consecutiveFailures = run.fatal ? failureCount(state.lastBrowserRun) + 1 : 0;
    rememberRun(run);
    state.busy = false; state.progress = null; state.stopping = false; controller = null;
    log(`${reason}: ${run.saved} saved, ${run.skipped} already saved, ${run.failed} failed${run.cancelled ? ', stopped' : ''}`);
    release(); schedule();
  }
}

// The app is closing. Stops what is running, closes the browser so its
// profile is written out properly, and starts nothing new. Never throws;
// done within a few seconds.
async function shutdown() {
  closing = true;
  try {
    clearSchedule();
    if (controller) { state.stopping = true; controller.abort(new Error('App closing; import progress is saved.')); }
    let capTimer = null;
    const cap = new Promise(resolve => { capTimer = setTimeout(resolve, 6000); capTimer.unref?.(); });
    await Promise.race([Promise.allSettled([closeBrowser(), ...work]), cap]);
    clearTimeout(capTimer);
  } catch (_) {}
}

function cancel() {
  if (!controller) return { ok: false, error: 'No Google Photos import is running.' };
  state.stopping = true;
  controller.abort(new Error('Import stopped'));
  // Closing the browser releases a pending navigation or menu wait promptly.
  closeBrowser();
  return { ok: true };
}

function warning(run) {
  if (run?.failed) return run.failed + ' file' + (run.failed === 1 ? '' : 's') + ' could not be downloaded. ' + (run.firstError || 'Retry the import.');
  if (run?.knownFailures) return run.knownFailures + ' earlier download failure' + (run.knownFailures === 1 ? ' remains' : 's remain') + '. Import now retries supported files.';
  return null;
}

function failureCount(run) {
  // Older summaries did not distinguish a page failure from individual files.
  const failed = run?.fatal ?? run?.failed;
  return failed ? Math.max(1, Number(run.consecutiveFailures) || 1) : 0;
}

function clearSchedule() {
  clearTimeout(timer); timer = null; state.nextScanAt = null;
}

const scanHours = s => Math.max(0.25, Math.min(168, Number(s.googlePhotosScanHours) || 6));
function schedule({ startup = false, connected = false, deferred = false } = {}) {
  clearSchedule();
  const s = settings.read(), enabled = !!s.googlePhotosEnabled;
  const justEnabled = enabled && !wasEnabled && !startup;
  wasEnabled = enabled;
  if (closing || !enabled || !hasProfile() || state.busy) return;
  // Keep a single due time across restarts, including a failed scan. A fresh
  // 24h wait on every launch prevented daily users from ever recovering.
  const every = scanHours(s) * 3600000;
  const failures = failureCount(state.lastBrowserRun);
  let interval = every;
  if (failures === 1) interval = 15 * 60000;
  else if (failures === 2) interval = 3600000;
  else if (failures > 2) interval = Math.max(every, 3600000);
  const now = Date.now();
  const remaining = state.lastScanAt ? Math.min(interval, state.lastScanAt + interval - now) : 0;
  let delay = Math.max(1000, remaining);
  if (deferred) delay = 60000;
  else if (connected || justEnabled) delay = 1000;
  else if (startup) delay = failures ? Math.max(180000, remaining) : 180000;
  state.nextScanAt = now + delay;
  const scheduled = setTimeout(async () => {
    if (timer !== scheduled) return;
    clearSchedule();
    if (closing || !settings.read().googlePhotosEnabled) return;
    const result = await scan({ reason: startup ? 'startup' : 'scheduled' });
    // Picker has a separate busy flag and holds the shared lease. A selection
    // in progress must not consume an entire scheduled interval.
    if (result.busy) schedule({ deferred: true });
  }, delay);
  timer = scheduled;
  timer.unref?.();
}

function init() {
  const saved = history.read('googlephotos');
  const { other = null, ...latest } = saved || {};
  state.lastRun = saved ? latest : null;
  state.lastTakeoutRun = latest.method === 'takeout' ? latest : other;
  state.lastBrowserRun = latest.method === 'takeout' ? other : state.lastRun;
  const last = state.lastBrowserRun;
  state.lastScanAt = last?.finishedAt || last?.at || null;
  state.linked = false; // A saved marker is not proof that sign-in still works.
  const failed = failureCount(last) > 0;
  state.lastError = failed ? last.firstError || 'The previous Google Photos timeline scan failed.' : warning(last);
  if (hasProfile()) state.status = failed ? 'error' : 'unverified';
  else state.status = settings.read().googlePhotosEnabled ? 'unlinked' : 'off';
  schedule({ startup: true });
}

function getState() {
  const s = settings.read(), hasSavedSession = hasProfile();
  return { ...state, enabled: !!s.googlePhotosEnabled, scanHours: scanHours(s), hasSavedSession,
    connectionVerified: state.linked && hasSavedSession && state.status !== 'error',
    needsSignIn: !hasSavedSession && state.status !== 'connecting',
    retrying: !!state.nextScanAt && state.status === 'error',
    takeoutSupported: true, recommendedImport: 'takeout', browserImportExperimental: true,
    takeoutUrl: 'https://takeout.google.com/', takeoutGuideUrl: 'https://support.google.com/accounts/answer/3024190' };
}

module.exports = { init, connect, disconnect, checkLink, scan, importFolder, validateTakeoutFolder, cancel, shutdown, schedule, getState };

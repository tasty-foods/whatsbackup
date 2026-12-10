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

const PROFILE_DIR = paths.GOOGLE_PHOTOS_DIR;
const MARKER = path.join(PROFILE_DIR, 'linked.json');
const SEEN_FILE = path.join(paths.DATA_DIR, 'googlephotos-seen.json');
// Items the browser import could not download: { recordId: { attempts, lastError, at, kind } }.
// kind 'unsupported' (a type or a ZIP this app cannot keep) is never downloaded
// again; anything else is passed over on automatic looks after two tries and
// tried again on Import now, or once a week.
const FAILED_FILE = path.join(paths.DATA_DIR, 'googlephotos-failed.json');
const RETRY_FAILED_MS = 7 * 24 * 3600000;
// Every record, set-aside ones included, so a file put aside in Clean up is
// not imported again as new.
const allRecords = () => typeof store.everyRecord === 'function' ? store.everyRecord() : store.listRecords({});
// A web page (a sign-in or error page, also when it arrives named .html) is
// not "unsupported": that item is tried again once the sign-in works.
const unsupportedError = message => /unsupported download type: (?!html?\b)|returned a ZIP/i.test(String(message || ''));
const state = { status: 'off', linked: false, busy: false, lastScanAt: null, lastError: null, lastRun: null, nextScanAt: null, progress: null, stopping: false };
let browser = null, closingBrowser = null, timer = null, startupTimer = null, controller = null;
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

async function requireSignIn(page) {
  // A slow grid must not erase a valid session. Only an explicit login page
  // clears the marker; other loading failures remain retryable.
  for (let i = 0; i < 20; i++) {
    const current = await auth.inspect(page);
    if (current.blocked) { markLinked(false); throw new Error(auth.blockedMessage()); }
    if (current.ready) { markLinked(true); return; }
    if (current.login) {
      markLinked(false);
      throw new Error('Google Photos is signed out. Browser sign-in may be blocked by Google. ' + auth.TAKEOUT_HELP);
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('Google Photos did not expose a readable signed-in library. ' + auth.TAKEOUT_HELP);
}

function connect() { return closing ? Promise.resolve(CLOSING) : tracked(connectNow()); }
async function connectNow() {
  if (state.busy) return { ok: false, error: 'Google Photos is already busy' };
  const release = lock.acquire('browser-sign-in');
  if (!release) return { ok: false, busy: true, error: 'Another Google Photos operation is running.' };
  state.busy = true; state.status = 'connecting'; state.lastError = null;
  controller = new AbortController();
  const signal = controller.signal;
  clearTimeout(timer); state.nextScanAt = null;
  try {
    const b = await launch({ headed: true });
    const page = await openPage(b);
    const until = Date.now() + 10 * 60000;
    while (Date.now() < until && !page.isClosed()) {
      signal.throwIfAborted();
      const current = await auth.inspect(page);
      if (current.blocked) { markLinked(false); throw new Error(auth.blockedMessage()); }
      if (current.ready) {
        markLinked(true); state.status = 'linked';
        return { ok: true };
      }
      await new Promise(resolve => setTimeout(resolve, 1500));
    }
    throw new Error(page.isClosed() ? 'Sign-in window closed before Google Photos connected. ' + auth.TAKEOUT_HELP : 'No Google Photos sign-in within ten minutes. ' + auth.TAKEOUT_HELP);
  } catch (error) {
    state.lastError = error.message; state.status = state.linked ? 'error' : 'unlinked';
    return { ok: false, error: error.message };
  } finally { await closeBrowser(); state.busy = false; state.stopping = false; controller = null; release(); schedule(); }
}

function checkLink() { return closing ? Promise.resolve(state.linked) : tracked(checkLinkNow()); }
async function checkLinkNow() {
  if (state.busy) return state.linked;
  if (!hasProfile()) { state.linked = false; state.status = 'unlinked'; return false; }
  const release = lock.acquire('browser-check'); if (!release) return false;
  state.busy = true;
  try {
    await requireSignIn(await openPage(await launch()));
    state.status = 'linked'; state.lastError = null;
    return true;
  } catch (error) { state.lastError = error.message; state.status = state.linked ? 'error' : 'unlinked'; return false; }
  finally { await closeBrowser(); state.busy = false; release(); schedule(); }
}

async function disconnect() {
  if (state.busy) return { ok: false, error: 'Stop the Google Photos import before forgetting this account.' };
  const release = lock.acquire('browser-forget'); if (!release) return { ok: false, busy: true, error: 'Another Google Photos operation is running.' };
  state.busy = true;
  clearTimeout(timer); clearTimeout(startupTimer); timer = startupTimer = null;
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
  state.busy = true; state.status = 'scanning'; state.lastError = null; state.stopping = false;
  state.nextScanAt = null; clearTimeout(timer); clearTimeout(startupTimer);
  controller = new AbortController();
  const signal = controller.signal;
  const run = { method: 'takeout', images: 0, videos: 0, saved: 0, skipped: 0, ignored: 0, failed: 0, complete: false, cancelled: false, firstError: null, at: Date.now(), reason };
  state.progress = { phase: 'takeout', found: 0, images: 0, videos: 0, saved: 0, skipped: 0, ignored: 0, failed: 0 };
  try {
    const root = await takeout.validateFolder(folder, [cfg.IMAGES_DIR, cfg.LOCAL_VIDEO_DIR, cfg.FILES_DIR, paths.DATA_DIR, PROFILE_DIR]);
    const metadataFor = takeout.metadataReader();
    const held = new Map(allRecords().filter(rec => rec.source === 'googlephotos' && rec.hash).map(rec => [rec.hash, rec.id]));
    let consecutiveFailures = 0;
    for await (const item of takeout.walkMedia(root, { signal, onProgress: progress => { Object.assign(state.progress, progress); run.ignored = progress.ignored; } })) {
      signal.throwIfAborted();
      if (item.kind === 'video') run.videos++; else run.images++;
      try {
        const original = await takeout.inspectFile(item, root, signal);
        const id = recordId('takeout:' + original.hash);
        if (held.has(original.hash) || store.has(id)) { run.skipped++; consecutiveFailures = 0; continue; }
        const metadata = await metadataFor(item);
        signal.throwIfAborted();
        const dated = takeout.takenTime(metadata, original.mtimeMs);
        const filename = `${new Date(dated.ts).toISOString().slice(0, 19).replace(/[-:T]/g, '')}__googlephotos__${id.slice(-24)}.${item.ext}`;
        const directory = item.kind === 'video' ? cfg.LOCAL_VIDEO_DIR : cfg.IMAGES_DIR;
        await fs.promises.mkdir(directory, { recursive: true });
        const target = path.join(directory, filename);
        await takeout.copyOriginal(original, target, signal);
        // Copy completion and byte count are checked before the archive index is
        // changed. On an index failure, the unchanged export can safely retry.
        const size = (await fs.promises.stat(target)).size;
        const rec = {
          id, ...dated, importedAt: Date.now(), dir: 'in', kind: item.kind, source: 'googlephotos', chat: 'Google Photos', number: '',
          mimetype: item.mime, filename, docName: item.name,
          serve: '/media/' + (item.kind === 'video' ? 'videos/' : 'images/') + encodeURIComponent(filename),
          size, caption: typeof metadata?.description === 'string' ? metadata.description.slice(0, 3000) : '',
          generated: false, cloud: false, hash: original.hash, importMethod: 'takeout',
        };
        if (store.addRecord(rec)) {
          held.set(original.hash, id); run.saved++;
          try { require('../ai').noteNewMedia(rec); } catch (_) {}
          // Only this file needs a cloud copy; no sweep of the whole archive.
          try { require('../backup').nudge(rec); } catch (_) {}
        } else run.skipped++;
        consecutiveFailures = 0;
      } catch (error) {
        if (signal.aborted) throw error;
        run.failed++; run.firstError ||= error.message;
        if (++consecutiveFailures >= 3) throw new Error('Three exported files failed in a row. Import stopped; fix the storage problem and retry. ' + run.firstError);
      } finally {
        Object.assign(state.progress, { images: run.images, videos: run.videos, saved: run.saved, skipped: run.skipped, failed: run.failed });
      }
    }
    if (!run.images && !run.videos) throw new Error('No supported photos or videos were found. Extract every Google Photos Takeout ZIP, then choose its extracted Google Photos folder.');
    run.complete = !run.failed;
    state.status = run.complete ? state.linked ? 'linked' : hasProfile() ? 'unverified' : 'unlinked' : 'error';
    state.lastError = run.firstError;
    return { ok: run.complete, ...run };
  } catch (error) {
    run.cancelled = signal.aborted;
    if (!run.cancelled) { run.failed = Math.max(1, run.failed); run.firstError ||= error.message; state.lastError = error.message; }
    state.status = run.cancelled ? state.linked ? 'linked' : 'unlinked' : 'error';
    return { ok: run.cancelled, error: run.cancelled ? undefined : error.message, ...run };
  } finally {
    run.finishedAt = Date.now(); state.lastRun = run; state.lastScanAt = run.finishedAt;
    try { history.write('googlephotos', run); } catch (_) {}
    state.busy = false; state.progress = null; state.stopping = false; controller = null;
    log(`${reason}: ${run.saved} saved, ${run.skipped} already saved, ${run.failed} failed${run.cancelled ? ', stopped' : ''}`);
    release(); schedule();
  }
}

function scan(options) { return closing ? Promise.resolve(CLOSING) : tracked(scanNow(options)); }
async function scanNow({ reason = 'manual' } = {}) {
  if (state.busy) return { ok: false, error: 'Google Photos is already busy' };
  if (!hasProfile()) { state.status = 'unlinked'; return { ok: false, error: 'Connect Google Photos first.' }; }
  const release = lock.acquire('browser-import'); if (!release) return { ok: false, busy: true, error: 'Another Google Photos operation is running.' };
  state.busy = true; state.status = 'scanning'; state.lastError = null; state.stopping = false;
  state.nextScanAt = null; clearTimeout(timer); clearTimeout(startupTimer);
  controller = new AbortController();
  const signal = controller.signal;
  const run = { images: 0, videos: 0, saved: 0, skipped: 0, failed: 0, itemFailures: 0, knownFailures: 0, fatal: false, complete: false, cancelled: false, firstError: null, at: Date.now(), reason };
  state.progress = { phase: 'photos', images: 0, saved: 0, skipped: 0, failed: 0 };
  let staging = null, downloader = null;
  const failedItems = readFailed();
  const automatic = reason === 'scheduled' || reason === 'startup';
  try {
    const aliases = readSeen();
    const held = new Map(allRecords().filter(rec => rec.source === 'googlephotos' && rec.hash).map(rec => [rec.hash, rec.id]));
    let consecutiveFailures = 0;
    const b = await launch();
    signal.throwIfAborted();
    const grid = await openPage(b);
    signal.throwIfAborted();
    await requireSignIn(grid);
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
      if (store.has(id) || (aliases[id] && store.has(aliases[id]))) { run.skipped++; consecutiveFailures = 0; state.progress.skipped = run.skipped; return; }
      // An item that failed before is not downloaded again for nothing.
      const known = failedItems[id];
      if (known && (known.kind === 'unsupported' || (automatic && known.attempts >= 2 && Date.now() - (known.at || 0) < RETRY_FAILED_MS))) {
        run.knownFailures++; state.progress.skipped = run.skipped; return;
      }
      let download = null;
      try {
        await detail.goto(item.url + '?hl=en', { waitUntil: 'domcontentloaded', timeout: 60000 });
        if (new URL(detail.url()).hostname === 'accounts.google.com') { markLinked(false); throw new Error('Google Photos is signed out — connect again.'); }
        download = await downloader.download(detail, signal);
        const hash = await hashFile(download.file);
        if (held.has(hash)) {
          aliases[id] = held.get(hash); writeSeen(aliases);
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
        // Staging and the chosen media folder can be on different drives.
        try { await fs.promises.copyFile(download.file, target, fs.constants.COPYFILE_EXCL); }
        catch (error) {
          // Recover a completed copy left by a crash before the index append.
          if (error.code !== 'EEXIST' || await hashFile(target) !== hash) throw error;
        }
        const size = (await fs.promises.stat(target)).size;
        const rec = {
          id, ...dated, importedAt, dir: 'in', kind: download.kind, source: 'googlephotos', chat: 'Google Photos', number: '',
          mimetype: download.mime, filename, docName: path.win32.basename(download.filename),
          serve: '/media/' + (download.kind === 'video' ? 'videos/' : 'images/') + encodeURIComponent(filename),
          size, caption: '', generated: false, cloud: false, hash,
        };
        if (store.addRecord(rec)) {
          consecutiveFailures = 0;
          if (failedItems[id]) { delete failedItems[id]; writeFailed(failedItems); }
          held.set(hash, id); run.saved++;
          if (download.kind === 'video') run.videos++;
          try { require('../ai').noteNewMedia(rec); } catch (_) {}
          // Only this file needs a cloud copy; no sweep of the whole archive.
          try { require('../backup').nudge(rec); } catch (_) {}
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
        if (download) { try { await fs.promises.unlink(download.file); } catch (_) {} }
        Object.assign(state.progress, { saved: run.saved, skipped: run.skipped, failed: run.failed });
      }
    }, { signal });
    run.complete = walked.complete && !run.failed;
    if (!walked.complete) run.firstError ||= 'The scan reached its scroll limit. Your saved files are safe; this library needs a larger scan limit.';
    // The whole library was read and only single files failed: the connection
    // works, so the card stays green with a warning, and the usual schedule holds.
    run.fatal = !walked.complete;
    state.status = run.fatal ? 'error' : 'linked';
    state.lastError = run.complete ? null : run.fatal ? run.firstError : run.failed + ' file' + (run.failed === 1 ? '' : 's') + ' could not be downloaded. They are tried again on Import now. ' + run.firstError;
    return { ok: true, ...run };
  } catch (error) {
    run.cancelled = signal.aborted;
    run.fatal = !run.cancelled;
    if (!run.cancelled) { run.failed = Math.max(1, run.failed); run.firstError ||= error.message; state.lastError = error.message; }
    state.status = run.cancelled ? 'linked' : state.linked ? 'error' : 'unlinked';
    return { ok: run.cancelled, error: run.cancelled ? undefined : error.message, ...run };
  } finally {
    if (downloader) await downloader.close();
    await closeBrowser();
    if (staging && path.dirname(staging) === path.resolve(paths.DATA_DIR) && path.basename(staging).startsWith('googlephotos-download-')) {
      try { await fs.promises.rm(staging, { recursive: true, force: true }); } catch (_) {}
    }
    run.finishedAt = Date.now(); state.lastRun = run; state.lastScanAt = run.finishedAt;
    try { history.write('googlephotos', run); } catch (_) {}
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
    clearTimeout(timer); clearTimeout(startupTimer); timer = startupTimer = null; state.nextScanAt = null;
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

function schedule() {
  clearTimeout(timer); clearTimeout(startupTimer); timer = startupTimer = null;
  const s = settings.read();
  state.nextScanAt = null;
  // After a failed run the next try waits a day rather than the usual
  // interval, so a signed-out profile does not open a browser every few hours.
  // It used to wait for ever: one failure and the library was never read again.
  if (closing || !s.googlePhotosEnabled || !hasProfile() || state.busy) return;
  const every = Math.max(1, Math.min(168, parseInt(s.googlePhotosScanHours, 10) || 6)) * 3600000;
  const wait = state.status === 'error' ? Math.max(every, 24 * 3600000) : every;
  // Counted from the last look, so a restart does not push the next one back
  // by a whole interval; at least three minutes after start-up. After a failed
  // run the full day applies, so a signed-out profile is not opened at every start.
  const delay = state.lastScanAt && state.status !== 'error' ? Math.max(180000, Math.min(wait, state.lastScanAt + wait - Date.now())) : wait;
  state.nextScanAt = Date.now() + delay;
  timer = setTimeout(async () => { timer = null; if (settings.read().googlePhotosEnabled) { const result = await scan({ reason: 'scheduled' }); if (result.busy) schedule(); } }, delay);
  timer.unref?.();
}

function init() {
  state.lastRun = history.read('googlephotos');
  state.lastScanAt = state.lastRun?.finishedAt || state.lastRun?.at || null;
  state.linked = false; // A saved marker is not proof that sign-in still works.
  // Only a run that could not read the library counts as failed here. A run
  // where single files failed read everything else and leaves a warning.
  // Summaries from before this was recorded count any failure as fatal.
  const last = state.lastRun, fatal = !!last?.failed && (last.fatal === undefined ? true : !!last.fatal);
  state.lastError = last?.failed ? last.firstError || 'The previous Google Photos import failed. ' + auth.TAKEOUT_HELP : null;
  state.status = fatal ? 'error' : hasProfile() ? 'unverified' : settings.read().googlePhotosEnabled ? 'unlinked' : 'off';
  schedule();
  if (settings.read().googlePhotosEnabled && hasProfile() && !fatal) {
    // Avoid launching alongside WhatsApp, ChatGPT, and Gemini on startup.
    startupTimer = setTimeout(() => { startupTimer = null; if (settings.read().googlePhotosEnabled) scan({ reason: 'startup' }); }, 180000);
    startupTimer.unref?.();
  }
}

function getState() {
  const s = settings.read();
  return { ...state, enabled: !!s.googlePhotosEnabled, scanHours: s.googlePhotosScanHours || 6, hasSavedSession: hasProfile(), connectionVerified: state.linked,
    takeoutSupported: true, recommendedImport: 'takeout', browserImportExperimental: true,
    takeoutUrl: 'https://takeout.google.com/', takeoutGuideUrl: 'https://support.google.com/accounts/answer/3024190' };
}

module.exports = { init, connect, disconnect, checkLink, scan, importFolder, validateTakeoutFolder, cancel, shutdown, schedule, getState };

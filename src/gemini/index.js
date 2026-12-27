'use strict';
// Gemini as a source, linked the way ChatGPT is.
//
// Google offers no API for a person's own Gemini pictures either. The web app
// keeps them under /library, drawn from an obfuscated RPC (batchexecute,
// rpcid jGArJ on 2026-09-09) that is built to change without notice — so this
// does not speak it. It reads what a person sees: the library page, scrolled
// until it stops growing, and the picture URLs on it. Those are stable
// lh3.googleusercontent.com/gg/<token> addresses, the token being the same
// across every size, so it is the id. Bytes are pulled by opening the
// full-size URL in the signed-in browser — a page-context fetch is refused by
// CORS, a navigation is not.
//
// The token is the id, but Google mints a new one for the same picture on
// every visit, so an id seen before is not the only test for one already
// held: the bytes are. Each picture's hash is kept on its record, and a
// picture whose hash we already have is passed over. Without this a scan
// imported the whole library again, every time.
//
// The library page carries no titles or dates. Every picture lands under one
// chat called Gemini, dated the day it was first seen, so it sorts and
// searches like everything else; the labeller writes the caption.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const paths = require('../paths');
const cfg = require('../config');
const settings = require('../settings');
const store = require('../store');
const catalog = require('../import-catalog').create({ cfg, store,
  cloudPathsFor: row => require('../backup').cloudPathsFor?.(row) });
const history = require('../source-history');

const PROFILE_DIR = paths.GEMINI_DIR;
const ORIGIN = 'https://gemini.google.com';
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const PAGE_TIMEOUT_MS = 60 * 1000;
const NAV_RETRIES = 2;
const SCROLL_SETTLE_ROUNDS = 3;        // this many scrolls with nothing new means the end
const MAX_SCROLLS = 80;

const state = {
  status: 'off',            // off | unlinked | linked | connecting | scanning | error
  linked: false,
  busy: false,
  lastScanAt: null,
  lastError: null,
  lastRun: null,
  nextScanAt: null,
  progress: null,
  stopping: false,          // Stop was pressed and the import is winding down
};
let timer = null;
let startTimer = null;      // the first look after start-up
let browser = null;
let stopper = null;         // the stop switch of the sign-in or import that is running
let closing = false;        // the app is shutting down: nothing new is started
let unsureLooks = 0;        // looks in a row that could not tell whether the sign-in still holds
const idleWaiters = [];
const UNSURE = 'Could not check the Gemini sign-in. It will try again later.';
const SIGNED_OUT = 'Gemini is signed out - connect again.';
const UNSURE_RETRY_MS = 30 * 60 * 1000;   // how soon to look again when the sign-in could not be checked
const SIGN_IN_WAIT_MS = 20 * 1000;        // how long a look waits for the page to show who is signed in

// Stop, Forget and closing the app all pull the same switch.
const halted = () => !!(stopper && stopper.signal.aborted);
// A wait that the switch cuts short.
const pauseFor = (ms) => new Promise((resolve) => {
  const signal = stopper && stopper.signal;
  if (signal && signal.aborted) return resolve();
  let t = null;
  const done = () => { if (t) clearTimeout(t); if (signal) signal.removeEventListener('abort', done); resolve(); };
  if (signal) signal.addEventListener('abort', done, { once: true });
  t = setTimeout(done, ms);
});
const begin = () => { state.busy = true; state.stopping = false; stopper = new AbortController(); };
const finish = () => { state.busy = false; state.stopping = false; stopper = null; for (const wake of idleWaiters.splice(0)) wake(); };
// Resolves when nothing is running any more, or after capMs at the latest.
const whenIdle = (capMs) => new Promise((resolve) => {
  if (!state.busy) return resolve();
  idleWaiters.push(resolve);
  const t = setTimeout(resolve, capMs); if (t && t.unref) t.unref();
});

const log = (...a) => console.log('[gemini]', ...a);
const MARKER = () => path.join(PROFILE_DIR, 'linked.json');
// A profile folder exists the moment the window opens, signed in or not.
// Only a session check that came back positive writes the marker, and a
// session check that comes back negative removes it — so linked means what
// the card says it means.
const hasProfile = () => { try { return fs.existsSync(MARKER()); } catch (_) { return false; } };
const markLinked = (on) => { try { if (on) { fs.mkdirSync(PROFILE_DIR, { recursive: true }); fs.writeFileSync(MARKER(), JSON.stringify({ at: Date.now() })); } else fs.rmSync(MARKER(), { force: true }); } catch (_) {} };

async function launch({ headed = false } = {}) {
  const puppeteer = require('puppeteer');
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  // Google's sign-in refuses a browser that announces itself as automated.
  // These are the two flags that announcement rides on.
  // Tabs left by an interrupted session would all open again (30 of them,
  // once); see browser-profile.js.
  const profile = require('../browser-profile');
  profile.forgetTabs(PROFILE_DIR);
  // English pages, so the sign-in check reads the same labels everywhere.
  const args = ['--disable-gpu', ...profile.QUIET_ARGS, '--disable-blink-features=AutomationControlled', '--lang=en-US'];
  if (process.env.WB_NO_SANDBOX === '1') args.push('--no-sandbox', '--disable-setuid-sandbox');
  const opts = {
    headless: !headed, args, userDataDir: PROFILE_DIR,
    ignoreDefaultArgs: ['--enable-automation'],
    defaultViewport: headed ? null : { width: 1280, height: 900 },
    protocolTimeout: 15 * 60 * 1000,
  };
  if (cfg.CHROME_PATH) opts.executablePath = cfg.CHROME_PATH;
  browser = await puppeteer.launch(opts);
  return browser;
}

// A close already under way (Stop starts one) is waited for too, so nothing
// opens the profile again or deletes it while that Chrome still holds it.
let closingBrowser = null;
async function closeBrowser() {
  const b = browser; browser = null;
  if (b) closingBrowser = endBrowser(b);
  const pending = closingBrowser;
  if (pending) { await pending; if (closingBrowser === pending) closingBrowser = null; }
}
// A Chrome that does not close is ended: waiting for it would leave the import
// busy, and every later look turned away, until the app is started again.
const CLOSE_LIMIT_MS = 20 * 1000;
function endBrowser(b) {
  return new Promise((resolve) => {
    const limit = setTimeout(() => { try { b.process().kill(); } catch (_) {} resolve(); }, CLOSE_LIMIT_MS);
    (async () => { try { await b.close(); } catch (_) {} clearTimeout(limit); resolve(); })();
  });
}

async function openPage(b, pathname) {
  const page = await b.newPage();
  page.setDefaultTimeout(PAGE_TIMEOUT_MS);
  try { await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' }); } catch (_) {}
  try { const ua = await b.userAgent(); if (/HeadlessChrome/.test(ua)) await page.setUserAgent(ua.replace('HeadlessChrome', 'Chrome')); } catch (_) {}
  for (let i = 0; i <= NAV_RETRIES; i++) {
    try { await page.goto(ORIGIN + pathname, { waitUntil: 'domcontentloaded' }); return page; }
    catch (e) { if (i === NAV_RETRIES) throw e; }
  }
  return page;
}

// One look at the page. Three answers, because "could not tell" is not
// "signed out":
//   'in'       an account control is on the page (found by its link, which
//              is the same in every language, or by its label)
//   'out'      Google's sign-in page, or a visible sign-in link
//   'unknown'  neither yet: the page is still drawing, a navigation is in
//              progress, or the page could not be read
// Only 'out' may ever take the saved sign-in away.
async function signInState(page) {
  try {
    if (page.isClosed && page.isClosed()) return 'unknown';
    if (/^https:\/\/accounts\.google\.com\//.test(page.url())) return 'out';
    const seen = await page.evaluate(() => {
      const account = 'a[href*="accounts.google.com/SignOutOptions"], a[href*="accounts.google.com/SignOut"], a[href^="https://myaccount.google.com/"], '
        + 'a[aria-label^="Google Account"], img[alt^="Google Account"], [aria-label*="Google Account"], [aria-label*="Google-account"], [aria-label*="Compte Google"], [aria-label*="Google-Konto"], [aria-label*="חשבון Google"]';
      if (document.querySelector(account)) return 'in';
      const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      for (const a of document.querySelectorAll('a[href*="accounts.google.com/ServiceLogin"], a[href*="/signin"]')) if (visible(a)) return 'out';
      return 'unknown';
    });
    return seen === 'in' || seen === 'out' ? seen : 'unknown';
  } catch (_) { return 'unknown'; }
}

// Keeps looking for up to waitMs while the page draws, so a busy PC is not
// taken for a signed-out one.
async function waitForSignIn(page, waitMs = SIGN_IN_WAIT_MS) {
  const until = Date.now() + waitMs;
  for (;;) {
    const seen = await signInState(page);
    if (seen !== 'unknown' || halted() || Date.now() >= until) return seen;
    await pauseFor(1000);
  }
}

/* ---------------- linking ---------------- */

async function connect() {
  if (state.busy) return { ok: false, error: 'already busy' };
  if (closing) return { ok: false, error: 'The app is closing.' };
  const had = hasProfile();
  let seen = null;
  begin(); state.status = 'connecting'; state.lastError = null;
  try {
    const b = await launch({ headed: true });
    const page = await openPage(b, '/app');
    const until = Date.now() + LOGIN_TIMEOUT_MS;
    let ok = false;
    while (Date.now() < until && !ok && !halted()) {
      if (page.isClosed()) break;
      seen = await signInState(page);
      ok = seen === 'in';
      if (!ok) await pauseFor(2500);
    }
    if (!ok) throw new Error(halted() ? 'the sign-in was stopped' : page.isClosed() ? 'the window was closed before signing in' : 'no sign-in within ten minutes');
    markLinked(true);
    state.linked = true; state.status = 'linked'; unsureLooks = 0;
    log('linked');
    return { ok: true };
  } catch (e) {
    // A sign-in that was there before this attempt is only given up when the
    // page itself showed "signed out". A closed window or a time-out says
    // nothing about the saved sign-in.
    const keep = had && seen !== 'out';
    if (!keep) markLinked(false);
    state.linked = keep;
    state.status = keep ? 'linked' : 'unlinked';
    state.lastError = e.message;
    return { ok: false, error: e.message };
  } finally {
    await closeBrowser();
    finish();
    schedule();
  }
}

// Stops the import or the sign-in that is running. What is saved stays.
function cancel() {
  if (!state.busy || !stopper) return { ok: false, error: 'No Gemini import is running.' };
  state.stopping = true;
  stopper.abort();
  // Closing the browser lets go of a page that is still loading.
  closeBrowser();
  return { ok: true };
}

// Forgetting the account is deleting the profile it lives in. An import that
// is still running is stopped first, so the folder is not deleted under it.
async function disconnect() {
  cancel();
  await whenIdle(15000);
  await closeBrowser();
  clearTimeout(timer); clearTimeout(startTimer); timer = startTimer = null;
  try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch (_) {}
  state.linked = false; state.status = 'unlinked'; state.nextScanAt = null;
  return { ok: true };
}

// The app is closing. Stops what is running and closes the browser, so its
// profile is written out properly. Never throws; done within a few seconds.
async function shutdown() {
  closing = true;
  try {
    clearTimeout(timer); clearTimeout(startTimer); timer = startTimer = null; state.nextScanAt = null;
    if (stopper) stopper.abort();
    const cap = new Promise((resolve) => { const t = setTimeout(resolve, 6000); if (t && t.unref) t.unref(); });
    await Promise.race([Promise.all([closeBrowser(), whenIdle(6000)]), cap]);
  } catch (_) {}
}

async function checkLink() {
  if (!hasProfile()) { state.linked = false; state.status = 'unlinked'; return false; }
  if (state.busy || closing) return state.linked;
  begin();
  try {
    const b = await launch();
    const page = await openPage(b, '/app');
    const seen = await waitForSignIn(page);
    if (seen === 'in') { state.linked = true; markLinked(true); state.status = 'linked'; state.lastError = null; unsureLooks = 0; return true; }
    if (seen === 'out') {
      state.linked = false; markLinked(false); state.status = 'unlinked';
      state.lastError = SIGNED_OUT;
      return false;
    }
    // No answer either way: the saved sign-in stays as it is.
    state.lastError = UNSURE; state.status = 'error';
    return state.linked;
  } catch (e) {
    state.lastError = e.message; state.status = 'error';
    return false;
  } finally {
    await closeBrowser(); finish();
    // A look that came due meanwhile was turned away; it is not left out.
    if (!timer || !state.linked) schedule(UNSURE_RETRY_MS);
  }
}

/* ---------------- the scan ---------------- */

// Scroll the library until it stops growing, then hand back every generated
// picture's base address. The size suffix is dropped so one picture has one
// address whatever size the page happened to draw it at.
// Every round's pictures are kept as they come, so a grid that drops the
// pictures scrolled past from the page still hands all of them back.
let lastListTruncated = false;          // the last listing stopped at MAX_SCROLLS
async function listLibrary(page) {
  const found = new Map();
  let last = -1, settled = 0, i = 0;
  const collect = () => page.evaluate(() => {
    const out = [];
    for (const img of document.querySelectorAll('img[src*="lh3.googleusercontent.com/gg/"]')) {
      const src = img.currentSrc || img.src;
      const base = src.replace(/=[^=]*$/, '');
      const token = base.split('/gg/')[1];
      if (token) out.push({ token, base });
    }
    return out;
  });
  for (; i < MAX_SCROLLS && settled < SCROLL_SETTLE_ROUNDS && !halted(); i++) {
    for (const it of await collect()) if (!found.has(it.token)) found.set(it.token, it);
    await page.evaluate(() => {
      const els = document.querySelectorAll('img[src*="lh3.googleusercontent.com/gg/"]');
      const sc = document.scrollingElement || document.body;
      sc.scrollTop = sc.scrollHeight;
      for (const m of document.querySelectorAll('main, [role="main"]')) { try { m.scrollTop = m.scrollHeight; } catch (_) {} }
      if (els.length) { try { els[els.length - 1].scrollIntoView({ block: 'end' }); } catch (_) {} }
    });
    settled = found.size === last ? settled + 1 : 0;
    last = found.size;
    await pauseFor(1200);
  }
  if (!halted()) for (const it of await collect()) if (!found.has(it.token)) found.set(it.token, it);
  lastListTruncated = i >= MAX_SCROLLS && settled < SCROLL_SETTLE_ROUNDS;
  return [...found.values()];
}

// Open the full-size address in its own tab and take the bytes. Tried at
// original size first; if a size is refused, the next is a reasonable
// picture rather than nothing. No answer is not a refusal: a picture already
// here would come in again as a smaller copy, which has other bytes. That one
// waits for the next look.
async function fetchImage(b, base) {
  const page = await b.newPage();
  page.setDefaultTimeout(PAGE_TIMEOUT_MS);
  try { await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' }); } catch (_) {}
  try { const ua = await b.userAgent(); if (/HeadlessChrome/.test(ua)) await page.setUserAgent(ua.replace('HeadlessChrome', 'Chrome')); } catch (_) {}
  try {
    for (const suffix of ['=s0', '=d', '=w2048-h2048', '']) {
      let res;
      try { res = await page.goto(base + suffix, { waitUntil: 'load' }); }
      catch (e) { if (/ERR_ABORTED/.test(e && e.message)) continue; return null; }   // aborted: offered as a download
      if (!res) continue;
      if (!res.ok()) { if (res.status() >= 500 || res.status() === 429 || res.status() === 408) return null; continue; }
      const type = String(res.headers()['content-type'] || '');
      if (!type.startsWith('image/')) continue;
      const buf = await res.buffer();
      if (!buf || !buf.length) continue;
      const lm = res.headers()['last-modified'];
      return { bytes: buf, mime: type.split(';')[0], modified: lm ? Date.parse(lm) : null };
    }
    return null;
  } finally { try { await page.close(); } catch (_) {} }
}

const stamp = (ms) => {
  const d = new Date(ms || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const extFor = (mime) => {
  const m = String(mime || '').toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  return 'jpg';
};

const hashOf = (buf) => crypto.createHash('sha1').update(buf).digest('hex');

// Every Gemini picture already here, by content - set-aside ones included,
// or a picture put aside in Clean up would come back as new. Records written
// before this existed carry no hash, so those are read from disk once and the
// hash is kept on the record; from then on no file needs opening.
function heldHashes() {
  const out = new Set();
  let records = [];
  try { records = typeof store.everyRecord === 'function' ? store.everyRecord() : store.listRecords({}); } catch (_) { return out; }
  for (const r of records) {
    if (r.source !== 'gemini') continue;
    if (r.hash) { out.add(r.hash); continue; }
    try {
      const hash = hashOf(fs.readFileSync(path.join(cfg.IMAGES_DIR, r.filename)));
      out.add(hash);
      if (typeof store.setField === 'function') store.setField(r.id, 'hash', hash);
    } catch (_) {}
  }
  return out;
}

async function scan({ reason = 'manual' } = {}) {
  if (state.busy) return { ok: false, error: 'already busy' };
  if (closing) return { ok: false, error: 'The app is closing.' };
  if (!hasProfile()) { state.status = 'unlinked'; return { ok: false, error: 'not connected' }; }
  begin(); state.status = 'scanning'; state.lastError = null;
  const run = { conversations: 0, images: 0, saved: 0, skipped: 0, failed: 0, at: Date.now(), reason };
  let retryMs = 0;
  const STOPPED = new Error('stopped');
  try {
    const b = await launch();
    if (halted()) throw STOPPED;
    const page = await openPage(b, '/library');
    const seen = await waitForSignIn(page);
    if (halted()) throw STOPPED;
    // Only a clear "signed out" takes the saved sign-in away. A page that has
    // not shown either yet leaves it, and the next look comes sooner.
    if (seen === 'out') { markLinked(false); state.linked = false; throw new Error(SIGNED_OUT); }
    if (seen !== 'in') {
      if (unsureLooks < 3) { unsureLooks++; retryMs = UNSURE_RETRY_MS; }
      throw new Error(UNSURE);
    }
    state.linked = true; unsureLooks = 0;

    lastListTruncated = false;
    const items = await listLibrary(page);
    if (halted()) throw STOPPED;
    // An empty library where there were pictures before means the page could
    // not be read (Google changed it), not that every picture is gone. Say so
    // instead of reporting "nothing new"; the sign-in and the schedule stay.
    const before = state.lastRun && Number(state.lastRun.images) || 0;
    if (!items.length && before > 0) throw new Error('Gemini\'s library could not be read - it showed 0 pictures where there were ' + before + ' before. It will try again on the next look.');
    run.images = items.length;
    state.progress = { images: run.images, saved: 0 };

    fs.mkdirSync(cfg.IMAGES_DIR, { recursive: true });
    const held = heldHashes();
    for (const it of items) {
      if (halted()) break;
      const id = 'gemini_' + it.token;
      if (store.has(id)) { run.skipped++; continue; }
      let got = null;
      try { got = await fetchImage(b, it.base); } catch (_) {}
      if (halted()) break;                     // stopped mid-download: not a failed picture
      if (!got) { run.failed++; continue; }
      // A new token for a picture already here. Nothing to save.
      const hash = hashOf(got.bytes);
      if (held.has(hash)) { run.skipped++; continue; }
      const ts = got.modified && Number.isFinite(got.modified) ? got.modified : Date.now();
      const ext = extFor(got.mime);
      const filename = `${stamp(ts)}__gemini__Gemini__${it.token.slice(-10)}.${ext}`;
      // The next look saves this picture under another name, so half of one
      // would stay here for good: it gets its name only once it is whole.
      const target = path.join(cfg.IMAGES_DIR, filename), part = target + require('../cloud-io').PART;
      const rec = {
        id, ts,
        dir: 'in',                     // Gemini made it; nothing here was sent
        kind: 'image',
        source: 'gemini',
        chat: 'Gemini',
        number: '',
        mimetype: got.mime || 'image/png',
        filename,
        serve: '/media/images/' + encodeURIComponent(filename),
        size: got.bytes.length,
        caption: '',
        generated: true,
        cloud: false,
        hash,
      };
      try {
        const saved = await catalog.saveBytes(rec, got.bytes, () => {
          try { fs.writeFileSync(part, got.bytes); fs.renameSync(part, target); }
          catch (e) { try { fs.rmSync(part, { force: true }); } catch (_) {} throw e; }
          return store.addRecord(rec);
        }, { cancelled: halted });
        held.add(hash);
        if (!saved) { run.skipped++; continue; }
        run.saved++;
        if (state.progress) state.progress.saved = run.saved;
        try { require('../ai').noteNewMedia(rec); } catch (_) {}
        // Only this picture needs a cloud copy; no sweep of the whole archive.
        try { require('../backup').nudge(rec); } catch (_) {}
      } catch (_) { run.failed++; }
    }
    if (halted()) run.cancelled = true;
    if (lastListTruncated) run.truncated = true;
    state.lastScanAt = Date.now();
    state.lastRun = run;
    history.write('gemini', run);
    state.status = 'linked';
    // Saved what was read, but the library went on further than one look reads.
    if (run.truncated) { state.status = 'error'; state.lastError = 'Gemini\'s library is longer than one look can read. The pictures that were read are saved; older ones may be missing.'; }
    log(`scan (${reason}): ${run.images} pictures in the library, ${run.saved} new, ${run.skipped} already had, ${run.failed} failed`);
    return { ok: true, ...run };
  } catch (e) {
    // Stopped on purpose: nothing went wrong, and what was saved is kept.
    if (e === STOPPED || halted()) {
      run.cancelled = true;
      state.status = state.linked ? 'linked' : 'unlinked';
      log('scan stopped');
      return { ok: true, ...run };
    }
    state.lastError = e.message;
    // A sign-in that could not be checked is still saved: an error, not "unlinked".
    state.status = (state.linked || e.message === UNSURE) ? 'error' : 'unlinked';
    if (typeof process !== 'undefined' && process.parentPort) require('../desktop-events').report('issueImport');
    log('scan failed:', e.message);
    return { ok: false, error: e.message };
  } finally {
    await closeBrowser();
    state.progress = null;
    finish();
    schedule(retryMs);
  }
}

/* ---------------- schedule ---------------- */

// retryMs: look again sooner than the usual interval, after a look that could
// not tell whether the sign-in still holds.
function schedule(retryMs) {
  clearTimeout(timer); timer = null;
  const s = settings.read();
  if (closing || !s.geminiEnabled || !hasProfile()) { state.nextScanAt = null; return; }
  const hours = Math.max(1, Math.min(168, parseInt(s.geminiScanHours, 10) || 6));
  const delay = retryMs > 0 ? Math.min(retryMs, hours * 3600 * 1000) : hours * 3600 * 1000;
  state.nextScanAt = Date.now() + delay;
  timer = setTimeout(() => { timer = null; scan({ reason: 'scheduled' }); }, delay);
  if (timer.unref) timer.unref();
}

function init() {
  const s = settings.read();
  state.lastRun = history.read('gemini');
  state.lastScanAt = state.lastRun ? state.lastRun.at : null;
  state.linked = hasProfile();
  state.status = state.linked ? 'linked' : (s.geminiEnabled ? 'unlinked' : 'off');
  if (!s.geminiEnabled) return;
  if (state.linked) {
    // Two minutes after start, so the phone link and ChatGPT's first look
    // are not all opening browsers at once.
    startTimer = setTimeout(() => { startTimer = null; scan({ reason: 'startup' }); }, 120 * 1000);
    if (startTimer && startTimer.unref) startTimer.unref();
  }
  schedule();
}

const getState = () => ({ ...state, enabled: !!settings.read().geminiEnabled, scanHours: settings.read().geminiScanHours || 6 });

module.exports = { init, connect, disconnect, checkLink, scan, cancel, shutdown, schedule, getState };

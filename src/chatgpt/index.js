'use strict';
// A second source, linked the way the first one is.
//
// OpenAI offers no API for a person's own ChatGPT history — the API is for
// building products, not reading chatgpt.com. What the web app itself uses is
// a small JSON backend behind the login cookie, so the only way to keep a copy
// of your images is the way WhatsApp is kept here: a browser profile of its
// own, signed in once by the user, and read from on a schedule. Verified on
// 2026-09-09 against a live account: /api/auth/session hands over a bearer
// token, /backend-api/conversations pages the list, /backend-api/conversation
// /{id} carries a `mapping` whose image parts point at `sediment://file-…`, and
// /backend-api/files/{id}/download answers with a signed download_url.
//
// The profile is separate from WhatsApp's so a problem here cannot unlink the
// phone. The browser is opened for the job and closed after it, not kept
// alive; a logged-in profile on disk is what survives between runs.
const fs = require('fs');
const path = require('path');
const paths = require('../paths');
const cfg = require('../config');
const settings = require('../settings');
const store = require('../store');
const catalog = require('../import-catalog').create({ cfg, store,
  cloudPathsFor: row => require('../backup').cloudPathsFor?.(row) });
const history = require('../source-history');

const PROFILE_DIR = paths.CHATGPT_DIR;
const ORIGIN = 'https://chatgpt.com';
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;    // a person typing a password, maybe a 2FA code
const PAGE_TIMEOUT_MS = 60 * 1000;
const NAV_RETRIES = 2;

const state = {
  status: 'off',            // off | unlinked | linked | connecting | scanning | error
  linked: false,
  busy: false,
  lastScanAt: null,
  lastError: null,
  lastRun: null,            // { conversations, images, saved, skipped, failed, at, reason }
  nextScanAt: null,
  progress: null,          // while scanning: { conversations, of, images, saved }
  stopping: false,         // Stop was pressed and the import is winding down
};
let timer = null;
let startTimer = null;     // the first look after start-up
let browser = null;
let stopper = null;        // the stop switch of the sign-in or import that is running
let closing = false;       // the app is shutting down: nothing new is started
let unsureLooks = 0;       // looks in a row that could not tell whether the sign-in still holds
const idleWaiters = [];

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

const log = (...a) => console.log('[chatgpt]', ...a);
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
  // chatgpt.com sits behind Cloudflare, which answers a browser that announces
  // itself as automated with an interstitial and a 403 on the session call —
  // measured: the same profile, same cookies, 403 with the flags on and 200
  // with them off. Two things carry the announcement: a switch Chromium is
  // started with, and the word Headless in the user agent.
  // Tabs left by an interrupted session would all open again (30 of them,
  // once); see browser-profile.js.
  const profile = require('../browser-profile');
  profile.forgetTabs(PROFILE_DIR);
  const args = ['--disable-gpu', ...profile.QUIET_ARGS, '--disable-blink-features=AutomationControlled'];
  if (process.env.WB_NO_SANDBOX === '1') args.push('--no-sandbox', '--disable-setuid-sandbox');
  const opts = {
    headless: !headed, args, userDataDir: PROFILE_DIR,
    ignoreDefaultArgs: ['--enable-automation'],
    defaultViewport: headed ? null : { width: 1280, height: 900 },
    // Listing runs as one call into the page and reads every conversation;
    // the three-minute default was measured too short at twenty-one.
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

async function openPage(b) {
  const page = await b.newPage();
  page.setDefaultTimeout(PAGE_TIMEOUT_MS);
  try { const ua = await b.userAgent(); if (/HeadlessChrome/.test(ua)) await page.setUserAgent(ua.replace('HeadlessChrome', 'Chrome')); } catch (_) {}
  for (let i = 0; i <= NAV_RETRIES; i++) {
    try { await page.goto(ORIGIN + '/', { waitUntil: 'domcontentloaded' }); return page; }
    catch (e) { if (i === NAV_RETRIES) throw e; }
  }
  return page;
}

// Runs inside the page, where the login cookie is. The bearer token is never
// logged and never sent anywhere but chatgpt.com's own endpoints.
//
// Three answers, because "could not ask" is not "signed out":
//   { state: 'in', token }      signed in
//   { state: 'out' }            ChatGPT answered, and there is no session
//   { state: 'unknown', why }   no usable answer: an outage, a Cloudflare
//                               challenge (403), a rate limit, a time-out
// Only 'out' may ever take the saved sign-in away.
async function sessionToken(page) {
  try {
    return await page.evaluate(async () => {
      try {
        const r = await fetch('/api/auth/session', { credentials: 'include', signal: AbortSignal.timeout(45000) });
        if (r.status === 401) return { state: 'out' };
        if (!r.ok) return { state: 'unknown', why: 'http ' + r.status };
        const j = await r.json();
        return j && j.accessToken ? { state: 'in', token: j.accessToken } : { state: 'out' };
      } catch (e) { return { state: 'unknown', why: String((e && e.message) || e) }; }
    });
  } catch (e) { return { state: 'unknown', why: String((e && e.message) || e) }; }
}
const UNSURE = 'Could not check the ChatGPT sign-in. It will try again later.';
const SIGNED_OUT = 'ChatGPT is signed out - connect again.';

/* ---------------- linking ---------------- */

// Opens a real window on chatgpt.com and waits for the person to sign in.
// Nothing is typed by us: the credentials are theirs to enter.
async function connect() {
  if (state.busy) return { ok: false, error: 'already busy' };
  if (closing) return { ok: false, error: 'The app is closing.' };
  const had = hasProfile();
  let seen = null;
  begin(); state.status = 'connecting'; state.lastError = null;
  try {
    const b = await launch({ headed: true });
    const page = await openPage(b);
    const until = Date.now() + LOGIN_TIMEOUT_MS;
    let token = null;
    while (Date.now() < until && !token && !halted()) {
      if (page.isClosed()) break;
      const session = await sessionToken(page);
      seen = session && session.state;
      if (seen === 'in') token = session.token;
      else await pauseFor(2500);
    }
    if (!token) throw new Error(halted() ? 'the sign-in was stopped' : page.isClosed() ? 'the window was closed before signing in' : 'no sign-in within ten minutes');
    markLinked(true);
    state.linked = true; state.status = 'linked'; unsureLooks = 0;
    log('linked');
    return { ok: true };
  } catch (e) {
    // A sign-in that was there before this attempt is only given up when
    // ChatGPT itself said "signed out". A closed window, a time-out or a page
    // that could not be read says nothing about the saved sign-in.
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

// Stops the import or the sign-in that is running. What is saved stays, and
// the next look carries on where this one stopped.
function cancel() {
  if (!state.busy || !stopper) return { ok: false, error: 'No ChatGPT import is running.' };
  state.stopping = true;
  stopper.abort();
  // Closing the browser lets go of a request still waiting inside the page.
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

// A cheap look at whether the saved profile still signs in.
async function checkLink() {
  if (!hasProfile()) { state.linked = false; state.status = 'unlinked'; return false; }
  if (state.busy || closing) return state.linked;
  begin();
  try {
    const b = await launch();
    const page = await openPage(b);
    const session = await sessionToken(page);
    if (session && session.state === 'in') { state.linked = true; markLinked(true); state.status = 'linked'; state.lastError = null; unsureLooks = 0; return true; }
    if (session && session.state === 'out') {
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

// Everything that touches the backend runs in the page, so the cookie and the
// signed URLs are used where they are valid. What comes back to Node is a
// list of image parts with their conversation, and, one at a time, bytes.
// Every request made inside the page carries its own deadline. A request
// that hangs — and one did, for half an hour, with nothing to show — is then
// one failed chat or one failed picture, not a scan that never ends.
const REQ_TIMEOUT_MS = 45 * 1000;
const READ_PAUSE_MS = 700;                   // between conversation reads; grows when the server pushes back
const NO_ANSWER_LIMIT = 5;                   // chats (or pictures) in a row with no answer before that part is left for the next look
const CHAT_BUDGET_MS = 90 * 60 * 1000;       // the slow search's share of one look, so the quick lists run every interval
const UNSURE_RETRY_MS = 30 * 60 * 1000;      // how soon to look again when the sign-in could not be checked
const NO_STATUS_WAIT_MS = 15 * 1000;         // longest wait after a read that got no answer at all

async function listConversations(page, token) {
  return page.evaluate(async (tok, reqMs) => {
    const h = { Authorization: 'Bearer ' + tok };
    const get = async (url) => {
      const ac = new AbortController(); const t = setTimeout(() => ac.abort(), reqMs);
      try { const r = await fetch(url, { headers: h, credentials: 'include', signal: ac.signal }); if (!r.ok) throw new Error('http ' + r.status); return await r.json(); }
      finally { clearTimeout(t); }
    };
    const out = [];
    let offset = 0, total = Infinity;
    while (offset < total && out.length < 5000) {
      const j = await get('/backend-api/conversations?offset=' + offset + '&limit=50&order=updated');
      total = j.total || 0;
      const items = j.items || [];
      if (!items.length) break;
      for (const it of items) out.push({ id: it.id, title: it.title || '', createTime: it.create_time || 0, updateTime: it.update_time == null ? null : it.update_time });
      offset += items.length;
    }
    return out;
  }, token, REQ_TIMEOUT_MS);
}

// The images ChatGPT made, from the list its own Library page reads. It holds
// every generated image since image generation moved into the Library (spring
// 2025 on this account), a hundred to a request, paged with `after` — so the
// whole set arrives in seconds without a single conversation being opened.
// Checked 2026-09-16: 442 images in four requests.
async function listMadeImages(page, token) {
  return page.evaluate(async (tok, reqMs) => {
    const h = { Authorization: 'Bearer ' + tok };
    const out = []; const seen = new Set();
    let after = null;
    for (let pageNo = 0; pageNo < 500; pageNo++) {
      const url = '/backend-api/my/recent/image_gen?limit=100' + (after ? '&after=' + encodeURIComponent(after) : '');
      const r = await fetch(url, { headers: h, credentials: 'include', signal: AbortSignal.timeout(reqMs) });
      if (!r.ok) { if (!out.length) throw new Error('image list http ' + r.status); break; }
      const j = await r.json();
      const items = (j && j.items) || [];
      let fresh = 0;
      for (const it of items) {
        const fid = String(it.asset_pointer || '').split('://')[1];
        if (!fid || seen.has(fid) || it.output_blocked) continue;
        seen.add(fid); fresh++;
        out.push({
          fileId: fid, role: 'assistant', title: it.title || 'ChatGPT',
          createTime: typeof it.created_at === 'number' ? it.created_at : 0,
          width: it.width || 0, height: it.height || 0, mime: '', generated: true,
        });
      }
      after = j && j.cursor;
      if (!after || !items.length || !fresh) break;
      await new Promise((res) => setTimeout(res, 400));
    }
    return out;
  }, token, REQ_TIMEOUT_MS);
}

// The photos you sent most recently, from the Library page's other list. It
// holds the latest 25 and cannot be paged further back (limit, before, after,
// cursor and offset all tried): older uploads are reachable only in the chats.
async function listRecentUploads(page, token) {
  return page.evaluate(async (tok, reqMs) => {
    const h = { Authorization: 'Bearer ' + tok };
    const r = await fetch('/backend-api/my/recent/uploaded_images?limit=25', { headers: h, credentials: 'include', signal: AbortSignal.timeout(reqMs) });
    if (!r.ok) return [];
    const j = await r.json();
    return ((j && j.items) || []).filter((it) => it && it.file_id).map((it) => ({
      fileId: String(it.file_id), role: 'user', title: 'ChatGPT',
      createTime: typeof it.timestamp === 'number' ? it.timestamp : 0,
      mime: '', generated: false,
    }));
  }, token, REQ_TIMEOUT_MS);
}

// One conversation per call, so a stall costs one chat and the rest go on.
async function readConversation(page, token, conv) {
  return page.evaluate(async (tok, c, reqMs) => {
    const h = { Authorization: 'Bearer ' + tok };
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), reqMs);
    let d;
    try {
      const r = await fetch('/backend-api/conversation/' + c.id, { headers: h, credentials: 'include', signal: ac.signal });
      if (!r.ok) { const e = new Error('http ' + r.status); e.status = r.status; e.retryAfter = Number(r.headers.get('retry-after')) || 0; throw e; }
      d = await r.json();
    } catch (e) { return { error: String(e && e.message || e), status: e && e.status, retryAfter: e && e.retryAfter }; }
    finally { clearTimeout(t); }
    const parts = [];
    const nodes = Object.values(d.mapping || {});
    const byTime = nodes.filter((n) => n && n.message).sort((a, b) => (a.message.create_time || 0) - (b.message.create_time || 0));
    for (const n of byTime) {
      const m = n.message;
      const ps = m.content && m.content.parts;
      if (!Array.isArray(ps)) continue;
      const role = (m.author && m.author.role) || '';
      for (const x of ps) {
        if (!(x && typeof x === 'object' && x.asset_pointer)) continue;
        const fid = String(x.asset_pointer).split('://')[1];
        if (!fid) continue;
        parts.push({
          fileId: fid, conversationId: c.id, title: c.title, role,
          createTime: m.create_time || c.createTime || 0,
          width: x.width || 0, height: x.height || 0, size: x.size_bytes || 0, mime: x.mime_type || '',
          generated: !!(m.metadata && m.metadata.dalle) || role === 'tool',
        });
      }
    }
    return { parts };
  }, token, conv, REQ_TIMEOUT_MS);
}

async function fetchImage(page, token, fileId) {
  return page.evaluate(async (tok, fid, reqMs) => {
    const h = { Authorization: 'Bearer ' + tok };
    const withDeadline = async (url, opts) => {
      return fetch(url, { ...opts, signal: AbortSignal.timeout(reqMs) });
    };
    const r = await withDeadline('/backend-api/files/' + fid + '/download', { headers: h, credentials: 'include' });
    if (!r.ok) return { error: 'download ' + r.status };
    const j = await r.json();
    if (!j.download_url) return { error: 'no url' };
    const f = await withDeadline(j.download_url, { credentials: 'include' });
    if (!f.ok) return { error: 'bytes ' + f.status };
    const buf = await f.arrayBuffer();
    let s = ''; const u8 = new Uint8Array(buf);
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return { b64: btoa(s), name: j.file_name || '', mime: j.mime_type || '', created: j.creation_time || null };
  }, token, fileId, REQ_TIMEOUT_MS * 2);
}

// The cut can fall in the middle of an emoji; the half that is left has no
// place in a web address and would end the import with an error.
const safe = (s) => String(s || '').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).replace(/[\uD800-\uDBFF]$/, '') || 'untitled';
const stamp = (ms) => {
  const d = new Date(ms || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const extFor = (mime, name) => {
  const m = String(mime || '').toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  const n = String(name || '').toLowerCase().match(/\.(png|webp|gif|jpe?g)$/);
  return n ? (n[1] === 'jpeg' ? 'jpg' : n[1]) : 'png';
};

// Which conversations are already fully imported, and as of when.
//
// A scan used to read every conversation first and download afterwards, so
// nothing was kept until the very end — two thousand conversations at a
// walking pace is hours, and a restart, an update or a sleeping PC anywhere in
// those hours threw the lot away. In this archive it had never once finished.
//
// Now each conversation's pictures are saved the moment it is read, and a
// conversation is written down here once everything in it is in. The next scan
// passes over any conversation that has not changed since, so an interrupted
// import picks up where it stopped and a routine one only reads what is new.
// A conversation is left off the list if it could not be read or a picture in
// it failed for a reason that might pass, so it is tried again.
//
// What is kept depends on the two import switches; when they change, so does
// what a conversation owes us, and the list starts over.
function openLedger(takeUploads, takeGenerated) {
  const file = path.join(cfg.DATA_DIR, 'chatgpt-imported.json');
  const want = (takeUploads ? 'sent' : '') + '+' + (takeGenerated ? 'made' : '');
  let data = { want, done: {} };
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && j.want === want && j.done && typeof j.done === 'object') data = j;
  } catch (_) {}
  let dirty = 0;
  const flush = () => {
    if (!dirty) return;
    try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(data)); fs.renameSync(tmp, file); dirty = 0; } catch (_) {}
  };
  return {
    isDone: (c) => c.updateTime != null && data.done[c.id] === String(c.updateTime),
    markDone: (c) => { if (c.updateTime == null) return; data.done[c.id] = String(c.updateTime); if (++dirty >= 10) flush(); },
    count: () => Object.keys(data.done).length,
    flush,
  };
}

// One picture from a conversation, saved now. Returns what became of it:
// 'saved', 'skipped' (not wanted, or already here), 'gone' (ChatGPT no longer
// has it — no point asking again), 'retry' (worth another try next time) or
// 'no answer' (the same, but it took its full time or the connection was lost).
const SLOW_MS = 10 * 1000;
async function savePart(page, token, part, takeUploads, takeGenerated, run) {
  if (part.role === 'user' ? !takeUploads : !takeGenerated) { run.skipped++; return 'skipped'; }
  const id = 'chatgpt_' + part.fileId;
  if (store.has(id) || store.importMatch?.(id)) { run.skipped++; return 'skipped'; }
  let got; const asked = Date.now();
  try { got = await fetchImage(page, token, part.fileId); }
  catch (e) { got = { error: e.message }; }
  if (!got || got.error) {
    if (halted()) return 'retry';               // stopped mid-download: not a failed picture
    const why = (got && got.error) || 'Image download failed';
    run.failed++; run.failedImages++; if (!run.firstError) run.firstError = why;
    // Old pictures ChatGPT has since let go of answer 404 or carry no link.
    if (/\b(404|410)\b|no url/.test(why)) { run.gone = (run.gone || 0) + 1; return 'gone'; }
    if (/^(download|bytes) \d/.test(why)) return / 429$/.test(why) ? 'no answer' : 'retry';
    return /timed? ?out|closed|destroyed|detached|disconnected/i.test(why) || Date.now() - asked > SLOW_MS ? 'no answer' : 'retry';
  }
  let rec;
  // One picture that cannot be named or written does not end the import.
  try {
    const ts = part.createTime ? Math.round(part.createTime * 1000) : Date.now();
    const ext = extFor(got.mime || part.mime, got.name);
    const filename = `${stamp(ts)}__chatgpt__${safe(part.title)}__${part.fileId.slice(-10)}.${ext}`;
    const bytes = Buffer.from(got.b64, 'base64');
    rec = {
      id, ts,
      // What you sent in is "out", what came back is "in" — the same reading
      // the gallery already gives the two directions of a chat.
      dir: part.role === 'user' ? 'out' : 'in',
      kind: 'image',
      source: 'chatgpt',
      chat: part.title || 'ChatGPT',
      number: '',
      mimetype: got.mime || part.mime || ('image/' + (ext === 'jpg' ? 'jpeg' : ext)),
      filename,
      serve: '/media/images/' + encodeURIComponent(filename),
      size: bytes.length,
      // Nothing written in the conversation comes with the photo — not even the
      // prompt behind it. The card promises only photos, and so does this.
      caption: '',
      generated: !!part.generated,
      cloud: false,
    };
    const saved = await catalog.saveBytes(rec, bytes, () => {
      const target = path.join(cfg.IMAGES_DIR, filename);
      try { fs.writeFileSync(target, bytes, { flag: 'wx' }); }
      catch (err) {
        // A previous index append may have failed after the file was saved.
        if (err.code !== 'EEXIST') throw err;
        const stat = fs.lstatSync(target);
        if (!stat.isFile() || stat.size !== bytes.length || !fs.readFileSync(target).equals(bytes)) throw err;
      }
      return store.addRecord(rec);
    }, { cancelled: halted });
    if (!saved) { run.skipped++; return 'skipped'; }
  } catch (e) { run.failed++; run.failedImages++; if (!run.firstError) run.firstError = e.message; return 'retry'; }
  run.saved++;
  try { require('../ai').noteNewMedia(rec); } catch (_) {}
  try { require('../backup').nudge(rec); } catch (_) {}
  return 'saved';
}

async function scan({ reason = 'manual' } = {}) {
  if (state.busy) return { ok: false, error: 'already busy' };
  if (closing) return { ok: false, error: 'The app is closing.' };
  if (!hasProfile()) { state.status = 'unlinked'; return { ok: false, error: 'not connected' }; }
  begin(); state.status = 'scanning'; state.lastError = null; state.progress = { conversations: 0, of: 0, images: 0, saved: 0 };
  const run = { conversations: 0, images: 0, saved: 0, skipped: 0, failed: 0, failedChats: 0, failedImages: 0, firstError: null, at: Date.now(), reason };
  const before = (state.lastRun && state.lastRun.unanswered) || [];
  if (before.length) run.unanswered = before;
  let ledger = null, retryMs = 0;
  const STOPPED = new Error('stopped');
  try {
    const b = await launch();
    if (halted()) throw STOPPED;
    const page = await openPage(b);
    const session = await sessionToken(page);
    if (halted()) throw STOPPED;
    // Only a clear "signed out" takes the saved sign-in away. No answer at all
    // (an outage, a challenge page, a time-out) leaves it and tries again soon.
    if (session && session.state === 'out') { markLinked(false); state.linked = false; throw new Error(SIGNED_OUT); }
    if (!session || session.state !== 'in') {
      if (unsureLooks < 3) { unsureLooks++; retryMs = UNSURE_RETRY_MS; }
      throw new Error(UNSURE);
    }
    const token = session.token;
    state.linked = true; unsureLooks = 0;

    const want = settings.read();
    const takeUploads = want.chatgptUploads !== false, takeGenerated = want.chatgptGenerated !== false;
    const searchChats = want.chatgptSearchChats !== false;
    fs.mkdirSync(cfg.IMAGES_DIR, { recursive: true });
    const seenFiles = new Set(), owed = new Set();
    // At a minute and a half for each picture that never comes, a list of
    // hundreds would keep a dead connection busy for half a day.
    let silent = 0, picturesStopped = false;
    // Pictures that gave no answer at an earlier look, and the chats they are
    // in, come last: a few of them must not keep everything behind them out.
    const late = new Set(before);
    const lateLast = (list, idOf) => [...list].sort((a, b) => before.indexOf(idOf(a)) - before.indexOf(idOf(b)));
    const noteAnswer = (id, came) => { late.delete(id); if (!came) late.add(id); run.unanswered = [...late].slice(-500); };
    const take = async (part, chatId) => {
      const outcome = await savePart(page, token, part, takeUploads, takeGenerated, run);
      if (outcome === 'no answer') silent++; else if (outcome !== 'skipped') silent = 0;
      if (outcome === 'no answer' || outcome === 'retry') owed.add(part.fileId);
      if (silent >= NO_ANSWER_LIMIT && !before.includes(part.fileId)) picturesStopped = true;
      if (halted()) return;
      if (outcome === 'no answer' || late.has(part.fileId)) noteAnswer(part.fileId, outcome !== 'no answer');
      if (chatId && outcome === 'no answer') noteAnswer(chatId, false);
    };

    // 1. The images ChatGPT made, and your latest uploads — straight from the
    //    lists ChatGPT's Library page reads. Seconds, and no chat is opened.
    if (takeGenerated) {
      state.progress = { phase: 'made', images: 0, saved: 0 };
      const made = await listMadeImages(page, token);
      state.progress.of = made.length;
      for (const part of lateLast(made, (p) => p.fileId)) {
        if (halted() || silent >= NO_ANSWER_LIMIT) break;
        seenFiles.add(part.fileId); run.images++;
        await take(part);
        state.progress.images = run.images; state.progress.saved = run.saved;
      }
    }
    if (takeUploads && !halted()) {
      state.progress = { phase: 'sent', images: run.images, saved: run.saved };
      silent = 0;
      for (const part of lateLast(await listRecentUploads(page, token), (p) => p.fileId)) {
        if (halted() || silent >= NO_ANSWER_LIMIT) break;
        if (seenFiles.has(part.fileId)) continue;
        seenFiles.add(part.fileId); run.images++;
        await take(part);
        state.progress.images = run.images; state.progress.saved = run.saved;
      }
    }
    // What the lists brought in counts as an import already; the card says so
    // while the slower search below carries on.
    state.lastScanAt = Date.now();
    state.lastRun = { ...run, searching: searchChats && !halted(), cancelled: halted() || undefined };
    history.write('chatgpt', state.lastRun);
    if (halted()) throw STOPPED;

    // 2. Older photos: the lists stop at spring 2025 for images ChatGPT made
    //    and at 25 for uploads, so anything earlier is only inside the chats.
    //    Opening them is what ChatGPT throttles to a crawl, so it is a choice.
    //    Nothing written in a chat is kept; only the photos in it.
    if (searchChats) state.progress = { phase: 'listing', images: run.images, saved: run.saved };
    const convs = searchChats ? await listConversations(page, token) : [];
    ledger = searchChats ? openLedger(takeUploads, takeGenerated) : null;
    const todo = searchChats ? lateLast(convs.filter((c) => !ledger.isDone(c)), (c) => c.id) : [];
    run.total = convs.length; run.unchanged = convs.length - todo.length;
    if (searchChats) state.progress = { phase: 'chats', conversations: 0, of: todo.length, total: convs.length, unchanged: run.unchanged, images: run.images, saved: run.saved };
    // Read at a walking pace. Two thousand conversations at full speed is what
    // a rate limiter is for, and it answered accordingly: 2,081 of 2,098 refused.
    let pause = READ_PAUSE_MS;
    // The slow search has to end by itself. A tab that died, or a ChatGPT that
    // answers nothing but refusals, used to be asked again for every chat left
    // - days of waiting with no way out. Now it ends after a few chats in a
    // row with no answer, when the page is gone, when its time is up or when
    // Stop is pressed. The ledger remembers what was read; the next look goes on.
    let noAnswerInARow = 0, endedWhy = null;
    silent = 0;
    const startedChats = Date.now();
    const pageGone = () => (typeof page.isClosed === 'function' && page.isClosed())
      || (typeof b.isConnected === 'function' ? !b.isConnected() : b.connected === false);
    for (const c of todo) {
      if (halted()) { endedWhy = 'stopped'; break; }
      if (silent >= NO_ANSWER_LIMIT && !picturesStopped) break;   // only the late ones are left
      if (pageGone() || noAnswerInARow >= NO_ANSWER_LIMIT || silent >= NO_ANSWER_LIMIT) { endedWhy = 'no answer'; break; }
      if (Date.now() - startedChats > CHAT_BUDGET_MS) { endedWhy = 'time'; break; }
      // The switch can be turned off in Settings while this runs.
      if (settings.read().chatgptSearchChats === false) { endedWhy = 'switched off'; break; }
      let got = null, noAnswer = false;
      for (let attempt = 0; attempt < 4 && !got; attempt++) {
        let res = null;
        try { res = await readConversation(page, token, c); } catch (e) { res = { error: e.message }; }
        if (halted()) break;
        if (res && res.parts) { got = res.parts; pause = Math.max(READ_PAUSE_MS, Math.round(pause * 0.8)); break; }
        const status = res && res.status;
        run.lastReadError = (res && res.error) || 'unknown';
        if (status === 429 || status === 403 || status >= 500 || !status) {
          noAnswer = true;
          if (pageGone()) break;
          // Backed off: what the server asked for, or doubling, up to a minute.
          // No answer at all (the request itself failed or timed out) is not
          // ChatGPT asking for a slower pace: a short wait is enough there.
          const wait = Math.min(status ? 60000 : NO_STATUS_WAIT_MS, Math.max((res && res.retryAfter || 0) * 1000, pause * 2 * (attempt + 1)));
          pause = Math.min(10000, pause * 2);
          // A counter that stands still reads as broken; this is ChatGPT
          // asking for a slower pace, and the card says so.
          if (state.progress) { state.progress.waitingUntil = Date.now() + wait; state.progress.waitReason = status === 429 ? 'ChatGPT asked for a slower pace' : 'ChatGPT did not answer'; }
          await pauseFor(wait);
          if (state.progress) { state.progress.waitingUntil = null; state.progress.waitReason = null; }
          if (halted()) break;
          continue;
        }
        noAnswer = false;
        break;                                   // a 404 or similar: not worth retrying
      }
      if (halted()) { endedWhy = 'stopped'; break; }
      run.conversations++;
      if (!got) {
        run.failed++; run.failedChats++; if (!run.firstError) run.firstError = run.lastReadError;
        // Only chats ChatGPT would not answer for count towards giving up;
        // a chat that is simply gone (404) does not.
        noAnswerInARow = noAnswer ? noAnswerInARow + 1 : 0;
      } else {
        noAnswerInARow = 0;
        // Its pictures, now — so whatever stops this scan, they are kept.
        let complete = true;
        for (const part of lateLast(got, (p) => p.fileId)) {
          if (!seenFiles.has(part.fileId)) {
            if (silent >= NO_ANSWER_LIMIT) { complete = false; break; }
            seenFiles.add(part.fileId);
            run.images++;
            await take(part, c.id);
          }
          // Failed now, or already in one of the lists above.
          if (owed.has(part.fileId)) complete = false;
        }
        if (complete) { ledger.markDone(c); if (late.has(c.id)) noteAnswer(c.id, true); }
      }
      state.progress.conversations = run.conversations; state.progress.images = run.images; state.progress.saved = run.saved;
      await pauseFor(pause);
    }
    if (!endedWhy && halted()) endedWhy = 'stopped';
    if (!endedWhy && picturesStopped) endedWhy = 'no answer';
    if (ledger) ledger.flush();
    if (endedWhy === 'stopped') run.cancelled = true;
    if (endedWhy) run.ended = endedWhy;

    state.lastScanAt = Date.now();
    state.lastRun = run;
    history.write('chatgpt', run);
    state.status = 'linked';
    log(`scan (${reason}): ${searchChats ? run.conversations + ' of ' + run.total + ' chats searched (' + run.unchanged + ' unchanged since last time)' : 'chats not searched'}, ${run.images} images, ${run.saved} new, ${run.skipped} already had, ${run.failed} failed${run.gone ? ' (' + run.gone + ' no longer on ChatGPT)' : ''}${run.lastReadError ? ' (last: ' + run.lastReadError + ')' : ''}`);
    if (run.conversations && run.failedChats > run.conversations / 2) state.lastError = run.failed + ' of ' + run.conversations + ' chats could not be read' + (run.lastReadError ? ' — ' + run.lastReadError : '') + '. It will try again on the next look.';
    if (picturesStopped) state.lastError = 'ChatGPT\'s pictures stopped arriving. The rest is tried again on the next look.';
    else if (endedWhy === 'no answer') state.lastError = 'ChatGPT stopped answering after ' + run.conversations + ' chat' + (run.conversations === 1 ? '' : 's') + '. The search continues on the next look.';
    return { ok: true, ...run };
  } catch (e) {
    // Stopped on purpose: nothing went wrong, and what was saved is kept.
    if (e === STOPPED || halted()) {
      run.cancelled = true;
      state.lastRun = { ...(state.lastRun && state.lastRun.at === run.at ? state.lastRun : run), cancelled: true };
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
    if (ledger) ledger.flush();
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
  if (closing || !s.chatgptEnabled || !hasProfile()) { state.nextScanAt = null; return; }
  const hours = Math.max(1, Math.min(168, parseInt(s.chatgptScanHours, 10) || 6));
  const delay = retryMs > 0 ? Math.min(retryMs, hours * 3600 * 1000) : hours * 3600 * 1000;
  state.nextScanAt = Date.now() + delay;
  timer = setTimeout(() => { timer = null; scan({ reason: 'scheduled' }); }, delay);
  if (timer.unref) timer.unref();
}

// Before 1.4.8 the prompt behind a ChatGPT image was saved as its caption:
// conversation text, which the import promises not to keep. Taken off once, on
// the first start after the update, with the index backed up first.
function clearOldPromptCaptions() {
  const marker = path.join(cfg.DATA_DIR, 'chatgpt-prompts-cleared');
  if (fs.existsSync(marker)) return;
  try {
    let needed = false;
    try {
      for (const line of fs.readFileSync(cfg.INDEX_FILE, 'utf8').split(String.fromCharCode(10))) {
        if (!line.includes('"chatgpt"')) continue;
        let r; try { r = JSON.parse(line); } catch (_) { continue; }
        if (r.source === 'chatgpt' && r.caption) { needed = true; break; }
      }
    } catch (_) {}
    if (needed) {
      fs.copyFileSync(cfg.INDEX_FILE, path.join(cfg.DATA_DIR, 'index.before-captions-' + Date.now() + '.ndjson'));
      const n = store.clearCaptions('chatgpt');
      log(`took the saved prompt off ${n} ChatGPT photo${n === 1 ? '' : 's'}`);
    }
    fs.writeFileSync(marker, new Date().toISOString());
  } catch (e) { log('could not clear old prompts:', e.message); }
}

function init() {
  clearOldPromptCaptions();
  const s = settings.read();
  state.lastRun = history.read('chatgpt');
  state.lastScanAt = state.lastRun ? state.lastRun.at : null;
  state.linked = hasProfile();
  state.status = state.linked ? 'linked' : (s.chatgptEnabled ? 'unlinked' : 'off');
  if (!s.chatgptEnabled) return;
  // First scan a little after startup, so the phone link and the window come
  // up first; the schedule takes over from there.
  if (state.linked) {
    startTimer = setTimeout(() => { startTimer = null; scan({ reason: 'startup' }); }, 90 * 1000);
    if (startTimer && startTimer.unref) startTimer.unref();
  }
  schedule();
}

const getState = () => ({ ...state, enabled: !!settings.read().chatgptEnabled, scanHours: settings.read().chatgptScanHours || 6 });

module.exports = { init, connect, disconnect, checkLink, scan, cancel, shutdown, schedule, getState };

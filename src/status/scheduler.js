'use strict';
// The clockwork. A minute tick walks the slots; a due slot composes its post
// from its source (queue, watched folder, album rotation, or the AI writer),
// renders what needs rendering, and hands one thing to sendStatus().
//
// Everything that could surprise the user is a rule with a visible default:
// a daily cap, a minimum gap, quiet hours, a catch-up window for slots that
// were due while the PC slept, and dry-run — which does every step except the
// last one and writes "would have posted" into the same history.
//
// An item is used up only once WhatsApp has taken it. A failed send, a dry run
// or a preview leaves the queue, the folder and the rotation as they were.
//
// A post is written down before it is sent, and put right afterwards. Whatever
// goes wrong in between (a full disk, the app being closed), the record says
// "it may have gone out" and nothing sends it a second time by itself.
const fs = require('fs');
const path = require('path');
const cfg = require('../config');
const settings = require('../settings');
const wa = require('../whatsapp');
const store = require('./store');
const renderer = require('./renderer');
const probe = require('./probe');
const statusAi = require('./ai');
const mediaStore = require('../store');

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.3gp']);
const MAX_VIDEO_SEC = 90;
const MAX_VIDEO_BYTES = 64 * 1024 * 1024;
const MAX_TEXT = 700;
const SOURCES = new Set(['queue', 'folder', 'album', 'ai']);

const health = { consecutiveFailures: 0, lastError: null, lastErrorAt: null, lastOkAt: null };
let running = false;   // single-flight: one post pipeline at a time
let posting = false;   // the same for "Post now": a second click must not publish twice
// Why a due slot is being held back (minimum gap, quiet hours, link down), so
// the one "skipped" line written when its window closes can say what it was.
const waiting = new Map();
// Sends that failed in a row for the same item while WhatsApp was linked.
// Three, and the item is set aside so it cannot hold up everything behind it.
const sendFails = new Map();

const s = () => settings.read();
function reportStatus(event) {
  // A delivery or history failure is never a reason to resend the status.
  // Do not let an unavailable tray change the outcome of the original post.
  try {
    if (typeof process !== 'undefined' && process.parentPort) require('../desktop-events').report(event);
  } catch (_) {}
}
const folderPath = () => (s().statusFolder && s().statusFolder.trim()) || path.join(cfg.APP_HOME, 'status-inbox');

/* ---------------- when ---------------- */
// Next occurrence of a slot, from `from`, with up to three minutes of jitter so
// a schedule doesn't stamp posts at :00 exactly — machines post on the second,
// people don't. The answer is always later than `from`.
function computeNextRun(slot, from) {
  const base = new Date(from);
  const jitter = Math.floor(Math.random() * 180000);
  if (slot.kind === 'interval') {
    const every = Math.max(1, slot.every_hours || slot.everyHours || 6) * 3600000;
    const anchor = slot.last_run_at && slot.last_run_at <= from ? slot.last_run_at : from;
    let next = anchor + every;
    // Overdue (the PC slept, Status was paused): step forward in whole
    // intervals, which keeps the rhythm and never answers with a past time.
    if (next <= from) next += Math.ceil((from - next + 1) / every) * every;
    return next + jitter;
  }
  const [hh, mm] = String(slot.at || '09:00').split(':').map((n) => parseInt(n, 10) || 0);
  // Use local calendar dates. A fixed 24-hour step can stay on the same
  // Sunday in autumn, or skip a late Sunday slot in spring. Construct the
  // target date and wall time together before checking whether it has passed.
  const weekly = slot.kind === 'weekly';
  const offset = weekly ? ((slot.weekday ?? 1) - base.getDay() + 7) % 7 : 0;
  const at = days => new Date(base.getFullYear(), base.getMonth(), base.getDate() + days, hh, mm).getTime();
  const next = at(offset);
  return (next > from ? next : at(offset + (weekly ? 7 : 1))) + jitter;
}

// Later than this slot could ever be planned from now: the time was set while
// the PC's clock was wrong. The two hours are for jitter and clock changes.
function tooFarAhead(slot, now) {
  const hours = slot.kind === 'interval' ? Math.max(1, slot.every_hours || 6) : slot.kind === 'weekly' ? 168 : 24;
  return slot.next_run_at - now > (hours + 2) * 3600000;
}

function inQuietHours(now) {
  const from = s().statusQuietFrom, to = s().statusQuietTo;
  if (!from || !to) return false;
  const mins = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + (m || 0); };
  const n = new Date(now); const cur = n.getHours() * 60 + n.getMinutes();
  const a = mins(from), b = mins(to);
  return a <= b ? (cur >= a && cur < b) : (cur >= a || cur < b);   // 22:00–07:00 wraps midnight
}

// The two caps behave differently. The daily cap closes the day: nothing more
// goes out until tomorrow. The minimum gap only asks for patience.
function dailyCapReached(now) {
  const max = s().statusMaxPerDay || 3;
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
  return store.postsSince(midnight.getTime()) >= max ? `daily cap (${max}) reached` : null;
}
function gapBlocked(now) {
  const gapMin = s().statusMinGapMin || 120;
  // A post dated further ahead than the gap itself comes from a wrong clock.
  const last = store.lastPostAt(now + gapMin * 60000);
  return last && now - last < gapMin * 60000 ? `minimum gap (${gapMin} min) not yet passed` : null;
}
const capBlocked = (now) => dailyCapReached(now) || gapBlocked(now);

// Is WhatsApp linked right now? Unknown counts as yes: the send itself decides.
function linkReady() {
  try { return wa.getState().status === 'ready'; } catch (_) { return true; }
}

/* ---------------- what ---------------- */
// An item that can never be posted as it is (file gone, video too long). The
// caller sets it aside so the next run moves on instead of trying it for ever.
// Any other error (link down, drive away, AI trouble) leaves the source alone.
const itemError = (message, extra) => Object.assign(new Error(message), { item: true }, extra);
// Puts the item's name in front, because the history shows only this line.
const named = (e, name, extra) => Object.assign(e, { message: `${name} - ${e.message}` }, e.item ? extra : null);

async function validateVideo(filePath) {
  let st;
  try { st = fs.statSync(filePath); } catch (_) { throw itemError('The file is missing.'); }
  if (st.size > MAX_VIDEO_BYTES) throw itemError(`This video is ${Math.round(st.size / 1048576)} MB. A status can be ${MAX_VIDEO_BYTES / 1048576} MB at most.`);
  const meta = await probe.probeVideo(filePath);
  // The check could not run (no ffmpeg, a slow drive): not the video's fault,
  // so it is not set aside.
  if (!meta.ok && meta.unavailable) throw new Error('This video could not be checked right now. It will be tried again.');
  if (!meta.ok) throw itemError('This video could not be read. WhatsApp may not accept this kind of file.');
  if (meta.duration > MAX_VIDEO_SEC) throw itemError(`This video is ${Math.round(meta.duration)} seconds long. A status can be about ${MAX_VIDEO_SEC} seconds.`);
  return meta;
}

// A file that cannot be found is either gone for good, or it is kept on the
// cloud drive and that drive is away right now. Only the first is the item's
// own fault.
async function cloudAway() {
  if (!cfg.CLOUD_ROOT) return false;
  try { return !(await require('../backup').available()); } catch (_) { return false; }
}

// Where a queued photo or video is right now. The path saved with it can be
// stale (the cloud layout moves files, and an older version saved a folder the
// file was never in), so the gallery item is asked first.
async function queuedFile(item) {
  const backup = require('../backup');
  const byId = item.record_id ? mediaStore.get(item.record_id) : null;
  if (byId) { const f = await backup.localPathFor(byId); if (f) return f; }
  const saved = String(item.body || '');
  if (saved && path.isAbsolute(saved)) {
    try { if ((await fs.promises.stat(saved)).isFile()) return saved; } catch (_) {}
  }
  if (!byId && saved && typeof mediaStore.everyRecord === 'function') {
    const name = path.basename(saved);
    const rec = mediaStore.everyRecord().find((r) => r.filename === name && r.kind === item.type);
    if (rec) { const f = await backup.localPathFor(rec); if (f) return f; }
  }
  if (await cloudAway()) throw new Error('The file is on a drive that is not connected right now. It stays in the queue.');
  throw itemError('The file is missing.');
}

// Composes the next post for a slot and changes nothing: no item is dequeued,
// marked or spent from the rotation here. What it returns carries `commit`
// (call it once the post really went out), `setAside` (call it when the item
// can never be posted) and `putBack` (undoes setAside). Previews simply call
// none of them. (An AI preview still makes the real call: showing invented
// text would defeat the preview.)
async function compose(slot) {
  const conf = slot.config || {};

  if (slot.source === 'queue') {
    const item = store.dequeue();
    if (!item) return null;
    const use = {
      commit: () => store.removeQueued(item.id),
      setAside: (reason) => store.failQueued(item.id, reason),
      putBack: () => store.retryQueued(item.id),
      key: 'queue:' + item.id,
    };
    if (item.type === 'text') {
      if ((item.template || 'gradient') === 'native') {
        return { type: 'text', text: item.body, describe: `text: “${item.body.slice(0, 60)}”`, ...use };
      }
      const card = await renderer.renderCard(item.body, item.template || 'gradient', conf.footer || s().statusFooter || '');
      return { type: 'image', filePath: card, cardFile: path.basename(card), body: item.body, describe: `card: “${item.body.slice(0, 60)}”`, ...use };
    }
    try {
      if (item.type !== 'image' && item.type !== 'video') throw itemError('This kind of item cannot be posted as a status.');
      const file = await queuedFile(item);
      if (item.type === 'video') await validateVideo(file);
      return { type: item.type, filePath: file, caption: item.caption || '', body: file, describe: `${item.type}: ${path.basename(file)}`, ...use };
    } catch (e) {
      throw named(e, path.basename(String(item.body || '')) || item.type, { setAside: use.setAside });
    }
  }

  if (slot.source === 'folder') {
    const dir = folderPath();
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch (_) { return null; }
    const candidates = [];
    for (const name of entries) {
      const ext = path.extname(name).toLowerCase();
      const isImg = IMAGE_EXT.has(ext), isVid = VIDEO_EXT.has(ext);
      if (!isImg && !isVid) continue;
      const full = path.join(dir, name);
      let st; try { st = fs.statSync(full); } catch (_) { continue; }
      const seen = store.seenFile(full);
      if (seen && seen.mtime === Math.floor(st.mtimeMs) && seen.size === st.size) continue;
      candidates.push({ full, st, type: isVid ? 'video' : 'image' });
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);    // oldest drop first — a queue, not a lottery
    const pick = candidates[0];
    // Marked as seen once it is posted, and also when it can never be posted,
    // so an unusable file does not stay first in line for good.
    const seen = () => store.markFilePosted(pick.full, Math.floor(pick.st.mtimeMs), pick.st.size);
    if (pick.type === 'video') {
      try { await validateVideo(pick.full); }
      catch (e) { throw named(e, path.basename(pick.full), { setAside: seen, sourceRef: pick.full }); }
    }
    return {
      type: pick.type, filePath: pick.full, caption: conf.caption || '', sourceRef: pick.full,
      describe: `${pick.type} from folder: ${path.basename(pick.full)}`,
      commit: seen, setAside: seen, putBack: () => store.forgetFile(pick.full), key: 'folder:' + pick.full,
    };
  }

  if (slot.source === 'album') {
    const aiStore = require('../ai/store');
    const members = aiStore.membersOf ? aiStore.membersOf(conf.albumId) : [];
    const recs = members
      .map((m) => mediaStore.get(m.ref_id || m.refId))
      .filter((r) => r && (r.kind === 'image' || r.kind === 'video'));
    if (!recs.length) return null;
    const last = store.lastPostedRef(recs.map((r) => r.id));
    recs.sort((a, b) => (last.get(a.id) || 0) - (last.get(b.id) || 0));   // least-recently-tried first
    const rec = recs[0];
    const name = rec.filename || rec.chat || 'album item';
    // The rotation reads the history, so a failure written with this id is
    // what moves the album on to its next picture.
    const full = await require('../backup').localPathFor(rec);
    if (!full) {
      if (await cloudAway()) throw new Error('The album files are on a drive that is not connected right now.');
      throw itemError(`${name} - The file is missing.`, { sourceRef: rec.id });
    }
    if (rec.kind === 'video') {
      try { await validateVideo(full); }
      catch (e) { throw named(e, name, { sourceRef: rec.id }); }
    }
    return { type: rec.kind, filePath: full, caption: conf.caption || '', sourceRef: rec.id, describe: `${rec.kind} from album: ${rec.chat}` };
  }

  if (slot.source === 'ai') {
    const { text } = await statusAi.composeStatus({ promptOverride: conf.prompt });
    if ((conf.template || 'gradient') === 'native') {
      return { type: 'text', text, body: text, describe: `AI text: “${text.slice(0, 60)}”` };
    }
    const card = await renderer.renderCard(text, conf.template || 'gradient', conf.footer || s().statusFooter || '');
    return { type: 'image', filePath: card, cardFile: path.basename(card), body: text, describe: `AI card: “${text.slice(0, 60)}”` };
  }

  return null;
}

// Writes down a post that could not even be put together. An item that can
// never be posted is set aside here, so what is behind it gets its turn.
function recordFailure(err, meta) {
  if (err.item && typeof err.setAside === 'function') {
    try { err.setAside(err.message); } catch (e) { console.error('[status] could not set the item aside:', e.message); }
  }
  store.addHistory({ slotId: meta.slotId || null, source: meta.source, sourceRef: err.sourceRef || null, ok: 0, error: err.message, type: 'error' });
  health.consecutiveFailures++; health.lastError = err.message; health.lastErrorAt = Date.now();
  if (!s().statusDryRun) reportStatus('issueStatus');
}

// The small copy shown in the history. A file that comes round again (a dry
// run does not use it up) reuses the copy it already has.
function historyCopy(filePath) {
  try {
    const had = store.lastCardFor(filePath);
    if (had && /^hist-/.test(had) && fs.statSync(path.join(renderer.STATUS_DIR, had)).size === fs.statSync(filePath).size) return had;
  } catch (_) {}
  return renderer.keepForHistory(filePath);
}

/* ---------------- the post itself ---------------- */
// Writes the outcome of a post that was already sent. If that fails, the
// record made before sending stands, which never leads to a second post.
function settle(fn) {
  try { fn(); } catch (e) { console.error('[status] the outcome could not be saved:', e.message); }
}

// `meta.advance` moves the schedule on to its next time.
async function postComposed(composed, meta) {
  const dry = !!s().statusDryRun;
  // The log ends up in the problem report: no text, no file name, no chat.
  const what = `${composed.type} (${meta.source})`;
  const hist = {
    slotId: meta.slotId || null, source: meta.source, sourceRef: composed.sourceRef || null,
    type: composed.type, body: composed.body || composed.filePath || composed.text || '',
    caption: composed.caption || null,
    cardFile: composed.cardFile || (composed.filePath && !composed.cardFile ? historyCopy(composed.filePath) : null),
    dry,
  };
  if (dry) {
    // Nothing is used up: the item is still there for the real run.
    store.addHistory({ ...hist, ok: 1 });
    if (meta.advance) meta.advance();
    console.log(`[status] DRY RUN — would post ${what}`);
    return { ok: true, dry: true };
  }
  let line;
  try {
    store.together(() => {
      line = store.addHistory({ ...hist, ok: 0, error: store.UNCONFIRMED });
      if (composed.setAside) composed.setAside(store.UNCONFIRMED);
      if (meta.advance) meta.advance();
    });
  } catch (e) { throw new Error('Nothing was posted, because the archive could not be written: ' + e.message); }
  try {
    const r = await wa.sendStatus(composed);
    // It went out. Only now does the item leave its source.
    if (composed.commit) settle(composed.commit);
    if (composed.key) sendFails.delete(composed.key);
    settle(() => store.updateHistory(line, { ok: 1, waMsgId: r.id }));
    health.consecutiveFailures = 0; health.lastOkAt = Date.now(); health.lastError = null;
    reportStatus(r.id ? 'status' : 'issueStatus');
    console.log(`[status] Posted ${what}`);
    return { ok: true, id: r.id };
  } catch (e) {
    // An error is not a "no": it can come after WhatsApp already had the post.
    // Unless sendStatus says it was never asked (`notSent`), sending it again
    // at the next slot could publish it twice, so the item stays set aside
    // (still listed, for the user to retry or remove) instead of retried.
    let why = '';
    if (!(e && e.notSent)) {
      if (composed.key) sendFails.delete(composed.key);
      why = ` Reason: ${String((e && e.message) || e)}`;
      e = new Error(store.UNCONFIRMED);
    } else {
      // The item goes back where it was and goes out next time. If WhatsApp was
      // linked and still would not take it three times in a row, it is set aside.
      const n = composed.key && linkReady() ? (sendFails.get(composed.key) || 0) + 1 : 0;
      if (n >= 3) {
        sendFails.delete(composed.key);
        settle(() => composed.setAside(`Could not be posted after ${n} tries: ${e.message}`));
      } else {
        if (n) sendFails.set(composed.key, n);
        if (composed.putBack) settle(composed.putBack);
      }
      settle(() => store.updateHistory(line, { ok: 0, error: e.message }));
    }
    health.consecutiveFailures++; health.lastError = e.message; health.lastErrorAt = Date.now();
    reportStatus('issueStatus');
    console.error(`[status] Post failed: ${(e.message + why).replace(/ '(?:[A-Za-z]:)?[\\/].*$/s, '')} (${health.consecutiveFailures} in a row)`);
    return { ok: false, error: e.message };
  }
}

async function runSlot(slot, now) {
  const cap = dailyCapReached(now);
  if (cap) {
    // The day is full. Say so once and wait for the slot's next regular time.
    waiting.delete(slot.id);
    store.addHistory({ slotId: slot.id, source: slot.source, ok: 0, dry: 0, error: 'skipped: ' + cap, type: 'skip' });
    if (!s().statusDryRun) reportStatus('statusSkipped');
    store.updateSlot(slot.id, { nextRunAt: computeNextRun(slot, now) });
    return;
  }
  // Held back for now: nothing is written and the due time stays, so the
  // minute tick tries again by itself. If the catch-up window closes first,
  // tick() writes one "skipped" line that carries this reason. A link that is
  // down is checked before composing, so no AI call is spent on a post that
  // cannot go out.
  const hold = gapBlocked(now)
    || (inQuietHours(now) ? 'quiet hours' : null)
    || (!s().statusDryRun && !linkReady() ? 'WhatsApp was not connected' : null);
  if (hold) { waiting.set(slot.id, hold); return; }
  waiting.delete(slot.id);
  // Changes nothing, and throws here if the database cannot be written: a post
  // is refused then anyway, and no AI call should be paid for it every minute.
  store.updateSlot(slot.id, {});

  const advance = () => store.updateSlot(slot.id, { lastRunAt: now, nextRunAt: computeNextRun({ ...slot, last_run_at: now }, now) });
  let composed = null, err = null;
  try { composed = await compose(slot); }
  catch (e) { err = e; }
  if (err) {
    recordFailure(err, { slotId: slot.id, source: slot.source });
  } else if (!composed) {
    // An empty source is quietly fine — an empty queue shouldn't cry wolf.
    console.log(`[status] Slot ${slot.id}: nothing to post (${slot.source} is empty)`);
  } else {
    await postComposed(composed, { slotId: slot.id, source: slot.source, advance });
    return;
  }
  advance();
}

/* ---------------- the loop ---------------- */
async function tick() {
  const st = s();
  if (!st.statusEnabled || !st.statusConsent || st.statusPaused) return;
  if (running || posting) return;
  running = true;
  try {
    const now = Date.now();
    const catchup = (st.statusCatchupMin || 120) * 60000;
    for (const slot of store.listSlots()) {
      try {
        if (!slot.enabled) { waiting.delete(slot.id); continue; }
        if (!slot.next_run_at || tooFarAhead(slot, now)) { store.updateSlot(slot.id, { nextRunAt: computeNextRun(slot, now) }); continue; }
        if (now < slot.next_run_at) continue;
        if (now - slot.next_run_at > catchup) {
          // Due while the PC was off, or held back until it was too late to
          // still make sense. One line, then on to the next regular time.
          const why = waiting.get(slot.id); waiting.delete(slot.id);
          if (!st.statusDryRun) reportStatus('statusSkipped');
          store.addHistory({ slotId: slot.id, source: slot.source, ok: 0, type: 'skip', error: `skipped: missed by more than ${Math.round(catchup / 60000)} min` + (why ? ` - ${why}` : '') });
          store.updateSlot(slot.id, { nextRunAt: computeNextRun(slot, now) });
          continue;
        }
        await runSlot(slot, now);
      } catch (e) {
        // One schedule in trouble must not stop the ones after it.
        if (!st.statusDryRun) reportStatus('issueStatus');
        console.error(`[status] slot ${slot.id} failed:`, e.message);
      }
    }
  } catch (e) {
    if (!st.statusDryRun) reportStatus('issueStatus');
    console.error('[status] tick failed:', e.message);
  } finally { running = false; }
}

let timer = null;
function init() {
  if (timer) return;
  try {
    const cleared = store.pruneHistory();
    if (cleared) console.log(`[status] cleared ${cleared} old "skipped" notes from the history`);
  } catch (e) { console.error('[status] history clean-up failed:', e.message); }
  timer = setInterval(() => { tick().catch(() => {}); }, 60000);
  console.log('[status] scheduler armed (checks every minute)');
}

/* ---------------- surface for the API ---------------- */
const summary = () => ({
  enabled: !!s().statusEnabled, consent: !!s().statusConsent,
  paused: !!s().statusPaused, dryRun: !!s().statusDryRun,
  folder: folderPath(),
  postsToday: (() => { const m = new Date(); m.setHours(0, 0, 0, 0); return store.postsSince(m.getTime()); })(),
  lastPostAt: store.lastPostAt(),
  health: { ...health, ok: health.consecutiveFailures < 3 },
  slots: store.listSlots().map((x) => ({ ...x, config: x.config })),
});

// The Post-now button and the preview pane share the slot pipeline, so what a
// preview shows is what a real run would do.
//
// One at a time. Rendering and sending take seconds, and a second click in
// that time (or a schedule that is sending right now) must not publish the
// same status twice, so the second request is turned away at once.
async function postNow(input) {
  if (posting || running) return { ok: false, error: 'A status is already being sent.' };
  posting = true;
  try { return await postOnce(input && typeof input === 'object' ? input : {}); }
  finally { posting = false; }
}

// What a caller may ask for is narrow on purpose: text typed in the Status
// view, or "the next item" from one of the four sources. A caller never names
// a file to post, so this door cannot be used to publish or copy any file on
// the PC.
async function postOnce(input) {
  let composed;
  if (input.direct != null) {
    const d = input.direct;
    if (!d || typeof d !== 'object' || d.type !== 'text' || typeof d.text !== 'string') throw new Error('Unsupported status');
    const text = d.text.trim();
    const template = d.template == null ? 'gradient' : d.template;
    if (template !== 'native' && !renderer.TEMPLATE_NAMES.includes(template)) throw new Error('Unsupported status');
    if (!text) throw new Error('Write something first.');
    if (text.length > MAX_TEXT) throw new Error(`That text is too long. A status can hold ${MAX_TEXT} characters.`);
    if (template !== 'native') {
      const card = await renderer.renderCard(text, template, s().statusFooter || '');
      composed = { type: 'image', filePath: card, cardFile: path.basename(card), body: text, describe: `card: “${text.slice(0, 60)}”` };
    } else {
      composed = { type: 'text', text, body: text, describe: 'text status' };
    }
    return postComposed(composed, { slotId: null, source: 'manual' });
  }
  const source = input.source == null ? 'queue' : input.source;
  if (typeof source !== 'string' || !SOURCES.has(source)) throw new Error('Unsupported status');
  const config = input.config && typeof input.config === 'object' ? input.config : {};
  try { composed = await compose({ id: null, source, config }); }
  catch (e) {
    if (e.item) recordFailure(e, { slotId: null, source });   // so the next try moves on to the item behind it
    throw e;
  }
  if (!composed) return { ok: false, error: 'Nothing to post from that source.' };
  return postComposed(composed, { slotId: null, source });
}

async function preview(input) {
  const fake = { id: null, source: input.source, config: input.config || {} };
  const composed = await compose(fake);
  if (!composed) return { empty: true };
  return {
    type: composed.type, text: composed.body || composed.text || null,
    describe: composed.describe,
    cardFile: composed.cardFile || null,
    file: composed.filePath ? path.basename(composed.filePath) : null,
  };
}

module.exports = { init, tick, summary, postNow, preview, computeNextRun, tooFarAhead, capBlocked, inQuietHours };

'use strict';
// Is it actually on pCloud?
//
// The product's promise is that nothing is lost. What the code did about that
// was copy an image to the cloud folder at the moment it arrived, if a setting
// was on, and swallow the error if the drive was away — and never look again.
// Videos arriving while the drive was away went to a local folder and stayed
// there. Pictures from ChatGPT and Gemini were never copied at all. The record
// carried a `cloud` flag that was only ever set on videos, and only at the
// moment of capture, so it could not be believed either way.
//
// This asks the only witness that counts: the cloud folder. A record is backed
// up when its file is there. Whatever is not there gets copied when the drive
// is reachable — after captures, on a schedule, and on demand — and the count
// of what is still only on this PC is put where it can be seen.
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const store = require('./store');

const PROBE_TTL_MS = 30 * 1000;       // how often to re-check that the drive is there
const EXIST_TTL_MS = 120 * 1000;      // how long a "yes, it is on the cloud" answer is trusted
const NUDGE_DELAY_MS = 20 * 1000;     // captures come in bursts; one sweep after the burst
const SWEEP_EVERY_MS = 30 * 60 * 1000;

const state = {
  running: false,
  startedAt: null, finishedAt: null,
  copied: 0, failed: 0, bytes: 0,
  lastError: null,
  lastSweepAt: null,
};
let probe = { at: 0, available: false };
const known = new Map();              // id -> { on: boolean, at: ms }
let nudgeTimer = null;
let periodic = null;
const arrivals = new Set();
let pendingImportSweep = false;

const log = (...a) => console.log('[backup]', ...a);

// Where a record's copy should live on the cloud. Computed from CLOUD_ROOT,
// not from VIDEO_DIR, because VIDEO_DIR is rebound to a local folder when the
// drive is away at startup and would then point at the wrong place.
function cloudPathFor(rec) {
  if (!cfg.CLOUD_ROOT) return null;
  return path.join(cfg.CLOUD_ROOT, require('./storage-layout').cloudRelative(rec, cfg.CLOUD_LAYOUT || 'flat'));
}

function cloudPathsFor(rec) {
  if (!cfg.CLOUD_ROOT) return [];
  const layout = require('./storage-layout');
  return [...new Set([cloudPathFor(rec), path.join(cfg.CLOUD_ROOT, layout.cloudRelative(rec, 'source-date')), path.join(cfg.CLOUD_ROOT, layout.cloudRelative(rec, 'flat'))])];
}
function pathsFor(rec) {
  const local = rec.kind === 'video' ? [cfg.LOCAL_VIDEO_DIR, cfg.VIDEO_DIR] : ['image','sticker'].includes(rec.kind) ? [cfg.IMAGES_DIR] : [cfg.FILES_DIR];
  return [...new Set([...local.filter(Boolean).map(dir => path.join(dir, rec.filename)), ...cloudPathsFor(rec)])];
}
async function existingCloudPathFor(rec) {
  for (const file of cloudPathsFor(rec)) { try { if ((await fs.promises.stat(file)).isFile()) return file; } catch (_) {} }
  return null;
}

// Where the local copy is, if there is one.
async function localPathFor(rec) {
  for (const p of pathsFor(rec)) {
    try { if ((await fs.promises.stat(p)).isFile()) return p; } catch (_) {}
  }
  return null;
}

async function available() {
  if (!cfg.CLOUD_ROOT) return false;
  if (Date.now() - probe.at < PROBE_TTL_MS) return probe.available;
  let ok = false;
  try { ok = (await fs.promises.stat(cfg.CLOUD_ROOT)).isDirectory(); } catch (_) { ok = false; }
  probe = { at: Date.now(), available: ok };
  return ok;
}

// The size a cloud copy must match is the file we would copy from. The
// record's size is what the message said on arrival; a re-download can
// change the bytes, and then a perfect copy would be called missing for ever.
async function expectedSize(rec) {
  const src = await localPathFor(rec);
  if (src && cloudPathsFor(rec).some(p => path.resolve(p).toLowerCase() === path.resolve(src).toLowerCase())) return rec.size || 0;
  if (src) { try { return (await fs.promises.stat(src)).size; } catch (_) {} }
  return rec.size || 0;
}

async function onCloud(rec) {
  const hit = known.get(rec.id);
  if (hit && Date.now() - hit.at < EXIST_TTL_MS) return hit.on;
  let on = false;
  for (const p of cloudPathsFor(rec)) {
    try {
      const file = await fs.promises.stat(p);
      const want = await expectedSize(rec);
      on = file.isFile() && file.size > 0 && (!want || file.size === want);
      if (on) break;
    } catch (_) { on = false; }
  }
  known.set(rec.id, { on, at: Date.now() });
  return on;
}

// The walk below stats files for every record whose answer has expired, so
// two callers asking at once (the dashboard's poll and an open Settings pane)
// share one walk instead of doing it twice over.
const statusRuns = new Map();
function status({ ids = true } = {}) {
  const key = ids ? 'ids' : 'counts';
  if (!statusRuns.has(key)) statusRuns.set(key, readStatus({ ids }).finally(() => statusRuns.delete(key)));
  return statusRuns.get(key);
}
const lastKnown = (rec) => { const hit = known.get(rec.id); return !!(hit && hit.on); };

async function readStatus({ ids = true } = {}) {
  const configured = !!cfg.CLOUD_ROOT;
  const avail = await available();
  const hidden = store.hiddenIds();
  const recs = store.listRecords({}).filter((r) => !hidden.has(r.id) && !r.sample);
  const byKind = {};
  const onlyHere = [];
  let on = 0;
  for (const r of recs) {
    const k = r.kind === 'sticker' ? 'image' : (r.kind === 'image' || r.kind === 'video') ? r.kind : 'file';
    byKind[k] = byKind[k] || { total: 0, onCloud: 0 };
    byKind[k].total++;
    // With no drive configured nothing is on the cloud and that is the answer;
    // with one configured but away, the last known answers stand — however
    // old. Asking a drive that is not there answered "no" for every file, so
    // two minutes after it dropped off the whole library read as not backed
    // up, and stayed so for a while after it came back.
    const here = configured && (avail ? await onCloud(r) : lastKnown(r));
    if (here) { on++; byKind[k].onCloud++; } else onlyHere.push(r.id);
  }
  return {
    configured, available: avail, root: cfg.CLOUD_ROOT || null,
    total: recs.length, onCloud: on, onlyHere: recs.length - on,
    byKind,
    onlyHereIds: ids ? onlyHere : undefined,
    sweep: { ...state },
  };
}

// Copy everything that is only here, while the drive is there. Never moves,
// never deletes: a second copy is the point.
async function sweep({ reason = 'manual', ids = null } = {}) {
  if (state.running) return { ok: false, error: 'already running' };
  if (cfg.CLOUD_ORGANIZING) return { ok:false,error:'Cloud folders are being organized. Try backup again afterward.' };
  if (!cfg.CLOUD_ROOT) return { ok: false, error: 'no cloud folder set' };
  state.running = true;
  probe.at = 0;
  let started = false;
  try {
    if (!await available()) return { ok: false, error: 'cloud folder not reachable' };
    started = true;
    if (ids) for (const id of ids) known.delete(id);
    else known.clear();
    state.startedAt = Date.now(); state.finishedAt = null;
    state.copied = 0; state.failed = 0; state.bytes = 0; state.lastError = null;
    const hidden = store.hiddenIds();
    const recs = ids ? [...ids].map(id => store.get(id)) : store.listRecords({});
    let i = 0;
    for (const r of recs) {
      if (!r || r.sample || hidden.has(r.id)) continue;
      if (await onCloud(r)) continue;
      const src = await localPathFor(r);
      const dst = cloudPathFor(r);
      if (!src || !dst) {
        state.failed++; state.lastError = 'An original file is missing. Check your media folder.';
        continue;
      }
      const temporary = dst + '.whatsbackup-part';
      try {
        if (path.resolve(src) === path.resolve(dst)) throw new Error('The cloud file is incomplete and no separate local copy is available.');
        await fs.promises.mkdir(path.dirname(dst), { recursive: true });
        await fs.promises.copyFile(src, temporary);
        const size = (await fs.promises.stat(temporary)).size;
        const want = (await fs.promises.stat(src)).size;
        if (!size || size !== want) throw new Error('The copy came out a different size from the original.');
        await fs.promises.rename(temporary, dst);
        state.copied++;
        try { state.bytes += (await fs.promises.stat(dst)).size; } catch (_) {}
        known.set(r.id, { on: true, at: Date.now() });
      } catch (e) {
        try { await fs.promises.rm(temporary, { force: true }); } catch (_) {}
        state.failed++; state.lastError = e.message;
        // The drive going away mid-sweep looks like a run of failures; stop
        // rather than fail every remaining item one by one.
        probe.at = 0;
        if (!await available()) break;
      }
      // Yield now and then so a big first sweep does not stall the server.
      if (++i % 25 === 0) await new Promise((res) => setImmediate(res));
    }
  } finally {
    state.running = false;
    if (started) { state.finishedAt = Date.now(); state.lastSweepAt = state.finishedAt; probe.at = 0; }
    scheduleNudge();
  }
  if (state.copied || state.failed) log(`sweep (${reason}): ${state.copied} copied, ${state.failed} failed${state.lastError ? ' — ' + state.lastError : ''}`);
  return { ok: true, copied: state.copied, failed: state.failed, bytes: state.bytes };
}

// Check just the new files shortly after capture. The regular full sweep
// still repairs older missing copies and catches up after an offline drive.
function scheduleNudge() {
  if (nudgeTimer || state.running || (!pendingImportSweep && !arrivals.size)) return;
  nudgeTimer = setTimeout(() => {
    nudgeTimer = null;
    if (state.running) return; // the running sweep schedules these files afterward
    const ids = pendingImportSweep ? null : new Set(arrivals);
    const reason = pendingImportSweep ? 'imported items' : 'new items';
    pendingImportSweep = false;
    arrivals.clear();
    return sweep({ reason, ids }).catch(error => log('could not check new files:', error.message));
  }, NUDGE_DELAY_MS);
  nudgeTimer.unref?.();
}

function nudge(record) {
  if (!cfg.CLOUD_ROOT) return;
  if (record) arrivals.add(record.id);
  else pendingImportSweep = true;
  scheduleNudge();
}

function init() {
  if (!cfg.CLOUD_ROOT) { log('no cloud folder set — nothing to mirror to'); return; }
  // A minute after start, once the drive has had its chance to mount.
  const t = setTimeout(() => { sweep({ reason: 'startup' }); }, 60 * 1000);
  if (t.unref) t.unref();
  periodic = setInterval(() => { sweep({ reason: 'scheduled' }); }, SWEEP_EVERY_MS);
  if (periodic.unref) periodic.unref();
}

module.exports = { init, status, sweep, nudge, onCloud, available, cloudPathFor, cloudPathsFor, pathsFor, existingCloudPathFor, localPathFor, statusBusy:()=>state.running };

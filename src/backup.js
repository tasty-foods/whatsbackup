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
const { PART } = require('./cloud-io');

const PROBE_TTL_MS = 30 * 1000;       // how often to re-check that the drive is there
// A "yes, it is on the cloud" is trusted until the next full sweep has looked
// again; a "no" only briefly, so a copy that has just arrived is seen soon.
const POSITIVE_TTL_MS = 35 * 60 * 1000;
const NEGATIVE_TTL_MS = 120 * 1000;
const STATUS_LANES = 8;               // records checked at once by a status read
const NUDGE_DELAY_MS = 20 * 1000;     // captures come in bursts; one sweep after the burst
const SWEEP_EVERY_MS = 30 * 60 * 1000;

const state = {
  running: false,
  startedAt: null, finishedAt: null,
  done: 0, total: 0,
  copied: 0, failed: 0, bytes: 0,
  lastError: null,
  lastSweepAt: null,
};
let probe = { at: 0, available: false };
const known = new Map();              // id -> { on: boolean, at: ms, file, size } - file and size of a verified copy
let coverage, statusRun;
function remember(id, answer) {
  // A sweep can change coverage even when the Library itself did not change.
  coverage = null;
  if (answer) known.set(id, answer);
  else known.delete(id);
}
function expiresAt(hit) {
  if (!hit || (hit.on && hit.at < reconnectedAt)) return 0;
  return hit.at + (hit.on ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS);
}
let reconnectedAt = 0;                // when the drive last came back; "yes" answers from before are checked again
let nudgeTimer = null;
let periodic = null;
const arrivals = new Set();
const shortHere = new Map();          // id -> told: cut short on this PC while the cloud copy is whole
let partsChecked = false;             // abandoned part files are looked for once per start
let pendingImportSweep = false;

const log = (...a) => console.log('[backup]', ...a);

// Where a record's copy should live on the cloud. Computed from CLOUD_ROOT,
// not from VIDEO_DIR, because VIDEO_DIR is rebound to a local folder when the
// drive is away at startup and would then point at the wrong place.
function cloudPathFor(rec) {
  if (!cfg.CLOUD_ROOT || rec.source === 'pcloud') return null;
  const held = require('./cloud-catalog').pathFor(rec);
  return path.join(cfg.CLOUD_ROOT, held || require('./storage-layout').cloudRelative(rec, cfg.CLOUD_LAYOUT || 'flat'));
}

function cloudPathsFor(rec) {
  if (!cfg.CLOUD_ROOT || rec.source === 'pcloud') return [];
  const layout = require('./storage-layout');
  const held = require('./cloud-catalog').pathFor(rec);
  const legacy = cfg.CLOUD_LAYOUT === 'source-date' ? ['source-date', 'flat'] : ['flat', 'source-date'];
  return [...new Set([held, ...legacy.map(name => layout.cloudRelative(rec, name))].filter(Boolean).map(rel => path.join(cfg.CLOUD_ROOT, rel)))];
}

function newCloudRelative(rec) {
  const layout = cfg.CLOUD_LAYOUT || 'flat';
  const evidence = layout === 'content' ? require('./cloud-catalog').evidence(rec) : undefined;
  return require('./storage-layout').cloudRelative(rec, layout, evidence);
}

// Whether any item counts this cloud file as its own.
function hasOwner(relative) {
  if (require('./cloud-catalog').shared(relative, '')) return true;
  const all = store.everyRecord ? store.everyRecord() : store.listRecords({});
  return all.some(r => typeof r.cloudFile === 'string' && !path.relative(path.resolve('/', r.cloudFile), path.resolve('/', relative)));
}

// A content title may coincide with someone else's file. Exclusively create
// the copy, or adopt a previous interrupted copy only if every byte matches.
async function copyContent(rec, source) {
  const catalog = require('./cloud-catalog');
  const relative = newCloudRelative(rec), destination = path.join(cfg.CLOUD_ROOT, relative);
  const { copyNew, prepareParent } = require('./cloud-io');
  await prepareParent(cfg.CLOUD_ROOT, destination);
  const before = await fs.promises.stat(source);
  if (!before.isFile() || !before.size) throw Error('The original is empty or unavailable.');
  const result = await copyNew(source, destination, () => hasOwner(relative));
  if (result === 'taken') throw Error('Another file already uses this cloud name. Both originals were kept.');
  const after = await fs.promises.stat(source), copied = await fs.promises.stat(destination);
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || copied.size !== before.size) throw Error('The source changed during copying. Both files were kept.');
  catalog.remember([rec.id], relative, result === 'copied');
  if (relative !== newCloudRelative(rec)) labelReady(rec.id);
  return { file: destination, size: copied.size };
}

// A saved description arrived after an automatically named copy. Work only
// on that item. Both halves of the rename survive drive loss or a restart.
async function refineContent(rec) {
  const catalog = require('./cloud-catalog'), { prepareParent, inside, hashFile, copyNew } = require('./cloud-io');
  let row = catalog.row(rec.id);
  if (!row?.automatic) return;
  const root = await fs.promises.realpath(cfg.CLOUD_ROOT), dirty = row.dirty;
  let checkedPrevious;
  async function original(relative) {
    const file = path.join(cfg.CLOUD_ROOT, relative);
    if (!(await fs.promises.lstat(file)).isFile() || !inside(root, await fs.promises.realpath(file))) {
      throw Error('The cloud copy is no longer in the selected folder.');
    }
    return file;
  }
  if (!row.previous_path) {
    const next = row.next_path || newCloudRelative(rec);
    if (!path.relative(next,row.relative_path) || catalog.shared(row.relative_path, rec.id) || catalog.shared(next, rec.id)) {
      catalog.finish(rec.id, dirty); return;
    }
    const src = await original(row.relative_path), dst = path.join(cfg.CLOUD_ROOT, next);
    await prepareParent(cfg.CLOUD_ROOT,dst);
    const digest = row.digest || await hashFile(src);
    if (!row.next_path) catalog.stage(rec.id,next,digest);
    const times = await fs.promises.stat(src);
    if (await copyNew(src, dst, () => hasOwner(next)) === 'copied') {
      catalog.own(rec.id);
      await fs.promises.utimes(dst,times.atime,times.mtime);
    } else if (!row.next_owned) {
      catalog.finish(rec.id,dirty);
      throw Error('Another file already uses the proposed name. Both files were kept.');
    }
    if (await hashFile(await original(next)) !== digest || await hashFile(src) !== digest) {
      throw Error('The cloud copy changed while being named. Both files were kept.');
    }
    checkedPrevious = src;
    catalog.commit(rec.id);
    row = catalog.row(rec.id);
  }
  let previous;
  try { previous = checkedPrevious || await original(row.previous_path); }
  catch (error) { if (!notThere(error)) throw error; }
  if (previous) {
    const current = path.join(cfg.CLOUD_ROOT,row.relative_path);
    if (!path.relative(await fs.promises.realpath(previous),await fs.promises.realpath(current))) {
      catalog.finish(rec.id,dirty); return;
    }
    if (catalog.shared(row.previous_path,rec.id) || (!checkedPrevious && (await hashFile(await original(row.relative_path)) !== row.digest || await hashFile(previous) !== row.digest))) {
      throw Error('A cloud copy changed. Both files were kept.');
    }
    await fs.promises.unlink(previous);
  }
  const newerName = !!path.relative(newCloudRelative(rec),row.relative_path);
  catalog.finish(rec.id, dirty);
  if (newerName) labelReady(rec.id);
  remember(rec.id, null);
}
function localPathsFor(rec) {
  const local = rec.kind === 'video' ? [cfg.LOCAL_VIDEO_DIR, cfg.VIDEO_DIR] : ['image','sticker'].includes(rec.kind) ? [cfg.IMAGES_DIR] : [cfg.FILES_DIR];
  return local.filter(Boolean).map(dir => path.join(dir, rec.filename));
}
const pathsFor = (rec) => [...new Set([...localPathsFor(rec), ...cloudPathsFor(rec)])];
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
  if (ok && !probe.available) reconnectedAt = Date.now();
  probe = { at: Date.now(), available: ok };
  return ok;
}

// The size a cloud copy must match is the file we would copy from. The
// record's size is what the message said on arrival; a re-download can
// change the bytes, and then a perfect copy would be called missing for ever.
async function expectedSize(rec, cloud) {
  const there = new Set(cloud.map(p => path.resolve(p).toLowerCase()));
  for (const p of localPathsFor(rec)) {
    if (there.has(path.resolve(p).toLowerCase())) continue;
    try { const st = await fs.promises.stat(p); if (st.isFile()) return st.size; } catch (_) {}
  }
  return rec.size || 0;
}

const notThere = (e) => !!e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');

// `fresh` asks the folder again whatever is remembered (a sweep does that).
// A drive that answers with errors, or has gone away, is no answer: the last
// one stands rather than every file turning into "only on this PC".
async function onCloud(rec, { fresh = false } = {}) {
  const hit = known.get(rec.id);
  if (hit && !fresh) {
    if (Date.now() < expiresAt(hit)) return hit.on;
    // A copy verified before is looked at once more: same size, still there.
    if (hit.on && hit.file && hit.size) {
      try {
        const st = await fs.promises.stat(hit.file);
        if (st.isFile() && st.size === hit.size) { remember(rec.id, { ...hit, at: Date.now() }); return true; }
      } catch (e) { if (!notThere(e)) return hit.on; }
    }
  }
  let on = false, file = null, size = 0, tried = 0, unsure = 0, want = null;
  const cloud = cloudPathsFor(rec);
  for (const p of cloud) {
    tried++;
    let st;
    try { st = await fs.promises.stat(p); } catch (e) { if (!notThere(e)) unsure++; continue; }
    if (want === null) want = await expectedSize(rec, cloud);
    // The file here lost its end after it was copied: the cloud copy is the one
    // that is still as it was saved, and it is not replaced by less.
    const short = st.size === rec.size && want < rec.size;
    if (st.isFile() && st.size > 0 && (!want || short || st.size === want)) {
      if (!short) shortHere.delete(rec.id); else if (!shortHere.has(rec.id)) shortHere.set(rec.id, false);
      on = true; file = p; size = st.size; break;
    }
  }
  if (!on && tried && unsure === tried) return hit ? hit.on : false;
  if (!on && hit && hit.on) {
    probe.at = 0;
    if (!await available()) return true;            // the drive went away, the copy did not
  }
  remember(rec.id, { on, at: Date.now(), file, size });
  return on;
}

// The walk below stats files for every record whose answer has expired, so
// two callers asking at once (the dashboard's poll and an open Settings pane)
// share one walk instead of doing it twice over.
function status({ ids = true } = {}) {
  statusRun ||= readStatus().finally(() => { statusRun = null; });
  return ids ? statusRun : statusRun.then(result => ({ ...result, onlyHereIds: undefined }));
}

// The badge refreshes regularly, including when no files changed. Keep only
// the totals and missing IDs until the first underlying answer expires.
// Drive checks and live sweep progress are independent of those totals.
function snapshot(totals) {
  const byKind = {};
  for (const k of Object.keys(totals.byKind)) byKind[k] = { ...totals.byKind[k] };
  return { ...totals, byKind, onlyHereIds: totals.onlyHereIds.slice(), sweep: { ...state } };
}

async function readStatus() {
  const configured = !!cfg.CLOUD_ROOT;
  const avail = await available();
  const revision = () => store.stableCatalogRevision ? store.stableCatalogRevision() : store.catalogRevision?.();
  const token = revision(), now = Date.now();
  if (coverage && coverage.token === token && coverage.totals.available === avail &&
      coverage.totals.root === (cfg.CLOUD_ROOT || null) && coverage.connection === reconnectedAt &&
      now < coverage.expires) return snapshot(coverage.totals);
  const hidden = store.hiddenIds();
  const recs = store.listRecords({}).filter((r) => !hidden.has(r.id) && !r.sample && r.source !== 'pcloud');
  // A few records at a time rather than one after another: each answer may
  // wait on the cloud drive.
  if (configured && avail) {
    let next = 0;
    const lane = async () => {
      while (next < recs.length) {
        const rec = recs[next++];
        if (now >= expiresAt(known.get(rec.id))) await onCloud(rec);
      }
    };
    await Promise.all(Array.from({ length: Math.min(STATUS_LANES, recs.length) }, lane));
  }
  const byKind = {};
  const onlyHere = [];
  let on = 0, unknown = 0, expires = Infinity;
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    const k = r.kind === 'sticker' ? 'image' : (r.kind === 'image' || r.kind === 'video') ? r.kind : 'file';
    byKind[k] = byKind[k] || { total: 0, onCloud: 0 };
    byKind[k].total++;
    // With no drive configured nothing is on the cloud and that is the answer;
    // with one configured but away, the last known answers stand — however
    // old. Asking a drive that is not there answered "no" for every file, so
    // two minutes after it dropped off the whole library read as not backed
    // up, and stayed so for a while after it came back. A record never
    // checked while the drive was there (after a restart, say) is "not
    // checked yet", not "only on this PC".
    const hit = configured && known.get(r.id);
    if (avail) expires = Math.min(expires, expiresAt(hit));
    if (configured && !avail && !hit) { unknown++; byKind[k].unknown = (byKind[k].unknown || 0) + 1; continue; }
    if (hit && hit.on) { on++; byKind[k].onCloud++; } else onlyHere.push(r.id);
  }
  const totals = {
    configured, available: avail, root: cfg.CLOUD_ROOT || null,
    total: recs.length, onCloud: on, onlyHere: recs.length - on - unknown, unknown,
    byKind, onlyHereIds: onlyHere,
  };
  if (token != null && token === revision() && expires > Date.now()) {
    coverage = { totals, token, expires, connection: reconnectedAt };
  }
  return snapshot(totals);
}

// Part files whose item was renamed before its copy could be tried again. Only
// in the folders this archive's copies are in, and only under names it makes.
async function clearAbandonedParts(recs) {
  partsChecked = true;
  const folders = new Set(recs.map(r => known.get(r.id)?.file).filter(Boolean).map(file => path.dirname(file)));
  const removed = await require('./cloud-io').removeAbandonedParts(folders, name => / - [0-9a-f]{16}(?:\.|$)/.test(name) || !!store.hasFilename?.(name), Date.now());
  if (removed) log(`${removed} unfinished cop${removed === 1 ? 'y' : 'ies'} from an earlier run removed`);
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
    // Every record is asked again as it is visited (not wiped up front: a
    // sweep cut short by the drive leaving would leave the rest unknown).
    state.startedAt = Date.now(); state.finishedAt = null;
    state.copied = 0; state.failed = 0; state.bytes = 0; state.lastError = null;
    const hidden = store.hiddenIds();
    const recs = (ids ? [...ids].map(id => store.get(id)) : store.listRecords({})).filter(r => r && !r.sample && !hidden.has(r.id) && !store.isImportHeld?.(r) && r.source !== 'pcloud');
    state.done = 0; state.total = recs.length;
    let i = 0;
    const pending = cfg.CLOUD_LAYOUT === 'content' ? require('./cloud-catalog').pending() : null;
    // Clean up can set an item aside, or delete it, while this pass is under way.
    const gone = (r) => r.purged || (store.isHidden ? store.isHidden(r.id) : store.hiddenIds().has(r.id));
    for (const r of recs) {
      state.done++;
      if (gone(r)) continue;
      if (pending?.has(r.id)) {
        try { await refineContent(r); }
        catch (error) {
          if (gone(r)) continue;
          state.failed++; state.lastError = error.message;
          probe.at = 0; if (!await available()) break;
          continue;
        }
      }
      if (await onCloud(r, { fresh: true })) {
        if (shortHere.get(r.id) === false) {
          shortHere.set(r.id, true);
          state.failed++; state.lastError = 'A file on this PC is incomplete. Its whole copy in the cloud folder was kept.';
          log('incomplete on this PC, whole in the cloud folder:', r.filename);
        }
        continue;
      }
      // A matching pCloud original is already outside our managed output.
      // Never manage that original as an app-owned copy.
      if (r.alsoFrom?.pcloud) continue;
      const src = await localPathFor(r);
      if (!src || cloudPathsFor(r).some(file => path.relative(file, src) === '')) {
        // The file may be missing only because the drive just went away.
        if (gone(r)) continue;
        probe.at = 0;
        if (!await available()) break;
        state.failed++; state.lastError = 'An original file is missing. Check your media folder.';
        continue;
      }
      let temporary = null;
      try {
        if (cfg.CLOUD_LAYOUT === 'content') {
          const result = await copyContent(r, src);
          state.copied++; state.bytes += result.size;
          remember(r.id, { on: true, at: Date.now(), ...result });
          continue;
        }
        const dst = path.join(cfg.CLOUD_ROOT, newCloudRelative(r));
        temporary = dst + PART;
        if (path.resolve(src) === path.resolve(dst)) throw new Error('The cloud file is incomplete and no separate local copy is available.');
        await fs.promises.mkdir(path.dirname(dst), { recursive: true });
        await fs.promises.copyFile(src, temporary);
        const size = (await fs.promises.stat(temporary)).size;
        const want = (await fs.promises.stat(src)).size;
        if (!size || size !== want) throw new Error('The copy came out a different size from the original.');
        await fs.promises.rename(temporary, dst);
        state.copied++;
        try { state.bytes += (await fs.promises.stat(dst)).size; } catch (_) {}
        remember(r.id, { on: true, at: Date.now(), file: dst, size: want });
      } catch (e) {
        try { if (temporary) await fs.promises.rm(temporary, { force: true }); } catch (_) {}
        if (gone(r)) continue;
        state.failed++; state.lastError = e.message;
        // The drive going away mid-sweep looks like a run of failures; stop
        // rather than fail every remaining item one by one.
        probe.at = 0;
        if (!await available()) break;
      }
      // Yield now and then so a big first sweep does not stall the server.
      if (++i % 25 === 0) await new Promise((res) => setImmediate(res));
    }
    if (!ids && !partsChecked && state.done === recs.length) await clearAbandonedParts(recs);
  } finally {
    state.running = false;
    if (typeof process !== 'undefined' && process.parentPort) {
      const {report} = require('./desktop-events');
      if (!started || state.failed) report('issueCopy');
      if (started && state.copied) report('copied', state.copied);
    }
    if (started && state.copied && typeof process !== 'undefined' && process.parentPort) require('./find/activity').record('copies', state.copied);
    if (started) { state.finishedAt = Date.now(); state.lastSweepAt = state.finishedAt; probe.at = 0; }
    scheduleNudge();
  }
  if (state.copied || state.failed) log(`sweep (${reason}): ${state.copied} copied, ${state.failed} failed${state.lastError ? ' — ' + state.lastError : ''}`);
  return { ok: true, copied: state.copied, failed: state.failed, bytes: state.bytes };
}

// Check just the new files shortly after capture. The regular full sweep
// still repairs older missing copies and catches up after an offline drive.
function scheduleNudge() {
  if (nudgeTimer || state.running || cfg.CLOUD_ORGANIZING || (!pendingImportSweep && !arrivals.size)) return;
  nudgeTimer = setTimeout(() => {
    nudgeTimer = null;
    if (state.running || cfg.CLOUD_ORGANIZING) return; // the running operation schedules these files afterward
    // An import that did not say what it saved: only the records never
    // checked are looked at, not the whole library again.
    const ids = new Set(arrivals);
    if (pendingImportSweep) for (const r of store.listRecords({})) if (!known.has(r.id)) ids.add(r.id);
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

function labelReady(id) {
  if (!cfg.CLOUD_ROOT || cfg.CLOUD_LAYOUT !== 'content') return;
  const rec = store.get(id);
  if (rec && !rec.sample && rec.source !== 'pcloud' && require('./cloud-catalog').mark(rec)) nudge(rec);
}

function init() {
  if (!cfg.CLOUD_ROOT) { log('no cloud folder set — nothing to mirror to'); return; }
  // A minute after start, once the drive has had its chance to mount.
  const t = setTimeout(() => { sweep({ reason: 'startup' }); }, 60 * 1000);
  if (t.unref) t.unref();
  periodic = setInterval(() => { sweep({ reason: 'scheduled' }); }, SWEEP_EVERY_MS);
  if (periodic.unref) periodic.unref();
}

// How a sweep is getting on, without walking the library.
const progress = () => ({ running: state.running, done: state.done, total: state.total, startedAt: state.startedAt,
  finishedAt: state.finishedAt, copied: state.copied, failed: state.failed, bytes: state.bytes, lastError: state.lastError });

module.exports = { init, status, progress, sweep, nudge, labelReady, onCloud, available, cloudPathFor, cloudPathsFor, pathsFor, existingCloudPathFor, localPathFor, resumeArrivals:scheduleNudge, statusBusy:()=>state.running };

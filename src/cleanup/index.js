'use strict';
const thread = require('node:worker_threads');

// Full-file hashing has its own bounded workers. Large videos never turn a
// cleanup scan into CPU work on the capture engine's event loop.
if (!thread.isMainThread && thread.workerData?.cleanupHashWorker) {
  const fs = require('node:fs'), crypto = require('node:crypto');
  let active;
  thread.parentPort.on('message', async job => {
    if (job.cancel) { if (active?.id === job.id) active.stream.destroy(new Error('Scan stopped.')); return; }
    const stream = fs.createReadStream(job.file, { highWaterMark: 256 * 1024 });
    active = { id: job.id, stream };
    const hash = crypto.createHash('sha256'); let bytes = 0, announced = 0;
    try {
      for await (const chunk of stream) {
        hash.update(chunk); bytes += chunk.length;
        if (bytes - announced >= 4 * 1024 * 1024) { thread.parentPort.postMessage({ id: job.id, bytes: bytes - announced }); announced = bytes; }
      }
      thread.parentPort.postMessage({ id: job.id, bytes: bytes - announced, hash: hash.digest('hex') });
    } catch (error) { thread.parentPort.postMessage({ id: job.id, error: error.message }); }
    finally { active = null; }
  });
} else {
const fs = require('node:fs'), fsp = fs.promises, path = require('node:path'), crypto = require('node:crypto');
const cfg = require('../config'), paths = require('../paths'), store = require('../store'), ai = require('../ai/store');
const { labelReader, breather } = require('../content/label-data');
const QUARANTINE_DIR = path.join(paths.APP_HOME, 'quarantine');
const MANIFEST = path.join(QUARANTINE_DIR, 'manifest.ndjson');
const HASH_CACHE = path.join(cfg.DATA_DIR || paths.DATA_DIR, 'cleanup-hashes.json');
const TINY_BYTES = 8 * 1024, BURST_WINDOW_MS = 10 * 60 * 1000;
const SCAN_AGAIN_MS = 6 * 3600 * 1000;   // files changed outside the app are noticed at the first arrival after this
const canonical = value => process.platform === 'win32' ? value.toLowerCase() : value;
const signature = stat => `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
const area = rec => rec.kind === 'video' ? 'videos' : ['image', 'sticker'].includes(rec.kind) ? 'images' : 'files';
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9À-ɏ ]+/g, ' ').replace(/\s+/g, ' ').trim();
let mutationBusy = false, scanController = null, scannedGroups = [], hashSequence = 0, cacheLoaded = false;
const hashes = new Map();
let scan = { running: false, phase: 'idle', processed: 0, total: 0, bytesRead: 0, cached: 0, failed: 0, missing: 0, sharedRecords: 0, cancelled: false, groups: [], issues: [] };

// Scans are hours apart: a reading thread without work is ended, not kept.
const LANE_IDLE_MS = 60000;
function hashLane() {
  const queue = []; let worker = null, active = null, idle = null;
  function rest() { const old = worker; worker = null; old?.terminate().catch(() => {}); }
  function finish(error, hash) {
    if (!active) return;
    const job = active; active = null; clearTimeout(job.timeout); job.signal?.removeEventListener('abort', job.abort);
    if (error) job.reject(error); else job.resolve(hash);
    worker?.unref();
    if (worker && !queue.length) { idle = setTimeout(rest, LANE_IDLE_MS); idle.unref?.(); }
    next();
  }
  function touch() {
    clearTimeout(active?.timeout);
    if (active) active.timeout = setTimeout(() => { const old = worker; worker = null; old?.terminate(); finish(new Error('A file stopped responding. Make it available offline and retry.')); }, 60000);
  }
  function next() {
    if (active || !queue.length) return;
    clearTimeout(idle);
    active = queue.shift();
    if (active.signal?.aborted) { finish(new Error('Scan stopped.')); return; }
    if (!worker) {
      worker = new thread.Worker(__filename, { workerData: { cleanupHashWorker: true } });
      const created = worker;
      worker.on('message', message => {
        if (worker !== created || !active || message.id !== active.id) return;
        if (message.bytes) active.progress?.(message.bytes);
        touch();
        if (message.error) finish(new Error(message.error)); else if (message.hash) finish(null, message.hash);
      });
      worker.on('error', error => { if (worker === created) { worker = null; finish(error); } });
      worker.on('exit', () => { if (worker === created) { worker = null; finish(new Error('The duplicate file reader stopped. Retry the scan.')); } });
    }
    worker.ref(); touch();
    active.abort = () => worker?.postMessage({ cancel: true, id: active?.id });
    active.signal?.addEventListener('abort', active.abort, { once: true });
    worker.postMessage({ file: active.file, id: active.id });
  }
  return (file, signal, progress) => new Promise((resolve, reject) => { queue.push({ file, signal, progress, resolve, reject, id: ++hashSequence }); next(); });
}
const lanes = [hashLane(), hashLane()]; let laneIndex = 0;

async function loadHashes() {
  if (cacheLoaded) return; cacheLoaded = true;
  try { for (const [file, value] of Object.entries(JSON.parse(await fsp.readFile(HASH_CACHE, 'utf8')))) if (value && /^[a-f0-9]{64}$/.test(value.hash)) hashes.set(file, value); } catch (_) {}
}
async function saveHashes() {
  try { await fsp.mkdir(path.dirname(HASH_CACHE), { recursive: true }); const temp = HASH_CACHE + '.tmp'; await fsp.writeFile(temp, JSON.stringify(Object.fromEntries(hashes))); await fsp.rename(temp, HASH_CACHE); } catch (_) {}
}
// Two writes can share a size and timestamp. Only a scan or a repeat
// check within the same review may reuse a previous reading.
async function hashAt(entry, { signal, allowCache = false, progress } = {}) {
  signal?.throwIfAborted(); await loadHashes();
  const before = await fsp.stat(entry.file), key = canonical(entry.file), sig = signature(before), hit = hashes.get(key);
  if (allowCache && hit?.sig === sig) { if (scan.running) scan.cached++; return hit.hash; }
  const hash = await lanes[laneIndex++ % lanes.length](entry.file, signal, progress);
  const after = await fsp.stat(entry.file);
  if (signature(after) !== sig) throw new Error('File changed during reading. Retry the scan.');
  hashes.set(key, { sig, hash }); return hash;
}
const storageFolders = () => [path.join(paths.APP_HOME, 'media'), cfg.IMAGES_DIR, cfg.VIDEO_DIR, cfg.LOCAL_VIDEO_DIR, cfg.FILES_DIR, cfg.CLOUD_ROOT].filter(Boolean);
async function roots() {
  return (await Promise.all(storageFolders().map(value => fsp.realpath(value).catch(() => null)))).filter(Boolean);
}
function inside(root, file) { const relative = path.relative(canonical(root), canonical(file)); return !!relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative); }
async function filePaths(rec, allowed, strict = false, staged = false) {
  if (!rec.filename || path.basename(rec.filename) !== rec.filename) return [];
  if (strict && /[\\/:\0]|[. ]$/.test(rec.filename)) throw Error('Invalid archive filename.');
  const backup = require('../backup');
  let candidates;
  if (staged) {
    // These files have never entered backup. A matching cloud filename
    // could belong to another file, even when its contents happen to match.
    if (!['image','document'].includes(rec.kind)) return [];
    const dir = rec.kind === 'image' ? cfg.IMAGES_DIR : cfg.FILES_DIR;
    candidates = [path.join(dir, rec.filename)];
    allowed = [await fsp.realpath(dir)];
  } else if (strict && rec.source === 'pcloud' && rec.kind === 'video') {
    // The video playback folder may point at the source drive.
    candidates = [path.join(cfg.LOCAL_VIDEO_DIR, rec.filename)];
  } else if (backup.pathsFor) candidates = await backup.pathsFor(rec);
  else {
    const directories = area(rec) === 'videos' ? [cfg.LOCAL_VIDEO_DIR, cfg.VIDEO_DIR] : area(rec) === 'images' ? [cfg.IMAGES_DIR] : [cfg.FILES_DIR];
    candidates = [...directories.filter(Boolean).map(dir => path.join(dir, rec.filename)), backup.cloudPathFor?.(rec)].filter(Boolean);
  }
  allowed ||= await roots();
  const seen = new Set(), result = [];
  for (const candidate of candidates) {
    try {
      const stat = await fsp.stat(candidate);
      const file = await fsp.realpath(candidate), key = canonical(file);
      if (strict && (!stat.isFile() || stat.nlink !== 1 || path.relative(candidate, file) || !allowed.some(root => inside(root, file)))) {
        throw Error('The file is shared or redirected.');
      }
      if (!stat.isFile() || !allowed.some(root => inside(root, file)) || seen.has(key)) continue;
      seen.add(key); result.push({ file, stat });
    } catch (error) { if (strict && !['ENOENT','ENOTDIR'].includes(error.code)) throw error; }
  }
  return result;
}
function visible() { const hidden = store.hiddenIds(); return store.listRecords({}).filter(rec => !hidden.has(rec.id) && !rec.sample); }
// How many listed files each id has: one saved twice under two names has two.
let listedTimes = null, listedAt;
function timesListed() {
  const revision = store.catalogRevision?.();
  if (listedTimes && revision && listedAt === revision) return listedTimes;
  listedTimes = new Map(); listedAt = revision;
  for (const rec of visible()) listedTimes.set(rec.id, (listedTimes.get(rec.id) || 0) + 1);
  return listedTimes;
}
function item(rec, keep, extra = {}) {
  return { id: rec.id, ts: rec.ts, kind: rec.kind, chat: rec.chat || '', source: rec.source || 'whatsapp', serve: rec.serve, filename: rec.filename, originalFilename: rec.originalFilename || rec.docName, bytes: rec.size || 0,
    keep: keep ? { id: keep.id, serve: keep.serve, filename: keep.filename } : null, ...extra };
}
function publicGroups(groups) {
  if (!groups.length) return [];
  const active = timesListed();
  return groups.map(group => {
    const units = group.units.filter(unit => unit.records.some(rec => active.has(rec.id)));
    if (units.length < 2) return null;
    const keeper = units.find(unit => unit.records.length > 1) || units[0];
    const keep = keeper.records.find(rec => active.has(rec.id));
    // The same file in another chat or from another source belongs to that
    // conversation too: it is offered apart, never as a plain duplicate.
    const home = rec => (rec.source || 'whatsapp') + '\0' + (rec.chat || '');
    const removable = units.filter(unit => unit !== keeper && unit.records.length === 1 && active.get(unit.records[0].id) === 1).map(unit => item(unit.records[0], keep, { bytes: unit.size, duplicateHash: group.hash, exact: true, ...(home(unit.records[0]) !== home(keep) ? { elsewhere: true } : {}) }));
    return removable.length ? { hash: group.hash, keeper: item(keep), items: removable, copies: units.length, count: removable.length, bytes: removable.reduce((sum, rec) => sum + rec.bytes, 0) } : null;
  }).filter(Boolean);
}
function exactStatus() { return { ...scan, groups: publicGroups(scannedGroups), issues: scan.issues.slice(-25) }; }
let lastRevision, scanNonce, autoTimer, lastCloud;
let review, reviewing = false;
// Run the same non-destructive review as Clean up, after a quiet interval.
// A background pass never moves originals or sends files for analysis.
async function reviewAfterImport(revision, labels) {
  reviewing = true;
  try {
    const count = await suggest({ countImportsOnly: true });
    if (revision === store.catalogRevision() && labels === ai.revision?.() && !mutationBusy && !scan.running) {
      review = { revision, labels, count };
    }
  } catch (_) {
    // A closed database or changing archive can be checked again next tick.
  } finally { reviewing = false; }
}
function scanExact({ force = false, automatic = false } = {}) {
  if (scan.running) return { ok: true, alreadyRunning: true };
  if (mutationBusy) return { ok: false, error: 'Wait for the current cleanup action to finish.' };
  let records = visible();
  lastRevision = store.catalogRevision?.();
  lastCloud = cfg.CLOUD_AVAILABLE;
  scanNonce = crypto.randomUUID();
  scannedGroups = []; scanController = new AbortController(); const signal = scanController.signal;
  scan = { running: true, phase: 'locating', processed: 0, total: records.length, records: records.length, bytesRead: 0, cached: 0, failed: 0, missing: 0, sharedRecords: 0, cancelled: false, startedAt: Date.now(), groups: [], issues: [] };
  // Most files in a large archive have a unique size. Avoid looking them up
  // on a mounted cloud drive for every arrival. An explicit full scan checks
  // actual sizes even when the index is stale or incomplete.
  if (automatic && records.every(rec => Number.isSafeInteger(rec.size) && rec.size >= 0)) {
    const sizes = new Map();
    for (const rec of records) sizes.set(rec.size, (sizes.get(rec.size) || 0) + 1);
    records = records.filter(rec => rec.size && sizes.get(rec.size) > 1);
    scan.total = records.length;
  }
  (async () => {
    try {
      scan.cloudOffline = !!cfg.CLOUD_ROOT && !await cloudReachable();
      const units = [], pathOwners = new Map(), allowed = await roots();
      // Resolve roots once, then keep at most four metadata requests in
      // flight. Consume the results in input order for stable keeper choices.
      for (let start = 0; start < records.length; start += 4) {
        signal.throwIfAborted();
        const batch = records.slice(start, start + 4);
        const located = await Promise.all(batch.map(record => filePaths(record, allowed)));
        for (const [index, record] of batch.entries()) {
          const files = located[index]; scan.processed++;
          if (!files.length) { scan.missing++; continue; }
          const keys = files.flatMap(entry => [canonical(entry.file), ...(entry.stat.nlink > 1 && entry.stat.ino ? [`inode:${entry.stat.dev}:${entry.stat.ino}`] : [])]);
          const owners = [...new Set(keys.map(key => pathOwners.get(key)).filter(Boolean))];
          let unit = owners[0];
          if (!unit) { unit = { records: [], files: [], size: files[0].stat.size, merged: false }; units.push(unit); }
          for (const other of owners.slice(1)) { if (other === unit) continue; unit.records.push(...other.records); unit.files.push(...other.files); other.merged = true; for (const [key, owner] of pathOwners) if (owner === other) pathOwners.set(key, unit); }
          unit.records.push(record);
          for (const entry of files) if (!unit.files.some(previous => canonical(previous.file) === canonical(entry.file))) unit.files.push(entry);
          for (const key of keys) pathOwners.set(key, unit);
        }
      }
      signal.throwIfAborted();
      const bySize = new Map();
      for (const unit of units.filter(value => !value.merged)) { scan.sharedRecords += Math.max(0, unit.records.length - 1); const list = bySize.get(unit.size) || []; list.push(unit); bySize.set(unit.size, list); }
      const candidates = [...bySize.values()].filter(list => list.length > 1).flat(), results = new Map();
      scan.phase = 'hashing'; scan.processed = 0; scan.total = candidates.length;
      let cursor = 0;
      await Promise.all((automatic ? [0] : [0, 1]).map(async () => {
        while (cursor < candidates.length) {
          signal.throwIfAborted(); const unit = candidates[cursor++];
          try {
            const hash = await hashAt(unit.files[0], { signal, allowCache: !force, progress: bytes => { scan.bytesRead += bytes; } });
            const bucket = results.get(hash) || []; bucket.push(unit); results.set(hash, bucket);
          } catch (error) { if (signal.aborted) throw error; scan.failed++; scan.issues.push({ name: unit.records[0].filename, error: error.message }); }
          scan.processed++;
        }
      }));
      signal.throwIfAborted();
      scannedGroups = [...results].filter(([, values]) => values.length > 1).map(([hash, values]) => ({ hash, units: values.sort((a, b) => (a.records[0].ts || 0) - (b.records[0].ts || 0)) }));
      scan.phase = 'complete'; await saveHashes();
    } catch (error) { scan.cancelled = signal.aborted; scan.phase = signal.aborted ? 'cancelled' : 'error'; if (!signal.aborted) { scan.failed++; scan.issues.push({ error: error.message }); } }
    finally { scan.running = false; scan.finishedAt = Date.now(); scanController = null; }
  })();
  return { ok: true, started: true };
}
function stopExact() {
  if (!scan.running) return { ok: true };
  lastRevision = store.catalogRevision?.();
  lastCloud = cfg.CLOUD_AVAILABLE;
  scanController?.abort();
  return { ok: true };
}

// A file whose size nothing else has cannot be a copy. When only such files
// came in since a complete scan, what it found still holds, and there is no
// reason to look every candidate up again on a cloud drive.
function nothingToCompare() {
  if (scan.phase !== 'complete' || scan.failed || scan.missing || scan.cloudOffline || lastCloud !== cfg.CLOUD_AVAILABLE || !(Date.now() - scan.startedAt < SCAN_AGAIN_MS)) return false;
  const since = store.addedSince?.(lastRevision);
  if (!since) return false;                // something was changed, set aside, restored or deleted
  const records = visible(), sizes = new Map();
  for (const rec of records) {
    if (!Number.isSafeInteger(rec.size) || rec.size < 0) return false;
    sizes.set(rec.size, (sizes.get(rec.size) || 0) + 1);
  }
  // A file saved under a name that is in a group took that file's place.
  const names = new Set(scannedGroups.flatMap(group => group.units.flatMap(unit => unit.records.map(rec => canonical(rec.filename)))));
  if (since.added.some(rec => !rec.sample && ((rec.size && sizes.get(rec.size) > 1) || names.has(canonical(rec.filename || ''))))) return false;
  scan.records = records.length;
  return true;
}

// A cancelled scan stays stopped until another library change, reconnect or
// explicit scan. Wait for a quiet interval after bursts of captures/imports.
function init({ delay = 25000, interval = 30000, busy = () => false } = {}) {
  if (autoTimer) return;
  let observed = store.catalogRevision();
  const tick = () => {
    try {
      const revision = store.catalogRevision();
      const changed = observed !== revision;
      observed = revision;
      if (!changed && !mutationBusy && !scan.running && !reviewing &&
          !cfg.CLOUD_ORGANIZING && !require('../backup').statusBusy?.() && !busy()) {
        if (lastRevision !== revision || lastCloud !== cfg.CLOUD_AVAILABLE) {
          if (nothingToCompare()) lastRevision = revision; else scanExact({ automatic: true });
        }
        if (!scan.running && scan.phase === 'complete') {
          const labels = ai.revision?.();
          if (review?.revision !== revision || review?.labels !== labels) reviewAfterImport(revision, labels);
        }
      }
    } catch (error) { console.warn('[cleanup] scan deferred:', error.message); }
    autoTimer = setTimeout(tick, interval);
    autoTimer.unref?.();
  };
  autoTimer = setTimeout(tick, delay);
  autoTimer.unref?.();
}
function shutdown() { clearTimeout(autoTimer); autoTimer = null; stopExact(); }

// A bulk confirmation must not turn the suggestions for similar photos into
// an instruction to remove them. Only independently stored exact matches in
// the same conversation can enter this plan. WhatsApp names are not unique.
function scope(rec) {
  if (!rec || rec.purged || rec.hidden || rec.sample || rec.localPreview || !rec.filename ||
      /[\\/:\0]|[. ]$/.test(rec.filename) || /^(sample_|keyphone-)/i.test(rec.id)) return null;
  const source = rec.source || 'whatsapp';
  let chat = rec.chat || '';
  if (source === 'whatsapp') {
    chat = rec.chatId || /^(?:true|false)_([^_]+@(?:c\.us|g\.us|lid))_/.exec(rec.id)?.[1] || rec.number;
    if (!chat || chat === 'unknown') return null;
  } else if (source === 'gmail') {
    if (!rec.gmailAccount || !rec.gmailMessageId) return null;
    chat = [rec.gmailAccount, rec.gmailMessageId];
  } else if (!['chatgpt', 'gemini', 'googlephotos', 'keyphone'].includes(source)) return null;
  return JSON.stringify([source, chat, rec.kind, rec.caption || '', rec.dir || '']);
}

function protectedRecords() {
  const ids = new Set(require('../library').read().favorites);
  const names = new Set();
  for (const row of ai.db().prepare("SELECT ref_id FROM ai_group_members WHERE source = 'user' UNION SELECT ref_id FROM finals_marks").iterate()) ids.add(row.ref_id);
  for (const row of require('../status/store').listQueue()) {
    if (row.record_id) ids.add(row.record_id);
    if (row.type !== 'text' && row.body) names.add(canonical(path.basename(row.body)));
  }
  return rec => rec.importKept === true || rec.importIds?.length > 0 || Object.keys(rec.alsoFrom || {}).length > 0 ||
    ids.has(rec.id) || names.has(canonical(rec.filename));
}

function copies(unit) {
  // Preserve the last copy on the PC as well as the last one in the cloud.
  return unit.files.reduce((mask, f) => mask | (cfg.CLOUD_ROOT && inside(cfg.CLOUD_ROOT, f.file) ? 2 : 1), 0);
}
function readyPlan() {
  const { running, phase, processed, total, finishedAt = 0, failed = 0, missing = 0 } = scan;
  const stale = lastRevision !== store.catalogRevision?.();
  const cloudOffline = !!cfg.CLOUD_ROOT && (cfg.CLOUD_AVAILABLE === false || !!scan.cloudOffline);
  const out = { running, phase, processed, total, finishedAt, failed, missing, stale, cloudOffline, busy: mutationBusy,
    count: 0, bytes: 0, token: null, groups: [], truncated: false, skipped: 0 };
  const pairs = new Map();
  if (running || mutationBusy || stale || cloudOffline || phase !== 'complete' || !scannedGroups.length) return { out, pairs };
  if (store.health?.().ok === false) throw Error('Archive index unavailable.');
  const times = timesListed(), protectedItem = protectedRecords(), digest = crypto.createHash('sha256').update(scanNonce);
  const describe = unit => {
    const rec = unit.records[0];
    return { id: rec.id, chat: rec.chat || '', source: rec.source || 'whatsapp', kind: rec.kind, ts: rec.ts, bytes: unit.size, filename: rec.filename };
  };
  for (const { hash, units } of scannedGroups) {
    const homes = new Map();
    const previous = pairs.size;
    for (const unit of units) {
      const rec = unit.records[0], key = scope(rec);
      if (!key || unit.records.length !== 1 || !unit.size || store.isHidden(rec.id) || store.get(rec.id) !== rec || times.get(rec.id) > 1 ||
          unit.files.some(f => f.stat.nlink !== 1 || f.stat.size !== unit.size)) continue;
      if (!homes.has(key)) homes.set(key, []);
      homes.get(key).push({ unit, mask: copies(unit), keep: protectedItem(rec) });
    }
    for (const [key, entries] of homes) {
      // Prefer curated and fully backed-up records. Otherwise keep the oldest.
      entries.sort((a, b) => b.keep - a.keep || b.mask - a.mask);
      const keepers = [];
      for (const entry of entries) {
        const keeper = keepers.find(k => (k.mask & entry.mask) === entry.mask);
        if (!keeper || entry.keep) { keepers.push(entry); continue; }
        const { unit } = entry, id = unit.records[0].id;
        pairs.set(id, { unit, keeper: keeper.unit, key, hash });
        digest.update(JSON.stringify([id, keeper.unit.records[0].id, key, hash, entry.mask, keeper.mask]));
        out.count++; out.bytes += unit.size;
        if (!keeper.preview && out.groups.length < 20) {
          keeper.preview = { keeper: describe(keeper.unit), items: [] };
          out.groups.push(keeper.preview);
        }
        if (keeper.preview && keeper.preview.items.length < 10) keeper.preview.items.push(describe(unit));
        else out.truncated = true;
      }
    }
    out.skipped += units.length - 1 - (pairs.size - previous);
  }
  if (out.count) out.token = digest.digest('hex');
  return { out, pairs };
}

function ready() {
  const result = readyPlan().out;
  result.importReview = review && review.revision === store.catalogRevision() ? review.count : 0;
  return result;
}
async function confirmReady(token) {
  const declined = error => ({ ok: false, moved: 0, skipped: 0, error });
  if (cfg.CLOUD_ORGANIZING || require('../backup').statusBusy?.()) return declined('Wait for the current cloud operation to finish.');
  const { out, pairs } = readyPlan();
  if (!token || token !== out.token) return declined('The duplicate list changed. Review the current list before confirming.');
  // Consume before the first await. Neither a retry nor a second window can
  // reuse an accepted plan. A failed item stays eligible for the next scan.
  scanNonce = crypto.randomUUID();
  const r = await quarantine([...pairs.keys()], 'Exact duplicates', pairs);
  if (r.moved !== pairs.size) lastRevision = null; // Reconsider skipped rows from fresh metadata.
  return { ok: r.ok, moved: r.moved, skipped: pairs.size - r.moved, ...(r.error ? { error: r.error } : {}) };
}

// A scan is evidence for the preview only. At confirmation require precisely
// the same independent copies in the same locations, and read their contents
// again. Refuse a lost, changed, shared, aliased or offline keeper.
async function verifyUnit(unit, key, hash, verified) {
  const rec = unit.records[0];
  if (store.get(rec.id) !== rec || store.isHidden(rec.id) || scope(rec) !== key) throw Error('The item changed.');
  const files = await filePaths(rec, null, true);
  if (files.length !== unit.files.length) throw Error('The available copies changed.');
  for (const entry of files) {
    const old = unit.files.find(f => canonical(f.file) === canonical(entry.file));
    if (!old || signature(entry.stat) !== signature(old.stat) || entry.stat.ino !== old.stat.ino || entry.stat.dev !== old.stat.dev ||
        await hashAt(entry, { allowCache: verified.has(unit) }) !== hash) throw Error('A copy changed since the scan.');
    if (cfg.CLOUD_ROOT && inside(cfg.CLOUD_ROOT, entry.file) &&
        require('../cloud-catalog').shared(path.relative(cfg.CLOUD_ROOT, entry.file), rec.id)) throw Error('A cloud copy is shared.');
  }
  verified.add(unit);
  return files;
}

const importReview = require(path.join(__dirname, 'import-review'));
const REASONS = {
  ...importReview.REASONS,
  duplicate: { label: 'Exact duplicates', detail: 'The entire files matched in the last SHA-256 scan. Copies are rechecked before removal, and one independent copy is kept. Shared archive entries are protected.', sure: 'exact' },
  'duplicate-elsewhere': { label: 'Same file in another chat or source', detail: 'The same file is also kept in another chat or source. Setting one aside removes it from this conversation - the other copy stays.', sure: 'optional' },
  tiny: { label: 'Small images', detail: 'Under 8 KB. These may be thumbnails or small originals; review before setting aside.', sure: 'optional' },
  iterations: { label: 'Earlier tries', detail: 'Pictures ChatGPT made for the same request, before the one it ended on. The last is kept.', sure: 'likely' },
  burst: { label: 'Near-identical shots', detail: 'Described the same way by the sorting, from the same chat, minutes apart. One is kept.', sure: 'likely' },
  sticker: { label: 'Stickers', detail: 'WhatsApp stickers. Entirely your call.', sure: 'optional' },
};
function groupedSuggestions(groups, library) {
  const out = Object.keys(REASONS).filter(reason => groups[reason]?.length).map(reason => {
    const items = groups[reason].sort((a, b) => b.ts - a.ts); return { reason, ...REASONS[reason], items, count: items.length, bytes: items.reduce((sum, rec) => sum + rec.bytes, 0) };
  });
  return { groups: out, totalBytes: out.reduce((sum, group) => sum + group.bytes, 0), totalCount: out.reduce((sum, group) => sum + group.count, 0), library };
}
async function suggest({ countImportsOnly = false, heldOnly = false } = {}) {
  const claimed = new Set(), groups = {};
  let reviewCount = 0;
  const put = (reason, rec, keep, extra) => {
    if (rec.importKept === true || claimed.has(rec.id)) return;
    claimed.add(rec.id);
    if (countImportsOnly) {
      if (REASONS[reason]?.review) reviewCount++;
      return;
    }
    (groups[reason] ||= []).push(item(rec, keep, extra));
  };
  const held = store.heldImports?.() || [];
  if (heldOnly) {
    // No label, duplicate or on-disk scan is needed to review staged imports.
    for (const rec of held) {
      const tip = importReview.classifyImport(rec, null, true);
      if (tip.reason) put(tip.reason, rec, null, tip.extra);
    }
    return groupedSuggestions(groups, store.counts().total);
  }
  const all = visible(), keepers = new Set();
  for (const group of publicGroups(scannedGroups)) {
    keepers.add(group.keeper.id);
    for (const rec of group.items) {
      const original = store.get(rec.id); if (original) put(rec.elsewhere ? 'duplicate-elsewhere' : 'duplicate', original, store.get(group.keeper.id), { bytes: rec.bytes, duplicateHash: group.hash, exact: true, ...(rec.elsewhere ? { elsewhere: true } : {}) });
    }
  }
  const descriptions = new Map(), labelOf = labelReader(ai), breathe = breather();
  const times = timesListed(), names = new Map(), nameKey = rec => area(rec) + '\0' + canonical(rec.filename || '');
  for (const rec of all) names.set(nameKey(rec), (names.get(nameKey(rec)) || 0) + 1);
  let protectedItem;
  try { protectedItem = protectedRecords(); }
  catch (_) { protectedItem = () => true; } // No speculative suggestions without the personal keep list.
  const protectedIds = await importReview.suggestImports({
    all, held, claimed, labelOf, breathe, put,
    isProtected: rec => !rec.filename || keepers.has(rec.id) || times.get(rec.id) > 1 || names.get(nameKey(rec)) > 1 || protectedItem(rec),
    onImage(rec, label) {
      if (countImportsOnly) return;
      const key = (rec.chat || '') + '\0' + norm(label.caption) + '\0' + norm(Array.isArray(label.subjects) ? label.subjects.join(' ') : '');
      const list = descriptions.get(key) || []; list.push(rec); descriptions.set(key, list);
    },
  });
  if (countImportsOnly) return reviewCount;
  for (const id of protectedIds) claimed.add(id);
  for (const rec of all) if (['image', 'sticker'].includes(rec.kind) && rec.size > 0 && rec.size < TINY_BYTES) put('tiny', rec);
  const prompts = new Map();
  for (const rec of all) if (rec.source === 'chatgpt' && rec.generated && norm(rec.caption)) { const key = (rec.chat || '') + '\0' + norm(rec.caption); const list = prompts.get(key) || []; list.push(rec); prompts.set(key, list); }
  for (const list of prompts.values()) { list.sort((a, b) => a.ts - b.ts); for (const rec of list.slice(0, -1)) put('iterations', rec, list.at(-1)); }
  for (const list of descriptions.values()) { list.sort((a, b) => a.ts - b.ts); let keep = list[0]; for (const rec of list.slice(1)) { if (rec.ts - keep.ts <= BURST_WINDOW_MS) put('burst', rec, keep); else keep = rec; } }
  for (const rec of all) if (rec.kind === 'sticker') put('sticker', rec);
  await breathe();
  return { ...groupedSuggestions(groups, all.length), exactScan: exactStatus() };
}

const CLOUD_OFFLINE = 'The cloud folder is offline. Reconnect it so the cloud copy can be set aside too.';
async function cloudReachable() { try { return (await fsp.stat(cfg.CLOUD_ROOT)).isDirectory(); } catch (_) { return false; } }
// A cloud copy that was not set aside with the rest (set aside while the drive
// was away, by an older version).
async function leftInCloud(rec) {
  if (!rec || !cfg.CLOUD_ROOT) return false;
  let candidates = [];
  try { const backup = require('../backup'); if (typeof backup.cloudPathsFor === 'function') candidates = backup.cloudPathsFor(rec) || []; } catch (_) {}
  if (!candidates.length || !await cloudReachable()) return false;
  for (const file of candidates) { try { if ((await fsp.stat(file)).isFile()) return true; } catch (_) {} }
  return false;
}
// Deleted for good means nothing of it is left on this PC either: the record
// loses its caption and is left out of every list, both thumbnail caches are
// cleared and what the AI wrote about it is removed.
const THUMB_SUFFIXES = ['', ':pdf', ':image', ':video', ':document'].flatMap(s => s ? [s, s + ':large'] : [s]);
// The index is rewritten once for the whole batch (markPurgedAll), not once per item.
function markPurgedAll(ids) {
  if (!ids.length) return;
  try { if (typeof store.markPurged === 'function') store.markPurged(ids); } catch (error) { console.warn('[cleanup] the deleted items are still listed in the index:', error.message); }
}
function forgetEverywhere(rec, id) {
  if (!rec) return;
  try {
    const files = require('../content/files');
    if (typeof files.dropThumbnails === 'function') files.dropThumbnails(rec);
    else throw new Error('older content module');
  } catch (_) {
    // The same names content/files.js gives its thumbnails.
    for (const suffix of THUMB_SUFFIXES) {
      const name = crypto.createHash('sha256').update(`${rec.id}:${rec.size}:${rec.filename}${suffix}`).digest('hex') + '.jpg';
      try { fs.rmSync(path.join(cfg.DATA_DIR || paths.DATA_DIR, 'thumbnails', name), { force: true }); } catch (_) {}
    }
  }
  try { require('../people').forget(id); } catch (_) {}
  try { require('../imaging').dropThumbnail(id); } catch (_) {}
  try {
    const kind = rec.kind === 'video' ? 'video' : rec.kind === 'document' ? 'document' : (rec.kind === 'voice' || rec.kind === 'audio') ? 'audio' : 'image';
    if (typeof ai.forget === 'function') ai.forget(kind, id);
  } catch (_) {}
}

function readManifest() {
  const rows = new Map();
  try { for (const line of fs.readFileSync(MANIFEST, 'utf8').split('\n')) { try { const entry = JSON.parse(line); if (entry.op === 'in') rows.set(entry.id, entry); else if (['out', 'purge'].includes(entry.op)) rows.delete(entry.id); } catch (_) {} } } catch (_) {}
  return rows;
}
// A line cut short (the PC went off, the disk was full) would swallow the entry
// written after it, and that item could no longer be listed or restored.
let manifestWhole = false;
async function endsInHalfLine() {
  let handle;
  try { handle = await fsp.open(MANIFEST, 'r'); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  try {
    const { size } = await handle.stat(), last = Buffer.alloc(1);
    return size > 0 && (await handle.read(last, 0, 1, size - 1)).bytesRead === 1 && last[0] !== 10;
  } finally { await handle.close(); }
}
async function appendManifest(entry) {
  await fsp.mkdir(QUARANTINE_DIR, { recursive: true });
  const lead = !manifestWhole && await endsInHalfLine() ? '\n' : '';
  manifestWhole = false;
  await fsp.appendFile(MANIFEST, lead + JSON.stringify(entry) + '\n');
  manifestWhole = true;
}
function payloadFiles(entry) { return entry.files || [{ from: entry.from, storedName: entry.filename, bytes: entry.bytes, hash: entry.duplicateHash }]; }
function payloadPath(name) { if (typeof name !== 'string' || path.basename(name) !== name) throw new Error('Invalid quarantine filename.'); return path.join(QUARANTINE_DIR, name); }
async function destinationAllowed(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  // Resolve the deepest existing parent, so junctions cannot restore outside an archive.
  let parent = path.dirname(file), suffix = path.basename(file);
  while (true) { try { const real = await fsp.realpath(parent); const resolved = path.join(real, suffix); return (await roots()).some(root => inside(root, resolved)); } catch (_) { const next = path.dirname(parent); if (next === parent) return false; suffix = path.join(path.basename(parent), suffix); parent = next; } }
}
async function moveFile(from, to, expectedHash) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  try { await fsp.link(from, to); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('A different file already uses the destination name. Nothing was overwritten.');
    await fsp.copyFile(from, to, fs.constants.COPYFILE_EXCL);
  }
  // Recheck the destination even for a same-drive link: the source may have
  // changed between the initial scan and the actual move.
  try { if (expectedHash && await hashAt({ file: to }) !== expectedHash) throw new Error('The copied file changed or could not be verified.'); }
  catch (failure) { await fsp.unlink(to).catch(() => {}); throw failure; }
  try { await fsp.unlink(from); }
  catch (error) { await fsp.unlink(to).catch(() => {}); throw error; }
  hashes.delete(canonical(from)); hashes.delete(canonical(to));
}
async function activeCopy(hash, excluded = new Set(), expectedSize) {
  const group = scannedGroups.find(group => group.hash === hash), hidden = store.hiddenIds();
  const size = expectedSize ?? group?.units[0]?.size;
  // After a restart we can still find candidates by size. Read the actual
  // file before counting it as a copy that will remain in the archive.
  const candidates = [...new Map([...(group?.units.flatMap(unit => unit.records) || []), ...visible().filter(rec => size == null || !rec.size || rec.size === size)].map(rec => [rec.id, rec])).values()];
  const checked = new Set();
  for (const rec of candidates) {
    if (hidden.has(rec.id) || excluded.has(rec.id)) continue;
    for (const entry of await filePaths(rec)) {
      if (checked.has(canonical(entry.file)) || (size != null && entry.stat.size !== size)) continue;
      checked.add(canonical(entry.file));
      try { if (await hashAt(entry) === hash) return true; } catch (_) {}
    }
  }
  return false;
}
async function reviewedImports(ids) {
  const eligible = new Set();
  for (const id of ids) {
    const rec = store.get(id);
    if (!rec || rec.purged || store.isHidden(id)) continue;
    if (!store.isImportHeld(rec)) {
      // Existing Library suggestions also depend on duplicates, favourites,
      // album membership and labels. Revalidate those before acting.
      const suggestions = await suggest();
      return new Set(suggestions.groups.filter(g => g.review).flatMap(g => g.items.map(item => item.id)));
    }
    if (importReview.classifyImport(rec, null, true).reason) eligible.add(id);
  }
  return eligible;
}
function releaseImports(records) {
  if (!records.length) return;
  // Make the decision durable before returning anything to the Library.
  const held = records.filter(rec => store.isImportHeld?.(rec));
  store.updateRecords(records.map(rec => ({ id: rec.id, importKept: true })));
  try { require('../import-screen').invalidate(); } catch (_) {}
  for (const rec of held) {
    if (rec.source !== 'pcloud') { try { require('../backup').nudge(rec); } catch (_) {} }
    try { require('../ai').noteNewMedia(rec); } catch (_) {}
  }
}
async function keepImports(ids) {
  if (mutationBusy) return {ok:false, error:'Wait for the current cleanup action.'};
  mutationBusy = true;
  try {
    const eligible = await reviewedImports(ids);
    const chosen = [...new Set(ids || [])].map(id => store.get(id));
    if (!chosen.length || chosen.some(rec => !rec || rec.purged || !eligible.has(rec.id) || store.isHidden(rec.id))) {
      return {ok:false, error:'The selection changed. Check again and choose the imports to keep.'};
    }
    releaseImports(chosen);
    return {ok:true, kept:chosen.length};
  } finally { mutationBusy = false; }
}
async function quarantine(ids, reason, pairs = null) {
  if (mutationBusy || scan.running) return { ok: false, moved: 0, failed: [], error: 'Finish or stop the duplicate scan/current cleanup action first.' };
  mutationBusy = true;
  const selected = new Set(ids || []), done = [], failed = [], protectedIds = new Set(), verified = new Set();
  // Build the alias index once. Checking every archived name for every
  // selected record makes even small batches slow in a large Library.
  const filenameKey = rec => area(rec) + '\0' + canonical(rec.filename || '');
  const names = new Map(), times = new Map();
  let expectedRevision = store.catalogRevision?.();
  // With the cloud drive away its copies cannot be found, so only the local
  // file would be set aside and the cloud copy would outlive "Delete forever".
  try {
    const staged = reason === 'import-staged';
    const review = staged || reason === 'import-review' ? await reviewedImports(selected) : null;
    const skipped = reason === 'import-skipped';
    const strict = !!review || skipped || reason === 'chosen';
    // One id can exist under two saved names. Count staged and listed rows
    // together, without sorting the whole Library to check a selection.
    const hidden = store.hiddenIds(), cloudOwners = new Map();
    for (const rec of store.everyRecord?.() || visible()) {
      if (rec.purged || hidden.has(rec.id)) continue;
      if (selected.has(rec.id)) times.set(rec.id, (times.get(rec.id) || 0) + 1);
      const key = filenameKey(rec);
      names.set(key, (names.get(key) || 0) + 1);
      if (strict && cfg.CLOUD_ROOT && typeof rec.cloudFile === 'string') {
        const cloud = canonical(path.join(cfg.CLOUD_ROOT, ...rec.cloudFile.split(/[\\/]/)));
        cloudOwners.set(cloud, cloudOwners.has(cloud) ? null : rec.id);
      }
    }
    const needsCloud = [...selected].some(id => {
      const rec = store.get(id);
      return rec && !store.isImportHeld?.(rec) && rec.source !== 'pcloud';
    });
    const cloudAway = needsCloud && !!cfg.CLOUD_ROOT && !(await cloudReachable());
    for (const group of pairs ? [] : scannedGroups) {
      if (!group.units.some(unit => unit.records.some(rec => selected.has(rec.id)))) continue;
      if (!await activeCopy(group.hash, selected)) {
        // Preserve one selected verified copy when the nominal keeper disappeared.
        let found = false;
        for (const unit of group.units) {
          for (const rec of unit.records) {
            if (!selected.has(rec.id)) continue;
            for (const file of await filePaths(rec)) try { if (await hashAt(file) === group.hash) { unit.records.forEach(member => protectedIds.add(member.id)); found = true; break; } } catch (_) {}
            if (found) break;
          }
          if (found) break;
        }
      }
    }
    for (const id of selected) {
      const rec = store.get(id); let manifest = null, logged = false, moved = [];
      try {
        if (!rec || rec.purged || (store.isHidden ? store.isHidden(id) : store.hiddenIds().has(id))) throw new Error('This item is missing or already set aside.');
        const wasHeld = !!store.isImportHeld?.(rec);
        const checkImport = () => {
          if (!review && !skipped && !wasHeld) return;
          const stillHeld = !!store.isImportHeld?.(rec);
          const localSkip = stillHeld && rec.importScreen?.action === 'skip';
          if (store.get(id) !== rec || wasHeld !== stillHeld || (staged && !stillHeld) || skipped !== localSkip ||
              (!skipped && !review?.has(id)) || rec.sample || rec.localPreview || rec.hidden || protectedRecords()(rec)) {
            throw new Error('This import changed or is protected. Review it again.');
          }
        };
        checkImport();
        // Setting aside goes by id: it would hide both files and move only one of them.
        if (times.get(id) > 1) throw new Error('Two files were saved for this item under different names. Setting it aside would leave one of them behind without an entry, so both were kept.');
        if (protectedIds.has(id)) throw new Error('This is the last verified active copy. Keep it, or restore another copy first.');
        if (cloudAway && !wasHeld && rec.source !== 'pcloud') throw new Error(CLOUD_OFFLINE);
        if (names.get(filenameKey(rec)) > 1) throw new Error('This physical file is shared by several archive entries and is protected.');
        const pair = pairs?.get(id);
        if ((pair || strict) && store.catalogRevision?.() !== expectedRevision) throw Error('The Library changed. Review again.');
        const files = pair ? await verifyUnit(pair.unit, pair.key, pair.hash, verified) : await filePaths(rec, null, strict, wasHeld);
        if (!files.length) throw new Error('The original file is missing or its drive is offline.');
        const group = pair || scannedGroups.find(group => group.units.some(unit => unit.records.some(record => record.id === id)));
        if (group?.units?.some(unit => unit.records.length > 1 && unit.records.some(record => record.id === id))) throw new Error('This physical file is shared by several archive entries and is protected.');
        const token = crypto.createHash('sha256').update(id).digest('hex').slice(0, 16) + '-' + crypto.randomBytes(5).toString('hex');
        const planned = [];
        for (let index = 0; index < files.length; index++) {
          const hash = await hashAt(files[index], { allowCache: !!pair });
          if (strict) {
            const digest = rec.contentHash || rec.hash;
            const hasDigest = /^[a-f0-9]{64}$/i.test(digest);
            if ((hasDigest && hash !== digest.toLowerCase()) || (rec.size > 0 && files[index].stat.size !== rec.size) ||
                (index && hash !== planned[0].hash)) {
              throw new Error('The saved file changed. Check its contents before moving it to Trash.');
            }
            if (!wasHeld && cfg.CLOUD_ROOT && inside(cfg.CLOUD_ROOT, files[index].file)) {
              const relative = path.relative(cfg.CLOUD_ROOT, files[index].file);
              const owner = cloudOwners.get(canonical(files[index].file));
              const catalog = require('../cloud-catalog');
              if ((owner !== undefined && owner !== id) || catalog.shared(relative, id)) {
                throw new Error('A cloud copy is shared by several archive entries.');
              }
              // A guessed backup path alone is not proof this is our copy.
              if (!index && !hasDigest && rec.kind !== 'video' && canonical(catalog.pathFor(rec) || '') !== canonical(relative)) {
                throw new Error('The saved file is missing and its cloud copy cannot be verified.');
              }
            }
          }
          if (group && hash !== group.hash) throw new Error('A copy changed since the scan. Rescan before setting it aside.');
          planned.push({ from: files[index].file, storedName: token + (index ? '-copy' + index : '') + '__' + rec.filename, bytes: files[index].stat.size, hash });
        }
        if (pair) {
          await verifyUnit(pair.keeper, pair.key, pair.hash, verified);
          if (cfg.CLOUD_ORGANIZING || require('../backup').statusBusy?.() || (cfg.CLOUD_ROOT && !await cloudReachable()) ||
              store.catalogRevision() !== expectedRevision || protectedRecords()(rec)) throw Error('Review this item again.');
        }
        manifest = { op: 'in', id, filename: planned[0].storedName, originalFilename: rec.filename, from: planned[0].from, kind: rec.kind, bytes: rec.size || planned[0].bytes, physicalBytes: planned.reduce((sum, file) => sum + file.bytes, 0), reason: reason || '', duplicateHash: group?.hash || null, files: planned, at: Date.now() };
        if (wasHeld) { manifest.wasHeld = true; manifest.wasSkipped = skipped; }
        // Persist recovery information before moving any copy. A crash can be
        // recovered whether a file remains at its original path or in quarantine.
        await appendManifest(manifest); logged = true;
        checkImport();
        if ((pair || strict) && store.catalogRevision?.() !== expectedRevision) throw Error('Review this item again.');
        store.hide([id]);
        expectedRevision = store.catalogRevision?.();
        for (const file of planned) { await moveFile(file.from, payloadPath(file.storedName), file.hash); moved.push(file); }
        done.push(id);
      } catch (error) {
        let rollbackFailed = false;
        for (const file of moved.reverse()) try { await moveFile(payloadPath(file.storedName), file.from, file.hash); } catch (_) { rollbackFailed = true; }
        if (logged && !rollbackFailed) {
          try { await appendManifest({ op: 'out', id, at: Date.now() }); store.unhide([id]); }
          catch (_) { rollbackFailed = true; }
        }
        failed.push({ id, error: rollbackFailed ? 'Some copies remain set aside after an interrupted move. Use Restore to recover them.' : error.message });
      }
    }
    return { ok: true, moved: done.length, movedIds: done, failed };
  } finally { mutationBusy = false; }
}
async function restore(ids) {
  if (mutationBusy) return { ok: false, restored: 0, failed: [], error: 'Wait for the current cleanup action.' };
  mutationBusy = true; const rows = readManifest(), done = [], failed = [];
  try {
    for (const id of [...new Set(ids || [])]) {
      const entry = rows.get(id), rec = store.get(id);
      try {
        if (!entry || !rec) throw new Error('This item is not set aside.');
        const plans = [];
        for (const file of payloadFiles(entry)) {
          const destination = file.from || path.join(area(rec) === 'videos' ? cfg.VIDEO_DIR : area(rec) === 'images' ? cfg.IMAGES_DIR : cfg.FILES_DIR, entry.originalFilename || rec.filename);
          if (!await destinationAllowed(destination)) throw new Error('The original storage folder is no longer configured. Reconnect it before restoring.');
          const source = payloadPath(file.storedName);
          let src = null, dst = null;
          try { src = await fsp.lstat(source); } catch (error) { if (error.code !== 'ENOENT') throw error; }
          try { dst = await fsp.lstat(destination); } catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (src && (!src.isFile() || src.isSymbolicLink())) throw new Error('The set-aside file is not an ordinary file. Nothing was moved.');
          if (!src && !dst) throw new Error('The set-aside file is missing. Reconnect its drive before restoring.');
          let same = false;
          if (dst) {
            if (!dst.isFile()) throw new Error('The original destination is not an ordinary file. Nothing was overwritten.');
            const payloadHash = src ? await hashAt({ file: source }) : null;
            if (payloadHash && file.hash && payloadHash !== file.hash) throw new Error('The file in Trash changed. Both files were kept.');
            const expected = file.hash || payloadHash;
            if (!expected || await hashAt({ file: destination }) !== expected) throw new Error('A different file uses the original name. Nothing was overwritten.');
            same = true;
          }
          plans.push({ ...file, source, destination, src, dst, same });
        }
        for (const plan of plans) {
          if (!plan.same) await moveFile(plan.source, plan.destination, plan.hash);
          else if (plan.src) {
            // A second copy can have changed while the other mirrors were verified.
            const src = await fsp.lstat(plan.source), dst = await fsp.lstat(plan.destination);
            if (!src.isFile() || !dst.isFile() || signature(src) !== signature(plan.src) || signature(dst) !== signature(plan.dst)) {
              throw new Error('A file changed while restoring. Both files were kept.');
            }
            await fsp.unlink(plan.source);
          }
        }
        // Keep a restored file visible when Gmail sees it again. Coalesce
        // these writes when a large group is restored in a single operation.
        if (!entry.wasHeld && (entry.reason === 'import-review' || store.isImportHeld?.(rec))) store.setField(id, 'importKept', true);
        await appendManifest({ op: 'out', id, at: Date.now() }); store.unhide([id]); done.push(id);
        if (!entry.wasHeld && (entry.reason === 'import-review' || rec.gmailAsset?.held || rec.importScreen)) {
          if (rec.source !== 'pcloud') { try { require('../backup').nudge(rec); } catch (_) {} }
        }
      } catch (error) { failed.push({ id, error: error.message }); }
    }
    return { ok: true, restored: done.length, failed };
  } finally { mutationBusy = false; }
}
function list() {
  const rows = [...readManifest().values()].sort((a, b) => b.at - a.at);
  const items = rows.map(entry => {
    const rec = store.get(entry.id);
    const name = rec?.originalFilename || rec?.docName || entry.originalFilename || rec?.filename || entry.filename;
    return { ...entry, name, source: rec?.source || 'whatsapp', chat: rec?.chat || '', serve: rec?.serve || null };
  });
  return { items, count: rows.length, bytes: rows.reduce((sum, entry) => sum + (entry.physicalBytes || entry.bytes || 0), 0) };
}
// A storage folder that Settings no longer names. It can only be told apart
// from a drive that is away while every folder in use answers.
async function formerStorage(file) {
  const used = [cfg.IMAGES_DIR, cfg.LOCAL_VIDEO_DIR, cfg.FILES_DIR, cfg.CLOUD_ROOT].filter(Boolean);
  try { await Promise.all(used.map(folder => fsp.realpath(folder))); } catch (_) { return false; }
  return !(await roots()).some(root => inside(root, file));
}
// Whether the storage folder a file was in is there. The nearest one decides:
// with "images" away, the media folder around it cannot say what was in it.
async function storageAnswers(file) {
  const folders = await Promise.all(storageFolders().map(async at => ({ at, real: await fsp.realpath(at).catch(() => null) })));
  const around = folders.filter(folder => inside(folder.at, file) || (folder.real && inside(folder.real, file)));
  return !!around.sort((a, b) => b.at.length - a.at.length)[0]?.real;
}
// Whether the original is still where it was: logged as set aside, but stopped
// before the file had moved. Only its own folder, or the storage folder that
// one was in, can say that it is gone.
// `aside`: there is a set-aside file to delete.
async function stillThere(file, aside) {
  if (!file.from || (aside && !file.hash)) return false;   // logged by an old version, which had one file and moved it by name
  let info;
  try { info = await fsp.stat(file.from); }
  catch (error) {
    if (error.code === 'ENOENT' && (await storageAnswers(file.from) || await fsp.stat(path.dirname(file.from)).then(folder => folder.isDirectory(), () => false))) return false;
    if (aside && await formerStorage(file.from)) return false;
    throw new Error('The folder this file came from cannot be reached right now, so nothing was deleted. Reconnect the drive and try again.');
  }
  return info.isFile() && (!file.hash || await hashAt({ file: file.from }) === file.hash);
}
async function purge(ids) {
  if (mutationBusy || scan.running) return { ok: false, removed: 0, failed: [], error: 'Finish the current duplicate scan/cleanup action first.' };
  mutationBusy = true; const rows = readManifest(); let removed = 0; const failed = [], purged = [];
  try {
    for (const id of [...new Set(ids || [])]) {
      const entry = rows.get(id);
      try {
        if (!entry) throw new Error('This item is not set aside.');
        const files = payloadFiles(entry), aside = new Set();
        // A changed quarantined payload may now be unique. Check all copies
        // before permanently deleting any of them.
        for (const file of files) {
          const location = payloadPath(file.storedName); let info;
          try { info = await fsp.lstat(location); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
          if (!info.isFile() || info.isSymbolicLink()) throw new Error('A set-aside payload is not an ordinary file. Restore/review it before deleting.');
          if (file.hash && await hashAt({ file: location }) !== file.hash) throw new Error('A set-aside file changed. Restore/review it instead of deleting it.');
          aside.add(file);
        }
        for (const file of files) if (await stillThere(file, aside.has(file))) throw new Error('This file is still in its original folder. Restore this item and set it aside again.');
        if (entry.duplicateHash && !await activeCopy(entry.duplicateHash, new Set(), payloadFiles(entry)[0]?.bytes)) throw new Error('The kept copy is no longer available. Restore this copy instead of deleting it.');
        const rec = store.get(id);
        if (!entry.wasHeld && await leftInCloud(rec)) throw new Error('A cloud copy still exists. Restore this item and set it aside again.');
        for (const file of files) {
          await fsp.unlink(payloadPath(file.storedName)).catch(error => { if (error.code !== 'ENOENT') throw error; });
          hashes.delete(canonical(payloadPath(file.storedName)));
        }
        await appendManifest({ op: 'purge', id, at: Date.now() }); removed++; purged.push(id);
        forgetEverywhere(rec, id);
      } catch (error) { failed.push({ id, error: error.message }); }
    }
    return { ok: true, removed, failed };
  } finally { markPurgedAll(purged); mutationBusy = false; }
}
module.exports = { init, shutdown, busy: () => mutationBusy || scan.running, ready, confirmReady, suggest, keepImports, quarantine, restore, list, purge, scanExact, exactStatus, stopExact, REASONS, QUARANTINE_DIR };
}

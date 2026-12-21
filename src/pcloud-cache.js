'use strict';
// The engine only prepares candidates. The desktop shell separately verifies
// the server's checksum and the user's choice before recycling a PC copy.
const fs = require('node:fs/promises');
const path = require('node:path');
const cfg = require('./config');
const store = require('./store');
const backup = require('./backup');
const catalog = require('./cloud-catalog');
const { inside } = require('./cloud-io');
const preview = require('../public/preview-format');
const files = require('./content/files');
const age = 7 * 86400000;
const areas = new Map([['image', 'images'], ['sticker', 'images'], ['video', 'videos'],
  ['voice', 'files'], ['audio', 'files'], ['document', 'files']]);
const same = (a, b) => path.relative(a, b) === '';
const key = name => name.normalize('NFC').toLowerCase();
const media = path.join(cfg.APP_HOME, 'media');

function unavailable() {
  if (!cfg.CLOUD_ROOT || !cfg.CLOUD_AVAILABLE) return 'Connect the cloud drive first.';
  if (!same(media, cfg.MEDIA_ROOT) || same(media, cfg.CLOUD_ROOT) || inside(media, cfg.CLOUD_ROOT) || inside(cfg.CLOUD_ROOT, media))
    return 'Only separate copies in the default WhatsBackUp media folder are eligible.';
  const health = store.health();
  if (!health.ok || health.damagedLines) return 'Check the archive index before freeing space.';
  if (cfg.CLOUD_ORGANIZING || backup.statusBusy() || require('./cleanup').busy())
    return 'Wait for backup, organizing or cleanup to finish.';
}

// Include hidden records when looking for aliases. A second record may rely on
// this same PC file and have no cloud backup of its own.
let revision, aliases;
function sharedNames() {
  const current = store.catalogRevision();
  if (revision !== current) {
    const seen = new Set();
    aliases = new Set();
    for (const rec of store.everyRecord()) {
      if (typeof rec.filename !== 'string') continue;
      const name = key(rec.filename);
      if (seen.has(name)) aliases.add(name);
      seen.add(name);
    }
    revision = current;
  }
  return aliases;
}

// Recheck favorites and queued items after preview generation. Avoid a full
// album/job scan per file when nothing has changed in SQLite.
let protectedIndex;
function exclusions() {
  const db = require('./ai/store').db();
  const version = db.prepare('SELECT total_changes() AS edits, data_version FROM pragma_data_version').get();
  if (protectedIndex?.db !== db || protectedIndex.edits !== version.edits || protectedIndex.data_version !== version.data_version) {
    const ids = new Set(catalog.pending());
    for (const row of db.prepare("SELECT ref_id FROM ai_group_members WHERE source = 'user' UNION ALL SELECT ref_id FROM finals_marks UNION ALL SELECT ref_id FROM ai_jobs WHERE state IN ('running','queued')").iterate())
      ids.add(row.ref_id);
    protectedIndex = { db, ...version, ids };
  }
  const favorites = new Set(require('./library').read().favorites);
  const names = new Set(sharedNames());
  for (const row of require('./status/store').listQueue()) {
    if (row.record_id) favorites.add(row.record_id);
    if (row.type !== 'text' && row.body) names.add(key(path.basename(row.body)));
  }
  return rec => favorites.has(rec.id) || protectedIndex.ids.has(rec.id) || names.has(key(rec.filename));
}

function candidate(rec, excluded) {
  if (!rec || typeof rec.id !== 'string' || !rec.id || /^(?:sample_|keyphone-)/.test(rec.id) ||
      rec.purged || rec.sample || rec.localPreview || rec.remoteOnly || rec.cloudOnly || store.isHidden(rec.id)) return;
  const area = areas.get(rec.kind), name = rec.filename;
  if (!area || typeof name !== 'string' || !name || /^[.]|[. ]$|[\\/:\0]/.test(name) || excluded(rec)) return;
  if (rec.serve && rec.serve !== '/media/' + area + '/' + encodeURIComponent(name)) return;
  if (!Number.isSafeInteger(rec.size) || rec.size < 1) return;
  const local = path.join(media, area, name);
  const paths = backup.pathsFor(rec);
  if (!same(paths[0], local) || !paths.slice(1).some(file => inside(cfg.CLOUD_ROOT, file))) return;
  return local;
}

async function original(local, bytes) {
  const stat = await fs.lstat(local);
  if (stat.isFile() && stat.nlink === 1 && stat.size === bytes && stat.mtimeMs <= Date.now() - age) return stat;
}

// The estimate uses the index and local metadata only. No per-item probe
// against a mounted drive, and no content reading or preview work here.
async function plan() {
  const error = unavailable();
  if (error) return { ids: [], bytes: 0, error };
  const excluded = exclusions(), items = [];
  let bytes = 0;
  for (const area of new Set(areas.values())) {
    const dir = path.join(media, area);
    if (!same(dir, await fs.realpath(dir))) return { ids: [], bytes: 0, error: 'Check the default media folders.' };
  }
  const records = store.listRecords();
  async function visit() {
    while (records.length) {
      const rec = records.pop();
      try {
        const local = candidate(rec, excluded);
        const stat = local && await original(local, rec.size);
        if (stat) { items.push({ id: rec.id, time: stat.mtimeMs, ts: rec.ts }); bytes += stat.size; }
      } catch { /* Missing PC copy, damaged entry or unavailable local file. */ }
    }
  }
  await Promise.all(Array.from({ length: 8 }, visit));
  items.sort((a, b) => a.time - b.time || a.ts - b.ts);
  return { ids: items.map(item => item.id), bytes };
}

async function cachePreview(rec, local) {
  const format = rec.kind === 'document' ? preview.of(rec) : rec.kind;
  if (['sheet', 'text'].includes(format)) {
    const card = await files.documentPreview(rec, true);
    return !!(card.cover || card.chunks?.length);
  }
  if (!['image', 'sticker', 'video', 'pdf'].includes(format)) return true;
  let file = await files.thumbnail(rec);
  if (!file && rec.kind === 'video') file = await require('./imaging').thumbnail(rec, local);
  if (!file || !(inside(path.join(cfg.DATA_DIR, 'thumbnails'), file) ||
      (rec.kind === 'video' && inside(require('./imaging').THUMB_DIR, file))) || !same(file, await fs.realpath(file))) return false;
  const stat = await fs.lstat(file);
  if (!stat.isFile() || !stat.size || stat.size > 8 * 1024 * 1024) return false;
  // A truncated file can have a valid image header. Decode the cached card.
  await require('sharp')(file, { limitInputPixels: 16000000 }).resize(1, 1).raw().toBuffer();
  return true;
}

async function snapshot(rec, local) {
  const pc = await original(local, rec.size);
  if (!pc || !same(local, await fs.realpath(local))) return;
  // Follow the same order as /media, including the flat Videos fallback.
  // If the first accessible file disagrees with a recorded location, skip.
  const held = catalog.pathFor(rec);
  for (const file of backup.pathsFor(rec).slice(1)) {
    if (same(file, local)) continue;
    if (!inside(cfg.CLOUD_ROOT, file)) return;
    let cloud;
    try { cloud = await fs.lstat(file); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!cloud.isFile() || cloud.size !== pc.size || (cloud.ino && cloud.dev === pc.dev && cloud.ino === pc.ino) ||
        !same(file, await fs.realpath(file)) || (held && !same(file, path.join(cfg.CLOUD_ROOT, held))) ||
        catalog.shared(path.relative(cfg.CLOUD_ROOT, file), rec.id)) return;
    const stamp = [pc, cloud].map(s => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]);
    return { file, signature: JSON.stringify([file, stamp]) };
  }
}

async function prepare(id) {
  const skip = { ok: false };
  if (unavailable()) return skip;
  const rec = { ...store.get(id) };
  const local = candidate(rec, exclusions());
  if (!local) return skip;
  const before = await snapshot(rec, local);
  if (!before || !await cachePreview(rec, local)) return skip;
  const after = await snapshot(rec, local);
  const current = store.get(id);
  if (before.signature !== after?.signature || unavailable() || JSON.stringify(current) !== JSON.stringify(rec) ||
      candidate(current, exclusions()) !== local) return skip;
  return { ok: true, local, cloud: after.file, bytes: rec.size };
}

module.exports = { plan, prepare };

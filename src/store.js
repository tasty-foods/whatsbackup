'use strict';
const fs = require('fs');
const { randomUUID } = require('node:crypto');
const cfg = require('./config');

// In-memory, parsed index — loaded once, kept in sync on append. Avoids
// re-reading & re-parsing the whole ndjson file on every request.
let records = [];
const seen = new Set();
const byId = new Map();
const session = randomUUID();
let revision = 0;
let cachedCounts = null;
function catalogChanged() { revision++; cachedCounts = null; }
const catalogRevision = () => `${session}:${revision}`;

// Items moved to quarantine by the cleanup pass. Kept beside the index rather
// than in it: the index is append-only, and a hidden record is still a record
// - it comes back with one click.
const hidden = new Set();
const hiddenFile = () => require('path').join(cfg.DATA_DIR, 'quarantine.json');
function loadHidden() {
  hidden.clear();
  try { for (const id of JSON.parse(fs.readFileSync(hiddenFile(), 'utf8'))) hidden.add(id); } catch (_) {}
}
function saveHidden() {
  try { fs.writeFileSync(hiddenFile(), JSON.stringify([...hidden])); } catch (_) {}
}
function hide(ids) {
  const before = hidden.size;
  for (const id of ids) hidden.add(id);
  if (hidden.size !== before) { catalogChanged(); saveHidden(); }
}
function unhide(ids) {
  const before = hidden.size;
  for (const id of ids) hidden.delete(id);
  if (hidden.size !== before) { catalogChanged(); saveHidden(); }
}
const hiddenIds = () => new Set(hidden);

function ensureDirs() {
  for (const d of [cfg.IMAGES_DIR, cfg.VIDEO_DIR, cfg.FILES_DIR, cfg.DATA_DIR, cfg.LOGS_DIR]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (_) {}   // a missing cloud drive must not stop startup
  }
  if (cfg.MIRROR_IMAGES_TO_CLOUD) {
    try { fs.mkdirSync(cfg.IMAGE_CLOUD_DIR, { recursive: true }); } catch (_) {}
  }
  if (!fs.existsSync(cfg.INDEX_FILE)) fs.writeFileSync(cfg.INDEX_FILE, '');
}

function loadAll() {
  catalogChanged();
  records = [];
  seen.clear();
  byId.clear();
  loadHidden();
  try {
    const raw = fs.readFileSync(cfg.INDEX_FILE, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line); records.push(r); seen.add(r.id); byId.set(r.id, r); } catch (_) {}
    }
  } catch (_) {}
  records.sort((a, b) => b.ts - a.ts);
}

function has(id) { return seen.has(id); }
function get(id) { return byId.get(id) || null; }
// Every record held, set-aside ones included — for maintenance, which has to
// see the whole index and must take it from here rather than parse the file
// itself (this read survives a damaged line; a parse of its own did not).
const everyRecord = () => records.slice();
// Whether any record, set aside or not, is already saved under this name.
const hasFilename = (name) => records.some((r) => r.filename === name);

// The one way the index is written anew: oldest first, to a temporary file
// that then takes the index's place, so a crash mid-write cannot leave half
// of it.
function rewriteIndex() {
  catalogChanged();
  const tmp = cfg.INDEX_FILE + '.tmp';
  fs.writeFileSync(tmp, records.slice().sort((a, b) => a.ts - b.ts).map((r) => JSON.stringify(r)).join('\n') + '\n');
  fs.renameSync(tmp, cfg.INDEX_FILE);
}

function addRecord(rec) {
  if (seen.has(rec.id)) return false;
  // A failed append must remain retryable; never mark an unsaved row as held.
  fs.appendFileSync(cfg.INDEX_FILE, JSON.stringify(rec) + '\n');
  seen.add(rec.id);
  byId.set(rec.id, rec);
  records.push(rec);
  catalogChanged();
  return true;
}

function listRecords({ kind, since, direction, chat } = {}) {
  const q = chat ? chat.toLowerCase() : null;
  const out = records.filter((r) => {
    if (hidden.has(r.id)) return false;      // in quarantine
    if (kind && r.kind !== kind) return false;
    if (direction && r.dir !== direction) return false;
    // `<` (not `<=`) so items sharing the newest whole-second timestamp are still
    // returned on incremental polls; the client dedupes by id.
    if (since && r.ts < since) return false;
    if (q && !(r.chat || '').toLowerCase().includes(q)) return false;
    return true;
  });
  return out.sort((a, b) => b.ts - a.ts);
}

function counts() {
  if (cachedCounts) return { ...cachedCounts };
  let images = 0, videos = 0, total = 0;
  for (const r of records) {
    if (hidden.has(r.id)) continue;
    total++;
    if (r.kind === 'image') images++;
    else if (r.kind === 'video') videos++;
  }
  cachedCounts = { images, videos, total };
  return { ...cachedCounts };
}

// The index is append-only, so a name learned later is written by rewriting
// the file once. Only records still called "unknown" that belong to the chat
// are touched; the id carries the chat id between its underscores.
// Every photo of a chat shown under its current name, whatever it was saved
// as. The chat id sits between underscores in a record's id.
function retitleChat(chatId, name) {
  if (!chatId || !name) return 0;
  const needle = '_' + chatId + '_';
  let changed = 0;
  for (const r of records) {
    if (r.chat !== name && String(r.id).includes(needle) && (!r.source || r.source === 'whatsapp')) { r.chat = name; changed++; }
  }
  if (!changed) return 0;
  rewriteIndex();
  return changed;
}
function renameChat(chatId, name) {
  const needle = '_' + chatId + '_';
  let changed = 0;
  for (const r of records) {
    if (r.chat === 'unknown' && String(r.id).includes(needle)) { r.chat = name; changed++; }
  }
  if (!changed) return 0;
  rewriteIndex();
  return changed;
}

// Records taken out for good — the one case the append-only index is
// rewritten with something missing. Used where a record should never have
// existed (the same picture saved twice), not for anything a person might
// want back: that is what quarantine is for.
function removeRecords(ids) {
  const drop = new Set(ids);
  const before = records.length;
  records = records.filter((r) => !drop.has(r.id));
  if (records.length === before) return 0;
  for (const id of drop) { seen.delete(id); byId.delete(id); hidden.delete(id); }
  saveHidden();
  rewriteIndex();
  return before - records.length;
}

// Captions taken off every record from one source, the index rewritten once.
// For text a source should never have carried in (the ChatGPT prompt behind a
// picture); a backup of the index is the caller's to make first.
function clearCaptions(source) {
  let changed = 0;
  for (const r of records) {
    if ((r.source || 'whatsapp') === source && r.caption) { r.caption = ''; changed++; }
  }
  if (!changed) return 0;
  rewriteIndex();
  return changed;
}

// A record's file given a new name: the file is renamed first and the index
// rewritten only once that worked. For names that came out wrong.
function renameFile(id, newName, dir) {
  const rec = byId.get(id);
  if (!rec || !newName || newName === rec.filename) return false;
  const path = require('path');
  const from = path.join(dir, rec.filename), to = path.join(dir, newName);
  if (!fs.existsSync(from) || fs.existsSync(to)) return false;
  fs.renameSync(from, to);
  rec.filename = newName;
  rec.serve = rec.serve ? rec.serve.replace(/[^/]+$/, encodeURIComponent(newName)) : rec.serve;
  rewriteIndex();
  return true;
}

module.exports = { renameChat, retitleChat, ensureDirs, loadAll, has, get, everyRecord, hasFilename, addRecord, removeRecords, clearCaptions, renameFile, listRecords, counts, catalogRevision, hide, unhide, hiddenIds };

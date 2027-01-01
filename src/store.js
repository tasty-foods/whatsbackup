'use strict';
const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('node:crypto');
const cfg = require('./config');

// In-memory, parsed index — loaded once, kept in sync on append. Avoids
// re-reading & re-parsing the whole ndjson file on every request.
let records = [];
const seen = new Set();
const byId = new Map();
// A message can point to an existing file from another source. Keep this
// lookup separate so an alias can never be used to edit or delete that file.
const importIds = new Map();
// The original WhatsApp message key may contain a phone number.
const importKey = id => createHash('sha256').update(id).digest('hex');
function rememberImport(record, id) {
  if (!id || id === record.id || byId.get(record.id) !== record) return;
  const key = importKey(id);
  if (importIds.has(key)) return;
  setField(record.id, 'importIds', [...(record.importIds || []), key]);
  importIds.set(key, record);
}
function importMatch(id) {
  if (importIds.size && typeof id === 'string') return importIds.get(importKey(id));
}
const session = randomUUID();
let revision = 0;
let cachedCounts = null;
let cachedList = null;                 // visible rows only, newest first
let byName = null;                     // filename -> its records, built on first use

// Most names have a single owner. Keep a list only for collisions, including
// hidden and deleted rows, whose original names still cannot be reused.
function indexName(record) {
  const prior = byName.get(record.filename);
  if (!prior) byName.set(record.filename, record);
  else if (Array.isArray(prior)) prior.push(record);
  else byName.set(record.filename, [prior, record]);
}
function filenameIndex() {
  if (!byName) {
    byName = new Map();
    for (const r of records) indexName(r);
  }
  return byName;
}

// What was added since a revision, for a dashboard that only wants the new
// items. Only plain additions are remembered. Anything else - a rename, a
// rewrite, set aside, restored, a reload - moves the floor, and a token from
// before the floor is answered with "ask for the whole list".
const ADD_LOG_MAX = 2000;
let addLog = [];                       // the records added since the floor, oldest first
let floorRev = 0;
function catalogChanged(added) {
  revision++; cachedList = null;
  if (added) {
    addLog.push(added);
    if (addLog.length > ADD_LOG_MAX) addLog.splice(0, addLog.length - ADD_LOG_MAX);
    if (byName) indexName(added);
    if (cachedCounts && listed(added)) countRecord(cachedCounts, added);
  } else { floorRev = revision; addLog = []; byName = cachedCounts = null; }
}
const catalogRevision = () => `${session}:${revision}`;
// Learned fields change in memory before the next index rewrite. Until that
// rewrite bumps the revision, a derived summary must not be reused.
const stableCatalogRevision = () => fieldTimer || loadFailed ? null : catalogRevision();

// { token, added } when everything since `token` was a plain addition, else
// null (another session, a change that was not an addition, or too long ago).
function addedSince(token, { includeHeld = false } = {}) {
  const text = String(token == null ? '' : token), cut = text.lastIndexOf(':');
  if (cut < 0 || text.slice(0, cut) !== session || !/^\d+$/.test(text.slice(cut + 1))) return null;
  const from = Number(text.slice(cut + 1));
  if (from < floorRev || from > revision) return null;
  const count = revision - from;             // every revision past the floor is one added record
  if (count > addLog.length) return null;
  const added = addLog.slice(addLog.length - count).filter((r) => !hidden.has(r.id) && !r.purged && (includeHeld || !isImportHeld(r)));
  return { token: catalogRevision(), added: added.sort((a, b) => b.ts - a.ts) };
}

// Items moved to quarantine by the cleanup pass. Kept beside the index rather
// than in it: the index is append-only, and a hidden record is still a record
// - it comes back with one click.
const hidden = new Set();
const hiddenFile = () => path.join(cfg.DATA_DIR, 'quarantine.json');
// What the Clean up log says is set aside or deleted, for when quarantine.json
// itself is gone or cannot be read: the last word about an item wins. The
// paths module is asked for only here, because not every caller has one.
function hiddenFromLog() {
  const last = new Map();
  try {
    const log = path.join(require('./paths').APP_HOME, 'quarantine', 'manifest.ndjson');
    for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
      try { const entry = JSON.parse(line); if (entry && entry.id && entry.op) last.set(entry.id, entry.op); } catch (_) {}
    }
  } catch (_) {}
  const ids = [];
  for (const [id, op] of last) if (op === 'in' || op === 'purge') ids.push(id);
  return ids;
}
function loadHidden() {
  hidden.clear();
  let ids = null;
  try { const held = JSON.parse(fs.readFileSync(hiddenFile(), 'utf8')); if (Array.isArray(held)) ids = held; } catch (_) {}
  const rebuilt = !ids;
  if (rebuilt) ids = hiddenFromLog();
  for (const id of ids) hidden.add(id);
  if (rebuilt && hidden.size) {
    console.warn(`[store] the list of set-aside items was missing or unreadable - ${hidden.size} put back from the Clean up log`);
    saveHidden();
  }
}
// Written beside the old list and then swapped in, so a write cut short
// cannot leave half a list (which would bring every set-aside item back).
function saveHidden() {
  const file = hiddenFile(), tmp = file + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify([...hidden])); fs.renameSync(tmp, file); }
  catch (e) { console.error('[store] the list of set-aside items could not be saved:', e.message); }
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
const isHidden = id => hidden.has(id);
// Staged files remain available for hashing, review and recovery. A second
// source must not silently promote a screened file into the Library.
const isImportHeld = rec => !!rec && rec.importKept !== true &&
  (rec.importScreen?.action === 'skip' || rec.importScreen?.action === 'review' ||
   (rec.source === 'gmail' && rec.kind === 'image' && rec.gmailAsset?.held === true && !Object.keys(rec.alsoFrom || {}).length));
const heldImports = () => records.filter(r => isImportHeld(r) && !r.purged && !isHidden(r.id));

function ensureDirs() {
  for (const d of [cfg.IMAGES_DIR, cfg.LOCAL_VIDEO_DIR || cfg.VIDEO_DIR, cfg.FILES_DIR, cfg.DATA_DIR, cfg.LOGS_DIR]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (_) {}   // a missing cloud drive must not stop startup
  }
  if (!fs.existsSync(cfg.INDEX_FILE)) fs.writeFileSync(cfg.INDEX_FILE, '');
}

/* ---------------- reading the index ---------------- */
// How the file was found at the last load. The index is the only list of what
// every saved file is, so nothing here may leave it emptier than it was.
const UNREADABLE = 'The list of saved files could not be read, so it was left unchanged. Restart WhatsBackUp and try again.';
const WAITING = 'The list of saved files could not be read right now, so nothing was added to it. WhatsBackUp keeps trying by itself.';
const LOAD_AGAIN_MS = 3000;
const BAK_EVERY_MS = 60 * 60 * 1000;   // how old the kept copy may get before a rewrite refreshes it
const LARGER_BYTES = 4096;             // a copy smaller than this is not worth a file of its own
const DAMAGED_KEEP = 500;              // damaged lines held in memory until they are put aside
let loadFailed = '';                   // why the file could not be read; while set, it is never rewritten
let needsNewline = false;              // the file ends in half a line: the next append starts a new one
let indexSound = false;                // the file on disk is a whole, readable index worth keeping a copy of
let damaged = [];                      // lines that would not parse, until they are written to index.damaged.ndjson
let damagedCount = 0;
let recovery = null;                   // set when the index had to be restored: { at, fromCopy, restored, readable, kept }
let reloadFirst = false;               // the restored index is not on the disk yet: nothing may be added to what is there
let reloadTimer = null;                // the copy it is restored from is waited for: tried again by itself
const sideFile = (tail) => cfg.INDEX_FILE.replace(/\.ndjson$/, '') + tail;
const bakFile = () => cfg.INDEX_FILE + '.bak';

const parseRecord = (text) => {
  try { const r = JSON.parse(text); return r && typeof r === 'object' && !Array.isArray(r) ? r : null; } catch (_) { return null; }
};
// One record per line. A line that does not parse is counted and kept as
// evidence instead of vanishing. When a whole record sits behind a torn
// fragment on the same line (an append that followed a write cut short), the
// record is still read.
function parseIndex(raw) {
  const good = [], bad = [];
  let lost = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let rec = parseRecord(line), fragment = '';
    if (!rec) {
      const at = line.lastIndexOf('{"id":');
      if (at > 0) rec = parseRecord(line.slice(at));
      fragment = rec ? line.slice(0, at) : line;
      if (!rec) lost++;
      // Runs of empty bytes say nothing; anything else is kept, cut to a sane length.
      if (bad.length < DAMAGED_KEEP && /[^\0\s]/.test(fragment)) bad.push(fragment.slice(0, 8192));
    }
    if (rec) good.push(rec);
  }
  return { good, bad, lost };
}

// A virus scan or a backup tool can hold a file for a moment at the start.
function readPatiently(file, tries = 5) {
  for (let attempt = 0; ; attempt++) {
    try { return fs.readFileSync(file, 'utf8'); }
    catch (e) {
      if (e && e.code === 'ENOENT') return '';
      if (attempt >= tries) throw e;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } catch (_) {}
    }
  }
}

// The index came back unreadable, or mostly so, or not at all. The copy kept
// from before an earlier rewrite is loaded instead, together with whatever the
// damaged file still held, and the damaged file itself is kept beside it.
function recover(readable, prior, gone, aside) {
  const at = Date.now();
  let kept = '';
  if (!gone) try {
    // Named after the damaged file's own date, so the same damaged file is
    // kept once however many times the app starts on it.
    let stamp = at;
    try { stamp = Math.round(fs.statSync(cfg.INDEX_FILE).mtimeMs) || at; } catch (_) {}
    const bad = sideFile('.bad-' + stamp + '.ndjson');
    if (!fs.existsSync(bad)) fs.copyFileSync(cfg.INDEX_FILE, bad);
    kept = bad;
  } catch (_) {}
  const have = new Set(readable.map((r) => r.id));
  const list = readable.concat(prior.filter((r) => !have.has(r.id)));
  recovery = { at, fromCopy: prior.length > 0, restored: list.length, readable: readable.length, kept, copyAside: aside };
  console.error(aside ? `[store] THE INDEX WAS ${gone ? 'EMPTY OR MISSING' : 'DAMAGED'} and the copy kept beside it could not be read either: it was set aside as ${aside} - ${readable.length} records could be read.${kept ? ' The damaged file is kept as ' + kept + '.' : ''} The saved files themselves are still in the media folder.` : prior.length
    ? `[store] THE INDEX WAS ${gone ? 'EMPTY OR MISSING' : 'DAMAGED'} - ${list.length} records restored from the copy kept beside it (${readable.length} could still be read from the damaged file).${kept ? ' The damaged file is kept as ' + kept + '.' : ''} Items saved since that copy may be missing from the Library; their files are still in the media folder.`
    : `[store] THE INDEX IS DAMAGED and there is no earlier copy to restore from - ${readable.length} records could be read.${kept ? ' The damaged file is kept as ' + kept + '.' : ''} The saved files themselves are still in the media folder.`);
  return list;
}

// Saved a second time after a start that could not read the list, an item has two
// lines. Under one file name that is one file: the later line counts, except
// that an item deleted for good stays deleted, and the other is put aside at
// the next rewrite. Under two names there are two files, and both are kept.
function oncePerFile(list) {
  const held = new Map(), unused = new Set();
  for (const r of list) {
    if (r.id == null) continue;
    const key = r.id + '\0' + r.filename, earlier = held.get(key);
    if (earlier && earlier.purged && !r.purged) { unused.add(r); continue; }
    if (earlier) unused.add(earlier);
    held.set(key, r);
  }
  for (const r of unused) damaged.push(JSON.stringify(r));
  return unused.size ? list.filter((r) => !unused.has(r)) : list;
}

function loadAll(tries = 5) {
  let raw = null, parsed = null, broken = false, prior = [], aside = '';
  clearTimeout(reloadTimer);
  try {
    raw = readPatiently(cfg.INDEX_FILE, tries);
    parsed = parseIndex(raw);
    // An index emptied on purpose is a bare newline, a new one is ''. One that has
    // content but no records, or more damaged lines than good ones, is not that.
    broken = /\S/.test(raw) && (!parsed.good.length || parsed.lost > parsed.good.length);
    if (broken || !raw) {
      const copy = require('./settings').readCopy(bakFile(), (file) => parseIndex(readPatiently(file, tries)).good);
      prior = copy.value || []; aside = copy.aside || '';
    }
  } catch (e) {
    // Locked, or a disk that will not answer. What is in memory stays, and
    // nothing is written over a file that could not be read - an empty
    // index in memory used to be written back as the whole archive. The same
    // goes for a lost or damaged index whose copy cannot be read right now.
    const again = loadFailed && reloadFirst;               // said once while the copy is waited for
    loadFailed = String((e && e.message) || e);
    reloadFirst = raw !== null;
    if (reloadFirst) { reloadTimer = setTimeout(() => { if (loadFailed) loadAll(0); }, LOAD_AGAIN_MS); reloadTimer.unref?.(); }
    if (!again || !reloadFirst) console.error('[store] the index could not be read - what is loaded stays and the file is left alone:', loadFailed);
    return false;
  }
  loadFailed = '';
  reloadFirst = false;
  catalogChanged();
  loadHidden();
  // No file, or one of no bytes at all, beside a copy that holds records is a list that was lost.
  const gone = !raw && (prior.length > 0 || !!aside);
  broken = broken || gone;
  damaged = parsed.bad; damagedCount = parsed.lost;
  needsNewline = raw.length > 0 && !raw.endsWith('\n');
  indexSound = parsed.good.length > 0 && !broken;
  recovery = null;
  if (parsed.lost && !broken) console.warn(`[store] ${parsed.lost} line${parsed.lost === 1 ? '' : 's'} of the index could not be read and ${parsed.lost === 1 ? 'was' : 'were'} skipped`);
  records = broken ? recover(parsed.good, prior, gone, aside) : parsed.good;
  seen.clear();
  byId.clear();
  importIds.clear();
  for (const r of records) seen.add(r.id);
  if (seen.size < records.length) records = oncePerFile(records);
  // Of two files with one id the later is the one looked up, but not one deleted for good.
  for (const r of records) if (!r.purged || (byId.get(r.id)?.purged ?? true)) byId.set(r.id, r);
  for (const r of byId.values()) {
    if (Array.isArray(r.importIds)) for (const key of r.importIds) importIds.set(key, r);
  }
  records.sort((a, b) => b.ts - a.ts);
  if (broken && recovery.fromCopy) {
    try { rewriteIndex(); } catch (e) { reloadFirst = true; console.error('[store] the restored index could not be written back yet:', e.message); }
  }
  return true;
}

// For the health line: whether the index is whole, and one plain sentence
// when it is not.
function health() {
  let message = '';
  if (loadFailed && reloadFirst) message = 'The list of saved files could not be read, and its backup copy cannot be opened right now. Nothing was changed. WhatsBackUp keeps trying by itself; until then nothing new is saved.';
  else if (loadFailed) message = 'The list of saved files could not be read. Nothing was changed - restart WhatsBackUp.';
  else if (recovery && recovery.fromCopy) message = 'The list of saved files was damaged and was restored from an earlier copy. The newest items may be missing from the Library - their files are still in the media folder.';
  else if (recovery && recovery.copyAside) message = 'The list of saved files was damaged and its backup copy could not be read. Nothing was deleted: both are kept in the data folder, and the files themselves are still in the media folder.';
  else if (recovery) message = 'The list of saved files was damaged and no earlier copy was found. The files themselves are still in the media folder.';
  else if (damagedCount) message = damagedCount === 1 ? 'One entry in the list of saved files could not be read.' : damagedCount + ' entries in the list of saved files could not be read.';
  return { ok: !loadFailed && !recovery, records: records.length, damagedLines: damagedCount, loadFailed, recovered: recovery ? { ...recovery } : null, message };
}

function has(id) { return seen.has(id); }
function get(id) { return byId.get(id) || null; }
// Every record held, set-aside ones included — for maintenance, which has to
// see the whole index and must take it from here rather than parse the file
// itself (this read survives a damaged line; a parse of its own did not).
const everyRecord = () => records.slice();
// Whether any record, set aside or not, is already saved under this name.
const hasFilename = (name) => filenameIndex().has(name);
const listed = (r) => !hidden.has(r.id) && !r.purged && !isImportHeld(r);
// The first listed record a test accepts, without copying or sorting the index.
const findRecord = (test) => records.find((r) => listed(r) && test(r)) || null;
// The same by file name, for the media routes, which ask once per request.
function findByFilename(name, test) {
  const hit = filenameIndex().get(name);
  if (!hit) return null;
  const accepts = (r) => listed(r) && (!test || test(r));
  if (Array.isArray(hit)) return hit.find(accepts) || null;
  return accepts(hit) ? hit : null;
}

/* ---------------- writing the index ---------------- */
// Lines that could not be read are written to a file of their own at the
// moment a rewrite would otherwise erase them.
function keepDamagedLines() {
  if (!damaged.length) return;
  try { fs.appendFileSync(sideFile('.damaged.ndjson'), damaged.join('\n') + '\n'); }
  catch (e) { console.warn('[store] damaged index lines could not be put aside:', e.message); }
  damaged = [];
}
// A copy much larger than the list holds entries the list has lost, or that were
// cleared from it. It is not known which, so before the copy is replaced its
// lines go to one file of their own, added to those of an earlier time.
function keepLargerCopy(bak) {
  const file = sideFile('.larger.ndjson'), lines = (name) => fs.readFileSync(name, 'utf8').split('\n').filter((l) => l.trim());
  let held = [];
  try { held = lines(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const known = new Set(held), copy = lines(bak), more = copy.filter((l) => !known.has(l));
  if (!more.length) return;
  const fd = fs.openSync(file + '.tmp', 'w');
  try { fs.writeFileSync(fd, held.concat(more).join('\n') + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(file + '.tmp', file);
  console.warn(`[store] the earlier copy of the index (${copy.length} entries) is much larger than the index is now, so its entries were kept in ${file}`);
}
// The file about to be replaced is kept as index.ndjson.bak - at most once an
// hour, and only when it was read as a whole index, so a damaged or emptied
// file never takes the place of a good copy.
function keepPreviousCopy() {
  if (!indexSound) return;
  const bak = bakFile();
  try {
    let at = 0;
    try { at = fs.statSync(bak).mtimeMs; } catch (_) {}
    const age = Date.now() - at;
    if (at && age >= 0 && age < BAK_EVERY_MS) return;
    const held = at ? fs.statSync(bak).size : 0;
    if (held > LARGER_BYTES && held > 2 * fs.statSync(cfg.INDEX_FILE).size) keepLargerCopy(bak);
    fs.copyFileSync(cfg.INDEX_FILE, bak + '.tmp');
    const now = new Date();
    try { fs.utimesSync(bak + '.tmp', now, now); } catch (_) {}   // a copy keeps the original's date on Windows
    fs.renameSync(bak + '.tmp', bak);
  } catch (e) { console.warn('[store] the previous copy of the index could not be kept:', e.message); }
}

// The one way the index is written anew: oldest first, to a temporary file
// that is flushed to the disk and only then takes the index's place. Without
// the flush a power cut shortly after could leave the new name pointing at
// data that never reached the disk - an index of nothing.
function rewriteIndex() {
  if (loadFailed) {
    byName = cachedCounts = cachedList = null;
    throw new Error(UNREADABLE);
  }
  catalogChanged();
  const tmp = cfg.INDEX_FILE + '.tmp';
  const body = records.slice().sort((a, b) => a.ts - b.ts).map((r) => JSON.stringify(r)).join('\n') + '\n';
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeFileSync(fd, body); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  keepDamagedLines();
  keepPreviousCopy();
  fs.renameSync(tmp, cfg.INDEX_FILE);
  needsNewline = false;
  reloadFirst = false;
  indexSound = records.length > 0;
}

function addRecord(rec) {
  // One new line in an empty or damaged file would make it look like a whole,
  // short list at the next start, and the copy beside it would not be used.
  if (reloadFirst && loadFailed && require('./settings').copyRefused(bakFile())) throw new Error(WAITING);
  if (reloadFirst && (!loadAll(loadFailed ? 0 : 5) || reloadFirst)) throw new Error(loadFailed ? WAITING : UNREADABLE);
  if (seen.has(rec.id)) return false;
  // A failed append must remain retryable; never mark an unsaved row as held.
  // After a torn line (or a failed append, which may have left part of one)
  // the record starts on a line of its own, or it would be glued to the
  // fragment and lost with it at the next start.
  try { fs.appendFileSync(cfg.INDEX_FILE, (needsNewline ? '\n' : '') + JSON.stringify(rec) + '\n'); }
  catch (e) { needsNewline = true; throw e; }
  needsNewline = false;
  seen.add(rec.id);
  byId.set(rec.id, rec);
  records.push(rec);
  catalogChanged(rec);
  if (!rec.sample && listed(rec) && typeof process !== 'undefined' && process.parentPort) require('./desktop-events').report('file');
  return true;
}

function listRecords({ kind, since, direction, chat } = {}) {
  if (!kind && !since && !direction && !chat) {
    // Callers sort and splice their own copies. Only the private snapshot is
    // reused, and it retains references to records already in the index.
    cachedList ||= records.filter(listed).sort((a, b) => b.ts - a.ts);
    return cachedList.slice();
  }
  const q = chat ? chat.toLowerCase() : null;
  const out = records.filter((r) => {
    if (!listed(r)) return false;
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

function countRecord(totals, r) {
  totals.total++;
  if (r.kind === 'image') totals.images++;
  else if (r.kind === 'video') totals.videos++;
}
function counts() {
  if (!cachedCounts) {
    cachedCounts = { images: 0, videos: 0, total: 0 };
    for (const r of records) if (listed(r)) countRecord(cachedCounts, r);
  }
  return { ...cachedCounts };
}

/* ---------------- chat names ---------------- */
// The index is append-only, so a name learned later is written by rewriting
// the file once. The chat a WhatsApp record belongs to sits between
// underscores in its id (true_<chat>_<message>, false_<group>_<message>_<author>),
// so it is read off the id once per record: naming a thousand chats is one
// pass over the records and one rewrite, not a thousand of each.
const isWhatsApp = (r) => !r.source || r.source === 'whatsapp';
const numberish = (s) => /^[+\d][\d\s()+\-]{5,}$/.test(String(s || '').trim());
// Accepts [{ chatId, name }], [[chatId, name]], a Map or a plain object.
function chatNames(pairs) {
  const names = new Map();
  const put = (id, name) => { if (id && name) names.set(String(id), String(name)); };
  if (!pairs) return names;
  if (Array.isArray(pairs)) { for (const p of pairs) { if (Array.isArray(p)) put(p[0], p[1]); else if (p) put(p.chatId || p.id, p.name); } }
  else if (typeof pairs.forEach === 'function' && typeof pairs.get === 'function') pairs.forEach((name, id) => put(id, name));
  else if (typeof pairs === 'object') for (const id of Object.keys(pairs)) put(id, pairs[id]);
  return names;
}
function nameChats(pairs, wants) {
  const names = chatNames(pairs);
  if (!names.size) return 0;
  const odd = [...names].filter(([id]) => id.includes('_'));   // an id with an underscore of its own: looked for the old way
  let changed = 0;
  for (const r of records) {
    const id = String(r.id), parts = id.split('_');
    let name;
    for (let i = 1; i < parts.length - 1 && name === undefined; i++) name = names.get(parts[i]);
    if (name === undefined) for (const [chatId, n] of odd) if (id.includes('_' + chatId + '_')) { name = n; break; }
    if (name !== undefined && wants(r, name)) { r.chat = name; changed++; }
  }
  if (changed) rewriteIndex();
  return changed;
}
// Every photo of these chats shown under its current name, whatever it was
// saved as. One rewrite for the whole list, none when nothing changed.
const retitleChats = (pairs) => nameChats(pairs, (r, name) => r.chat !== name && isWhatsApp(r));
function retitleChat(chatId, name) { return chatId && name ? retitleChats([[chatId, name]]) : 0; }
// Only records still called "unknown" that belong to the chat are touched.
function renameChat(chatId, name) { return nameChats([[chatId, name]], (r, to) => r.chat === 'unknown' && to !== 'unknown'); }
// Many chats named at once. A record still called "unknown" always takes the
// name; one saved under another name takes it too, unless the new name is only
// a phone number - a number never replaces a real name.
function renameChats(pairs, { onlyUnknown = false } = {}) {
  return nameChats(pairs, (r, name) => r.chat !== name && (r.chat === 'unknown' || (!onlyUnknown && isWhatsApp(r) && !numberish(name))));
}

// Records taken out for good — the one case the append-only index is
// rewritten with something missing. Used where a record should never have
// existed (the same picture saved twice), not for anything a person might
// want back: that is what quarantine is for.
function removeRecords(ids) {
  if (loadFailed) throw new Error(UNREADABLE);
  const drop = new Set(ids);
  const before = records.length;
  records = records.filter((r) => !drop.has(r.id));
  if (records.length === before) return 0;
  for (const [alias, row] of importIds) if (drop.has(row.id)) importIds.delete(alias);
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
  // The index cannot be rewritten while it is unreadable; renaming the file
  // anyway would leave the index pointing at a name that no longer exists.
  if (loadFailed) return false;
  const from = path.join(dir, rec.filename), to = path.join(dir, newName);
  if (!fs.existsSync(from) || fs.existsSync(to)) return false;
  fs.renameSync(from, to);
  rec.filename = newName;
  rec.serve = rec.serve ? rec.serve.replace(/[^/]+$/, encodeURIComponent(newName)) : rec.serve;
  rewriteIndex();
  return true;
}

// Items deleted for good in Clean up. The line stays, so the same item is
// never imported again, but it loses its caption and file title and is left
// out of every list - whatever happens to the set-aside list beside it.
function markPurged(ids) {
  const at = Date.now();
  let changed = 0;
  for (const id of ids || []) {
    const r = byId.get(id);
    if (!r || r.purged) continue;
    r.purged = at;
    if (r.caption) r.caption = '';
    if (r.docName) r.docName = '';
    changed++;
  }
  if (changed) rewriteIndex();
  return changed;
}

// Fields changed on several records, the index rewritten once:
// [{ id, field: value, ... }].
function updateRecords(patches) {
  let changed = 0;
  const undo = [];
  for (const patch of patches || []) {
    const r = patch && byId.get(patch.id);
    if (!r) continue;
    let touched = false;
    for (const key of Object.keys(patch)) {
      if (key === 'id' || r[key] === patch[key]) continue;
      undo.push([r, key, Object.hasOwn(r, key), r[key]]);
      r[key] = patch[key]; touched = true;
    }
    if (touched) changed++;
  }
  try { if (changed) rewriteIndex(); }
  catch (error) {
    // Keep the visible decision in sync with disk, even with several
    // patches for the same record in this batch.
    for (const [r, key, present, previous] of undo.reverse()) {
      if (present) r[key] = previous;
      else delete r[key];
    }
    throw error;
  }
  return changed;
}
// One field learned later (a file's hash, say). Held in memory at once and
// written with the next rewrite, at most a few seconds on, so a pass that
// fills in hundreds of them rewrites the index once.
let fieldTimer = null;
function flushFields() {
  if (!fieldTimer) return;
  clearTimeout(fieldTimer);
  fieldTimer = null;
  try { rewriteIndex(); } catch (e) { console.error('[store] a learned detail could not be written to the index:', e.message); }
}
function setField(id, field, value) {
  const r = byId.get(id);
  if (!r || field === 'id' || r[field] === value) return false;
  r[field] = value;
  // Membership, ordering or kind may already differ before the delayed flush.
  if (field === 'ts') cachedList = null;
  if (['alsoFrom', 'gmailAsset', 'importScreen', 'importKept', 'purged', 'kind', 'source'].includes(field)) {
    cachedList = cachedCounts = null;
  }
  if (field === 'filename') byName = null;
  if (!fieldTimer) {
    fieldTimer = setTimeout(flushFields, 3000);
    if (fieldTimer.unref) fieldTimer.unref();
  }
  return true;
}

module.exports = { renameChat, retitleChat, renameChats, retitleChats, retitleMany: retitleChats,
  ensureDirs, loadAll, has, get, everyRecord, hasFilename, findRecord, findByFilename,
  addRecord, rememberImport, importMatch, removeRecords, clearCaptions, renameFile, markPurged, updateRecords, setField, flushFields,
  listRecords, counts, catalogRevision, stableCatalogRevision, addedSince, health, hide, unhide, hiddenIds, isHidden, isImportHeld, heldImports };

'use strict';
// The archive's own records, copied to the cloud folder.
//
// Pictures, videos and files are mirrored to the cloud folder by backup.js.
// What was not: the conversations themselves (messages.db, which also holds
// contacts, labels, topics and transcripts) and the index that says which
// file belongs to which chat. Lose the PC and the media survived as a heap
// of files, with every word and all of the order gone.
//
// When "Keep a copy of conversations in the cloud folder" is on, once a day:
//   <cloud folder>/Archive data/conversations.db   (+ conversations.previous.db)
//   <cloud folder>/Archive data/index.ndjson       (+ index.previous.ndjson)
//   <cloud folder>/Archive data/library.json, quarantine.json, quarantine-manifest.ndjson
//   <cloud folder>/Archive data/READ ME.txt
// Off by default: message text leaves this PC only when asked to. Settings
// are never copied (they hold the encrypted keys, which only this PC can read).
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const settings = require('./settings');
const messages = require('./messages');
const store = require('./store');

const FOLDER = 'Archive data';
const NAMES = ['conversations.db', 'index.ndjson', 'library.json', 'quarantine.json', 'quarantine-manifest.ndjson'];
const EVERY_MS = 24 * 3600 * 1000;
const CHECK_MS = 30 * 60 * 1000;
const FIRST_CHECK_MS = 3 * 60 * 1000;
const RETRY_AFTER_FAIL_MS = 6 * 3600 * 1000;   // a failed daily copy is tried again after this, not every half hour
const ROTATE_AFTER_MS = 20 * 3600 * 1000;      // the copy in the cloud becomes ".previous" only once it is this old
const KEEP_LARGER_MS = 30 * 24 * 3600 * 1000;  // how long a much larger copy, replaced on purpose, stays the previous one
const INDEX_GUARD_BYTES = 64 * 1024;

const state = { running: false, lastAt: 0, lastError: null, failedAt: 0, bytes: 0, files: 0 };
let timer = null;

const log = (...a) => console.log('[archive-backup]', ...a);
const targetDir = () => (cfg.CLOUD_ROOT ? path.join(cfg.CLOUD_ROOT, FOLDER) : null);
const enabled = () => !!settings.read().backupConversations;
const previousOf = (file) => file.replace(/(\.[^.\\/]+)$/, '.previous$1');
const replacedOf = (file) => file.replace(/(\.[^.\\/]+)$/, '.replaced$1');
const sizeOf = async (file) => { try { return (await fs.promises.stat(file)).size; } catch (_) { return 0; } };
// The same, but a drive that does not answer is not a file of nothing.
const heldBytes = async (file) => { try { return (await fs.promises.stat(file)).size; } catch (e) { if (e.code === 'ENOENT') return 0; throw e; } };

// A consistent copy of the live database. The online backup reads it page by
// page without holding the engine up; VACUUM INTO is the fallback where the
// runtime does not offer one.
async function snapshotDatabase(file) {
  await fs.promises.rm(file, { force: true });
  const db = messages.handle();
  const sqlite = require('node:sqlite');
  if (typeof sqlite.backup === 'function') await sqlite.backup(db, file, { rate: 2000 });
  else db.exec("VACUUM INTO '" + file.replace(/'/g, "''") + "'");
}

// Held files stay on this PC, including their names and email details. Read
// one generation of the index up to its original length so new appends wait
// until the next copy. Filter locally, before staging anything in the cloud.
async function snapshotIndex(live, file) {
  const input = await fs.promises.open(live, 'r');
  async function* rows() {
    const { size } = await input.stat();
    if (!size) return;
    let batch = '';
    for await (const line of input.readLines({ end: size - 1 })) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); }
      catch (_) { throw new Error('The list of saved files has a damaged line. The cloud copy was left unchanged.'); }
      if (store.isImportHeld(rec)) continue;
      batch += line + '\n';
      if (batch.length >= 256 * 1024) { yield batch; batch = ''; }
    }
    if (batch) yield batch;
  }
  try { await fs.promises.writeFile(file, rows()); }
  finally { await input.close(); }
}

// Every new copy is first written beside the old one ("staged"); only when
// all of them came out whole does any take its final name. A copy that fails
// half way therefore changes nothing in the cloud folder.
async function stage(src, dest) {
  const part = dest + '.whatsbackup-part';
  await fs.promises.copyFile(src, part);
  if (await sizeOf(part) !== await sizeOf(src)) { await fs.promises.rm(part, { force: true }); throw new Error('the copy of ' + path.basename(dest) + ' came out incomplete'); }
  // A copy keeps the original's date on Windows. The cloud copy's date is what
  // place() reads as "made today", so it is set to now.
  try { const now = new Date(); await fs.promises.utimes(part, now, now); } catch (_) {}
  return part;
}
// A virus scan or a sync client can hold a file for a moment.
async function rename(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { return await fs.promises.rename(from, to); }
    catch (e) {
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
// A rename takes the place of the file that has the name, so there is no
// moment without a copy. Some drives do not allow that, nor does Windows while
// another program has that file open: then it is moved to a name of its own
// (".replaced") until the new one is there. Stopped in between, the next run
// finds it under that name - see settle().
async function replace(from, to) {
  try { return await rename(from, to); }
  catch (e) {
    const side = replacedOf(to);
    try { if (!await heldBytes(to)) throw e; await rename(to, side); } catch (_) { throw e; }
    try { await rename(from, to); }
    catch (_) { try { await rename(side, to); } catch (_) {} throw e; }
    await fs.promises.rm(side, { force: true }).catch(() => {});
  }
}
async function settle(file) {
  const side = replacedOf(file);
  if (!await heldBytes(side)) return;
  if (await heldBytes(file)) await fs.promises.rm(side, { force: true });
  else await rename(side, file);
}
// The copy it replaces is kept as ".previous" when it is a day old, so there
// are always two days - a second run on the same day (or "Copy now" pressed
// twice) replaces today's copy and leaves yesterday's alone. A much larger
// copy being replaced on purpose is kept, and stays the previous one for a
// month or until the archive has grown back. It is put back when the drive fails.
async function place(part, dest) {
  const previous = previousOf(dest);
  let old = null, larger = false, aside = false;
  try { old = await fs.promises.stat(dest); } catch (_) {}
  if (old && old.size) {
    try { const p = await fs.promises.stat(previous); larger = p.size > INDEX_GUARD_BYTES && p.size > 2 * old.size && Date.now() - p.mtimeMs < KEEP_LARGER_MS; } catch (_) {}
    const aged = Date.now() - old.mtimeMs >= ROTATE_AFTER_MS;
    const shrinking = old.size > 2 * (await sizeOf(part));
    if ((aged || shrinking) && !larger) { await replace(dest, previous); aside = true; }
  }
  try { await replace(part, dest); }
  catch (e) {
    if (aside) { try { await rename(previous, dest); } catch (_) {} }
    throw e;
  }
  return sizeOf(dest);
}

const READ_ME = [
  'WhatsBackUp — archive data',
  '',
  'conversations.db   every saved message, contact, AI label, topic and transcript',
  'index.ndjson       which saved picture, video or file belongs to which chat',
  'library.json       favourites and saved views',
  'quarantine*        what was set aside in Clean up',
  '*.previous.*       the copy from the day before',
  '',
  'To put them back on a new PC: install WhatsBackUp, quit it completely (tray icon → Quit),',
  'then copy conversations.db to %LOCALAPPDATA%\\WhatsBackUp\\data\\messages.db',
  '(delete messages.db-wal and messages.db-shm there if present), and index.ndjson and',
  'library.json into the same folder. Start the app again and point it at this cloud folder.',
  '',
].join('\r\n');

async function run({ force = false, reason = 'manual' } = {}) {
  if (state.running) return { ok: false, error: 'A copy is already being made.' };
  const dir = targetDir();
  if (!dir) return { ok: false, error: 'Choose a cloud folder first.' };
  try { if (!(await fs.promises.stat(cfg.CLOUD_ROOT)).isDirectory()) throw new Error(); }
  catch (_) { if (typeof process !== 'undefined' && process.parentPort) require('./desktop-events').report('issueCopy'); state.lastError = 'The cloud folder is not reachable right now.'; return { ok: false, error: state.lastError }; }

  state.running = true;
  const snap = path.join(cfg.DATA_DIR, 'archive-backup-snapshot.db');
  const temps = [snap], parts = [];
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    for (const name of NAMES) for (const file of [path.join(dir, name), previousOf(path.join(dir, name))]) await settle(file);
    await snapshotDatabase(snap);
    // A nearly empty archive must not replace a full one: that is what a
    // fresh install on a new PC would do to the very copy it should be
    // restored from.
    const have = await sizeOf(path.join(dir, 'conversations.db'));
    const mine = await sizeOf(snap);
    if (!force && have > 1024 * 1024 && mine < have / 2) {
      throw new Error('The copy in the cloud folder is much larger than this archive, so it was left as it is. If this PC is the one to keep, use "Copy now" to replace it.');
    }
    // The live files are copied aside first, so what is checked and sent is
    // one still file - a capture appending to the index meanwhile used to make
    // the copy "come out incomplete" after the database had already been moved.
    const plan = [{ src: snap, name: 'conversations.db' }];
    let quarantineLog = null;
    try { quarantineLog = path.join(require('./paths').APP_HOME, 'quarantine', 'manifest.ndjson'); } catch (_) {}
    const extra = [['index.ndjson', path.join(cfg.DATA_DIR, 'index.ndjson')], ['library.json', path.join(cfg.DATA_DIR, 'library.json')],
      ['quarantine.json', path.join(cfg.DATA_DIR, 'quarantine.json')], ['quarantine-manifest.ndjson', quarantineLog]];
    for (const [name, live] of extra) {
      if (!live || !(await sizeOf(live))) continue;
      const still = path.join(cfg.DATA_DIR, 'archive-backup-' + name);
      temps.push(still);
      if (name === 'index.ndjson') await snapshotIndex(live, still);
      else await fs.promises.copyFile(live, still);
      plan.push({ src: still, name });
    }
    // The same for the index: a cut-down list of files must not replace a
    // whole one in the cloud.
    const index = plan.find((p) => p.name === 'index.ndjson');
    const haveIndex = await sizeOf(path.join(dir, 'index.ndjson'));
    const mineIndex = index ? await sizeOf(index.src) : 0;
    if (!force && haveIndex > INDEX_GUARD_BYTES && mineIndex < haveIndex / 2) {
      throw new Error('The list of saved files in the cloud folder is much larger than the one on this PC, so it was left as it is. If this PC is the one to keep, use "Copy now" to replace it.');
    }
    for (const p of plan) { const dest = path.join(dir, p.name); parts.push(await stage(p.src, dest)); p.dest = dest; }
    let bytes = 0, files = 0;
    for (let i = 0; i < plan.length; i++) { bytes += await place(parts[i], plan[i].dest); parts[i] = null; files++; }
    await fs.promises.writeFile(path.join(dir, 'READ ME.txt'), READ_ME);
    Object.assign(state, { lastAt: Date.now(), lastError: null, failedAt: 0, bytes, files });
    try { settings.write({ lastArchiveBackupAt: state.lastAt }); } catch (_) {}
    log(`conversations and index copied to ${dir} (${Math.round(bytes / 1048576)} MB, ${reason})`);
    return { ok: true, at: state.lastAt, bytes, files, dir };
  } catch (e) {
    state.lastError = String((e && e.message) || e);
    state.failedAt = Date.now();
    console.warn('[archive-backup] not copied:', state.lastError);
    return { ok: false, error: state.lastError };
  } finally {
    state.running = false;
    if (typeof process !== 'undefined' && process.parentPort) require('./desktop-events').report(state.lastError ? 'issueCopy' : 'archive');
    for (const f of [...temps, ...parts]) { if (f) { try { await fs.promises.rm(f, { force: true }); } catch (_) {} } }
  }
}

function status() {
  const s = settings.read();
  return {
    enabled: !!s.backupConversations,
    configured: !!cfg.CLOUD_ROOT,
    dir: targetDir(),
    running: state.running,
    lastAt: state.lastAt || s.lastArchiveBackupAt || 0,
    lastError: state.lastError,
    bytes: state.bytes,
  };
}

// Daily, checked every half hour so a PC that slept through the hour still
// gets its copy the same day.
async function check() {
  try {
    if (!enabled() || state.running || !cfg.CLOUD_ROOT) return;
    const last = state.lastAt || settings.read().lastArchiveBackupAt || 0;
    if (Date.now() - last < EVERY_MS) return;
    if (state.failedAt && Date.now() - state.failedAt < RETRY_AFTER_FAIL_MS) return;
    await run({ reason: 'daily' });
  } catch (e) { console.warn('[archive-backup] check failed:', e.message); }
}

function init() {
  if (timer) return;
  const first = setTimeout(check, FIRST_CHECK_MS);
  timer = setInterval(check, CHECK_MS);
  if (first.unref) first.unref();
  if (timer.unref) timer.unref();
}

module.exports = { init, run, status, check, FOLDER };

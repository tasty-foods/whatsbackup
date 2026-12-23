'use strict';
// Status Studio's memory, in the same SQLite file as everything else — one
// file, one WAL, one thing to back up. Three tables: what to post and when
// (slots), what is waiting to be posted (queue), and what actually happened
// (history — which is also the rotation state and the rate-cap ledger, so
// those can never disagree with the record).
const messages = require('../messages');

let ready = false;

function db() {
  const handle = messages.handle();
  if (!ready) {
    handle.exec(`
      CREATE TABLE IF NOT EXISTS status_slots(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,                -- 'daily' | 'weekly' | 'interval'
        at TEXT,                           -- 'HH:MM' for daily/weekly
        weekday INTEGER,                   -- 0=Sunday … 6=Saturday, for weekly
        every_hours INTEGER,               -- for interval
        source TEXT NOT NULL,              -- 'queue' | 'folder' | 'album' | 'ai'
        config_json TEXT,                  -- album id, template, ai overrides
        enabled INTEGER DEFAULT 1,
        next_run_at INTEGER,
        last_run_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS status_queue(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,                -- 'text' | 'image' | 'video'
        body TEXT NOT NULL,                -- the text itself, or a file path
        caption TEXT,
        template TEXT,                     -- card template for text posts
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS status_history(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        slot_id INTEGER,                   -- null for manual / test posts
        source TEXT,
        source_ref TEXT,                   -- record id for album rotation, path for folder
        type TEXT,
        body TEXT,
        caption TEXT,
        card_file TEXT,                    -- rendered card / copied media, for the history thumbnail
        ok INTEGER NOT NULL,
        dry INTEGER DEFAULT 0,
        error TEXT,
        wa_msg_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_status_hist_at ON status_history(at);
      CREATE TABLE IF NOT EXISTS status_seen_files(
        path TEXT PRIMARY KEY,
        mtime INTEGER NOT NULL,
        size INTEGER NOT NULL,
        posted_at INTEGER NOT NULL
      );
    `);
    // Columns added after the first release. ALTER is cheap and idempotent here.
    const cols = handle.prepare('PRAGMA table_info(status_queue)').all().map((c) => c.name);
    if (!cols.includes('record_id')) handle.exec('ALTER TABLE status_queue ADD COLUMN record_id TEXT');     // the gallery item, so its file can be found again
    if (!cols.includes('failed_at')) handle.exec('ALTER TABLE status_queue ADD COLUMN failed_at INTEGER');  // set aside: could not be posted
    if (!cols.includes('fail_reason')) handle.exec('ALTER TABLE status_queue ADD COLUMN fail_reason TEXT');
    ready = true;
  }
  return handle;
}

/* ---------------- slots ---------------- */
// What a schedule may hold. These fields are shown in the Status view, so
// nothing free-form is stored: fixed words, a clock time, small whole numbers
// and a short list of capped settings.
const KINDS = ['daily', 'weekly', 'interval'];
const SOURCES = ['queue', 'folder', 'album', 'ai'];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const invalid = () => { throw new Error('That schedule is not valid.'); };
const whole = (v, lo, hi) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) invalid();
  return n;
};
const stamp = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
function cleanConfig(c) {
  const src = c && typeof c === 'object' ? c : {};
  const out = {};
  for (const [key, max] of [['albumId', 80], ['albumName', 80], ['prompt', 2000], ['caption', 700], ['footer', 120]]) {
    if (src[key] != null && src[key] !== '' && typeof src[key] !== 'object') out[key] = String(src[key]).slice(0, max);
  }
  if (typeof src.template === 'string' && /^[a-z0-9_-]{1,24}$/i.test(src.template)) out.template = src.template;
  return out;
}
function cleanSlot(s) {
  if (!s || !KINDS.includes(s.kind) || !SOURCES.includes(s.source)) invalid();
  const at = typeof s.at === 'string' && HHMM.test(s.at) ? s.at : null;
  if (s.kind !== 'interval' && !at) invalid();
  return {
    kind: s.kind, source: s.source, at,
    weekday: whole(s.weekday, 0, 6),
    everyHours: whole(s.everyHours != null ? s.everyHours : s.every_hours, 1, 168),
    config: cleanConfig(s.config),
  };
}

function listSlots() {
  return db().prepare('SELECT * FROM status_slots ORDER BY id').all()
    .map((r) => ({ ...r, config: safeParse(r.config_json) }));
}
function getSlot(id) {
  const r = db().prepare('SELECT * FROM status_slots WHERE id = ?').get(id);
  return r ? { ...r, config: safeParse(r.config_json) } : null;
}
function addSlot(s) {
  const c = cleanSlot(s);
  const r = db().prepare(`INSERT INTO status_slots(kind, at, weekday, every_hours, source, config_json, enabled, next_run_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(c.kind, c.at, c.weekday, c.everyHours,
      c.source, JSON.stringify(c.config), s.enabled === false ? 0 : 1, stamp(s.nextRunAt), Date.now());
  return Number(r.lastInsertRowid);
}
function updateSlot(id, patch) {
  const cur = getSlot(id);
  if (!cur) return false;
  const merged = { ...cur, ...patch };
  let row = {
    kind: merged.kind, at: merged.at || null, weekday: merged.weekday == null ? null : merged.weekday,
    everyHours: merged.everyHours || merged.every_hours || null, source: merged.source,
    config: patch.config || cur.config || {},
  };
  // Only a change to the schedule itself is checked, and then the whole row
  // after merging. The scheduler's own bookkeeping (next run, last run) must
  // keep working on a row that an older version saved unchecked.
  if (['kind', 'at', 'weekday', 'everyHours', 'every_hours', 'source', 'config'].some((k) => k in patch)) row = cleanSlot(row);
  db().prepare(`UPDATE status_slots SET kind=?, at=?, weekday=?, every_hours=?, source=?, config_json=?, enabled=?, next_run_at=?, last_run_at=? WHERE id=?`)
    .run(row.kind, row.at, row.weekday, row.everyHours, row.source,
      JSON.stringify(row.config),
      merged.enabled ? 1 : 0,
      stamp(patch.nextRunAt !== undefined ? patch.nextRunAt : cur.next_run_at),
      stamp(patch.lastRunAt !== undefined ? patch.lastRunAt : cur.last_run_at),
      id);
  return true;
}
const deleteSlot = (id) => { db().prepare('DELETE FROM status_slots WHERE id=?').run(id); };

/* ---------------- queue ---------------- */
// Everything in the queue, including items that were set aside because they
// could not be posted (failed_at and fail_reason say when and why).
function listQueue() {
  return db().prepare('SELECT * FROM status_queue ORDER BY position, id').all();
}
// The row that already holds this photo or video, if there is one.
function findQueued(item) {
  const type = String((item && item.type) || '');
  const recordId = item && (item.recordId || item.record_id);
  const body = item && item.body ? String(item.body) : '';
  if (!recordId && !body) return null;
  return db().prepare('SELECT * FROM status_queue WHERE type = ? ORDER BY position, id').all(type)
    .find((r) => (recordId && r.record_id === String(recordId)) || (body && r.body === body)) || null;
}
function enqueue(item) {
  const recordId = item.recordId || item.record_id || null;
  const body = item.body == null ? '' : String(item.body);
  // The same photo or video queued twice would go out twice, so a second
  // request answers with the row that is already there. Queueing it again
  // after it was set aside gives it another try. Text is left alone:
  // repeating a text can be intended.
  if (item.type !== 'text') {
    const same = findQueued({ type: item.type, recordId, body });
    if (same) {
      if (same.failed_at) {
        db().prepare('UPDATE status_queue SET failed_at=NULL, fail_reason=NULL, body=?, record_id=COALESCE(?, record_id) WHERE id=?')
          .run(body || same.body, recordId == null ? null : String(recordId), same.id);
      }
      return Number(same.id);
    }
  }
  const max = db().prepare('SELECT COALESCE(MAX(position), 0) AS p FROM status_queue').get().p;
  const r = db().prepare('INSERT INTO status_queue(type, body, caption, template, position, created_at, record_id) VALUES (?,?,?,?,?,?,?)')
    .run(item.type, body, item.caption || null, item.template || null, max + 1, Date.now(), recordId == null ? null : String(recordId));
  return Number(r.lastInsertRowid);
}
// The next item to post. Items that were set aside are skipped until they are
// retried or removed, so one unusable item cannot hold up the rest.
const dequeue = () => db().prepare('SELECT * FROM status_queue WHERE failed_at IS NULL ORDER BY position, id LIMIT 1').get() || null;
const removeQueued = (id) => { db().prepare('DELETE FROM status_queue WHERE id=?').run(id); };
const failQueued = (id, reason) => {
  db().prepare('UPDATE status_queue SET failed_at=?, fail_reason=? WHERE id=?').run(Date.now(), String(reason || 'Could not be posted.').slice(0, 300), id);
};
const retryQueued = (id) => { db().prepare('UPDATE status_queue SET failed_at=NULL, fail_reason=NULL WHERE id=?').run(id); };
function reorderQueue(ids) {
  const stmt = db().prepare('UPDATE status_queue SET position=? WHERE id=?');
  ids.forEach((id, i) => stmt.run(i + 1, id));
}

/* ---------------- history: the log, the caps, the rotation state ---------------- */
// What a post is recorded as from just before it is sent until WhatsApp
// answers, so it is also what a post cut off half-way stays recorded as.
const UNCONFIRMED = 'WhatsApp did not confirm this post in time. It may have gone out - check your status before trying it again.';
// Everything fn writes, or nothing of it.
function together(fn) {
  const h = db();
  h.exec('SAVEPOINT status_attempt');
  try { fn(); h.exec('RELEASE status_attempt'); }
  catch (e) { try { h.exec('ROLLBACK TO status_attempt; RELEASE status_attempt'); } catch (_) {} throw e; }
}
function addHistory(h) {
  const r = db().prepare(`INSERT INTO status_history(at, slot_id, source, source_ref, type, body, caption, card_file, ok, dry, error, wa_msg_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(h.at || Date.now(), h.slotId || null, h.source || null, h.sourceRef || null, h.type || null,
      h.body == null ? null : String(h.body).slice(0, 2000), h.caption || null, h.cardFile || null,
      h.ok ? 1 : 0, h.dry ? 1 : 0, h.error || null, h.waMsgId || null);
  return Number(r.lastInsertRowid);
}
// The outcome of a line that was written before the post was sent.
function updateHistory(id, h) {
  db().prepare('UPDATE status_history SET ok=?, error=?, wa_msg_id=? WHERE id=?').run(h.ok ? 1 : 0, h.error || null, h.waMsgId || null, id);
}
const listHistory = (limit) => db().prepare('SELECT * FROM status_history ORDER BY at DESC LIMIT ?').all(limit || 50);
// The thumbnail copy an earlier line made for this file, if any.
function lastCardFor(body) {
  const r = db().prepare('SELECT card_file FROM status_history WHERE body = ? AND card_file IS NOT NULL ORDER BY at DESC, id DESC LIMIT 1').get(String(body));
  return r ? r.card_file : null;
}

// "Skipped" lines are notes, not posts. They are dropped after 30 days, and a
// run of the same note for the same schedule (an older version wrote one a
// minute) is cut down to its last line, so real posts stay in view.
function pruneHistory({ days = 30, now = Date.now() } = {}) {
  const h = db();
  const old = h.prepare("DELETE FROM status_history WHERE type='skip' AND at < ?").run(now - days * 86400000);
  const repeats = h.prepare(`DELETE FROM status_history WHERE type='skip' AND EXISTS (
      SELECT 1 FROM status_history n WHERE n.type='skip' AND n.id <> status_history.id
        AND n.at >= status_history.at AND n.at <= status_history.at + 2100000
        AND (n.at > status_history.at OR n.id > status_history.id)
        AND n.slot_id IS status_history.slot_id AND n.error IS status_history.error)`).run();
  return Number(old.changes || 0) + Number(repeats.changes || 0);
}

// The caps read the same rows the user sees, so "3 posted today" and the
// history can never tell different stories. Dry runs don't count against caps;
// a post that may have gone out does.
//
// Rows dated after that day, or after `before`, were written while the PC's
// clock was wrong. They stay in the history but hold nothing up.
function postsSince(midnight) {
  const end = new Date(midnight); end.setDate(end.getDate() + 1);
  return db().prepare('SELECT COUNT(*) AS c FROM status_history WHERE (ok=1 OR error=?) AND dry=0 AND at >= ? AND at < ?').get(UNCONFIRMED, midnight, end.getTime()).c;
}
function lastPostAt(before = Date.now()) {
  const r = db().prepare('SELECT MAX(at) AS t FROM status_history WHERE (ok=1 OR error=?) AND dry=0 AND at <= ?').get(UNCONFIRMED, before);
  return (r && r.t) || 0;
}
// Album rotation: the member tried longest ago (or never) goes next. Failed
// tries count too, so a picture that cannot be posted does not stay first.
function lastPostedRef(refs) {
  if (!refs.length) return new Map();
  const q = db().prepare(`SELECT source_ref, MAX(at) AS t FROM status_history
    WHERE source_ref IS NOT NULL GROUP BY source_ref`).all();
  return new Map(q.map((r) => [r.source_ref, r.t]));
}

/* ---------------- folder watch bookkeeping ---------------- */
const seenFile = (p) => db().prepare('SELECT * FROM status_seen_files WHERE path=?').get(p) || null;
function markFilePosted(p, mtime, size) {
  db().prepare(`INSERT INTO status_seen_files(path, mtime, size, posted_at) VALUES (?,?,?,?)
    ON CONFLICT(path) DO UPDATE SET mtime=excluded.mtime, size=excluded.size, posted_at=excluded.posted_at`)
    .run(p, mtime, size, Date.now());
}
const forgetFile = (p) => { db().prepare('DELETE FROM status_seen_files WHERE path=?').run(p); };

function safeParse(j) { try { return JSON.parse(j || '{}'); } catch (_) { return {}; } }

module.exports = {
  listSlots, getSlot, addSlot, updateSlot, deleteSlot, cleanSlot,
  listQueue, enqueue, dequeue, removeQueued, reorderQueue, findQueued, failQueued, retryQueued,
  addHistory, updateHistory, listHistory, lastCardFor, pruneHistory, postsSince, lastPostAt, lastPostedRef,
  seenFile, markFilePosted, forgetFile, together, UNCONFIRMED,
};

'use strict';
// Conversation (text) store, backed by Node's built-in SQLite (no dependency).
// Kept separate from the media gallery index so the working gallery is untouched.
//
// Since 2.0 this file also holds the address book (`contacts`), the chat list
// as WhatsApp reports it (`chats`), and a full-text index over message bodies
// (`messages_fts`). One file, one WAL, one thing to back up.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const cfg = require('./config');
// Some WhatsApp image messages carry thumbnail bytes in the body; those are
// never text and never go to search, transcripts or the AI.
const readableBody = require('./content/message-text');
const readableRows = (rows) => rows.map((row) => (row.originalBody == null
  ? { ...row, body: readableBody(row.body) }
  : { ...row, body: readableBody(row.body), originalBody: readableBody(row.originalBody) }));

let db = null;
let ftsOk = false;

// The last time the database refused a write, for the health line. A later
// write that works clears `ok` back to true; the sentence stays as history.
let lastError = '', lastErrorAt = 0, lastOkAt = 0;
function noteFailure(e) {
  lastError = String((e && e.message) || e);
  lastErrorAt = Date.now();
  if (typeof process !== 'undefined' && process.parentPort) require('./desktop-events').report('issueMessages');
}
// A whole batch is taken back: nothing of it was saved, and that is said.
function undone(what, e) {
  try { db.exec('ROLLBACK'); } catch (_) {}
  noteFailure(e);
  console.error(`[messages] ${what} could not be saved:`, lastError);
}
const health = () => ({ ok: lastErrorAt <= lastOkAt, lastError, lastErrorAt });

function init() {
  if (db) return db;
  // Built on a handle of its own and only kept once every step worked. A
  // failure half way used to leave a half-set-up database behind that every
  // later call was handed as if it were ready.
  let opening = null;
  try {
    fs.mkdirSync(cfg.DATA_DIR, { recursive: true });
    opening = new DatabaseSync(path.join(cfg.DATA_DIR, 'messages.db'));
    setUp(opening);
    dataVersion = opening.prepare('PRAGMA data_version');
  } catch (e) {
    try { if (opening) opening.close(); } catch (_) {}
    ftsOk = false;
    noteFailure(e);
    throw e;
  }
  db = opening;
  return db;
}

function setUp(db) {
  db.exec('PRAGMA busy_timeout = 4000;');      // first, so the steps below wait for a lock instead of failing
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`CREATE TABLE IF NOT EXISTS messages(
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    chat_name TEXT,
    ts INTEGER NOT NULL,
    from_me INTEGER NOT NULL,
    author TEXT,
    type TEXT,
    body TEXT,
    media_kind TEXT,
    media_serve TEXT
  );`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_chat_ts ON messages(chat_id, ts);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_ts ON messages(ts);');

  // Columns added after the first release. ALTER is cheap and idempotent here.
  const cols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
  if (!cols.includes('author_name')) db.exec('ALTER TABLE messages ADD COLUMN author_name TEXT');
  if (!cols.includes('edited')) db.exec('ALTER TABLE messages ADD COLUMN edited INTEGER DEFAULT 0');
  if (!cols.includes('revoked')) db.exec('ALTER TABLE messages ADD COLUMN revoked INTEGER DEFAULT 0');
  if (!cols.includes('media_id')) db.exec('ALTER TABLE messages ADD COLUMN media_id TEXT');
  // What a message said before it was edited, and when the edit was seen.
  if (!cols.includes('original_body')) db.exec('ALTER TABLE messages ADD COLUMN original_body TEXT');
  if (!cols.includes('edited_at')) db.exec('ALTER TABLE messages ADD COLUMN edited_at INTEGER');

  // Two indexes for the name healing that runs on every connect and every
  // chat-list sync. Without them each pass read every message: finding chats
  // still called "unknown" and re-titling the chat list took about a second
  // each on 300,000 messages (now 20 ms), and filling in group authors' names
  // read the whole table once per author — half a minute frozen for a few
  // hundred people (now a few milliseconds each). Built once, a fraction of a
  // second; the second one only holds rows still missing a name.
  db.exec('CREATE INDEX IF NOT EXISTS idx_chat_name ON messages(chat_id, chat_name);');
  db.exec(`CREATE INDEX IF NOT EXISTS idx_author_unnamed ON messages(author)
    WHERE author IS NOT NULL AND (author_name IS NULL OR author_name = '');`);

  db.exec(`CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);`);

  // The address book, persisted so names resolve from the first second after a
  // restart rather than only once WhatsApp has come back up.
  db.exec(`CREATE TABLE IF NOT EXISTS contacts(
    id TEXT PRIMARY KEY,
    number TEXT,
    name TEXT,
    pushname TEXT,
    short_name TEXT,
    lid TEXT,
    is_group INTEGER DEFAULT 0,
    is_me INTEGER DEFAULT 0,
    is_business INTEGER DEFAULT 0,
    is_my_contact INTEGER DEFAULT 0,
    updated_at INTEGER NOT NULL
  );`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_contacts_number ON contacts(number);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_contacts_lid ON contacts(lid);');

  // The chat list as WhatsApp itself reports it. A chat with no captured
  // message is still a chat, and this is how it gets to be listed, synced and
  // named before any text has been saved.
  db.exec(`CREATE TABLE IF NOT EXISTS chats(
    id TEXT PRIMARY KEY,
    name TEXT,
    is_group INTEGER DEFAULT 0,
    last_ts INTEGER DEFAULT 0,
    archived INTEGER DEFAULT 0,
    synced_ts INTEGER DEFAULT 0,
    synced_at INTEGER DEFAULT 0,
    updated_at INTEGER NOT NULL
  );`);

  // Full text over the bodies. External-content table: the words live only in
  // the index, the text stays in `messages`, and triggers keep the two in step.
  try {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      body, content='messages', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, body) VALUES (new.rowid, new.body); END;`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.rowid, old.body); END;`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF body ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
      INSERT INTO messages_fts(rowid, body) VALUES (new.rowid, new.body); END;`);
    if (readMeta(db, 'fts_built') !== '1') {
      db.exec(`INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');`);
      writeMeta(db, 'fts_built', '1');
    }
    ftsOk = true;
  } catch (e) {
    ftsOk = false;
    console.warn('[messages] full-text index unavailable, falling back to plain search:', e.message);
  }
}

// For tests and tools that open a database of their own and want it released.
function close() {
  if (!db) return;
  try { db.close(); } catch (_) {}
  db = null; dataVersion = null; ftsOk = false; dirty();
}

function readMeta(handle, key) {
  const r = handle.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return r ? r.value : null;
}
function writeMeta(handle, key, value) {
  handle.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}
const getMeta = (key) => readMeta(init(), key);
const setMeta = (key, value) => writeMeta(init(), key, value);

/* ---------------- chat list cache ----------------
   The dashboard asks for the chat list and the message counts every few
   seconds, and on a large archive the list takes a fifth of a second. Both
   answers are kept until messages were written: through this connection, for
   which everything that writes the messages table calls dirty(), or by another
   one, which SQLite's data_version tells. The minute is only a safety net. */
let chatsCache = null;
let chatsCacheAt = 0;
let countsCache = null;
let countsCacheAt = 0;
let dataVersion = null;       // the question to SQLite, prepared once per connection
let seenVersion = 0;
const CHATS_TTL_MS = 60000;
const dirty = () => { chatsCache = null; countsCache = null; };
// Asked before the table is read: what another connection saves in between is
// then noticed the next time.
function noticeOthers() {
  const now = dataVersion.get().data_version;
  if (now !== seenVersion) { seenVersion = now; dirty(); }
}

function addMessage(m) {
  init();
  try {
    const inserted = db.prepare(`INSERT OR IGNORE INTO messages
      (id, chat_id, chat_name, ts, from_me, author, author_name, type, body, media_kind, media_serve, media_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      m.id, m.chatId, m.chatName || null, m.ts, m.fromMe ? 1 : 0,
      m.author || null, m.authorName || null, m.type || 'chat', readableBody(m.body), m.mediaKind || null, m.mediaServe || null, m.mediaId || null
    );
    dirty();
    if (inserted.changes && typeof process !== 'undefined' && process.parentPort) require('./desktop-events').report('message');
    lastOkAt = Date.now();
    return true;
  } catch (e) { noteFailure(e); console.error('[messages] a message was not saved:', e.message); return false; }
}

// A refusal that is about one row (a value of the wrong shape, a missing
// field) and not about the database. Anything else SQLite reports - disk
// full, I/O, a damaged or locked file - concerns every row.
function aboutOneRow(e) {
  if (!e || e.code !== 'ERR_SQLITE_ERROR') return true;                   // refused before it reached SQLite
  const primary = Number(e.errcode) & 0xff;
  if (primary) return [18, 19, 20, 25].includes(primary);                 // too big, constraint, mismatch, range
  return /constraint|mismatch|too big|out of range/i.test(String(e.message || e.errstr || ''));
}

// Batch insert inside one transaction (fast for history import), told apart:
// { saved, failed, fatal, error }. One row that cannot be stored no longer
// costs the rest of the batch - it is skipped and counted. `fatal` means the
// database itself refused (or nothing at all could be stored), so the caller
// must not treat the batch as dealt with.
function addManyDetailed(list) {
  const rows = list || [];
  const out = { saved: 0, failed: 0, fatal: false, error: '' };
  try { init(); } catch (e) { return { saved: 0, failed: rows.length, fatal: true, error: String((e && e.message) || e) }; }
  const stmt = db.prepare(`INSERT OR IGNORE INTO messages
    (id, chat_id, chat_name, ts, from_me, author, author_name, type, body, media_kind, media_serve, media_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  try {
    db.exec('BEGIN');
    for (const m of rows) {
      try {
        // An id that is not text would be read by SQLite as a set of named
        // values and fail (or worse, bind the row's fields in the wrong places).
        if (!m || typeof m.id !== 'string' || !m.id || typeof m.chatId !== 'string' || !m.chatId) throw new TypeError('a message without a usable id or chat');
        const r = stmt.run(m.id, m.chatId, m.chatName || null, m.ts, m.fromMe ? 1 : 0,
          m.author || null, m.authorName || null, m.type || 'chat', readableBody(m.body), m.mediaKind || null, m.mediaServe || null, m.mediaId || null);
        if (r.changes) out.saved++;
      } catch (e) {
        if (!aboutOneRow(e)) throw e;
        out.failed++; out.error = String((e && e.message) || e);
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    // Rolled back: nothing of this batch is in the database, so nothing of it
    // is counted. (The count from before the failure used to be returned and
    // added to "messages saved" although every row had just been undone.)
    try { db.exec('ROLLBACK'); } catch (_) {}
    out.saved = 0; out.failed = rows.length; out.fatal = true; out.error = String((e && e.message) || e);
  }
  if (out.saved) dirty();
  if (rows.length && out.failed === rows.length) out.fatal = true;
  if (out.failed) {
    noteFailure(out.error);
    console.error(out.fatal
      ? `[messages] a batch of ${rows.length} messages was not saved:`
      : `[messages] ${out.failed} of ${rows.length} messages in a batch could not be saved:`, out.error);
  } else if (rows.length) lastOkAt = Date.now();
  if (out.saved && typeof process !== 'undefined' && process.parentPort) require('./desktop-events').report('message', out.saved);
  return out;
}
// How many of the batch were newly saved. Opening the database is still
// allowed to throw here, as it always did.
function addMany(list) {
  init();
  return addManyDetailed(list).saved;
}

// An edit replaces the words; the index follows through the trigger. What the
// message said first is kept beside it (only the first time: a second edit
// must not overwrite the original with the first correction), and an "edit"
// that changes nothing is ignored.
function updateBody(id, body, at = Date.now()) {
  init();
  const text = readableBody(body);
  const r = db.prepare(`UPDATE messages SET original_body = COALESCE(original_body, body), body = ?, edited = 1, edited_at = ?
    WHERE id = ? AND body IS NOT ?`).run(text, at || Date.now(), id, text);
  if (r.changes) dirty();
  return r.changes;
}

// A message deleted for everyone stays in the archive (that is what an archive
// is for) but is marked, so the thread can say so.
function markRevoked(id) {
  init();
  const r = db.prepare('UPDATE messages SET revoked = 1 WHERE id = ?').run(id);
  if (r.changes) dirty();
  return r.changes;
}

// Links a transcript row to the media record that was saved for it later
// (history import downloads first; live capture may save the text first).
function linkMedia(id, mediaKind, mediaServe, mediaId) {
  init();
  return db.prepare('UPDATE messages SET media_kind = ?, media_serve = ?, media_id = ? WHERE id = ?').run(mediaKind, mediaServe, mediaId || null, id).changes;
}

// The same for many at once: every transcript row that still has no file,
// while the gallery holds one saved under the same message id, is given it.
// One transaction; rows that already carry a file are left alone, so a second
// run changes nothing.
function relinkMedia(records) {
  init();
  const stmt = db.prepare('UPDATE messages SET media_kind = ?, media_serve = ?, media_id = ? WHERE id = ? AND media_serve IS NULL');
  let n = 0;
  db.exec('BEGIN');
  try {
    for (const r of records || []) {
      if (!r || !r.id || !r.serve || (r.source && r.source !== 'whatsapp')) continue;
      n += stmt.run(r.kind || null, r.serve, r.id, r.id).changes;
    }
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} noteFailure(e); throw e; }
  if (n) dirty();
  return n;
}

// Each chat's newest message and how many it has. The count and the newest
// timestamp come off the (chat_id, ts) index without touching a row; only the
// one newest row per chat is then read. (A window function over every row
// gave the same answer by reading all of them: 1.6 s on 300,000 messages,
// against 25 ms.) Among messages sharing the newest second the greatest id
// wins, the same order a thread is read in.
function listChats() {
  init();
  noticeOthers();
  if (chatsCache && Date.now() - chatsCacheAt < CHATS_TTL_MS) return chatsCache;
  chatsCache = db.prepare(`
    SELECT m.chat_id AS chatId, m.chat_name AS chatName, m.ts AS lastTs, m.body AS lastBody,
           m.type AS lastType, m.from_me AS lastFromMe, g.cnt AS cnt
    FROM (SELECT chat_id, COUNT(*) AS cnt, MAX(ts) AS newest FROM messages GROUP BY chat_id) g
    JOIN messages m ON m.id = (
      SELECT id FROM messages WHERE chat_id = g.chat_id AND ts = g.newest ORDER BY id DESC LIMIT 1)
    ORDER BY lastTs DESC`).all().map((row) => ({ ...row, lastBody: readableBody(row.lastBody) }));
  chatsCacheAt = Date.now();
  return chatsCache;
}

const ROW_COLS = `id, chat_id AS chatId, chat_name AS chatName, ts, from_me AS fromMe,
           author, author_name AS authorName, type, body, media_kind AS mediaKind, media_serve AS mediaServe,
           media_id AS mediaId, edited, revoked, original_body AS originalBody, edited_at AS editedAt`;

// Most recent `limit` messages in a chat older than the cursor, returned
// oldest-first. WhatsApp timestamps are whole seconds, so a burst of messages
// shares one ts and the ordering tiebreaks on id — the cursor has to carry the
// same (ts, id) pair, or rows cut off mid-second by LIMIT are never reachable.
function getThread(chatId, before, limit, beforeId) {
  init();
  const b = before || Number.MAX_SAFE_INTEGER;
  const rows = db.prepare(`
    SELECT ${ROW_COLS}
    FROM messages WHERE chat_id = ? AND ts <= ? AND (ts < ? OR id < ?)
    ORDER BY ts DESC, id DESC LIMIT ?`).all(chatId, b, b, beforeId || '', limit || 200);
  rows.reverse();
  return readableRows(rows);
}

// Messages at or after `after` (for live thread updates), oldest-first.
// `>=` rather than `>` for the same whole-second reason: a message landing in
// the second already polled would otherwise be skipped forever. The client
// dedupes by id, exactly as the media gallery does.
function getNewer(chatId, after, limit) {
  init();
  return readableRows(db.prepare(`
    SELECT ${ROW_COLS}
    FROM messages WHERE chat_id = ? AND ts >= ?
    ORDER BY ts ASC, id ASC LIMIT ?`).all(chatId, after || 0, limit || 200));
}

// The messages around one moment in a chat — what was said just before and
// after a photo arrived, for instance. Used by the finals pass to read which
// version the people in the chat actually chose.
function around(chatId, ts, { before = 6, after = 12 } = {}) {
  init();
  const prev = db.prepare(`SELECT ${ROW_COLS} FROM messages WHERE chat_id = ? AND ts < ? AND COALESCE(body,'') != ''
    ORDER BY ts DESC LIMIT ?`).all(chatId, ts, before).reverse();
  const next = db.prepare(`SELECT ${ROW_COLS} FROM messages WHERE chat_id = ? AND ts >= ? AND COALESCE(body,'') != ''
    ORDER BY ts ASC LIMIT ?`).all(chatId, ts, after);
  return readableRows([...prev, ...next]);
}

// A window of a chat read forward from a cursor, for the topic pass.
function windowFrom(chatId, afterTs, afterId, limit) {
  init();
  return readableRows(db.prepare(`SELECT ${ROW_COLS} FROM messages
    WHERE chat_id = ? AND (ts > ? OR (ts = ? AND id > ?))
    ORDER BY ts ASC, id ASC LIMIT ?`).all(chatId, afterTs || 0, afterTs || 0, afterId || '', limit || 80));
}

function getById(id) {
  init();
  const row = db.prepare(`SELECT ${ROW_COLS} FROM messages WHERE id = ?`).get(id) || null;
  return row ? readableRows([row])[0] : null;
}

// Turns free text into an FTS5 query: every word a prefix term, all required
// (or any of them, for a question). A plural is searched by its stem, so
// "boxes" finds "box" and "cakes" finds "cake". Quotes and operators the
// user typed are not FTS syntax; strip them.
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'when', 'where', 'which', 'will', 'did', 'does', 'was', 'were', 'are', 'how', 'who', 'why', 'can', 'could', 'should', 'would', 'about', 'een', 'het', 'van', 'met', 'wat', 'wanneer', 'waar', 'hoe', 'wie', 'zal', 'zijn', 'was', 'over', 'naar', 'voor', 'ook', 'nog', 'dan', 'maar', 'you', 'your', 'our', 'their', 'have', 'has', 'had']);
// Enough of a stem for a prefix search: "boxes" → box, "delivered" → deliver,
// "opening" → open, "deliveries" → deliver. Anything cut too short still
// matches as a prefix, which errs towards finding more rather than less.
function stem(w) {
  const l = w.toLowerCase();
  if (l.length >= 6 && /ing$/.test(l)) return l.slice(0, -3);
  if (l.length >= 5 && /ies$/.test(l)) return l.slice(0, -3);
  if (l.length >= 5 && /ed$/.test(l)) return l.slice(0, -2);
  if (l.length >= 5 && /es$/.test(l) && !/[aeiou]es$/.test(l)) return l.slice(0, -2);
  if (l.length >= 4 && /[^s]s$/.test(l)) return l.slice(0, -1);
  return l;
}
function ftsQuery(q, { mode = 'all' } = {}) {
  let words = String(q || '').replace(/["*^(){}:]/g, ' ').split(/\s+/).filter((w) => w.length >= 2).slice(0, 10);
  if (mode === 'any') words = words.filter((w) => !STOP.has(w.toLowerCase()));
  if (!words.length) return null;
  return words.map((w) => '"' + stem(w.replace(/"/g, '')) + '"*').join(mode === 'any' ? ' OR ' : ' AND ');
}

// `from`/`to` (ms, to exclusive) and `chatLike` (part of a chat's name) narrow
// the search inside the query. Applied afterwards, they filtered only the
// best-ranked rows of all time, and a match inside the range could be cut off
// by the limit before it was ever looked at.
function search(q, limit, { chatId, mode = 'all', from, to, chatLike, includeMediaId = false } = {}) {
  init();
  const lim = limit || 200;
  const narrow = (col) => {
    const sql = [], args = [];
    if (chatId) { sql.push(`AND ${col}chat_id = ?`); args.push(chatId); }
    if (Number(from) > 0) { sql.push(`AND ${col}ts >= ?`); args.push(Number(from)); }
    if (Number(to) > 0) { sql.push(`AND ${col}ts < ?`); args.push(Number(to)); }
    if (chatLike) { sql.push(`AND ${col}chat_name LIKE ? ESCAPE '\\'`); args.push('%' + String(chatLike).replace(/[\\%_]/g, '\\$&') + '%'); }
    return { sql: sql.join(' '), args };
  };
  if (ftsOk) {
    const expr = ftsQuery(q, { mode });
    if (!expr) return [];
    try {
      const f = narrow('m.');
      return readableRows(db.prepare(`
        SELECT m.id, m.chat_id AS chatId, m.chat_name AS chatName, m.ts, m.from_me AS fromMe,
               m.author, m.author_name AS authorName, m.type, m.body, m.media_kind AS mediaKind, m.media_serve AS mediaServe${includeMediaId ? ', m.media_id AS mediaId' : ''},
               snippet(messages_fts, 0, '[[', ']]', '…', 14) AS snippet, bm25(messages_fts) AS rank
        FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
        WHERE messages_fts MATCH ? ${f.sql}
        ORDER BY rank LIMIT ?`).all(expr, ...f.args, lim)).filter((row) => row.body);
    } catch (e) {
      // A query the tokenizer cannot parse falls through to the plain search.
    }
  }
  const f = narrow('');
  return readableRows(db.prepare(`
    SELECT id, chat_id AS chatId, chat_name AS chatName, ts, from_me AS fromMe,
           author, author_name AS authorName, type, body, media_kind AS mediaKind, media_serve AS mediaServe${includeMediaId ? ', media_id AS mediaId' : ''}
    FROM messages WHERE body LIKE ? AND body != '' ${f.sql}
    ORDER BY ts DESC LIMIT ?`).all('%' + q + '%', ...f.args, lim)).filter((row) => row.body);
}

// The same search for a caller that has built the FTS5 expression itself:
// src/find writes one from groups of interchangeable words, "(a* OR b*) AND
// (c* OR d*)". Without an expression it lists the newest messages inside the
// filters. `like` is the word to fall back on when the full-text index is
// missing or refuses the expression.
function find({ expr, like, chatIds, from, to, fromMe, limit = 80, includeMediaId = false } = {}) {
  init();
  const lim = Math.max(1, Math.min(1000, Number(limit) || 80));
  const narrow = (col) => {
    const sql = [], args = [];
    if (Array.isArray(chatIds) && chatIds.length) { sql.push(`AND ${col}chat_id IN (${chatIds.map(() => '?').join(',')})`); args.push(...chatIds); }
    if (Number(from) > 0) { sql.push(`AND ${col}ts >= ?`); args.push(Number(from)); }
    if (Number(to) > 0) { sql.push(`AND ${col}ts < ?`); args.push(Number(to)); }
    if (fromMe === true || fromMe === false) { sql.push(`AND ${col}from_me = ?`); args.push(fromMe ? 1 : 0); }
    return { sql: sql.join(' '), args };
  };
  if (expr && ftsOk) {
    try {
      const f = narrow('m.');
      const cols = `m.id, m.chat_id AS chatId, m.chat_name AS chatName, m.ts, m.from_me AS fromMe,
               m.author, m.author_name AS authorName, m.type, m.body, m.media_kind AS mediaKind, m.media_serve AS mediaServe${includeMediaId ? ', m.media_id AS mediaId' : ''}`;
      // Without a filter the index alone decides which rows are best, so only
      // those are read. Rows that rank the same keep the order they were saved in.
      if (!f.sql) {
        const best = db.prepare(`
          SELECT ${cols}, best.rank FROM (SELECT rowid AS place, bm25(messages_fts) AS rank FROM messages_fts
            WHERE messages_fts MATCH ? ORDER BY bm25(messages_fts), rowid LIMIT ?) best
          LEFT JOIN messages m ON m.rowid = best.place ORDER BY best.rank, best.place`).all(expr, lim);
        // An index entry without its message would take the place of a match.
        if (best.every((row) => row.id != null)) return readableRows(best).filter((row) => row.body);
      }
      return readableRows(db.prepare(`
        SELECT ${cols}, bm25(messages_fts) AS rank
        FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
        WHERE messages_fts MATCH ? ${f.sql}
        ORDER BY rank LIMIT ?`).all(expr, ...f.args, lim)).filter((row) => row.body);
    } catch (e) {
      // An expression the tokenizer cannot parse falls through to the plain search.
    }
  }
  const f = narrow('');
  const cols = `id, chat_id AS chatId, chat_name AS chatName, ts, from_me AS fromMe,
           author, author_name AS authorName, type, body, media_kind AS mediaKind, media_serve AS mediaServe${includeMediaId ? ', media_id AS mediaId' : ''}`;
  if (expr) {
    if (!like) return [];
    return readableRows(db.prepare(`SELECT ${cols} FROM messages WHERE body LIKE ? ESCAPE '\\' AND body != '' ${f.sql}
      ORDER BY ts DESC LIMIT ?`).all('%' + String(like).replace(/[\\%_]/g, '\\$&') + '%', ...f.args, lim)).filter((row) => row.body);
  }
  return readableRows(db.prepare(`SELECT ${cols} FROM messages WHERE COALESCE(body,'') != '' ${f.sql}
    ORDER BY ts DESC LIMIT ?`).all(...f.args, lim)).filter((row) => row.body);
}

// Asked for with every state poll, so it shares the chat list's cache rules.
function counts() {
  init();
  noticeOthers();
  if (!countsCache || Date.now() - countsCacheAt >= CHATS_TTL_MS) {
    const m = db.prepare('SELECT COUNT(*) AS c FROM messages').get();
    // COUNT(DISTINCT chat_id) reads the whole index; this steps from one chat to the next.
    const c = db.prepare(`WITH RECURSIVE chat(id) AS (SELECT MIN(chat_id) FROM messages
      UNION ALL SELECT (SELECT MIN(chat_id) FROM messages WHERE chat_id > chat.id) FROM chat WHERE chat.id IS NOT NULL)
      SELECT COUNT(id) AS c FROM chat`).get();
    countsCache = { messages: m ? m.c : 0, chats: c ? c.c : 0 };
    countsCacheAt = Date.now();
  }
  return { ...countsCache };
}

function allForExport() {
  init();
  return readableRows(db.prepare(`
    SELECT chat_id AS chatId, chat_name AS chatName, ts, from_me AS fromMe,
           author, author_name AS authorName, type, body, media_kind AS mediaKind
    FROM messages ORDER BY chat_name, ts`).all());
}

// The AI tables live in this same database file — one file, one WAL, one thing
// to back up — so they borrow this connection rather than opening a second one.
function handle() { return init(); }

// A compact digest of one chat for the AI to read: the newest messages plus a
// sample spread across the whole history, so a long chat is characterised by
// more than its last afternoon.
function digest(chatId, { recent = 30, spread = 30, chars = 200 } = {}) {
  init();
  const newest = db.prepare(`SELECT ts, from_me, author, author_name, body FROM messages
    WHERE chat_id = ? AND COALESCE(body,'') != '' ORDER BY ts DESC LIMIT ?`).all(chatId, recent);
  const sampled = db.prepare(`SELECT ts, from_me, author, author_name, body FROM messages
    WHERE chat_id = ? AND COALESCE(body,'') != '' AND id NOT IN (
      SELECT id FROM messages WHERE chat_id = ? AND COALESCE(body,'') != '' ORDER BY ts DESC LIMIT ?)
    ORDER BY RANDOM() LIMIT ?`).all(chatId, chatId, recent, spread);
  const rows = [...sampled, ...newest.reverse()].sort((a, b) => a.ts - b.ts);
  return rows.filter((r) => readableBody(r.body)).map((r) => {
    const who = r.from_me ? 'me' : (r.author_name || r.author || 'them');
    const when = new Date(r.ts).toISOString().slice(0, 10);
    return `[${when} ${who}] ${readableBody(r.body).replace(/\s+/g, ' ').slice(0, chars)}`;
  }).join('\n');
}

// The last two days across every chat, one line per message, for the status
// writer's optional context. Chat-aware is opt-in and this is all it sees:
// short lines, newest last, capped hard — enough to be topical, not a feed.
function recentDigest({ hours = 48, limit = 60, chars = 160 } = {}) {
  init();
  const since = Date.now() - hours * 3600000;
  const rows = db.prepare(`SELECT chat_name, from_me, author, author_name, body, ts FROM messages
    WHERE ts >= ? AND COALESCE(body,'') != '' ORDER BY ts DESC LIMIT ?`).all(since, limit);
  rows.reverse();
  return rows.filter((r) => readableBody(r.body)).map((r) => {
    const who = r.from_me ? 'me' : (r.author_name || r.author || r.chat_name || 'them');
    return `[${r.chat_name || '?'} · ${who}] ${readableBody(r.body).replace(/\s+/g, ' ').slice(0, chars)}`;
  }).join('\n');
}

// Chats that actually have something to read. A chat of nothing but photos has
// no text to summarise, so it should never be counted or costed as work.
// Asked per chat, so the search stops at a chat's first message with words
// instead of reading every body in the archive.
function chatsWithText() {
  init();
  return new Set(db.prepare(`SELECT c.chat_id FROM (SELECT DISTINCT chat_id FROM messages) c
    WHERE EXISTS (SELECT 1 FROM messages m WHERE m.chat_id = c.chat_id AND COALESCE(m.body,'') != '')`)
    .all().map((r) => r.chat_id));
}

// Identifies the state of a chat for caching: re-summarise only when it has
// grown meaningfully, not on every new message.
function chatFingerprint(chatId) {
  init();
  const r = db.prepare(`SELECT COUNT(*) c, MAX(ts) last FROM messages WHERE chat_id = ?`).get(chatId);
  return { count: r ? r.c : 0, last: r ? r.last : 0 };
}

// Chats saved before their name could be found.
function unknownChatIds() {
  return init().prepare("SELECT DISTINCT chat_id AS id FROM messages WHERE chat_name IS NULL OR chat_name = '' OR chat_name = 'unknown'").all().map((r) => r.id);
}
// Messages you sent while WhatsApp could not be asked which chat they were in
// (2026-08 to 2026-10, see installKeyShim in whatsapp.js) were filed under
// `from` — which, for a message you sent, is you. Each message's own id still
// says where it belongs: true_<chat>_<id>. Moved back, to chats we know, with
// a copy of the database taken first. Search indexes the text, not the chat,
// so it needs nothing; AI topics built for a chat this leaves empty are dropped.
function refileSentMessages({ dryRun = false, backupDir = null } = {}) {
  init();
  const remoteOf = (id) => { const m = /^true_([^_]+@(?:c\.us|lid|g\.us))_/.exec(String(id || '')); return m ? m[1] : null; };
  const known = db.prepare('SELECT name FROM chats WHERE id = ?');
  const moves = [];
  for (const r of db.prepare('SELECT id, chat_id FROM messages WHERE from_me = 1').all()) {
    const to = remoteOf(r.id);
    if (!to || to === r.chat_id) continue;
    const k = known.get(to);
    if (!k) continue;                                   // a chat we have never seen: leave it be
    moves.push({ id: r.id, from: r.chat_id, to, name: k.name || '' });
  }
  const out = { dryRun, found: moves.length, moved: 0, chats: new Set(moves.map((m) => m.to)).size, emptied: [], backup: null };
  if (dryRun || !moves.length) return out;
  if (backupDir) {
    const file = require('path').join(backupDir, 'messages.before-refile-' + Date.now() + '.db');
    db.exec("VACUUM INTO '" + file.replace(/'/g, "''") + "'");
    out.backup = file;
  }
  const upd = db.prepare("UPDATE messages SET chat_id = ?, chat_name = COALESCE(NULLIF(?, ''), chat_name) WHERE id = ?");
  db.exec('BEGIN');
  try {
    for (const m of moves) out.moved += upd.run(m.to, m.name, m.id).changes;
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
  dirty();
  for (const from of new Set(moves.map((m) => m.from))) {
    if (db.prepare('SELECT COUNT(*) n FROM messages WHERE chat_id = ?').get(from).n) continue;
    for (const tbl of ['ai_topics', 'ai_topic_cursor']) { try { db.prepare('DELETE FROM ' + tbl + ' WHERE chat_id = ?').run(from); } catch (_) {} }
    out.emptied.push(from);
  }
  return out;
}

// Every message of a chat shown under its current name, whatever it was
// saved as. Returns how many rows changed.
function retitleChat(chatId, name) {
  if (!chatId || !name) return 0;
  const n = init().prepare('UPDATE messages SET chat_name = ? WHERE chat_id = ? AND (chat_name IS NULL OR chat_name <> ?)').run(name, chatId, name).changes;
  if (n) dirty();
  return n;
}
function renameChat(chatId, name) {
  const n = init().prepare('UPDATE messages SET chat_name = ? WHERE chat_id = ?').run(name, chatId).changes;
  if (n) dirty();
  return n;
}
// Many chats at once, one statement prepared and one transaction for the lot:
// [{ chatId, name }], [[chatId, name]], a Map or a plain object. Every row of
// each chat ends up under its name; returns how many chats had rows changed.
function retitleChats(pairs) {
  const list = [];
  const put = (id, name) => { if (id && name) list.push([String(id), String(name)]); };
  if (Array.isArray(pairs)) { for (const p of pairs) { if (Array.isArray(p)) put(p[0], p[1]); else if (p) put(p.chatId || p.id, p.name); } }
  else if (pairs && typeof pairs.forEach === 'function' && typeof pairs.get === 'function') pairs.forEach((name, id) => put(id, name));
  else if (pairs && typeof pairs === 'object') for (const id of Object.keys(pairs)) put(id, pairs[id]);
  if (!list.length) return 0;
  const h = init(), stmt = h.prepare('UPDATE messages SET chat_name = ? WHERE chat_id = ? AND (chat_name IS NULL OR chat_name <> ?)');
  let chats = 0;
  h.exec('BEGIN');
  try {
    for (const [id, name] of list) if (stmt.run(name, id, name).changes) chats++;
    h.exec('COMMIT');
  } catch (e) { try { h.exec('ROLLBACK'); } catch (_) {} throw e; }
  if (chats) dirty();
  return chats;
}

// A chat's rows can disagree with each other: the name was found for some
// messages and not for others, and the list shows whichever is newest. The
// newest real name a chat has ever been saved under wins for all its rows.
function bestNameFor(chatId) {
  const r = init().prepare("SELECT chat_name AS name FROM messages WHERE chat_id = ? AND chat_name IS NOT NULL AND chat_name <> '' AND chat_name <> 'unknown' ORDER BY ts DESC LIMIT 1").get(chatId);
  if (r) return r.name;
  // The chat list WhatsApp reports, and the address book, know names the
  // transcript never got to hear.
  const c = getChat(chatId);
  if (c && c.name && c.name !== 'unknown') return c.name;
  const ct = getContact(chatId);
  if (ct && (ct.name || ct.pushname)) return ct.name || ct.pushname;
  // A number that is in no address book has no name to find; the number
  // itself is a better label than "unknown". (@lid ids are not numbers.)
  const m = /^(\d{8,15})@c\.us$/.exec(String(chatId || ''));
  return m ? '+' + m[1] : null;
}

/* ---------------- contacts ---------------- */
function upsertContacts(list) {
  init();
  const stmt = db.prepare(`INSERT INTO contacts (id, number, name, pushname, short_name, lid, is_group, is_me, is_business, is_my_contact, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      number = COALESCE(NULLIF(excluded.number,''), contacts.number),
      name = COALESCE(NULLIF(excluded.name,''), contacts.name),
      pushname = COALESCE(NULLIF(excluded.pushname,''), contacts.pushname),
      short_name = COALESCE(NULLIF(excluded.short_name,''), contacts.short_name),
      lid = COALESCE(NULLIF(excluded.lid,''), contacts.lid),
      is_group = excluded.is_group, is_me = excluded.is_me, is_business = excluded.is_business,
      is_my_contact = excluded.is_my_contact, updated_at = excluded.updated_at`);
  const now = Date.now();
  let n = 0;
  db.exec('BEGIN');
  try {
    for (const c of list || []) {
      if (!c || !c.id) continue;
      stmt.run(c.id, c.number || '', c.name || '', c.pushname || '', c.shortName || '', c.lid || '',
        c.isGroup ? 1 : 0, c.isMe ? 1 : 0, c.isBusiness ? 1 : 0, c.isMyContact ? 1 : 0, now);
      n++;
    }
    db.exec('COMMIT');
  } catch (e) { undone('contacts', e); n = 0; }
  return n;
}
// A lid id matched to its phone number. Only the number, the name and the lid
// are written: going through upsertContacts reset the contact's four flags
// (group, me, business, saved contact) to zero every time a mapping came in.
function upsertLidMappings(rows) {
  init();
  const stmt = db.prepare(`INSERT INTO contacts (id, number, name, lid, updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      number = COALESCE(NULLIF(excluded.number,''), contacts.number),
      name = COALESCE(NULLIF(excluded.name,''), contacts.name),
      lid = COALESCE(NULLIF(excluded.lid,''), contacts.lid),
      updated_at = excluded.updated_at`);
  const now = Date.now();
  let n = 0;
  db.exec('BEGIN');
  try {
    for (const c of rows || []) {
      if (!c || !c.id) continue;
      stmt.run(c.id, c.number || '', c.name || '', c.lid || '', now);
      n++;
    }
    db.exec('COMMIT');
  } catch (e) { undone('phone numbers', e); n = 0; }
  return n;
}
const allContacts = () => init().prepare('SELECT * FROM contacts').all();
const getContact = (id) => init().prepare('SELECT * FROM contacts WHERE id = ? OR lid = ?').get(id, id) || null;
const contactCount = () => (init().prepare('SELECT COUNT(*) c FROM contacts').get() || {}).c || 0;
function searchContacts(q, limit = 20) {
  init();
  const like = '%' + String(q || '').replace(/[%_]/g, ' ') + '%';
  return db.prepare(`SELECT id, number, name, pushname, is_group AS isGroup FROM contacts
    WHERE (name LIKE ? OR pushname LIKE ? OR number LIKE ?) AND is_me = 0 ORDER BY name LIMIT ?`).all(like, like, like, limit);
}

// Group authors were stored as raw ids before their names were known; once the
// address book is in, fill the names in wherever they are still missing.
function fillAuthorNames(resolve) {
  init();
  const rows = db.prepare(`SELECT DISTINCT author FROM messages WHERE author IS NOT NULL AND author <> '' AND author <> 'me'
    AND (author_name IS NULL OR author_name = '')`).all();
  const stmt = db.prepare('UPDATE messages SET author_name = ? WHERE author = ? AND (author_name IS NULL OR author_name = \'\')');
  let n = 0;
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const name = resolve(r.author);
      if (name && name !== r.author) n += stmt.run(name, r.author).changes;
    }
    db.exec('COMMIT');
  } catch (e) { undone('author names', e); n = 0; }
  if (n) dirty();
  return n;
}

/* ---------------- chats (as WhatsApp lists them) ---------------- */
function upsertChats(list) {
  init();
  const stmt = db.prepare(`INSERT INTO chats (id, name, is_group, last_ts, archived, updated_at) VALUES (?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      name = COALESCE(NULLIF(excluded.name,''), chats.name),
      is_group = excluded.is_group,
      last_ts = MAX(excluded.last_ts, chats.last_ts),
      archived = excluded.archived,
      updated_at = excluded.updated_at`);
  const now = Date.now();
  let n = 0;
  db.exec('BEGIN');
  try {
    for (const c of list || []) {
      if (!c || !c.id) continue;
      stmt.run(c.id, c.name || '', c.isGroup ? 1 : 0, c.lastTs || 0, c.archived ? 1 : 0, now);
      n++;
    }
    db.exec('COMMIT');
  } catch (e) { undone('chat list', e); n = 0; }
  return n;
}
const getChat = (id) => init().prepare('SELECT * FROM chats WHERE id = ?').get(id) || null;
const allChats = () => init().prepare('SELECT * FROM chats ORDER BY last_ts DESC').all();
function noteSynced(chatId, newestTs) {
  init();
  db.prepare(`INSERT INTO chats (id, name, is_group, last_ts, archived, synced_ts, synced_at, updated_at) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET synced_ts = MAX(excluded.synced_ts, chats.synced_ts), synced_at = excluded.synced_at`)
    .run(chatId, '', 0, 0, 0, newestTs || 0, Date.now(), Date.now());
}

// Which chats changed on WhatsApp's side since we last caught up with them.
// Chats archived in WhatsApp are included: "archived" there only tidies the
// chat list, messages and photos keep arriving, and leaving those chats out
// meant whatever came in while the PC was off was never fetched. Open chats
// still go first.
function chatsNeedingSync(limit = 60) {
  init();
  return db.prepare(`SELECT * FROM chats WHERE last_ts > synced_ts ORDER BY archived ASC, last_ts DESC LIMIT ?`).all(limit);
}

module.exports = { unknownChatIds, renameChat, retitleChat, retitleChats, renameChats: retitleChats, refileSentMessages, bestNameFor,
  init, close, health, addMessage, addMany, addManyDetailed, updateBody, markRevoked, linkMedia, relinkMedia,
  listChats, getThread, getNewer, around, windowFrom, getById,
  search, find, ftsQuery, counts, allForExport,
  handle, digest, recentDigest, chatFingerprint, chatsWithText,
  upsertContacts, upsertLidMappings, allContacts, getContact, contactCount, searchContacts, fillAuthorNames,
  upsertChats, getChat, allChats, noteSynced, chatsNeedingSync,
  getMeta, setMeta, hasFts: () => ftsOk,
};

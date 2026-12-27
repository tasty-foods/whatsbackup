'use strict';
// Deliberately separate from messages, shared AI labels and archive backups.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const cfg = require('../config');
const store = require('../store');
const { scanner, eligible, stamp, current } = require('./scan');
const { normalize, parse, search } = require('./query');
const file = path.join(cfg.DATA_DIR, 'people.sqlite');
let db, scan, enabled = false;

function invalid(message = 'Choose a current photo or face.') {
  throw Object.assign(new Error(message), { status: 400 });
}
function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { fn(); db.exec('COMMIT'); }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

function init(create = false) {
  if (db || (!create && !fs.existsSync(file))) return;
  const connection = new (require('node:sqlite').DatabaseSync)(file);
  try {
    connection.exec(`
      PRAGMA secure_delete = ON;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS photo(id TEXT PRIMARY KEY, stamp TEXT NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS face(
        key TEXT PRIMARY KEY, id TEXT REFERENCES photo(id) ON DELETE CASCADE,
        box TEXT, vector BLOB, pose TEXT DEFAULT '', name TEXT DEFAULT '', note TEXT DEFAULT '', rejected TEXT DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS by_photo ON face(id);
      CREATE INDEX IF NOT EXISTS named ON face(name) WHERE name <> '';
    `);
    enabled = connection.prepare('PRAGMA user_version').get().user_version === 1;
    db = connection;
    scan = scanner(db, save);
    if (enabled) scan.start(false);
  } catch (error) {
    connection.close();
    db = scan = null;
    throw error;
  }
}
function shutdown() {
  scan?.stop();
  db?.close();
  db = scan = null;
  enabled = false;
}
function forget(id) {
  db?.prepare('DELETE FROM photo WHERE id=?').run(id);
}
function photo(id, saved, state) {
  db.prepare('DELETE FROM photo WHERE id=? AND stamp<>?').run(id, saved);
  db.prepare('INSERT INTO photo VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state').run(id, saved, state);
}
function save(id, saved, faces) {
  transaction(() => {
    photo(id, saved, faces ? 'done' : 'skipped');
    const insert = db.prepare('INSERT INTO face(key,id,box,vector,pose) VALUES(?,?,?,?,?)');
    for (const { box, vector, pose } of faces || []) insert.run(randomUUID(), id, JSON.stringify(box), vector, pose);
  });
}

const fields = 'key,id,box,pose,name,note,stamp';
function named() {
  if (!db) return [];
  return db.prepare(`SELECT ${fields} FROM face JOIN photo USING(id) WHERE name<>''`).all()
    .filter(row => current(row.id, row.stamp));
}
function request(query) { return parse(query, named()); }
function lookup(query) {
  const match = request(query);
  return match && search(match, db);
}

function edit(body) {
  const { key, id, name, note = '', pose = '' } = body;
  if (typeof id !== 'string' || typeof name !== 'string' || typeof note !== 'string' ||
      name.length > 80 || note.length > 200 || !['', 'sitting', 'standing'].includes(pose)) invalid('Check the name, note and pose.');
  const rec = store.get(id);
  if (!eligible(rec)) invalid();
  const label = name.trim().replace(/\s+/g, ' ');
  if (label && !normalize(label)) invalid('Include letters or numbers in the name.');
  const row = typeof key === 'string' && db.prepare('SELECT box,stamp FROM face JOIN photo USING(id) WHERE id=? AND key=?').get(id, key);
  if (key && (!row || row.stamp !== stamp(rec))) invalid();
  const tags = named().filter(f => normalize(f.name) === normalize(label));
  if (tags.some(f => f.id === id && f.key !== key)) invalid('This photo already has that name.');
  const canonical = tags.find(f => f.key !== key)?.name || label;
  if (row) {
    if (!label && !row.box) db.prepare('DELETE FROM face WHERE key=?').run(key);
    else db.prepare('UPDATE face SET name=?,note=?,pose=? WHERE key=?').run(canonical, label ? note.trim() : '', pose, key);
  } else {
    if (!label) invalid('Enter a name.');
    transaction(() => {
      db.prepare('DELETE FROM photo WHERE id=? AND stamp<>?').run(id, stamp(rec));
      db.prepare("INSERT OR IGNORE INTO photo VALUES(?,?,'pending')").run(id, stamp(rec));
      db.prepare('INSERT INTO face(key,id,name,note,pose) VALUES(?,?,?,?,?)').run(randomUUID(), id, canonical, note.trim(), pose);
    });
  }
}

function faceView({ key, id, name, pose, box, note }) {
  return { key, id, name, pose, box: box ? JSON.parse(box) : null, note };
}

// Compare only to explicitly named examples, in bounded batches. Candidates
// never become search results or reference images until a person confirms.
function vector(blob) { return new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength)); }
function similar(bytes, examples) {
  const a = vector(bytes);
  let best = 0;
  for (const b of examples) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
    best = Math.max(best, sum);
  }
  return best;
}
async function matches(name, tags) {
  const connection = db, tagged = tags.filter(f => f.name === name);
  const known = new Set(tagged.map(f => f.id));
  const sample = db.prepare('SELECT vector FROM face WHERE key=?');
  const examples = tagged.filter(f => f.box).slice(-5).map(f => sample.get(f.key).vector).filter(Boolean).map(vector);
  if (!examples.length) return [];
  const batch = db.prepare(`SELECT face.rowid AS num,${fields},vector,rejected FROM face JOIN photo USING(id)
    WHERE face.rowid>? AND name='' AND vector IS NOT NULL ORDER BY face.rowid LIMIT 128`);
  const result = [];
  let cursor = 0;
  while (connection === db) {
    const rows = batch.all(cursor);
    if (!rows.length) break;
    for (const row of rows) {
      cursor = row.num;
      if (known.has(row.id) || JSON.parse(row.rejected).includes(name) || !current(row.id, row.stamp)) continue;
      const score = similar(row.vector, examples);
      if (score >= .60) result.push({ ...faceView(row), score, stamp: row.stamp });
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  if (connection !== db) invalid();
  return result.filter(f => current(f.id, f.stamp)).sort((a,b) => b.score - a.score)
    .map(({ score, stamp, ...face }) => face);
}

function status() {
  return { configured: !!db, enabled, ...scan?.status() };
}
async function list({ id, filter, name, offset }) {
  if (!db) return status();
  if (id) scan.prioritize(id);
  const tags = named();
  const names = [...new Set(tags.map(f => f.name))].sort((a,b) => a.localeCompare(b));
  const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
  const items = [];
  let total = 0;
  function add(row) {
    if (total >= start && items.length < 36) items.push(row);
    total++;
  }
  if (filter === 'matches' && !id) {
    for (const row of await matches(name, tags)) add(row);
  } else if (filter === 'named' && !id) {
    for (const row of tags) if (!name || row.name === name) add(faceView(row));
  } else {
    const sql = `SELECT ${fields} FROM face JOIN photo USING(id) WHERE ${id ? 'id=?' : "name=''"} ORDER BY face.rowid`;
    for (const row of db.prepare(sql).iterate(...(id ? [id] : []))) {
      if (current(row.id, row.stamp)) add(faceView(row));
    }
  }
  const photoState = id && db.prepare('SELECT state FROM photo WHERE id=?').get(id)?.state;
  return { ...status(), photoState, names, total, items };
}

function clear() {
  if (!db && !fs.existsSync(file)) return;
  init();
  scan.stop();
  transaction(() => db.exec('DELETE FROM face; DELETE FROM photo; PRAGMA user_version = 0;'));
  shutdown();
  fs.unlinkSync(file);
}

async function action(type, body = {}) {
  init(type === 'start');
  if (body.id != null && (typeof body.id !== 'string' || !eligible(store.get(body.id)))) invalid();
  if (type === 'status') return status();
  if (type === 'list') return list(body);
  if (!db) invalid('Turn on face detection first.');
  switch (type) {
    case 'start':
      db.exec('PRAGMA user_version = 1');
      enabled = true;
      scan.start(true, body.id);
      break;
    case 'pause':
      db.exec('PRAGMA user_version = 0');
      enabled = false;
      scan.stop();
      break;
    case 'edit': edit(body); break;
    case 'reject': {
      const row = typeof body.key === 'string' && db.prepare("SELECT rejected FROM face WHERE key=? AND id=? AND name=''").get(body.key, body.id);
      if (!row || !named().some(f => f.name === body.name)) invalid();
      const rejected = new Set(JSON.parse(row.rejected));
      rejected.add(body.name);
      db.prepare('UPDATE face SET rejected=? WHERE key=?').run(JSON.stringify([...rejected]), body.key);
      break;
    }
    case 'clear':
      if (body.confirm !== true) invalid('Confirm before clearing people.');
      clear();
      break;
    default: invalid();
  }
  return status();
}
module.exports = { action, init, shutdown, forget, clear, lookup, request };

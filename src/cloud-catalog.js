'use strict';
const path = require('node:path');

// Actual locations belong to the archive, independently of a later edit to a
// caption or an album. The archive's SQLite backup includes this table.
function createCatalog(database = () => require('./messages').handle()) {
  let connection, lookup, put, mark, pending, stage, own, commit, finish, shared;
  function open() {
    const db = database();
    if (db === connection) return;
    db.exec(`CREATE TABLE IF NOT EXISTS cloud_files (record_id TEXT PRIMARY KEY, relative_path TEXT NOT NULL,
      automatic INTEGER DEFAULT 0, dirty INTEGER DEFAULT 0, next_path TEXT, next_owned INTEGER DEFAULT 0, previous_path TEXT, digest TEXT);
      CREATE INDEX IF NOT EXISTS cloud_pending ON cloud_files(record_id) WHERE dirty > 0 OR previous_path IS NOT NULL OR next_path IS NOT NULL;
      CREATE INDEX IF NOT EXISTS cloud_locations ON cloud_files(relative_path COLLATE NOCASE)`);
    lookup = db.prepare('SELECT * FROM cloud_files WHERE record_id = ?');
    put = db.prepare('INSERT OR REPLACE INTO cloud_files (record_id, relative_path, automatic) VALUES (?, ?, ?)');
    mark = db.prepare('UPDATE cloud_files SET dirty = dirty + 1 WHERE record_id = ? AND automatic = 1');
    pending = db.prepare('SELECT record_id FROM cloud_files WHERE dirty > 0 OR previous_path IS NOT NULL OR next_path IS NOT NULL');
    stage = db.prepare('UPDATE cloud_files SET next_path = ?, next_owned = 0, digest = ? WHERE record_id = ?');
    own = db.prepare('UPDATE cloud_files SET next_owned = 1 WHERE record_id = ?');
    commit = db.prepare('UPDATE cloud_files SET previous_path = relative_path, relative_path = next_path, next_path = NULL, next_owned = 0 WHERE record_id = ?');
    finish = db.prepare('UPDATE cloud_files SET dirty = max(0, dirty - ?), previous_path = NULL, next_path = NULL, next_owned = 0, digest = NULL WHERE record_id = ?');
    shared = db.prepare('SELECT 1 FROM cloud_files WHERE relative_path = ? COLLATE NOCASE AND record_id <> ? LIMIT 1');
    connection = db;
  }
  return {
    pathFor(rec) {
      open();
      const held = lookup.get(rec.id)?.relative_path || rec.cloudFile;
      if (typeof held !== 'string') return null;
      const parts = held.split(/[\\/]/);
      if (parts.some(part => !part || part === '.' || part === '..' || /[:\0]/.test(part))) return null;
      return path.join(...parts);
    },
    remember(ids, relative, automatic = false) {
      open();
      if (ids.length === 1) { put.run(ids[0], relative, Number(automatic)); return; }
      connection.exec('SAVEPOINT cloud_file_move');
      try {
        for (const id of ids) put.run(id, relative, 0);
        connection.exec('RELEASE cloud_file_move');
      } catch (error) {
        connection.exec('ROLLBACK TO cloud_file_move; RELEASE cloud_file_move');
        throw error;
      }
    },
    mark(rec) {
      open();
      if (rec.cloudFileLayout === 'content' && rec.cloudFile && !lookup.get(rec.id)) put.run(rec.id, rec.cloudFile, 1);
      return mark.run(rec.id).changes > 0;
    },
    pending() { open(); return new Set(pending.all().map(r => r.record_id)); },
    row(id) { open(); return lookup.get(id); },
    shared(relative, id) { open(); return !!shared.get(relative, id); },
    stage(id, relative, hash) { open(); stage.run(relative, hash, id); },
    own(id) { open(); own.run(id); },
    commit(id) { open(); commit.run(id); },
    finish(id, count) { open(); finish.run(count,id); },
  };
}

let namingQuery, namingDb;
function evidence(rec) {
  const db = require('./ai/store').db();
  if (db !== namingDb) {
    // Skip demo data and leave large OCR/page/frame payloads in SQLite. An
    // explicitly chosen album is useful even before this file has a label.
    namingQuery = db.prepare(`SELECT CASE WHEN json_valid(l.label_json) THEN
        json_set(json_remove(l.label_json, '$.chunks', '$.frames', '$.text_excerpt'),
        '$.transcript', substr(json_extract(l.label_json, '$.transcript'), 1, 300),
        '$.text_excerpt', substr(json_extract(l.label_json, '$.text_excerpt'), 1, 300)) END AS label,
        g.name AS album
      FROM (SELECT ? AS kind, ? AS id) r
      LEFT JOIN ai_labels l ON l.kind = r.kind AND l.ref_id = r.id AND coalesce(l.provider,'') <> 'demo'
      LEFT JOIN ai_group_members m ON m.kind = r.kind AND m.ref_id = r.id
      LEFT JOIN ai_groups g ON g.id = m.group_id AND g.kind = 'media'`);
    namingDb = db;
  }
  const kind = rec.kind === 'voice' ? 'audio' : rec.kind === 'sticker' ? 'image' : rec.kind;
  const row = namingQuery.get(kind, rec.id);
  return { label: row.label ? JSON.parse(row.label) : {}, album: row.album || '' };
}
module.exports = { createCatalog, ...createCatalog(), evidence };

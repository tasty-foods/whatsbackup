'use strict';
// All importers run in the engine. Serialize only the final check and commit
// for matching bytes, even if two independent downloads finish together.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { hashFile } = require('./gmail/files');
const locks = new Map(), indexes = new WeakMap();
async function lock(hash, signal) {
  while (locks.has(hash)) {
    signal?.throwIfAborted();
    await locks.get(hash);
  }
  signal?.throwIfAborted();
  let release;
  locks.set(hash, new Promise(resolve => { release = resolve; }));
  let held = true;
  return () => { if (held) { held = false; locks.delete(hash); release(); } };
}
const digestOf = row => row.contentHash || (row.hash?.length === 64 ? row.hash : null);
function candidates(store, size) {
  const token = store.catalogRevision?.();
  let index = indexes.get(store);
  if (!index || !token || index.token !== token) {
    const delta = index && token && store.addedSince?.(index.token, { includeHeld: true });
    if (!delta) index = { sizes: new Map() };
    for (const row of delta?.added || store.everyRecord?.() || store.listRecords?.({}) || []) {
      if (row.sample) continue;
      const key = Number(row.size) || 0;
      if (!index.sizes.has(key)) index.sizes.set(key, []);
      index.sizes.get(key).push(row);
    }
    index.token = token;
    if (token) indexes.set(store, index);
  }
  return index.sizes.get(Number(size)) || [];
}
function create({ cfg, store, cloudPathsFor = () => [] }) {
  const hidden = row => row.purged || (store.isHidden ? store.isHidden(row.id) : store.hiddenIds?.().has(row.id));
  function locations(row) {
    if (!row.filename || /[\\/:\0]/.test(row.filename) || /^\.+$/.test(row.filename)) return [];
    const dirs = ['image', 'sticker'].includes(row.kind) ? [cfg.IMAGES_DIR]
      : row.kind === 'video' ? [cfg.LOCAL_VIDEO_DIR, cfg.VIDEO_DIR] : [cfg.FILES_DIR];
    return new Set([...dirs.filter(Boolean).map(d => path.join(d, row.filename)), ...(cloudPathsFor(row) || [])]);
  }
  // Verify a receipt against the stored bytes. Avoid reading the whole
  // archive on every poll when the same file has not changed since verification.
  const verified = new WeakMap();
  async function available(row, size, signal) {
    signal?.throwIfAborted();
    if (!row) return false;
    if (hidden(row)) return true;
    const digest = digestOf(row);
    if (!digest) return false;
    for (const file of locations(row)) {
      try {
        const st = await fs.lstat(file);
        if (!st.isFile() || st.size !== size) continue;
        const stamp = JSON.stringify([file, digest, size, st.dev, st.ino, st.mtimeMs, st.ctimeMs]);
        if (verified.get(row) === stamp) return true;
        if (await hashFile(file, signal) === digest) {
          verified.set(row, stamp);
          return true;
        }
      } catch (_) { signal?.throwIfAborted(); }
    }
    return false;
  }
  async function find({ hash, size }, signal) {
    for (const row of candidates(store, size)) {
      signal?.throwIfAborted();
      const digest = digestOf(row);
      if (digest && digest !== hash) continue;
      if (hidden(row)) { if (digest === hash) return row; continue; }
      for (const file of locations(row)) {
        try {
          const st = await fs.lstat(file);
          if (!st.isFile() || st.size !== size) continue;
          const actual = await hashFile(file, signal);
          // Some older sources have their own fingerprints. Keep them intact.
          if (!digest) store.setField?.(row.id, 'contentHash', actual);
          if (actual === hash && (!store.get || store.get(row.id) === row)) return row;
        } catch (_) { signal?.throwIfAborted(); }
      }
    }
    return null;
  }
  function link(row, source, name) {
    if (hidden(row) || (row.source || 'whatsapp') === source) return;
    const aliases = row.alsoFrom || {};
    if (Object.hasOwn(aliases, source)) return;
    store.setField?.(row.id, 'alsoFrom', { ...aliases, [source]: String(name || '').slice(0, 250) });
  }
  // In-memory downloads must participate in the same lock as streamed
  // attachments. Keep it until the index append, not just the file write.
  async function saveBytes(rec, bytes, write, { signal, cancelled, onMatch } = {}) {
    if (!bytes.length) throw Error('An empty file cannot be imported.');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const unlock = await lock(hash, signal);
    try {
      const match = await find({ hash, size: bytes.length }, signal);
      signal?.throwIfAborted();
      if (cancelled?.()) return false;
      if (match) {
        const source = rec.source || 'whatsapp';
        link(match, source, rec.originalFilename || rec.docName || rec.filename);
        // Gemini rotates tokens each scan. Never accumulate those tokens.
        if (source === 'whatsapp' || source === 'chatgpt' || source === 'keyphone') store.rememberImport?.(match, rec.id);
        if (!hidden(match) && !store.isImportHeld?.(match)) onMatch?.(match);
        return false;
      }
      rec.contentHash = hash;
      return await write();
    } finally { unlock(); }
  }
  return { lock, find, link, available, saveBytes };
}
module.exports = { create, digestOf };

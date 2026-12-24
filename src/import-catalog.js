'use strict';
// All importers run in the engine. Serialize only the final check and commit
// for matching bytes, even if two independent downloads finish together.
const fs = require('node:fs/promises');
const path = require('node:path');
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
    return new Set([...dirs.filter(Boolean).map(d => path.join(d, row.filename)), ...cloudPathsFor(row)]);
  }
  async function available(row, size) {
    if (!row) return false;
    if (hidden(row)) return true;
    for (const file of locations(row)) {
      try { const st = await fs.stat(file); if (st.isFile() && st.size === size) return true; } catch (_) {}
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
          const st = await fs.stat(file);
          if (!st.isFile() || st.size !== size) continue;
          const actual = await hashFile(file, signal);
          // Some older sources have their own fingerprints. Keep them intact.
          if (!digest) store.setField?.(row.id, 'contentHash', actual);
          if (actual === hash) return row;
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
  return { lock, find, link, available };
}
module.exports = { create, digestOf };

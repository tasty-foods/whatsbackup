'use strict';

// A read-only view over the Keyphone app's local backup. Nothing enters
// store.js, so no mirroring, AI, cleanup or status jobs can pick these up.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

const MAX_IMAGE = 96 * 1024 * 1024;
const EXCLUDED = /^(?:[.$]|(?:cache|caches|thumbnails?|lost\.dir|__macosx|system volume information)$)/i;
const TYPES = new Map([
  ['.jpg','jpeg'], ['.jpeg','jpeg'], ['.jfif','jpeg'], ['.png','png'],
  ['.webp','webp'], ['.gif','gif'], ['.avif','heif'],
]);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const stamp = s => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':');
const samePath = (a, b) => path.relative(a, b) === '';

function installedRoot() {
  const local = process.env.LOCALAPPDATA;
  // Keep unrelated profiles, including the sample dashboard, isolated.
  if (!local || !process.env.WB_HOME || !path.isAbsolute(local) || local.startsWith('\\\\') ||
      !samePath(process.env.WB_HOME, path.join(local, 'WhatsBackUp'))) return null;
  return path.join(local, 'KeyphoneDesk');
}

async function plainDirectory(dir) {
  const info = await fs.lstat(dir);
  return info.isDirectory() && !info.isSymbolicLink() && samePath(dir, await fs.realpath(dir));
}

// Only paths obtained by walking the two known folders reach here. Check each
// ancestor again when serving a photo: a folder may since have been replaced.
async function readChecked(root, file, signature) {
  const relative = path.relative(root, file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
  let dir = root;
  for (const part of path.dirname(relative).split(path.sep)) {
    dir = path.join(dir, part);
    if (!await plainDirectory(dir)) return null;
  }
  const info = await fs.lstat(file);
  if (!info.isFile() || info.nlink !== 1 || stamp(info) !== signature || !samePath(file, await fs.realpath(file))) return null;
  const handle = await fs.open(file, 'r');
  try {
    if (stamp(await handle.stat()) !== signature) return null;
    const bytes = await handle.readFile();
    return bytes.length === info.size && stamp(await handle.stat()) === signature ? bytes : null;
  } finally { await handle.close(); }
}

async function enabled(root) {
  if (!root) return false;
  try {
    const marker = path.join(root, 'whatsbackup-photos');
    const info = await fs.lstat(marker);
    if (!info.isFile() || info.size > 64 || !await plainDirectory(root)) return false;
    const value = await readChecked(root, marker, stamp(info));
    return value?.toString('utf8').trim() === 'enabled';
  } catch { return false; }
}

async function* candidates(dir, recursive, depth = 0) {
  try {
    if (depth > 96 || !await plainDirectory(dir)) return;
    const children = await fs.readdir(dir, { withFileTypes: true });
    for (const item of children) {
      if (EXCLUDED.test(item.name) || item.isSymbolicLink()) continue;
      const file = path.join(dir, item.name);
      if (recursive && item.isDirectory()) {
        if (path.basename(dir).toLowerCase() === 'android' && /^(data|obb)$/i.test(item.name)) continue;
        yield* candidates(file, true, depth + 1);
      } else if (item.isFile() && TYPES.has(path.extname(item.name).toLowerCase())) yield file;
    }
  } catch { /* The app may not have created both folders yet. */ }
}

function createPhotos(root) {
  let catalog = new Map(), cached = new Map(), pending;

  async function scan() {
    const next = new Map(), files = new Map();
    if (await enabled(root)) {
      for (const name of ['USB', 'Received']) {
        for await (const file of candidates(path.join(root, name), name === 'USB')) {
          try {
            const info = await fs.lstat(file);
            if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > MAX_IMAGE) continue;
            const signature = stamp(info);
            let entry = cached.get(file);
            if (entry?.signature !== signature) {
              const bytes = await readChecked(root, file, signature);
              if (!bytes) continue;
              const format = TYPES.get(path.extname(file).toLowerCase());
              const meta = await require('sharp')(bytes).metadata();
              if (!meta.width || !meta.height || meta.format !== format) continue;
              const id = 'keyphone-' + hash(bytes);
              const row = {
                id, source: 'keyphone', kind: 'image', chat: 'Keyphone', filename: path.basename(file),
                ts: Math.trunc(info.mtimeMs), size: info.size, serve: '/api/keyphone/photos/' + id,
              };
              entry = { file, signature, row, type: format === 'heif' ? 'image/avif' : 'image/' + format };
            }
            files.set(file, entry);
            if (!next.has(entry.row.id)) next.set(entry.row.id, entry);
          } catch { /* Ignore non-images and incomplete transfers, and retry next time. */ }
        }
      }
      if (!await enabled(root)) { next.clear(); files.clear(); }
    }
    catalog = next;
    cached = files;
    const items = [...catalog.values()].map(x => x.row).sort((a,b) => b.ts - a.ts || a.id.localeCompare(b.id));
    return { revision: hash(JSON.stringify(items)), items };
  }

  function allow(req, res) {
    res.set('Cache-Control', 'private, no-store');
    if (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return true;
    res.status(403).end();
    return false;
  }

  async function list(req, res) {
    if (!allow(req, res)) return;
    if (!pending) pending = scan().finally(() => { pending = null; });
    const result = await pending;
    res.json(req.query.after === result.revision ? { revision: result.revision } : result);
  }

  async function image(req, res, thumbnail = false) {
    if (!allow(req, res)) return;
    try {
      const entry = catalog.get(req.params.id);
      if (!entry || !await enabled(root)) return res.status(404).end();
      let bytes = await readChecked(root, entry.file, entry.signature);
      if (!bytes || 'keyphone-' + hash(bytes) !== entry.row.id) return res.status(404).end();
      if (thumbnail) {
        bytes = await require('sharp')(bytes).rotate().resize({ width: 420, height: 420, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
      }
      if (!await enabled(root)) return res.status(404).end();
      res.set({ 'Content-Security-Policy': 'sandbox', 'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin' }).type(thumbnail ? 'image/jpeg' : entry.type).send(bytes);
    } catch { res.status(404).end(); }
  }

  return { list, image };
}

module.exports = { ...createPhotos(installedRoot()), createPhotos };

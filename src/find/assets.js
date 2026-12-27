'use strict';
// Local picture tools for Ask. Input to a visual lookup never goes to the AI,
// the Library, a search log or the thumbnail cache. Only visible Library IDs
// can be used as the source of an export.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const sharp = require('sharp');
const store = require('../store');
const cfg = require('../config');
const files = require('../content/files');
const imaging = require('../imaging');
const { inside } = require('../cloud-io');
const formats = require('../../public/preview-format');

const MB = 1024 * 1024;
const MAX_UPLOAD_BYTES = 10 * MB;
const error = (status, message) => Object.assign(new Error(message), { status });
const unavailable = () => error(404, 'This picture is no longer available in your Library.');
const invalid = () => error(422, 'Choose a readable JPEG, PNG, WebP, GIF, TIFF or AVIF image up to 64 megapixels.');
const cancelled = () => error(499, 'Picture search cancelled.');
function check(signal) { if (signal?.aborted) throw cancelled(); }

function canPreview(rec) {
  if (!rec || rec.sample || rec.purged || rec.hidden || store.isHidden?.(rec.id) || store.isImportHeld?.(rec)) return false;
  if (typeof rec.filename !== 'string' || !rec.filename || /[\\/:\0]|[. ]$/.test(rec.filename)) return false;
  if (rec.kind !== 'image' && rec.kind !== 'sticker' && !(rec.kind === 'document' && formats.of(rec) === 'image')) return false;
  return formats.extension(rec) !== 'svg';
}
const visible = rec => canPreview(rec) && store.get(rec.id) === rec;

// A file can be moved, replaced, quarantined or removed while it is open.
// Keep the read bounded and compare the handle to the checked regular file.
async function read(file, root, max, signal) {
  check(signal);
  if (!root || !inside(root, file)) throw unavailable();
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || path.relative(file, await fs.realpath(file))) throw unavailable();
  if (!stat.size || stat.size > max) throw error(413, 'Choose a non-empty picture up to ' + max / MB + ' MiB.');
  const unchanged = s => s.isFile() && s.nlink === 1 &&
    ['size', 'dev', 'ino', 'mtimeMs', 'ctimeMs'].every(k => s[k] === stat[k]);
  const handle = await fs.open(file, 'r');
  try {
    if (!unchanged(await handle.stat())) throw unavailable();
    const data = Buffer.alloc(stat.size);
    for (let pos = 0; pos < data.length;) {
      check(signal);
      const { bytesRead } = await handle.read(data, pos, data.length - pos, pos);
      if (!bytesRead) throw unavailable();
      pos += bytesRead;
    }
    if (!unchanged(await handle.stat())) throw unavailable();
    return data;
  } finally { await handle.close(); }
}

// Reject markup, documents and spoofed extensions before calling a decoder.
const raster = data => /^(?:ffd8ff|89504e470d0a1a0a|52494646.{8}57454250|474946383[79]61|49492a00|4d4d002a|.{8}66747970)/.test(data.subarray(0, 12).toString('hex'));
async function source(rec, small, signal) {
  if (!visible(rec)) throw unavailable();
  if (small) {
    const thumb = files.thumbnailPath(rec, rec.kind === 'document' ? ':image' : '');
    try {
      const bytes = await read(thumb, cfg.DATA_DIR, 2 * MB, signal);
      if (raster(bytes) && visible(rec)) return bytes;
    } catch { check(signal); }
  }
  // A deep scan must not mount, hydrate or poll a cloud folder. Only an
  // explicit export can fall back to the configured archive copy.
  const local = rec.kind === 'document' ? cfg.FILES_DIR : cfg.IMAGES_DIR;
  const paths = small ? [path.join(local, rec.filename)] : files.pathsFor(rec);
  for (const file of paths) {
    const root = inside(local, file) ? local : small ? null : cfg.CLOUD_ROOT;
    try {
      const bytes = await read(file, root, (small ? 12 : 48) * MB, signal);
      if (!visible(rec)) throw unavailable();
      if (!raster(bytes)) throw invalid();
      return bytes;
    } catch (e) {
      check(signal);
      if (e.status) throw e;
      if (!['ENOENT', 'ENOTDIR'].includes(e.code)) break;
    }
  }
  throw error(404, 'Make the saved picture available on this PC and try again.');
}

const decode = bytes => sharp(bytes, { limitInputPixels: 64000000, failOn: 'error', pages: 1 })
  .autoOrient().flatten({ background: '#fff' }).toColourspace('srgb').timeout({ seconds: 4 });

async function preview(id, { signal } = {}) {
  const rec = store.get(id);
  const bytes = await source(rec, true, signal);
  check(signal);
  const data = await decode(bytes).resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 }).toBuffer().catch(() => { throw invalid(); });
  check(signal);
  if (!visible(rec)) throw unavailable();
  return data;
}

// The background and contour passes can visit millions of pixels. Run them
// off the server thread and give each export a bounded lifetime.
let exportsRunning = 0;
function render(bytes, options, signal) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'logo.js'), {
      workerData: { bytes, ...options }, transferList: [bytes.buffer],
    });
    const finish = (e, result) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      worker.removeAllListeners('message');
      worker.removeAllListeners('exit');
      worker.terminate().catch(() => {});
      if (e) reject(e); else resolve(result);
    };
    const abort = () => finish(cancelled());
    const timer = setTimeout(() => finish(error(422, 'This picture took too long. Choose a smaller crop.')), 15000);
    signal?.addEventListener('abort', abort, { once: true });
    worker.once('message', out => {
      if (out.error) return finish(error(422, out.error));
      finish(null, { ...out, data: Buffer.from(out.data.buffer, out.data.byteOffset, out.data.byteLength) });
    });
    worker.once('error', () => finish(invalid()));
    worker.once('exit', () => finish(invalid()));
  });
}

async function extract(id, { format = 'png', crop, original = false, signal } = {}) {
  check(signal);
  if (!['png', 'svg'].includes(format) || typeof original !== 'boolean') throw error(400, 'Choose a PNG or an SVG trace.');
  if (crop != null) {
    const { left, top, width, height } = crop;
    if (![left, top, width, height].every(Number.isFinite) || left < 0 || top < 0 || width <= 0 || height <= 0 ||
        left + width > 1 + 1e-9 || top + height > 1 + 1e-9 || left >= 1 || top >= 1)
      throw error(400, 'Choose a crop inside the upright picture.');
    crop = { left, top, width, height };
  }
  if (exportsRunning >= 2) throw error(429, 'Wait for the last export to finish and try again.');
  exportsRunning++;
  try {
    const rec = store.get(id);
    const bytes = await source(rec, false, signal);
    check(signal);
    const result = await render(bytes, { format, crop, original }, signal);
    check(signal);
    if (!visible(rec)) throw unavailable();
    return result;
  } catch (e) {
    if (e.status) throw e;
    throw invalid();
  } finally { exportsRunning--; }
}

// Existing dHashes can bring an old copy to the front of a large archive
// immediately. They only choose the order: a blank card and a logo can have
// identical hashes. Always recheck the actual colour and shape before display.
async function candidates(bytes) {
  const rows = store.listRecords({}).filter(canPreview);
  const data = await decode(bytes).resize(9, 8, { fit: 'fill' }).greyscale().raw().toBuffer();
  const hash = imaging.dhashFromGray(data, 9, 8);
  const ranks = new Map();
  try {
    const db = require('../messages').handle();
    for (const row of db.prepare("SELECT ref_id, hash FROM ai_fingerprints WHERE length(hash)=16").iterate()) {
      const distance = imaging.hammingHex(hash, row.hash);
      if (distance <= 14) ranks.set(row.ref_id, distance);
    }
  } catch { /* The optional fingerprint table may never have been created. */ }
  // Some imports carry exact content hashes even before AI indexing. A
  // matching size is only a hint, but useful for unnamed old attachments.
  const digest = createHash('sha256').update(bytes).digest('hex');
  for (const rec of rows) {
    if (rec.hash === digest) ranks.set(rec.id, -2);
    else if (rec.size === bytes.length) ranks.set(rec.id, -1);
  }
  if (ranks.size) rows.sort((a, b) => (ranks.get(a.id) ?? 64) - (ranks.get(b.id) ?? 64));
  return rows;
}

const layout = bytes => decode(bytes).resize(16, 16, { fit: 'fill' }).raw().toBuffer();
function likeness(a, b) {
  // Centred correlation distinguishes two different marks on white paper.
  // Absolute colour distance also works on pictures with no contrast at all.
  let x = 0, y = 0, xx = 0, yy = 0, xy = 0, diff = 0;
  for (let i = 0; i < a.length; i++) {
    x += a[i]; y += b[i]; xx += a[i] ** 2; yy += b[i] ** 2;
    xy += a[i] * b[i]; diff += Math.abs(a[i] - b[i]);
  }
  const n = a.length, energy = (xx - x * x / n + yy - y * y / n) / 2;
  const correlation = (xy - x * y / n + n * 16) / (energy + n * 16);
  return Math.max(0, Math.min(1, 0.62 * correlation + 0.38 - diff / (n * 135)));
}

const layouts = new Map(); // bounded, in memory only, never contains a query
async function comparison(rec, signal) {
  const cached = layouts.get(rec);
  if (cached && cached.name === rec.filename && cached.size === rec.size) return cached.data;
  const data = await layout(await source(rec, true, signal));
  if (!visible(rec)) throw unavailable();
  if (layouts.size >= 4096) layouts.delete(layouts.keys().next().value);
  layouts.set(rec, { name: rec.filename, size: rec.size, data });
  return data;
}

async function similar(bytes, { signal, offset = 0 } = {}) {
  check(signal);
  if (!Buffer.isBuffer(bytes) || !bytes.length || !raster(bytes)) throw invalid();
  if (bytes.length > MAX_UPLOAD_BYTES) throw error(413, 'Choose a reference picture of 10 MiB or less.');
  if (!Number.isSafeInteger(offset) || offset < 0) throw error(400, 'Choose a valid starting point.');
  const start = Date.now();
  let reference, rows;
  try { reference = await layout(bytes); rows = await candidates(bytes); }
  catch { throw invalid(); }
  let cursor = Math.min(offset, rows.length), checked = 0, skipped = 0;
  const hits = [];
  async function lane() {
    while (cursor < rows.length && cursor < offset + 384 && (cursor === offset || Date.now() - start < 1400)) {
      check(signal);
      const rec = rows[cursor++];
      try {
        const score = likeness(reference, await comparison(rec, signal));
        checked++;
        if (score >= 0.70) hits.push({ rec, score });
      } catch { check(signal); skipped++; }
    }
  }
  await Promise.all([lane(), lane(), lane()]);
  check(signal);
  const items = hits.filter(h => visible(h.rec)).sort((a, b) => b.score - a.score || b.rec.ts - a.rec.ts)
    .slice(0, 20).map(({ rec, score }) => ({
      key: 'media:' + rec.id, type: rec.kind === 'document' ? 'document' : 'image', id: rec.id, ts: rec.ts || 0,
      record: rec, similarity: Math.round(score * 1000) / 1000, evidence: 'Visual similarity',
    }));
  return { items, total: rows.length, checked, skipped, nextOffset: cursor < rows.length ? cursor : null, ms: Date.now() - start };
}

// Background face scans only open a Library original already on this PC.
async function localPhoto(rec, signal) {
  if (!visible(rec) || rec.kind !== 'image') throw unavailable();
  const data = await read(path.join(cfg.IMAGES_DIR, rec.filename), cfg.IMAGES_DIR, 48 * MB, signal);
  if (!visible(rec) || !raster(data)) throw unavailable();
  return data;
}

module.exports = { localPhoto, MAX_UPLOAD_BYTES, canPreview, preview, extract, similar };

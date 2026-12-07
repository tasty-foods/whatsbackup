'use strict';
const { Worker } = require('node:worker_threads');
const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const cfg = require('../config');
const settings = require('../settings');
const PreviewFormat = require('../../public/preview-format');
// Keep readers warm while browsing or indexing in bursts, then release their
// V8 heaps and decoders. An unreferenced worker alone still occupies memory.
const READER_IDLE_MS = 15000;
function lane(timeout) {
  let worker, active, idleTimer, sequence = 0;
  const queue = [];

  function finish(error, result) {
    const job = active;
    clearTimeout(job.timer);
    active = null;
    if (error) job.reject(error); else job.resolve(result);
    next();
  }
  function retire(current, error) {
    if (worker !== current) return;
    clearTimeout(idleTimer);
    worker = null;
    current.terminate().catch(() => {});
    if (active) finish(error);
  }
  function spawn() {
    const current = new Worker(path.join(__dirname, 'worker.js'));
    current.on('message', message => {
      if (worker === current && active?.id === message.id) {
        finish(message.error ? new Error(message.error) : null, message.result);
      }
    });
    current.on('error', error => retire(current, error));
    current.once('exit', () => retire(current, new Error('File reader stopped. Retry this item.')));
    return current;
  }
  function next() {
    if (active) return;
    if (!queue.length) {
      if (worker) {
        const current = worker;
        current.unref();
        idleTimer = setTimeout(() => retire(current), READER_IDLE_MS);
        idleTimer.unref();
      }
      return;
    }
    clearTimeout(idleTimer);
    active = { ...queue.shift(), id: ++sequence };
    try {
      worker ||= spawn();
      const current = worker;
      current.ref();
      active.timer = setTimeout(() => retire(current, new Error('File reading timed out. Make cloud files available offline and retry.')), timeout);
      current.postMessage({ ...active.task, id: active.id });
    } catch (error) {
      if (worker) retire(worker, error); else finish(error);
    }
  }
  return task => new Promise((resolve, reject) => { queue.push({ task, resolve, reject }); next(); });
}
const indexing = lane(120000), thumbs = lane(20000);
const documentCards = lane(30000), documentReader = lane(60000);
const dirsFor = rec => require('../backup').pathsFor(rec).map(file => path.dirname(file));
const thumbnailPath = (rec, suffix = '') => path.join(cfg.DATA_DIR, 'thumbnails', crypto.createHash('sha256').update(`${rec.id}:${rec.size}:${rec.filename}${suffix}`).digest('hex') + '.jpg');
const extract = (rec, options = {}) => { const s = settings.read(); return indexing({ ...rec, dirs: dirsFor(rec), frames: s.aiVideoFrames, pages: s.aiDocumentPages, ocrPages: s.aiOcrPages, poster: rec.kind === 'video' ? thumbnailPath(rec) : null, ...options }); };
const pending = new Map();
async function thumbnail(rec, large = false) {
  const format = rec.kind === 'document' ? PreviewFormat.of(rec) : null;
  const destination = thumbnailPath(rec, format ? ':' + format + (large ? ':large' : '') : '');
  try { await fs.access(destination); return destination; } catch (_) {}
  if (rec.kind === 'video') return null;
  const run = large ? documentReader : format ? documentCards : thumbs;
  if (!pending.has(destination)) pending.set(destination, run({ action: 'thumbnail', filename: rec.filename, dirs: dirsFor(rec), destination, format,
    extension: format ? PreviewFormat.extension(rec) : null, edge: large ? 2000 : undefined }).finally(() => pending.delete(destination)));
  return pending.get(destination);
}

// The grid keeps only small excerpts. Opening a file gets its own reader so it
// doesn't wait behind all the visible cards on a slow mounted drive.
const excerpts = new Map();
async function documentPreview(rec, compact) {
  const key = JSON.stringify([rec.id, rec.filename, rec.size, compact]);
  if (compact && excerpts.has(key)) return excerpts.get(key);
  if (!pending.has(key)) {
    const run = compact ? documentCards : documentReader;
    pending.set(key, run({ ...rec, dirs: dirsFor(rec), action: 'document-preview', compact, ocrPages: 0 }).then(result => {
      // Embedded covers are already cached by the dashboard's HTTP response.
      // Keep just the small text/cell excerpts in the capture engine.
      if (compact && !result.cover) {
        if (excerpts.size >= 512) excerpts.delete(excerpts.keys().next().value);
        excerpts.set(key, result);
      }
      return result;
    }).finally(() => pending.delete(key)));
  }
  return pending.get(key);
}
module.exports = { extract, thumbnail, documentPreview, dirsFor };

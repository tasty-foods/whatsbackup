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
// Ending a reader does not end the ffmpeg it started, and takes ffmpeg's own
// time limit with it. The reader is told to be done this much earlier.
const READER_MARGIN_MS = 2000;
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
        finish(message.error ? Object.assign(new Error(message.error), message.code ? { code: message.code } : {}) : null, message.result);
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
      active.timer = setTimeout(() => retire(current, Object.assign(new Error('File reading timed out. Make cloud files available offline and retry.'), { code: 'FILE_UNAVAILABLE' })), timeout);
      current.postMessage({ ...active.task, id: active.id, endsAt: Date.now() + timeout - READER_MARGIN_MS });
    } catch (error) {
      if (worker) retire(worker, error); else finish(error);
    }
  }
  return task => new Promise((resolve, reject) => { queue.push({ task, resolve, reject }); next(); });
}
const indexing = lane(120000), thumbs = lane(20000);
const documentCards = lane(30000), documentReader = lane(60000);
// Video posters have a lane of their own: a slow clip on the cloud drive must
// not hold up the photo thumbnails behind it.
const posters = lane(30000);
const pathsFor = rec => require('../backup').pathsFor(rec);
const thumbnailPath = (rec, suffix = '') => path.join(cfg.DATA_DIR, 'thumbnails', crypto.createHash('sha256').update(`${rec.id}:${rec.size}:${rec.filename}${suffix}`).digest('hex') + '.jpg');
const extract = (rec, options = {}) => { const s = settings.read(); return indexing({ ...rec, paths: pathsFor(rec), frames: s.aiVideoFrames, pages: s.aiDocumentPages, ocrPages: s.aiOcrPages, poster: rec.kind === 'video' ? thumbnailPath(rec) : null, ...options }); };
const pending = new Map();
async function thumbnail(rec, large = false, priorPoster) {
  const format = rec.kind === 'document' ? PreviewFormat.of(rec) : null;
  const destination = thumbnailPath(rec, format ? ':' + format + (large ? ':large' : '') : '');
  // Share cache probes as well as decoding when the grid and viewer overlap.
  if (!pending.has(destination)) {
    pending.set(destination, readThumbnail(rec, large, format, destination, priorPoster).finally(() => pending.delete(destination)));
  }
  return pending.get(destination);
}
async function readThumbnail(rec, large, format, destination, priorPoster) {
  try { await fs.access(destination); return destination; } catch (_) {}
  if (rec.kind === 'video' && priorPoster) {
    const file = await priorPoster(rec.id);
    if (file) return file;
  }
  if (rec.kind === 'video' || format === 'video') return poster(rec, destination);
  const run = large ? documentReader : format ? documentCards : thumbs;
  return run({ action: 'thumbnail', filename: rec.filename, paths: pathsFor(rec), destination, format,
    extension: format ? PreviewFormat.extension(rec) : null, edge: large ? 2000 : undefined });
}

// A clip that could not be decoded is not tried again on every view for a
// day. One that could not be reached (the drive offline) is tried again next
// time. Either way the caller falls back to its own way of making a poster.
const POSTER_RETRY_MS = 24 * 3600 * 1000;
const posterFailed = new Map();
function poster(rec, destination) {
  const key = destination;
  const at = posterFailed.get(key);
  if (at && Date.now() - at < POSTER_RETRY_MS) return Promise.resolve(null);
  return posters({ action: 'thumbnail', filename: rec.filename, paths: pathsFor(rec), destination, format: 'video' })
    .then(file => { posterFailed.delete(key); return file; }, error => {
      if (!['MISSING', 'FILE_UNAVAILABLE'].includes(error && error.code)) {
        if (posterFailed.size >= 2000) posterFailed.delete(posterFailed.keys().next().value);
        posterFailed.set(key, Date.now());
      }
      return null;
    });
}

// Every cached picture of a record, in each size and preview kind, so a file
// deleted for ever leaves no thumbnail behind.
const FORMATS = ['pdf', 'sheet', 'text', 'image', 'video', 'audio', 'file'];
async function dropThumbnails(rec) {
  excerpts.delete(JSON.stringify([rec.id, rec.filename, rec.size, true]));
  const suffixes = ['', ...FORMATS.flatMap(f => [':' + f, ':' + f + ':large'])];
  let removed = 0;
  for (const suffix of suffixes) {
    const file = thumbnailPath(rec, suffix);
    posterFailed.delete(file);
    try { await fs.rm(file); removed++; } catch (_) {}
  }
  return removed;
}

// The grid keeps only small excerpts. Opening a file gets its own reader so it
// doesn't wait behind all the visible cards on a slow mounted drive.
const excerpts = new Map();
async function documentPreview(rec, compact) {
  const key = JSON.stringify([rec.id, rec.filename, rec.size, compact]);
  if (compact && excerpts.has(key)) return excerpts.get(key);
  if (!pending.has(key)) {
    const run = compact ? documentCards : documentReader;
    pending.set(key, run({ ...rec, paths: pathsFor(rec), action: 'document-preview', compact, ocrPages: 0 }).then(result => {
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
// Only called internally with a staged file. The original basename tells the
// worker its format, never its location. Do not render scans or contact AI.
function screenDocument(file, name, mimetype) {
  return indexing({ kind:'document', filename:path.basename(name), mimetype,
    paths:[file], pages:6, ocrPages:0 });
}
module.exports = { extract, thumbnail, documentPreview, pathsFor, thumbnailPath, dropThumbnails, screenDocument };

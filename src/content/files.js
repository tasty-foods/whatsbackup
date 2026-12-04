'use strict';
const { Worker } = require('node:worker_threads');
const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const cfg = require('../config');
const settings = require('../settings');
const PreviewFormat = require('../../public/preview-format');
// Separate small thumbnail queue: a slow cloud video never holds up the library.
function lane(timeout) {
  let worker, busy = false, sequence = 0;
  const queue = [];
  function next() {
    if (busy || !queue.length) return;
    busy = true;
    const job = queue.shift();
    worker ||= new Worker(path.join(__dirname, 'worker.js'));
    worker.ref();
    let timer;
    const finish = (error, result, stopped = false) => {
      clearTimeout(timer);
      const current = worker;
      current?.removeAllListeners('message'); current?.removeAllListeners('error'); current?.removeAllListeners('exit');
      if (stopped) { worker = null; current?.terminate(); }
      else current?.unref();
      if (error) job.reject(error); else job.resolve(result);
      busy = false; next();
    };
    worker.once('message', message => finish(message.error ? new Error(message.error) : null, message.result));
    worker.once('error', error => finish(error, null, true));
    worker.once('exit', () => finish(new Error('File reader stopped. Retry this item.'), null, true));
    timer = setTimeout(() => finish(new Error('File reading timed out. Make cloud files available offline and retry.'), null, true), timeout);
    worker.postMessage({ ...job.task, id: ++sequence });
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
      if (compact) {
        if (excerpts.size >= 512) excerpts.delete(excerpts.keys().next().value);
        excerpts.set(key, result);
      }
      return result;
    }).finally(() => pending.delete(key)));
  }
  return pending.get(key);
}
module.exports = { extract, thumbnail, documentPreview, dirsFor };

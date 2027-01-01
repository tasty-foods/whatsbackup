'use strict';
// Pictures and video frames for the engine, which has no decoder of its own.
//
// Two ways to get one: the Electron shell (Chromium's decoders, over the
// request channel in src/shell.js), and — when the engine runs on its own,
// from source or under test — the `sharp` module if it happens to be
// installed. Neither is required: every function answers null when it
// cannot help, and the callers carry on without.
//
// Also owns the thumbnail cache. A gallery of a thousand phone photos at full
// size is a thousand multi-megabyte decodes; a 400px JPEG each makes the grid
// instant, and a video gets a real first frame instead of a request to a
// cloud drive for its metadata.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const shell = require('./shell');
const paths = require('./paths');

const THUMB_DIR = path.join(paths.APP_HOME, 'thumbs');
const THUMB_EDGE = 420;
const FRAME_EDGE = 768;

let sharp = null;
try { sharp = require('sharp'); } catch (_) { sharp = null; }

const hasShell = () => shell.available();

// A JPEG no larger than `max` on its longest side, or null.
async function resize(bytes, max) {
  const r = await shell.request('shrink', { max, data: new Uint8Array(bytes) }, 15000);
  if (r && r.data) return Buffer.from(r.data);
  if (sharp) {
    try { return await sharp(bytes).rotate().resize({ width: max, height: max, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer(); }
    catch (_) { return null; }
  }
  return null;
}

// A few frames from a video, as JPEG buffers, or null when nothing can decode it.
// The shell decodes one video at a time, so requests wait their turn here:
// the 45 s allowed for an answer starts when it is this request's turn, not
// while it stands behind slow clips from the cloud drive.
const FRAMES_TIMEOUT_MS = 45000;
let framesTurn = Promise.resolve();
function askFrames(file, count, max) {
  const turn = framesTurn.then(async () => {
    const started = Date.now();
    const r = await shell.request('frames', { file, count, max }, FRAMES_TIMEOUT_MS);
    if (r && Array.isArray(r.frames) && r.frames.length) return { frames: r.frames.map((f) => Buffer.from(f)) };
    // An answer well before the deadline is a refusal; one at the deadline is
    // no answer at all (the shell busy or gone), which says nothing about the file.
    return { frames: null, refused: shell.available() && Date.now() - started < FRAMES_TIMEOUT_MS - 5000 };
  });
  framesTurn = turn.catch(() => {});
  return turn;
}
async function videoFrames(file, { count = 3, max = FRAME_EDGE } = {}) {
  return (await askFrames(file, count, max)).frames;
}

// A perceptual fingerprint (difference hash, 64 bits) plus the image size.
// Two pictures that differ only by a re-encode or a small edit sit a few bits
// apart; unrelated pictures sit around thirty apart.
async function fingerprint(bytes) {
  const r = await shell.request('fingerprint', { data: new Uint8Array(bytes) }, 15000);
  if (r && r.hash) return { hash: r.hash, width: r.width || 0, height: r.height || 0 };
  if (sharp) {
    try {
      const img = sharp(bytes).rotate();
      const meta = await img.metadata();
      const { data } = await img.grayscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
      return { hash: dhashFromGray(data, 9, 8), width: meta.width || 0, height: meta.height || 0 };
    } catch (_) { return null; }
  }
  return null;
}

// Shared with the shell, which computes the same thing from Chromium's bitmap.
function dhashFromGray(gray, w, h) {
  let bits = '';
  for (let y = 0; y < h; y++) for (let x = 0; x < w - 1; x++) bits += gray[y * w + x] > gray[y * w + x + 1] ? '1' : '0';
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex;
}

function hammingHex(a, b) {
  if (!a || !b || a.length !== b.length) return 64;
  let d = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) { d += x & 1; x >>= 1; }
  }
  return d;
}

/* ---------------- thumbnails ---------------- */
const thumbPath = (id) => path.join(THUMB_DIR, crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, 24) + '.jpg');
const inflight = new Map();

// Thumbnails that could not be made, so a clip no decoder can read is not
// fetched from the cloud drive and queued again on every view. A refusal is
// remembered for 6 hours, or until the file changes size; a request that got
// no answer at all only for 10 minutes. Forgotten on restart.
const FAILED_FOR_MS = 6 * 3600 * 1000;
const NO_ANSWER_FOR_MS = 10 * 60 * 1000;
const failures = new Map();              // id -> { until, size }
function failedRecently(id, size) {
  const f = failures.get(id);
  if (!f) return false;
  if (Date.now() < f.until && (size == null || f.size == null || f.size === size)) return true;
  failures.delete(id);
  return false;
}
const noteFailed = (id, size, forMs) => failures.set(id, { until: Date.now() + forMs, size });
// For the poster route: whether this item's thumbnail failed a short while ago.
const thumbnailFailed = (id) => failedRecently(id, null);

// The cached thumbnail's path when it was made before, without touching the original.
function cachedThumbnail(id) {
  const out = thumbPath(id);
  try { return fs.existsSync(out) ? out : null; } catch (_) { return null; }
}
async function cachedThumbnailAsync(id) {
  const out = thumbPath(id);
  try { await fs.promises.access(out); return out; } catch (_) { return null; }
}

// The cached thumbnail's path, made on first request. Images are resized;
// videos get their first usable frame. Null when it cannot be made, in which
// case the caller serves the original. Without `file` only the cache is asked.
async function thumbnail(rec, file) {
  if (!rec) return null;
  const out = thumbPath(rec.id);
  try { await fs.promises.access(out); return out; } catch (_) {}
  if (!file) return null;
  if (inflight.has(rec.id)) return inflight.get(rec.id);
  const job = (async () => {
    let size = null;
    try {
      try { size = (await fs.promises.stat(file)).size; } catch (_) {}
      if (failedRecently(rec.id, size)) return null;
      await fs.promises.mkdir(THUMB_DIR, { recursive: true });
      let jpeg = null;
      if (rec.kind === 'video') {
        const answer = await askFrames(file, 1, THUMB_EDGE);
        jpeg = answer.frames && answer.frames[0];
        if (!jpeg && hasShell()) noteFailed(rec.id, size, answer.refused ? FAILED_FOR_MS : NO_ANSWER_FOR_MS);
      } else if (rec.kind === 'image' || rec.kind === 'sticker') {
        const bytes = await fs.promises.readFile(file);
        jpeg = await resize(bytes, THUMB_EDGE);
        // Nothing to shrink (a small picture already) — serve the original.
        if (!jpeg && bytes.length < 120 * 1024) return null;
        if (!jpeg && (hasShell() || sharp)) noteFailed(rec.id, size, FAILED_FOR_MS);
      }
      if (!jpeg) return null;
      const tmp = out + '.part';
      await fs.promises.writeFile(tmp, jpeg);
      await fs.promises.rename(tmp, out);
      failures.delete(rec.id);
      return out;
    } catch (_) { return null; }
    finally { inflight.delete(rec.id); }
  })();
  inflight.set(rec.id, job);
  return job;
}

function dropThumbnail(id) { failures.delete(id); try { fs.rmSync(thumbPath(id), { force: true }); } catch (_) {} }

module.exports = { resize, videoFrames, fingerprint, dhashFromGray, hammingHex, thumbnail, cachedThumbnail, cachedThumbnailAsync, thumbnailFailed, dropThumbnail, hasShell, THUMB_DIR, hasSharp: () => !!sharp };

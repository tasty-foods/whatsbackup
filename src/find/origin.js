'use strict';
// Where a found picture comes from, so the results can be narrowed in one click:
//   ai    made by ChatGPT or Gemini, a later copy of such a picture, or a file
//         that still has the name an AI maker gave it
//   made  drawn or captured on a screen: a design, a screenshot, a chart
//   real  everything else
// Read from what the archive already holds: nothing is opened or sent, and a
// picture that nothing marks as AI is never called AI.
const AI_NAME = /^(?:chatgpt image\b|dall[\s._·-]*e\b|gemini[\s_]generated[\s_]image|firefly[\s_])/i;
const ON_SCREEN = new Set(['design', 'screenshot', 'chart', 'map', 'meme']);
const KINDS = ['real', 'ai', 'made'];

const madeByAi = (rec) => (rec.source === 'gemini' && rec.generated !== false) || (rec.source === 'chatgpt' && rec.generated === true);
const namedByAi = (rec) => [rec.docName, rec.originalFilename].some((name) => AI_NAME.test(String(name || '').trim()));

/* ---------------- copies of an AI picture ---------------- */
// WhatsApp takes away every mark of where a picture was made, but a copy has
// the same bytes or nearly the same fingerprint: made smaller and compressed
// again, 92 in 100 pictures moved by seven bits or fewer (three bits: 52).
// Fingerprints alone are weak: two plain cards can share one, so a picture
// without enough detail in it is not compared. And a copy is never older than
// its original: a photo that AI was asked to edit stays a real photo, and so
// does every later copy of it.
const COPY_BITS = 7, DETAIL_BITS = 16, CLOCK_MS = 2 * 60 * 1000;
const BITS = new Uint8Array(65536);
for (let i = 1; i < 65536; i++) BITS[i] = BITS[i >> 1] + (i & 1);
// A fingerprint as four numbers of sixteen bits, or null when there is nothing to compare.
function readPrint(row, ts) {
  if (!(row.width > 0 && row.height > 0)) return null;
  const left = parseInt(row.hash.slice(0, 8), 16), right = parseInt(row.hash.slice(8), 16);
  const p0 = left >>> 16, p1 = left & 65535, p2 = right >>> 16, p3 = right & 65535, n = BITS[p0] + BITS[p1] + BITS[p2] + BITS[p3];
  return n >= DETAIL_BITS && n <= 64 - DETAIL_BITS ? { p0, p1, p2, p3, shape: Math.log(row.width / row.height), ts: ts || 0, copy: null, edited: null } : null;
}
const alike = (a, b) => BITS[a.p0 ^ b.p0] + BITS[a.p1 ^ b.p1] + BITS[a.p2 ^ b.p2] + BITS[a.p3 ^ b.p3] <= COPY_BITS && Math.abs(a.shape - b.shape) < 0.02;
// The eight bytes of a fingerprint, each in its own range: with at most seven
// bits apart, one of them is always the same.
const bytesOf = (p) => [p.p0 >> 8, 256 + (p.p0 & 255), 512 + (p.p1 >> 8), 768 + (p.p1 & 255), 1024 + (p.p2 >> 8), 1280 + (p.p2 & 255), 1536 + (p.p3 >> 8), 1792 + (p.p3 & 255)];

let known = null;
function originals() {
  const store = require('../store');
  let db = null, mark = '';
  try { db = require('../ai/store').db(); const r = db.prepare('SELECT COUNT(*) n, MAX(created_at) t FROM ai_fingerprints').get(); mark = r.n + ':' + r.t; } catch (_) { mark = ''; }   // no fingerprints made yet
  const key = store.catalogRevision?.() + '|' + mark;
  if (known && known.key === key) return known;
  const made = new Set(), times = new Map(), hashes = new Set(), prints = new Map(), near = Array.from({ length: 2048 }, () => []);
  // Also what was let go of since: a copy of it was still made by AI.
  for (const rec of store.everyRecord ? store.everyRecord() : store.listRecords({})) {
    if (rec.kind !== 'image') continue;
    times.set(rec.id, rec.ts || 0);
    if (madeByAi(rec)) { made.add(rec.id); if (rec.hash) hashes.add(rec.hash); }
  }
  if (mark && made.size) try {
    for (const row of db.prepare('SELECT ref_id, hash, width, height FROM ai_fingerprints WHERE length(hash) = 16').all()) {
      const print = times.has(row.ref_id) && readPrint(row, times.get(row.ref_id));
      if (!print) continue;
      if (!made.has(row.ref_id)) { prints.set(row.ref_id, print); continue; }
      for (const at of bytesOf(print)) near[at].push(print);
    }
  } catch (_) { /* only copies with the same bytes are recognised */ }
  known = { key, hashes, prints, near };
  return known;
}
// Whether AI made this picture out of one that was already here.
function edited(one, all) {
  if (one.edited === null) {
    one.edited = false;
    for (const print of all.prints.values()) if (print.ts < one.ts - CLOCK_MS && alike(print, one)) { one.edited = true; break; }
  }
  return one.edited;
}
function copyOfAi(rec, all) {
  if (rec.hash && all.hashes.has(rec.hash)) return true;
  const print = all.prints.get(rec.id);
  if (!print) return false;
  if (print.copy === null) {
    print.copy = false;
    look: for (const at of bytesOf(print)) for (const one of all.near[at]) {
      if (alike(one, print) && one.ts <= print.ts + CLOCK_MS && !edited(one, all)) { print.copy = true; break look; }
    }
  }
  return print.copy;
}

/* ---------------- what the AI said a picture is ---------------- */
function kindsOf(ids) {
  const cached = require('../content/search').imageKindCache?.();
  const out = cached || new Map();
  const missing = cached ? ids.filter(id => !cached.has(id)) : ids;
  if (!missing.length) return out;
  try {
    const db = require('../ai/store').db();
    for (let i = 0; i < missing.length; i += 500) {
      const some = missing.slice(i, i + 500);
      const rows = db.prepare(`SELECT ref_id, json_extract(label_json, '$.kind') kind FROM ai_labels
        WHERE kind = 'image' AND json_valid(label_json) AND ref_id IN (${some.map(() => '?').join(',')})`).all(...some);
      // An unread image is a known result too. A failed query is retried.
      if (cached) for (const id of some) out.set(id, '');
      for (const row of rows) out.set(row.ref_id, String(row.kind || '').trim().toLowerCase());
    }
  } catch (_) { /* not read by the AI: nothing says it was made on a screen */ }
  return out;
}

// id -> 'real' | 'ai' | 'made', for the pictures given.
function originsOf(recs) {
  const out = new Map();
  if (!recs.length) return out;
  const all = originals(), rest = [];
  for (const rec of recs) {
    if (madeByAi(rec) || namedByAi(rec) || copyOfAi(rec, all)) out.set(rec.id, 'ai');
    else if (rec.kind === 'sticker') out.set(rec.id, 'made');
    else rest.push(rec.id);
  }
  const kinds = kindsOf(rest);
  for (const id of rest) out.set(id, ON_SCREEN.has(kinds.get(id)) ? 'made' : 'real');
  return out;
}

const forget = () => { known = null; };
module.exports = { originsOf, KINDS, forget, ready: originals };

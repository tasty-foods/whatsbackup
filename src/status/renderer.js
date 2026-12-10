'use strict';
// Text statuses, rendered by us. The library exposes no font or background
// options for native text statuses, and WhatsApp's own palette is six flat
// colours — so instead of accepting that ceiling, text is set on a 1080×1920
// card in the Chromium this app already ships and posted as an image. Full
// typographic control, no new dependency, and the same card is the history
// thumbnail, so what you see later is exactly what went out.
//
// "How long is this video" is answered by ffmpeg (see ./probe.js): a blank
// browser page is not allowed to open a file from disk.
const fs = require('fs');
const path = require('path');
const cfg = require('../config');
const wa = require('../whatsapp');

const STATUS_DIR = path.join(cfg.DATA_DIR, 'status');

const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Long text shrinks rather than overflows: the font size is a clamp on the
// text length, tuned so a five-word punch fills the frame and a paragraph
// still fits with air around it.
const sizeFor = (text) => {
  const n = String(text || '').length;
  if (n <= 40) return 110;
  if (n <= 90) return 88;
  if (n <= 180) return 68;
  if (n <= 320) return 54;
  return 44;
};

const BASE = (inner, bg, fg) => `<!doctype html><meta charset="utf-8"><style>
  * { margin:0; box-sizing:border-box; }
  html,body { width:1080px; height:1920px; }
  body { display:flex; align-items:center; justify-content:center; padding:110px 90px;
    font-family:"Segoe UI", -apple-system, Roboto, sans-serif; background:${bg}; color:${fg};
    text-align:center; overflow:hidden; }
  .txt { font-weight:700; line-height:1.22; letter-spacing:-.01em; white-space:pre-wrap; word-wrap:break-word; max-width:100%; }
  .foot { position:fixed; left:0; right:0; bottom:70px; font-size:30px; font-weight:600; opacity:.65; letter-spacing:.12em; text-transform:uppercase; }
</style><body>${inner}</body>`;

const TEMPLATES = {
  // The default: deep green-to-teal, white text — at home next to WhatsApp
  // without pretending to be it.
  gradient: (text, foot) => BASE(
    `<div class="txt" style="font-size:${sizeFor(text)}px; text-shadow:0 4px 30px rgba(0,0,0,.25)">${esc(text)}</div>${foot ? `<div class="foot">${esc(foot)}</div>` : ''}`,
    'linear-gradient(160deg,#075e54 0%,#128c7e 55%,#1fa855 100%)', '#ffffff'),

  night: (text, foot) => BASE(
    `<div class="txt" style="font-size:${sizeFor(text)}px">${esc(text)}</div>${foot ? `<div class="foot" style="color:#25d366">${esc(foot)}</div>` : ''}`,
    'radial-gradient(120% 120% at 30% 20%, #1b242e 0%, #0b0f14 70%)', '#e7edf3'),

  paper: (text, foot) => BASE(
    `<div class="txt" style="font-size:${sizeFor(text)}px; font-family:Georgia, 'Times New Roman', serif; font-weight:600">${esc(text)}</div>${foot ? `<div class="foot" style="color:#8a6f5e">${esc(foot)}</div>` : ''}`,
    'linear-gradient(180deg,#f7f3e9 0%, #efe7d6 100%)', '#2b2418'),

  bold: (text, foot) => BASE(
    `<div class="txt" style="font-size:${Math.round(sizeFor(text) * 1.05)}px; text-transform:uppercase; letter-spacing:.02em">${esc(text)}</div>${foot ? `<div class="foot" style="color:#ffd9cf">${esc(foot)}</div>` : ''}`,
    'linear-gradient(150deg,#c8452a 0%, #8f2f1c 100%)', '#fff6f3'),
};
const TEMPLATE_NAMES = Object.keys(TEMPLATES);

let previewBrowser = null, previewStarting = null, previewUsers = 0, previewIdle = null, stopped = false;
const connected = (b) => {
  try { return !!b && (b.connected ?? (typeof b.isConnected === 'function' ? b.isConnected() : true)); }
  catch (_) { return false; }
};

// A page in the small browser this module starts for itself when WhatsApp's
// is not there to borrow. It closes again after 15 idle seconds.
async function withOwnPage(fn) {
  if (stopped) throw new Error('The app is closing.');
  clearTimeout(previewIdle); previewUsers++;
  let page;
  try {
    try {
      if (!previewBrowser) {
        previewStarting ||= require('puppeteer').launch({ headless: true, ...(cfg.CHROME_PATH ? { executablePath: cfg.CHROME_PATH } : {}) }).then(b => {
          previewBrowser = b; b.once('disconnected', () => { if (previewBrowser === b) previewBrowser = null; }); return b;
        }).finally(() => { previewStarting = null; });
        await previewStarting;
      }
      if (stopped || !previewBrowser) throw new Error(stopped ? 'The app is closing.' : 'It closed again at once.');
    } catch (e) { throw new Error('The local preview renderer could not start. Restart the desktop app. ' + e.message); }
    page = await previewBrowser.newPage();
    return await fn(page);
  } finally {
    try { await page?.close(); } catch (_) {}
    if (--previewUsers === 0 && !stopped) {
      previewIdle = setTimeout(() => { const b = previewBrowser; previewBrowser = null; b?.close().catch(() => {}); }, 15000);
      previewIdle.unref?.();
    }
  }
}

// Borrows WhatsApp's browser when it is up, which saves starting a second
// one. While WhatsApp is reconnecting that browser can vanish under us, so a
// page that will not open, or a render cut off because the browser went away,
// is done again in our own browser instead of failing.
async function withPage(fn) {
  let borrowed = null;
  try { borrowed = typeof wa.getBrowser === 'function' ? wa.getBrowser() : null; } catch (_) {}
  if (borrowed && connected(borrowed)) {
    let page = null;
    try { page = await borrowed.newPage(); return await fn(page); }
    catch (e) { if (page && connected(borrowed)) throw e; }   // the render itself failed: say so
    finally { try { await page?.close(); } catch (_) {} }
  }
  return withOwnPage(fn);
}

// Called when the app is closing: stops the idle timer and closes the preview
// browser if this module started one (the browser borrowed from WhatsApp is
// closed by its owner). Safe to call twice, never throws, done within 8 s.
async function shutdown() {
  stopped = true;
  clearTimeout(previewIdle); previewIdle = null;
  const settle = (p, ms) => new Promise((resolve) => {
    const t = setTimeout(() => resolve('timeout'), ms); t.unref?.();
    Promise.resolve(p).then(() => { clearTimeout(t); resolve('ok'); }, () => { clearTimeout(t); resolve('failed'); });
  });
  try {
    const starting = previewStarting;
    if (!previewBrowser && starting && await settle(starting, 3000) === 'timeout') {
      starting.then((b) => b.close()).catch(() => {});   // still starting: close it the moment it is up
    }
    const b = previewBrowser; previewBrowser = null;
    if (!b) return;
    let how = 'failed';
    try { how = await settle(b.close(), 4500); } catch (_) {}
    if (how !== 'ok') { try { b.process()?.kill(); } catch (_) {} }
  } catch (_) {}
}

// Renders one card and returns its file path (kept under data/status — these
// double as the history thumbnails).
async function renderCard(text, template, foot) {
  fs.mkdirSync(STATUS_DIR, { recursive: true });
  const tpl = TEMPLATES[template] || TEMPLATES.gradient;
  const file = path.join(STATUS_DIR, `card-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`);
  await withPage(async (page) => {
    await page.setViewport({ width: 1080, height: 1920, deviceScaleFactor: 1 });
    await page.setContent(tpl(text, foot), { waitUntil: 'load' });
    await page.screenshot({ type: 'jpeg', quality: 90, path: file });
  });
  return file;
}

// Duration and dimensions of a video. Kept under this name for callers; the
// work is done by ffmpeg in ./probe.js.
const probeVideo = (filePath) => require('./probe').probeVideo(filePath);

// A copy for the history thumbnail, so the log survives the original being
// consumed from a folder or deleted. Big videos are referenced, not copied.
// Only pictures and videos are ever copied: this folder is shown in the
// dashboard, and no other kind of file has a reason to land in it.
const KEEP_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.mp4', '.mov', '.3gp']);
function keepForHistory(filePath) {
  try {
    const ext = path.extname(String(filePath)).toLowerCase();
    if (!KEEP_EXT.has(ext)) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 30 * 1024 * 1024) return null;
    fs.mkdirSync(STATUS_DIR, { recursive: true });
    const stem = path.basename(String(filePath), path.extname(String(filePath))).replace(/[^A-Za-z0-9._-]/g, '_');
    const name = `hist-${Date.now()}-${stem}${ext}`;
    fs.copyFileSync(filePath, path.join(STATUS_DIR, name));
    return name;
  } catch (_) { return null; }
}

module.exports = { renderCard, probeVideo, keepForHistory, shutdown, TEMPLATE_NAMES, STATUS_DIR };

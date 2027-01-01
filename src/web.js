'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const store = require('./store');
const settings = require('./settings');
const paths = require('./paths');
const maintenance = require('./maintenance');
const messages = require('./messages');
const exporter = require('./exporter');
const contacts = require('./contacts');
const logger = require('./logger');
const { getState, getHealth, runBackfill, unlink, reconnectNow } = require('./whatsapp');

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

// Reject requests whose Host header isn't a loopback name — defeats DNS-rebinding
// even though we also bind to 127.0.0.1.
function localHostOnly(req, res, next) {
  // URL handles the bracketed IPv6 form — "[::1]:8788".split(':') would yield "[".
  const raw = String(req.headers.host || '');
  if (raw) {
    let host = null;
    try { host = new URL('http://' + raw).hostname.toLowerCase(); } catch (_) {}
    if (!host || !LOCAL_HOSTS.has(host)) return res.status(403).json({ error: 'forbidden host' });
  }
  next();
}

// For state-changing routes, reject cross-site Origins (CSRF defense-in-depth).
function sameOrigin(req, res, next) {
  const o = req.headers.origin;
  if (o) {
    try { if (!LOCAL_HOSTS.has(new URL(o).hostname.toLowerCase())) return res.status(403).json({ error: 'bad origin' }); }
    catch (_) { return res.status(403).json({ error: 'bad origin' }); }
  }
  next();
}

// The API, thumbnails and the set-aside files answer only to the dashboard's
// own pages. A browser says where a request comes from: another site, or a
// page on another port of this PC, is refused here whatever the method. A
// request with neither header (the desktop shell, a tool on this PC) passes.
function sameSiteOnly(req, res, next) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return res.status(403).json({ error: 'bad origin' });
  const origin = req.headers.origin;
  if (origin) {
    let own = false;
    // The Host header was already proven to be a loopback name, so comparing
    // with it checks the port too, whichever port the engine listens on.
    try { const from = new URL(origin); own = from.protocol === 'http:' && from.host === String(req.headers.host || '').toLowerCase(); } catch (_) {}
    if (!own) return res.status(403).json({ error: 'bad origin' });
  }
  next();
}

// A file name and nothing else. Two dots in a row are fine ("Mom...", "v2..final");
// what is refused is anything that could name another folder, a drive, or an
// alternate stream of a file ("a.txt:stream").
function safeName(name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/:\0]/.test(name) || path.basename(name) !== name) return null;
  return name;
}

// True when `child` is `parent` itself or sits inside it. On Windows this
// compares without regard to case, and a trailing slash changes nothing.
function isInside(parent, child) {
  if (!parent || !child) return false;
  const rel = path.relative(path.resolve(String(parent)), path.resolve(String(child)));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

// A folder on this PC, by drive letter. A network address (\\server\share) is
// not accepted: files would be sent to another computer.
const isLocalDir = (value) => /^[A-Za-z]:[\\/]/.test(value) && !value.includes('\0');
// Windows reads \/server as \\server too.
const isNetworkDir = (value) => /^[\\/]{2}/.test(value);

// Anything in the media folders came from outside - a chat, an email, an
// import - so none of it may run as a page of the dashboard. The browser is
// told not to guess the type, the response is sandboxed, and a file that is
// not a known picture, video or sound is sent as a download.
const INLINE_MEDIA = new Set(('jpg jpeg jpe jfif png gif webp avif heic heif bmp tif tiff dng '
  + 'mp4 m4v mov webm 3gp mkv avi ogg oga opus mp3 m4a aac wav flac amr weba').split(' '));
const MEDIA_TYPES = { jfif: 'image/jpeg', avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', opus: 'audio/ogg', amr: 'audio/amr' };
function mediaHeaders(res, filePath) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', 'sandbox');
  const ext = path.extname(String(filePath || '')).slice(1).toLowerCase();
  if (INLINE_MEDIA.has(ext)) { if (MEDIA_TYPES[ext]) res.setHeader('Content-Type', MEDIA_TYPES[ext]); return; }
  // attachment() also sets a type from the extension, so the plain type goes on after it.
  res.attachment(path.basename(String(filePath || '')) || 'file');
  res.type('application/octet-stream');
}

// The dashboard's own pages, for now only reported by the browser, not enforced.
const DASHBOARD_POLICY = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
  + "media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; worker-src 'self' blob:; object-src 'none'; "
  + "base-uri 'none'; form-action 'self'; frame-ancestors 'self'";

// Express 4 does not notice a promise that rejects inside a handler: the
// request would simply never be answered. Every handler is passed through
// this, so a failure reaches the error answer at the end of createApp.
const guarded = (fn) => (typeof fn !== 'function' || fn.length > 3 ? fn : function (req, res, next) {
  try {
    const result = fn.call(this, req, res, next);
    if (result && typeof result.catch === 'function') result.catch(next);
  } catch (error) { next(error); }
});

// One place that says what each setting is, so the POST handler can validate
// generically instead of growing an if-branch per field.
const SETTING_SPEC = {
  uiTheme: { type: 'enum', values: ['dark', 'amethyst', 'cobalt', 'copper', 'light', 'system'] },
  uiLayout: { type: 'enum', values: ['grid', 'masonry', 'list'] },
  uiDensity: { type: 'enum', values: ['comfortable', 'compact'] },
  uiStartView: { type: 'enum', values: ['search', 'overview', 'media', 'convo'] },
  uiReduceMotion: { type: 'bool' },
  uiVideoPreview: { type: 'bool' },
  uiShowCaptions: { type: 'bool' },
  performanceMode: { type: 'enum', values: ['quiet', 'balanced', 'fast'] },
  port: { type: 'int', min: 1024, max: 65535, restart: true },
  mediaRoot: { type: 'dir', restart: true },
  cloudRoot: { type: 'dir', restart: true },
  cloudLayout: {type:'enum',values:['content','flat','source-date']},
  gmailEnabled:{type:'bool'},
  gmailHoldJunk:{type:'bool'},
  filterImportExtras:{type:'bool'},
  importScreening:{type:'bool'},
  gmailQuery:{type:'path'},
  gmailSyncMinutes:{type:'int',min:0,max:10080},
  gmailMaxAttachmentMB:{type:'int',min:1,max:100},
  gmailMaxMessagesPerSync:{type:'int',min:1,max:5000},
  mirrorImages: { type: 'bool' },
  captureImages: { type: 'bool' },
  captureVideos: { type: 'bool' },
  captureVoice: { type: 'bool' },
  captureAudio: { type: 'bool' },
  captureDocuments: { type: 'bool' },
  captureStickers: { type: 'bool' },
  captureSent: { type: 'bool' },
  captureReceived: { type: 'bool' },
  captureGroups: { type: 'bool' },
  captureConversations: { type: 'bool' },
  backupConversations: { type: 'bool' },
  excludedChats: { type: 'list' },
  backfillLimit: { type: 'int', min: 50, max: 100000 },
  autoImportHours: { type: 'int', min: 0, max: 168 },
  downloadTimeoutSec: { type: 'int', min: 10, max: 600, restart: true },
  startWithWindows: { type: 'bool' },
  startMinimized: { type: 'bool' },
  closeToTray: { type: 'bool' },
  notifyOnProblem: { type: 'bool' },
  notifyArrivals: { type: 'bool' },
  notifyMessages: { type: 'bool' },
  notifyBackups: { type: 'bool' },
  notifySources: { type: 'bool' },
  notifyTasks: { type: 'bool' },
  notifyUpdates: { type: 'bool' },
  notifyStatus: { type: 'bool' },
  autoUpdate: { type: 'bool' },
  logMaxMB: { type: 'int', min: 1, max: 100, restart: true },
  setupComplete: { type: 'bool' },
  consentAccepted: { type: 'bool' },
  aiEnabled: { type: 'bool' },
  aiConsent: { type: 'bool' },
  aiProvider: { type: 'provider', restart: false },
  aiModel: { type: 'model' },
  aiBaseUrl: { type: 'url' },
  aiOpenaiApiMode: { type: 'enum', values: ['auto', 'responses', 'chat'] },
  aiOpenaiModelMode: { type: 'enum', values: ['manual', 'auto'] },
  aiOpenaiStrength: { type: 'enum', values: ['light', 'balanced', 'strong'] },
  aiOpenaiReasoningEffort: { type: 'enum', values: ['auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
  aiMode: { type: 'enum', values: ['manual', 'imports', 'assist', 'auto'] },
  aiAnalyseImages: { type: 'bool' },
  aiAnalyseChats: { type: 'bool' },
  aiAnalyseVideos: { type: 'bool' },
  aiAnalyseDocuments: { type: 'bool' },
  autoReadImportedDocuments: { type: 'bool' },
  aiVideoFrames: { type: 'int', min: 2, max: 12 },
  aiDocumentPages: { type: 'int', min: 1, max: 200 },
  aiOcrPages: { type: 'int', min: 0, max: 12 },
  aiSendDocumentText: { type: 'bool' },
  aiPaused: { type: 'bool' },
  aiResumeOnLaunch: { type: 'bool' },
  aiTranscribeAudio: { type: 'bool' },
  aiTopics: { type: 'bool' },
  aiEmbeddings: { type: 'bool' },
  aiFinals: { type: 'bool' },
  aiMonthlyBudget: { type: 'money', min: 0, max: 10000 },
  aiJsonSchema: { type: 'bool' },
  aiChain: { type: 'list' },
  aiChainModels: { type: 'map' },
  aiChainEnabled: { type: 'bool' },
  statusEnabled: { type: 'bool' },
  statusConsent: { type: 'bool' },
  statusPaused: { type: 'bool' },
  statusDryRun: { type: 'bool' },
  statusMaxPerDay: { type: 'int', min: 1, max: 12 },
  statusMinGapMin: { type: 'int', min: 10, max: 720 },
  statusCatchupMin: { type: 'int', min: 5, max: 720 },
  statusQuietFrom: { type: 'path' },
  statusQuietTo: { type: 'path' },
  statusFolder: { type: 'dir' },
  statusFooter: { type: 'path' },
  statusAiPrompt: { type: 'path' },
  statusAiChatAware: { type: 'bool' },
  chatgptEnabled: { type: 'bool' },
  chatgptScanHours: { type: 'int', min: 1, max: 168 },
  chatgptUploads: { type: 'bool' },
  chatgptGenerated: { type: 'bool' },
  chatgptSearchChats: { type: 'bool' },
  geminiEnabled: { type: 'bool' },
  geminiScanHours: { type: 'int', min: 1, max: 168 },
  googlePhotosEnabled: { type: 'bool' },
  googlePhotosScanHours: { type: 'scanHours', min: 1, max: 168 },
};

function coerce(spec, value) {
  if (spec.type === 'model') {
    if (typeof value !== 'string') return undefined;
    const model = value.trim();
    return model.length <= 1024 && !/^sk-/i.test(model) && !/\s|[<>"'`]/.test(model) ? model : undefined;
  }
  if (spec.type === 'enum') return spec.values.includes(value) ? value : undefined;
  if (spec.type === 'bool') return typeof value === 'boolean' ? value : undefined;
  if (spec.type === 'scanHours' && Number(value) === 0.25) return 0.25;
  if (spec.type === 'int' || spec.type === 'scanHours') {
    const n = typeof value === 'number' ? Math.floor(value) : parseInt(value, 10);
    if (!Number.isFinite(n) || n < spec.min || n > spec.max) return undefined;
    return n;
  }
  if (spec.type === 'path') return typeof value === 'string' ? value.trim() : undefined;
  // A folder: empty, or a drive-letter path on this PC.
  if (spec.type === 'dir') {
    if (typeof value !== 'string') return undefined;
    const dir = value.trim();
    return !dir || isLocalDir(dir) ? dir : undefined;
  }
  // An amount of money: decimals are allowed (0.5 is fifty cents), kept to the cent.
  if (spec.type === 'money') {
    const n = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() ? Number(value) : NaN);
    if (!Number.isFinite(n) || n < spec.min || n > spec.max) return undefined;
    return Math.round(n * 100) / 100;
  }
  // A provider the app knows. An empty one would leave the AI with nothing to call.
  if (spec.type === 'provider') {
    if (typeof value !== 'string' || !value.trim() || value.length > 40) return undefined;
    let known = null;
    try { known = require('./ai/presets').PRESETS; } catch (_) {}
    return !known || Object.hasOwn(known, value.trim()) ? value.trim() : undefined;
  }
  // The address of an AI service: https, or http for a model on this PC only,
  // and never with a name and password inside it.
  if (spec.type === 'url') {
    if (typeof value !== 'string') return undefined;
    const text = value.trim();
    if (!text) return '';
    let url;
    try { url = new URL(text); } catch (_) { return undefined; }
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname.toLowerCase());
    if (url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && local))) return undefined;
    return text;
  }
  if (spec.type === 'list') return Array.isArray(value) ? value.filter((x) => typeof x === 'string').slice(0, 500) : undefined;
  // A plain string->string map, e.g. provider -> model name. Anything else in
  // there is dropped rather than trusted.
  if (spec.type === 'map') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 50)) {
      if (typeof k === 'string' && typeof v === 'string') {
        const model = coerce({ type: 'model' }, v);
        if (model !== undefined) out[k.slice(0, 60)] = model;
      }
    }
    return out;
  }
  return undefined;
}

// Folder sizes for the storage readout. Walks are bounded and cached — the
// cloud folder can sit on a slow network drive.
const sizeCache = new Map();
// Files are looked at sixteen at a time in all, however many folders are being
// measured: one after another takes seconds, and a cloud drive should not be
// asked everything at once.
const SIZE_LANES = 16;
const laneQueue = [];
let lanesBusy = 0;
async function inLanes(list, work) {
  let next = 0;
  const lane = async () => {
    while (next < list.length) {
      const item = list[next++];
      if (lanesBusy < SIZE_LANES) lanesBusy++;
      else await new Promise(resolve => laneQueue.push(resolve));
      try { await work(item); }
      catch (_) { /* gone, or out of reach: not counted */ }
      finally { const waiting = laneQueue.shift(); if (waiting) waiting(); else lanesBusy--; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SIZE_LANES, list.length) }, lane));
}
const { PART } = require('./cloud-io');
async function folderSize(dir, ttlMs = 60000) {
  const hit = sizeCache.get(dir);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  let bytes = 0, files = 0;
  const walk = async (d, depth) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch (_) { return; }
    // A copy still being made is not a saved file yet.
    await inLanes(entries.filter(e => !e.isDirectory() && !e.name.endsWith(PART)), async e => {
      const { size } = await fs.promises.stat(path.join(d, e.name));   // first the wait, then the sum: others add to it meanwhile
      bytes += size; files++;
    });
    for (const e of entries) if (e.isDirectory()) await walk(path.join(d, e.name), depth + 1);
  };
  await walk(dir, 0);
  const value = { bytes, files };
  sizeCache.set(dir, { at: Date.now(), value });
  return value;
}

// ---- the support report ----
// It is made to be pasted into an email, so no name of a person or a chat may
// be in it. Two ways, because neither is enough alone: the lines known to hold
// a name lose whatever stands there (a chat renamed since is known to nobody),
// and every name the archive holds is taken out of the rest.
const NAMED_LINES = [
  [/(\[capture\] .*?(?:→sent|←recv)  )(.+)(  \([\d.,]+ KB\))/g, '$1[chat]$3'],
  [/(\[sync\] ")(.+)(" has more new messages)/g, '$1[chat]$3'],
  [/(\[history\] skip chat ")(.+)(" \()/g, '$1[chat]$3'],
  [/(\[link\] .*Linked as )(.+)(\. Capturing)/g, '$1[chat]$3'],
  [/(\[status\] .* from album: )(.+)/g, '$1[chat]'],
  [/(\[status\] .*?: “)[\s\S]{0,60}(”)/g, '$1[text]$2'],                    // words the owner typed
  [/(\d{8}-\d{6}__(?:in|out|chatgpt)__)(.+?)(__[A-Za-z0-9-]+\.\w)/g, '$1[chat]$3'],   // a saved file's name
  [/\d{5,}(?:-\d+)?@[a-z][a-z.]+/g, '[chat]'],                             // a chat id is a phone number
];
// Chats that come with a service, not with a person. Without these words the
// report cannot be read.
const SERVICE_NAMES = new Set(['WhatsApp', 'WhatsBackUp', 'ChatGPT', 'Gemini', 'Gmail', 'Google Photos']);

function knownNames(me) {
  const names = new Set();
  const add = (value) => {
    const name = String(value || '').toWellFormed().trim();     // half an emoji, as a log file holds it
    // "1", "a" or "..." is found everywhere in a log and says nothing about anyone.
    const telling = /[\p{L}\p{Extended_Pictographic}]/u.test(name) ? name.length > 1 || name > '~' : /\d{5}/.test(name);
    if (telling && !SERVICE_NAMES.has(name)) names.add(name);
  };
  if (me && me !== 'linked') add(me);
  try { for (const c of messages.listChats()) add(c.chatName); } catch (_) {}
  try { for (const c of messages.allChats()) add(c.name); } catch (_) {}
  try { for (const c of messages.allContacts()) { add(c.name); add(c.pushname); add(c.short_name); add(c.number); } } catch (_) {}
  try {
    for (const r of store.everyRecord ? store.everyRecord() : store.listRecords({})) {
      add(r.chat); add(r.number);
      // A file keeps the name its chat had when it was saved.
      const then = /^\d{8}-\d{6}__(?:in|out|chatgpt)__(.+)__[^_]+$/.exec(r.filename || '');
      if (then) add(then[1]);
    }
  } catch (_) {}
  return [...names];
}

function reportScrubber(homes, names) {
  return (text) => {
    if (typeof text !== 'string' || !text) return text;
    text = text.toWellFormed();
    for (const h of homes) text = text.split(h).join('%HOME%');
    for (const [line, shown] of NAMED_LINES) text = text.replace(line, shown);
    // Whole names only: "Al" must not turn "All" into nonsense. The longest
    // first, so that a name inside a longer one does not leave the rest behind.
    const here = names.filter((n) => text.includes(n)).sort((a, b) => b.length - a.length);
    if (!here.length) return text;
    const letter = '[\\p{L}\\p{M}\\p{N}]';
    // Only signs that mean something in a pattern may be escaped under "u": not the hyphen.
    const any = here.map((n) => n.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')).join('|');
    try {
      return text.replace(new RegExp(`\\[chat\\]|\\[text\\]|%HOME%|(?<!${letter})(?:${any})(?!${letter})`, 'gu'),
        (found) => (['[chat]', '[text]', '%HOME%'].includes(found) ? found : '[chat]'));
    } catch (_) {
      // Better a line too few than a name too many.
      for (const n of here) text = text.split(n).join('\0');
      return text.split('\n').map((line) => (line.includes('\0') ? '[left out]' : line)).join('\n');
    }
  };
}

// The end of a log, read from the end: the file can be 100 MB. The first line
// is left out when it is cut, because it may start halfway a name.
const LOG_TAIL_CHARS = 8000;
function logTail(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const bytes = Buffer.alloc(Math.min(size, LOG_TAIL_CHARS * 4));
    const text = bytes.toString('utf8', 0, fs.readSync(fd, bytes, 0, bytes.length, size - bytes.length));
    if (bytes.length === size && text.length <= LOG_TAIL_CHARS) return text;
    const tail = text.slice(-LOG_TAIL_CHARS);
    return tail.slice(tail.indexOf('\n') + 1);
  } catch (_) { return ''; }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch (_) {} } }
}

// Library tiles, search, the viewer and file actions only need these fields.
// Leave import receipts, content hashes, screening evidence and internal paths
// in the engine. Each snapshot is taken synchronously with its revision, before
// yielding to other requests. A rename during a transfer appears next time.
function libraryRow(r) {
  return {
    id: r.id, ts: r.ts, kind: r.kind, dir: r.dir, chat: r.chat, size: r.size,
    filename: r.filename, serve: r.serve, mimetype: r.mimetype, caption: r.caption,
    docName: r.docName, originalFilename: r.originalFilename, source: r.source,
    importedAt: r.importedAt, originalTimestamp: r.originalTimestamp,
    sender: r.sender, gmailAccount: r.gmailAccount, subject: r.subject,
    alsoFrom: r.alsoFrom && { ...r.alsoFrom }, sample: r.sample, localPreview: r.localPreview,
  };
}
const LIST_BATCH = 512;
async function sendRows(res, rows) {
  if (rows.length <= LIST_BATCH) return res.json(rows);
  // Avoid a single archive-sized JSON string, UTF-8 buffer and ETag hash.
  // Respect socket backpressure and stop work if the window closes.
  res.set('Content-Type', 'application/json; charset=utf-8');
  const { pipeline } = require('node:stream/promises');
  await pipeline(async function* () {
    for (let i = 0; i < rows.length; i += LIST_BATCH) {
      if (i) await new Promise(resolve => setImmediate(resolve));
      if (res.destroyed) return;
      const chunk = JSON.stringify(rows.slice(i, i + LIST_BATCH));
      yield (i ? ',' : '[') + chunk.slice(1, -1);
    }
    yield ']';
  }, res).catch(error => {
    if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE' && error.code !== 'ECONNRESET') throw error;
  });
}

function createApp() {
  const app = express();
  for (const verb of ['get', 'post']) {
    const add = app[verb].bind(app);
    app[verb] = (route, ...handlers) => add(route, ...handlers.map(guarded));
  }
  const performance = require('./performance');
  app.get('/api/performance', localHostOnly, sameSiteOnly, (req, res, next) => performance().then(sample => res.json(sample), next));
  app.disable('x-powered-by');
  app.use(localHostOnly);
  app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); next(); });
  app.use(['/api', '/thumb', '/quarantine'], sameSiteOnly);
  // Routes that take a list of ids take thousands of them: "select all" in
  // Clean up sends up to 5,000, which is three times the default 100 KB limit
  // and was refused before the route ever saw it.
  app.use(['/api/export/prepare', '/api/library/favorites', '/api/cleanup', '/api/ai/run'], express.json({ limit: '6mb' }));
  app.use(express.json());

  // Images: static (fast, safe). Videos and files: dynamic so we always serve
  // from the current folder and fall back to the local folder if the cloud
  // drive isn't reachable — instead of a silent 404.
  app.use('/media/images', express.static(cfg.IMAGES_DIR, { maxAge: '1h', setHeaders: mediaHeaders }));
  const firstFile = async (options) => {
    for (const p of [...new Set(options)]) { try { if ((await fs.promises.stat(p)).isFile()) return p; } catch (_) {} }
    return null;
  };
  const fileEvidence = record => {
    try { return require('./cloud-catalog').evidence(record); } catch (_) { return {}; }
  };
  const serveFrom = (dirs, kind, allowed) => async (req, res) => {
    const name = safeName(req.params.name); // express already URL-decodes params
    if (!name) return res.status(400).end();
    if (allowed && !allowed.test(name)) return res.status(404).end();
    const wanted = rec => rec.filename === name && (kind === 'file' ? !['image','sticker','video'].includes(rec.kind) : rec.kind === kind || (kind === 'image' && rec.kind === 'sticker'));
    const lookup = () => !kind ? null
      : typeof store.findByFilename === 'function' ? store.findByFilename(name, wanted)
      : typeof store.findRecord === 'function' ? store.findRecord(wanted)
      : store.listRecords({}).find(wanted);
    // A document's saved name and type decide how it is sent, so its record is
    // read first. A picture or video is looked for in its folder, and the
    // index is searched only when it is not there.
    let record = kind === 'file' ? lookup() : null;
    let candidate = await firstFile(dirs.filter(Boolean).map(dir => path.join(dir, name)));
    if (!candidate) {
      if (kind && kind !== 'file') record = lookup();
      if (record) candidate = await firstFile(require('./backup').pathsFor(record));
    }
    if (!candidate) return res.status(404).end();
    if(kind==='file') {
      res.set('X-Content-Type-Options','nosniff');res.set('Content-Security-Policy',"sandbox; default-src 'none'");
      if (/\.(html?|xhtml|svg|xml|mhtml?|js|mjs|css)$/i.test(record?.docName || name) || /^(text\/html|image\/svg\+xml|application\/(xhtml\+xml|javascript))/.test(record?.mimetype || '')) {
        const { downloadName, titleFor } = require('../public/content-names');
        const evidence = record ? fileEvidence(record) : {};
        res.attachment(record ? downloadName(record, titleFor(record, evidence.label, evidence.album)) : name);
      }
    } else mediaHeaders(res, name);
    res.sendFile(candidate, (err) => { if (err && !res.headersSent) res.status(404).end(); });
  };
  app.get('/media/videos/:name', (req, res) => serveFrom([cfg.LOCAL_VIDEO_DIR, cfg.VIDEO_DIR], 'video')(req, res));
  app.get('/media/images/:name', (req, res) => serveFrom([cfg.IMAGES_DIR], 'image')(req, res));
  // A video gets its poster when it is indexed; before that, a frame is pulled
  // by the desktop shell (or sharp, from source), so the grid never shows a
  // placeholder for a clip that can be decoded.
  const imaging = require('./imaging');
  const previewFormat = require('../public/preview-format');
  const placeholder = (res, cache = 'no-cache') => res.type('svg').set('Cache-Control', cache).send('<svg xmlns="http://www.w3.org/2000/svg" width="440" height="300"><rect width="440" height="300" fill="#20392e"/><path d="m202 117 53 33-53 33z" fill="#acc5b5"/></svg>');
  // Viewing local previews alone has never granted permission to import.
  app.get('/api/keyphone/import', (req, res) => {
    res.set('Cache-Control', 'no-store').json(require('./keyphone-import').status());
  });
  app.post('/api/keyphone/import', sameOrigin, (req, res) => {
    const source = require('./keyphone-import');
    if (!source.status().available) return res.status(409).json({ error: 'Open the installed Windows app to import Keyphone photos.' });
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'Choose whether to import Keyphone photos.' });
    res.json(source.configure(req.body.enabled));
  });
  app.get('/api/keyphone/photos', (req, res) => require('./keyphone').list(req, res));
  app.get('/api/keyphone/photos/:id', (req, res) => require('./keyphone').image(req, res));
  app.get(['/api/thumbnail/:id', '/thumb/:id'], async (req, res) => {
    if (/^keyphone-[a-f0-9]{64}$/.test(req.params.id)) return require('./keyphone').image(req, res, true);
    const rec = store.get(req.params.id);
    const document = rec?.kind === 'document' && ['pdf', 'image', 'video'].includes(previewFormat.of(rec));
    if (!rec || rec.purged || (!document && !['image', 'sticker', 'video'].includes(rec.kind))) return res.status(404).end();
    try {
      const large = document && previewFormat.of(rec) === 'image' && req.query.size === 'large';
      let file = await require('./content/files').thumbnail(rec, large, imaging.cachedThumbnailAsync || imaging.cachedThumbnail);
      if (!file && rec.kind === 'video') {
        // A poster that could not be made a short while ago is not tried again
        // on every view: the placeholder is sent, and the browser may keep it briefly.
        if (imaging.thumbnailFailed?.(rec.id)) return placeholder(res, 'private, max-age=600');
        const local = await require('./backup').localPathFor(rec);
        if (local) { try { file = await imaging.thumbnail(rec, local); } catch (_) { file = null; } }
      }
      // A document card can retain its filename/description if a video
      // attachment has no decodable frame.
      if (!file && document) return res.status(422).set('Cache-Control', 'no-store').end();
      if (!file) return placeholder(res);
      res.set('Cache-Control', 'private, max-age=86400').sendFile(file);
    }
    catch (_) {
      if (document) return res.status(422).set('Cache-Control', 'no-store').end();
      // Only a picture can stand in for its own thumbnail.
      if (rec.kind !== 'image' && rec.kind !== 'sticker') return placeholder(res);
      res.redirect('/media/images/' + encodeURIComponent(rec.filename));
    }
  });
  app.use('/pdfjs', express.static(path.join(cfg.PUBLIC_DIR, '..', 'node_modules', 'pdfjs-dist'), { index: false }));
  app.get('/api/media/:id/pdf', async (req, res) => {
    const rec = store.get(req.params.id);
    if (rec?.kind !== 'document' || previewFormat.of(rec) !== 'pdf' || !safeName(rec.filename)) return res.status(404).end();
    try {
      const file = await require('./backup').localPathFor(rec);
      if (!file) return res.status(404).end();
      res.type('application/pdf').set({ 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'" }).sendFile(file);
    } catch (_) { res.status(404).end(); }
  });
  app.get('/api/media/:id/document-preview', async (req, res) => {
    const rec = store.get(req.params.id);
    if (rec?.kind !== 'document' || !safeName(rec.filename)) return res.status(404).json({ error: 'File not found.' });
    const compact = req.query.compact === '1';
    let reason = 'This file format has no inline preview.';
    if (['text', 'sheet'].includes(previewFormat.of(rec))) {
      try {
        const data = await require('./content/files').documentPreview(rec, compact);
        return res.set('Cache-Control', 'private, max-age=300').json(data);
      } catch (error) { reason = error.message; }
    }
    let label;
    try { label = ai.store.getLabel('document', rec.id)?.label; } catch { /* The original-file error still applies if the index is unavailable. */ }
    const chunks = (label?.chunks || []).filter(chunk => chunk.text?.trim());
    if (!chunks.length && label?.text_excerpt) chunks.push({ text: label.text_excerpt });
    res.set('Cache-Control', 'no-store');
    if (!chunks.length) return res.status(422).json({ error: reason });
    res.json({ chunks: compact ? [{ text: chunks[0].text.slice(0, 500) }] : chunks, truncated: !!label.truncated, savedText: true });
  });
  app.get('/media/files/:name', (req, res) => serveFrom([cfg.FILES_DIR], 'file')(req, res));
  // Only the cards and history copies the app itself wrote, and only as pictures or videos.
  const STATUS_FILE = /^(card|hist)-[A-Za-z0-9._-]+\.(jpe?g|png|webp|gif|mp4|mov|3gp)$/i;
  app.get('/media/status/:name', (req, res) => serveFrom([require('./status/renderer').STATUS_DIR], null, STATUS_FILE)(req, res));

  // The dashboard's own files must never be served from a stale cache: after an
  // update the browser could hold yesterday's app.js against today's index.html,
  // which shows the new markup with none of the code behind it. They come off
  // local disk, so revalidating every time costs nothing.
  app.use(express.static(cfg.PUBLIC_DIR, {
    etag: true,
    maxAge: 0,
    setHeaders: (res, filePath) => {
      res.setHeader('Cache-Control', 'no-cache');
      if (/\.html?$/i.test(filePath)) res.setHeader('Content-Security-Policy', DASHBOARD_POLICY);
    },
  }));

  // So the dashboard can show which version it is, with or without the desktop
  // bridge — the engine is told WB_VERSION when the shell starts it.
  app.get('/api/state', (req, res) => res.json({ ...getState(), listProblem: listProblem(), labelsRevision: ai.store.revision(), groupsRevision: ai.store.groupsRevision?.(), version: process.env.WB_VERSION || null }));
  // The list of saved files could not be read, or came back from its copy: said
  // on the dashboard, because until it can be read nothing new is saved.
  function listProblem() {
    const h = typeof store.health === 'function' ? store.health() : null;
    return h && !h.ok ? { text: h.message, unreadable: !!h.loadFailed } : null;
  }
  // The link and capture health, plus a flag when the settings file could not be read.
  app.get('/api/health', (req, res) => {
    const health = getHealth();
    const out = settings.unreadable?.() ? { ...health, settingsUnreadable: true } : { ...health };
    const restoredAt = settings.read().settingsRestoredAt;
    if (restoredAt) out.settingsRestoredAt = restoredAt;
    // Whether the list of saved files and the message database are whole.
    try { if (typeof store.health === 'function') out.indexHealth = store.health(); } catch (_) {}
    try { if (typeof messages.health === 'function') out.databaseHealth = messages.health(); } catch (_) {}
    res.json(out);
  });

  app.get('/api/list', (req, res) => {
    const { kind, dir, chat } = req.query;
    const compact = req.query.compact === '1';
    if (compact) res.set('Cache-Control', 'private, no-store');
    // With ?after=<token> only what was added since that token is sent, when
    // the store can vouch that nothing else changed. Otherwise the whole list.
    if (req.query.after && typeof store.addedSince === 'function') {
      const delta = store.addedSince(String(req.query.after));
      if (delta && Array.isArray(delta.added)) {
        const q = chat ? String(chat).toLowerCase() : null;
        const added = delta.added.filter(r => (!kind || r.kind === kind) && (!dir || r.dir === dir) && (!q || (r.chat || '').toLowerCase().includes(q)));
        const token = delta.token || store.catalogRevision();
        return res.set('X-Archive-Revision', token).json({ added: compact ? added.map(libraryRow) : added, token });
      }
    }
    const since = req.query.since ? parseInt(req.query.since, 10) : 0;
    const records = store.listRecords({ kind: kind || undefined, direction: dir || undefined, chat: chat || undefined, since: since || undefined });
    res.set('X-Archive-Revision', store.catalogRevision());
    return compact ? sendRows(res, records.map(libraryRow)) : res.json(records);
  });

  const library = require('./library');
  const libraryAction = (fn) => (req, res) => {
    try { res.json({ ok: true, ...fn(req) }); }
    catch (error) { res.status(400).json({ error: error.message }); }
  };
  app.get('/api/library', libraryAction(() => library.read()));
  app.post('/api/library/favorites', sameOrigin, libraryAction(req => {
    const ids = req.body && req.body.ids;
    if (!Array.isArray(ids) || ids.some(id => !store.get(id))) throw new Error('One or more items are no longer in the archive.');
    return library.favorite(ids, req.body.favorite);
  }));
  app.post('/api/library/views', sameOrigin, libraryAction(req => library.saveView(req.body.name, req.body.filters)));
  app.post('/api/library/views/delete', sameOrigin, libraryAction(req => library.deleteView(req.body.id)));

  require('./media-export').register(app, {
    sameOrigin,
    getRecord: id => store.get(id),
    hiddenIds: () => store.hiddenIds(),
    evidenceFor: fileEvidence,
    pathsFor: async record => {
      const backup = require('./backup');
      return backup.pathsFor(record);
    },
  });

  // The stored key is DPAPI ciphertext, but it has no business in the settings
  // payload or a support report either.
  const publicSettings = () => {
    const s = { ...settings.read() };
    s.aiKeyStored = !!s.aiKeyEnc;
    delete s.aiKeyEnc;
    delete s.aiKeysEnc;
    delete s.yiddishToolsKeyEnc;
    s.gmailSecretStored = !!s.gmailClientSecretEnc;
    delete s.gmailClientSecretEnc;
    delete s.gmailTokensEnc;
    delete s.googlePhotosTokensEnc;
    delete s.googleDriveTokensEnc;
    delete s.dropboxTokensEnc;
    delete s.previousCloudRoots;
    return s;
  };

  // ---- Settings ----
  app.get('/api/settings', (req, res) => {
    res.json({
      settings: publicSettings(),
      defaults: settings.DEFAULTS,
      cloudConfigured: cfg.CLOUD_CONFIGURED,
      cloudAvailable: cfg.CLOUD_AVAILABLE,
      effectiveCloudRoot: cfg.CLOUD_ROOT,
      effectiveMediaRoot: cfg.MEDIA_ROOT,
      packaged: cfg.PACKAGED,
      paths: {
        home: cfg.APP_HOME, images: cfg.IMAGES_DIR, videos: cfg.VIDEO_DIR, files: cfg.FILES_DIR,
        data: cfg.DATA_DIR, settingsFile: cfg.SETTINGS_FILE, indexFile: cfg.INDEX_FILE,
        log: logger.FILE, auth: cfg.AUTH_DIR,
        chatgptProfile: paths.CHATGPT_DIR, geminiProfile: paths.GEMINI_DIR,
        googlePhotosProfile: paths.GOOGLE_PHOTOS_DIR,
        cloudImages: cfg.CLOUD_ROOT ? path.join(cfg.CLOUD_ROOT, 'Images') : null, cloudVideos: cfg.CLOUD_ROOT ? path.join(cfg.CLOUD_ROOT, 'Videos') : null,
      },
      port: cfg.PORT,
    });
  });

  app.post('/api/settings', sameOrigin, (req, res) => {
    const body = req.body || {};
    const patch = {};
    const rejected = [];
    let restartRequired = false;
    const current = settings.read();
    for (const [key, value] of Object.entries(body)) {
      const spec = SETTING_SPEC[key];
      if (!spec) { rejected.push(key); continue; }
      const clean = coerce(spec, value);
      if (clean === undefined) { rejected.push(key); continue; }
      patch[key] = clean;
      if (spec.restart && JSON.stringify(clean) !== JSON.stringify(current[key])) restartRequired = true;
    }
    // Every update replaces the program folder, so nothing the owner keeps may be put inside it.
    const programDir = process.env.WB_INSTALL_DIR;
    if (programDir && ['mediaRoot', 'cloudRoot'].some(key => patch[key] && patch[key] !== current[key] && isInside(programDir, patch[key]))) {
      return res.status(400).json({ ok: false, error: 'Choose a folder outside the WhatsBackUp program folder - updates replace that folder.' });
    }
    // An address belongs to the provider it was typed for: it does not follow to the next one.
    if (patch.aiProvider && patch.aiProvider !== current.aiProvider && !('aiBaseUrl' in patch)) patch.aiBaseUrl = '';
    if (patch.aiProvider && patch.aiProvider !== current.aiProvider && current.aiKeyEnc) {
      patch.aiKeysEnc = { ...(current.aiKeysEnc || {}) };
      if (!patch.aiKeysEnc[current.aiProvider]) patch.aiKeysEnc[current.aiProvider] = current.aiKeyEnc;
      patch.aiKeyEnc = '';
    }
    // A new address for a self-chosen service: the key saved for the old
    // address is not sent to the new one. It has to be entered again.
    let forgetCustomKey = false;
    if ((patch.aiProvider || current.aiProvider) === 'custom' && 'aiBaseUrl' in patch && patch.aiBaseUrl !== (current.aiBaseUrl || '')) {
      if (current.aiProvider === 'custom' && current.aiKeyEnc && patch.aiKeyEnc !== '') { patch.aiKeyEnc = ''; forgetCustomKey = true; }
      const keys = patch.aiKeysEnc || current.aiKeysEnc;
      if (keys && keys.custom) { patch.aiKeysEnc = { ...keys }; delete patch.aiKeysEnc.custom; forgetCustomKey = true; }
    }
    if ('cloudRoot' in patch && current.cloudRoot && patch.cloudRoot !== current.cloudRoot) {
      patch.previousCloudRoots = [...new Set([...(current.previousCloudRoots || []), current.cloudRoot])];
    }
    settings.write(patch);
    if (forgetCustomKey && typeof ai.forgetKey === 'function') { try { ai.forgetKey('custom'); } catch (_) {} }
    if('cloudLayout' in patch)cfg.CLOUD_LAYOUT=patch.cloudLayout;
    if ('aiOpenaiModelMode' in patch) { try { Promise.resolve(ai.prepareAutoRouting?.()).catch(() => {}); } catch (_) {} }
    if(Object.keys(patch).some(key=>key.startsWith('gmail'))) {try{require('./gmail').schedule();}catch(_) {}}
    // The schedule reads settings when it is armed, not continuously, so a
    // change to it has to re-arm it or it would wait out the old interval.
    if ('chatgptEnabled' in patch || 'chatgptScanHours' in patch) { try { require('./chatgpt').schedule(); } catch (_) {} }
    if ('geminiEnabled' in patch || 'geminiScanHours' in patch) { try { require('./gemini').schedule(); } catch (_) {} }
    if ('googlePhotosEnabled' in patch || 'googlePhotosScanHours' in patch) { try { require('./google-photos').schedule(); } catch (_) {} }
    res.json({ ok: true, settings: publicSettings(), restartRequired, rejected });
  });

  app.post('/api/check-path', sameOrigin, (req, res) => {
    const dir = req.body && typeof req.body.path === 'string' ? req.body.path.trim() : '';
    const sub = safeName((req.body && req.body.sub) || 'Videos');
    if (!dir) return res.json({ ok: false, writable: false, message: 'Empty path' });
    if (isNetworkDir(dir)) return res.json({ ok: false, writable: false, message: 'Network (UNC) paths are not allowed.' });
    if (!isLocalDir(dir) || !sub) return res.json({ ok: false, writable: false, message: 'Choose a folder on this PC, with its drive letter.' });
    const target = path.join(dir, sub);
    try {
      fs.mkdirSync(target, { recursive: true });
      const probe = path.join(target, '.probe');
      fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe);
      res.json({ ok: true, writable: true, message: `Writable — ${target}` });
    } catch (e) {
      res.json({ ok: true, writable: false, message: 'Not writable (' + e.code + ')' });
    }
  });

  // ---- Storage readout ----
  // Per source: how many, how much, where — so Settings can say it.
  let sourceSummary;
  function sourceTotals() {
    const token = store.stableCatalogRevision?.();
    if (token && token === sourceSummary?.token) return sourceSummary.totals;
    const delta = token && sourceSummary && store.addedSince(sourceSummary.token);
    const hidden = store.isHidden ? null : store.hiddenIds();
    const out = delta ? sourceSummary.totals : Object.fromEntries(
      ['whatsapp', 'chatgpt', 'gemini', 'googlephotos', 'gmail', 'pcloud', 'googledrive', 'dropbox', 'keyphone']
        .map(source => [source, { count: 0, bytes: 0 }]));
    for (const r of delta ? delta.added : store.listRecords({})) {
      if (r.sample || (hidden ? hidden.has(r.id) : store.isHidden(r.id))) continue;
      const k = Object.hasOwn(out, r.source) ? r.source : 'whatsapp';
      out[k].count++; out[k].bytes += r.size || 0;
      if (k === 'gmail' && r.kind === 'image') out.gmail.images = (out.gmail.images || 0) + 1;
      for (const other of Object.keys(r.alsoFrom || {})) {
        if (Object.hasOwn(out, other) && other !== k) out[other].shared = (out[other].shared || 0) + 1;
      }
    }
    sourceSummary = token ? { token, totals: out } : null;
    return out;
  }
  app.get('/api/sources/summary', (req, res) => {
    res.json({
      ...sourceTotals(),
      dirs: {
        images: cfg.IMAGES_DIR, videos: cfg.VIDEO_DIR, localVideos: cfg.LOCAL_VIDEO_DIR, files: cfg.FILES_DIR,
        cloudRoot:cfg.CLOUD_ROOT||null,cloudLayout:cfg.CLOUD_LAYOUT||'flat',
        cloudImages: cfg.CLOUD_ROOT ? path.join(cfg.CLOUD_ROOT, 'Images') : null,
        cloudVideos: cfg.CLOUD_ROOT ? path.join(cfg.CLOUD_ROOT, 'Videos') : null,
        chatgptProfile: paths.CHATGPT_DIR, geminiProfile: paths.GEMINI_DIR,
        googlePhotosProfile: paths.GOOGLE_PHOTOS_DIR,
      },
    });
  });

  app.get('/api/storage', async (req, res) => {
    // Each video is looked up where it really is. The answer is kept for a
    // minute, like the folder sizes.
    const videoStats = async () => {
      const hit = sizeCache.get('videos');
      if (hit && Date.now() - hit.at < 60000) return hit.value;
      let bytes = 0, files = 0;
      const seen = new Set(), backupMod = require('./backup');
      await inLanes(store.listRecords({ kind: 'video' }), async rec => {
        const file = await backupMod.localPathFor(rec);
        if (!file) return;
        const { size } = await fs.promises.stat(file), key = file.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key); bytes += size; files++;
      });
      const value = { bytes, files };
      sizeCache.set('videos', { at: Date.now(), value });
      return value;
    };
    const [images, files, videos, data] = await Promise.all([folderSize(cfg.IMAGES_DIR),folderSize(cfg.FILES_DIR),videoStats().catch(() => ({ bytes: 0, files: 0 })),folderSize(cfg.DATA_DIR)]);
    res.json({
      images: { ...images, dir: cfg.IMAGES_DIR },
      files: { ...files, dir: cfg.FILES_DIR },
      videos: { ...videos, dir: cfg.CLOUD_ROOT||cfg.LOCAL_VIDEO_DIR, cloud: cfg.CLOUD_AVAILABLE },
      data: { ...data, dir: cfg.DATA_DIR },
      total: images.bytes + files.bytes + videos.bytes + data.bytes,
    });
  });

  // ---- History import ----
  app.post('/api/backfill', sameOrigin, (req, res) => {
    const limit = req.body && req.body.limit ? parseInt(req.body.limit, 10) : undefined;
    const st = getState();
    if (st.status !== 'ready') return res.status(409).json({ ok: false, message: 'Not linked yet — scan the QR first.' });
    if (st.backfill.running) return res.json({ ok: true, alreadyRunning: true });
    Promise.resolve(runBackfill(limit)).catch((e) => console.error('[history] import crashed:', e.message));
    res.json({ ok: true, started: true });
  });

  // Stops a running history import. It ends after the chat it is reading.
  app.post('/api/backfill/cancel', sameOrigin, (req, res) => {
    const wa = require('./whatsapp');
    const cancel = wa.cancelBackfill || wa.stopBackfill;
    if (typeof cancel !== 'function') return res.status(501).json({ ok: false, message: 'Stopping an import is not available in this version.' });
    const result = cancel();
    res.json(result && typeof result === 'object' ? result : { ok: true });
  });

  // ---- Status Studio ----
  const statusMod = () => require('./status/scheduler');
  const statusStore = () => require('./status/store');

  app.get('/api/status/summary', (req, res) => {
    try { res.json(statusMod().summary()); } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get('/api/status/slots', (req, res) => res.json(statusStore().listSlots()));
  // A schedule row is drawn in Status Studio and read by the scheduler, so
  // only the shapes those two understand are stored. Returns null for the rest.
  const cleanSlot = (b) => {
    if (!['daily', 'weekly', 'interval'].includes(b.kind) || !['queue', 'folder', 'album', 'ai'].includes(b.source)) return null;
    const at = b.at == null || b.at === '' ? null : b.at;
    if (at === null ? b.kind !== 'interval' : (typeof at !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(at))) return null;
    const whole = (v, min, max) => (v == null || v === '' ? null : (Number.isInteger(Number(v)) && Number(v) >= min && Number(v) <= max ? Number(v) : undefined));
    const weekday = whole(b.weekday, 0, 6), everyHours = whole(b.everyHours ?? b.every_hours, 1, 168);
    if (weekday === undefined || everyHours === undefined) return null;
    const given = b.config && typeof b.config === 'object' && !Array.isArray(b.config) ? b.config : {};
    const names = require('./status/renderer').TEMPLATE_NAMES;
    const config = {};
    for (const [key, max] of [['albumId', 80], ['albumName', 80], ['prompt', 2000], ['caption', 700], ['footer', 120]]) {
      if (typeof given[key] === 'string' || typeof given[key] === 'number') config[key] = String(given[key]).slice(0, max);
    }
    if (typeof given.template === 'string' && (given.template === 'native' || (Array.isArray(names) ? names.includes(given.template) : /^[\w-]{1,40}$/.test(given.template)))) config.template = given.template;
    return { kind: b.kind, at, weekday, everyHours, source: b.source, config };
  };
  app.post('/api/status/slots', sameOrigin, (req, res) => {
    const b = req.body || {};
    const invalid = () => res.status(400).json({ ok: false, error: 'That schedule entry is not valid. Check the time, the days and the source.' });
    try {
      if (b.id) {
        const stored = statusStore().getSlot(b.id);
        if (!stored) return res.status(404).json({ ok: false, error: 'That schedule entry no longer exists.' });
        // The switch in the list posts the whole row back, so what is checked
        // is the row as it will be, not only the fields that were sent.
        const slot = cleanSlot({ ...stored, ...b, config: b.config || stored.config });
        if (!slot) return invalid();
        statusStore().updateSlot(b.id, { ...slot, every_hours: slot.everyHours, enabled: 'enabled' in b ? !!b.enabled : !!stored.enabled, nextRunAt: null });   // times changed: recompute on next tick
        return res.json({ ok: true, id: b.id });
      }
      const slot = cleanSlot(b);
      if (!slot) return invalid();
      const id = statusStore().addSlot({ ...slot, enabled: b.enabled !== false });
      res.json({ ok: true, id });
    } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
  });
  app.post('/api/status/slots/delete', sameOrigin, (req, res) => {
    statusStore().deleteSlot((req.body || {}).id);
    res.json({ ok: true });
  });

  app.get('/api/status/queue', (req, res) => res.json(statusStore().listQueue()));
  app.post('/api/status/queue', sameOrigin, async (req, res) => {
    const b = req.body || {};
    try {
      let item = null;
      if (b.recordId) {
        const rec = store.get(b.recordId);
        if (!rec) return res.status(404).json({ ok: false, error: 'No such gallery item.' });
        if (rec.kind !== 'image' && rec.kind !== 'video') return res.status(400).json({ ok: false, error: 'Only photos and videos can be queued.' });
        // Where the file really is: a video may sit in a dated cloud folder,
        // or on this PC while the drive is away. The record id goes along so
        // the scheduler can look again at posting time.
        const file = await require('./backup').localPathFor(rec);
        if (!file) return res.status(409).json({ ok: false, error: 'This file is not on this PC or the cloud drive right now.' });
        // Already waiting: a second click must not post it twice.
        // A row that was set aside after a failed post is not "waiting": queueing
        // it again gives it another try (enqueue clears the failure).
        const waiting = statusStore().listQueue().find(row => !row.failed_at && row.type === rec.kind && (row.body === file || (row.record_id != null && String(row.record_id) === String(rec.id))));
        if (waiting) return res.json({ ok: true, id: waiting.id, already: true });
        item = { type: rec.kind, body: file, caption: String(b.caption || '').slice(0, 700), recordId: rec.id };
      } else if (b.text) {
        item = { type: 'text', body: String(b.text).slice(0, 700), template: b.template || 'gradient' };
      } else {
        return res.status(400).json({ ok: false, error: 'Send text or a gallery recordId.' });
      }
      const id = statusStore().enqueue(item);
      res.json({ ok: true, id });
    } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
  });
  app.post('/api/status/queue/delete', sameOrigin, (req, res) => {
    statusStore().removeQueued((req.body || {}).id);
    res.json({ ok: true });
  });
  app.post('/api/status/queue/reorder', sameOrigin, (req, res) => {
    const ids = (req.body || {}).ids;
    if (Array.isArray(ids)) statusStore().reorderQueue(ids.map(Number));
    res.json({ ok: true });
  });

  app.get('/api/status/history', (req, res) => res.json(statusStore().listHistory(80)));
  app.get('/api/status/templates', (req, res) => res.json(require('./status/renderer').TEMPLATE_NAMES));

  app.post('/api/status/preview', sameOrigin, async (req, res) => {
    try { res.json(await statusMod().preview(req.body || {})); }
    catch (e) { res.status(400).json({ error: e.message }); }
  });
  // Posting is the one outward-facing thing this app does; it stays behind the
  // consent switch even here, so no API call can jump the notice.
  app.post('/api/status/test', sameOrigin, async (req, res) => {
    const st = settings.read();
    if (!st.statusConsent) return res.status(403).json({ ok: false, error: 'Accept the status notice first.' });
    try { res.json(await statusMod().postNow(req.body || {})); }
    catch (e) { res.status(400).json({ ok: false, error: e.message }); }
  });

  // ---- Connection ----
  app.post('/api/unlink', sameOrigin, async (req, res) => {
    try { res.json(await unlink()); }
    catch (e) { res.status(500).json({ ok: false, message: e.message }); }
  });

  app.post('/api/reconnect', sameOrigin, (req, res) => res.json(reconnectNow()));

  // ---- Maintenance ----
  // Only the sample pictures, whatever the request says. Clearing everything
  // is not something a web request may ask for.
  app.post('/api/reset', sameOrigin, (req, res) => {
    res.json({ ok: true, ...maintenance.clearGallery({ all: false }) });
  });

  // Restarting is the shell's job — it owns the process. From source there is
  // no shell, so say so rather than pretending.
  app.post('/api/restart', sameOrigin, (req, res) => {
    if (!process.parentPort) return res.json({ ok: false, message: 'Restart the app manually when running from source.' });
    res.json({ ok: true, message: 'Restarting…' });
    try { process.parentPort.postMessage({ type: 'restart-requested' }); } catch (_) {}
  });

  // A single blob of everything useful for support, without asking anyone to
  // find a log file. No message content, and no chat or contact names: the
  // names in the log are replaced by [chat] (see reportScrubber), the user's folder by %HOME%, and
  // the settings that hold names or words the owner typed are left out.
  const diagnosticReport = () => {
    const st = getState();
    const homes = [cfg.APP_HOME, require('os').homedir()].filter((h) => typeof h === 'string' && h.length > 3).sort((a, b) => b.length - a.length);
    const scrub = reportScrubber(homes, knownNames(st.me));
    const tail = scrub(logTail(logger.FILE));
    const shownSettings = publicSettings();
    for (const key of ['excludedChats', 'gmailQuery', 'gmailClientId', 'dropboxAppKey', 'pcloudFolder', 'dropboxFolder', 'googledriveFolder', 'photofolderFolder', 'statusAiPrompt', 'statusFooter', 'statusFolder']) delete shownSettings[key];
    for (const key of ['mediaRoot', 'cloudRoot']) if (typeof shownSettings[key] === 'string') shownSettings[key] = scrub(shownSettings[key]);
    // Which files this engine really uses, with their sizes, so a copy of the
    // data folder in the wrong place shows up in the same report.
    const fileInfo = (f) => { try { const s = fs.statSync(f); return { size: s.size, mtime: new Date(s.mtimeMs).toISOString(), real: scrub(fs.realpathSync.native(f)) }; } catch (e) { return { error: e.code || e.message }; } };
    return {
      app: { version: process.env.WB_VERSION || 'dev', packaged: cfg.PACKAGED, home: scrub(cfg.APP_HOME) },
      versions: { node: process.versions.node, electron: process.versions.electron || null, chrome: process.versions.chrome || null },
      state: { status: st.status, me: st.me ? 'linked' : null, lastError: scrub(st.lastError), needsRelink: st.needsRelink, health: st.health && Object.fromEntries(Object.entries(st.health).map(([key, value]) => [key, scrub(value)])) },
      counts: st.counts,
      conversations: st.conversations,
      cloud: { configured: cfg.CLOUD_CONFIGURED, available: cfg.CLOUD_AVAILABLE, root: scrub(cfg.CLOUD_ROOT) },
      files: { index: fileInfo(cfg.INDEX_FILE), db: fileInfo(path.join(cfg.DATA_DIR, 'messages.db')), log: fileInfo(logger.FILE), recordsInMemory: store.listRecords({}).length },
      settings: shownSettings,
      logTail: tail,
    };
  };
  app.get('/api/diagnostics', (req, res) => {
    try { res.json(diagnosticReport()); }
    catch (e) {
      // The message of the error may hold what the report leaves out, and the log is part of the next report.
      console.error('[web] the diagnostic report could not be made (' + (e && (e.code || e.name)) + ')');
      res.status(500).json({ ok: false, error: 'The diagnostic report could not be made. Open the logs folder instead.' });
    }
  });

  // ---- ChatGPT as a source ----
  // Stops a running import. What was read so far is kept; the rest follows on the next look.
  const cancelSource = (source) => async (req, res) => {
    if (typeof source.cancel !== 'function') return res.status(501).json({ ok: false, error: 'Stopping is not available for this source in this version.' });
    const result = await source.cancel();
    res.json(result && typeof result === 'object' ? result : { ok: true });
  };
  const chatgpt = require('./chatgpt');
  app.get('/api/chatgpt/state', (req, res) => res.json(chatgpt.getState()));
  app.post('/api/chatgpt/cancel', sameOrigin, cancelSource(chatgpt));
  // Connecting opens a real window for the person to sign in; nothing is typed
  // for them. It runs to completion in the background and state says how it went.
  app.post('/api/chatgpt/connect', sameOrigin, (req, res) => { chatgpt.connect(); res.json({ ok: true, started: true }); });
  app.post('/api/chatgpt/scan', sameOrigin, (req, res) => { chatgpt.scan({ reason: 'manual' }); res.json({ ok: true, started: true }); });
  app.post('/api/chatgpt/disconnect', sameOrigin, async (req, res) => res.json(await chatgpt.disconnect()));
  app.post('/api/chatgpt/check', sameOrigin, async (req, res) => res.json({ linked: await chatgpt.checkLink() }));

  // ---- Gemini as a source ----
  const gemini = require('./gemini');
  app.get('/api/gemini/state', (req, res) => res.json(gemini.getState()));
  app.post('/api/gemini/cancel', sameOrigin, cancelSource(gemini));
  app.post('/api/gemini/connect', sameOrigin, (req, res) => { gemini.connect(); res.json({ ok: true, started: true }); });
  app.post('/api/gemini/scan', sameOrigin, (req, res) => { gemini.scan({ reason: 'manual' }); res.json({ ok: true, started: true }); });
  app.post('/api/gemini/disconnect', sameOrigin, async (req, res) => res.json(await gemini.disconnect()));
  app.post('/api/gemini/check', sameOrigin, async (req, res) => res.json({ linked: await gemini.checkLink() }));

  // ---- Google Photos as a source ----
  const googlePhotos = require('./google-photos');
  const photosPicker=require('./google-photos/picker');
  app.get('/api/google-photos/picker/state',(_req,res)=>res.json(photosPicker.getState()));
  for(const [route,method]of [['connect','beginConnect'],['session','createSession'],['check','checkSession'],['cancel','cancel'],['disconnect','disconnect']])app.post('/api/google-photos/picker/'+route,sameOrigin,async(_req,res)=>{
    if(['connect','session'].includes(route)&&googlePhotos.getState().busy)return res.status(409).json({ok:false,error:'Finish the current Google Photos import first.'});
    try{const r=await photosPicker[method]();res.status(r.ok===false?409:200).json(r);}catch(e){res.status(400).json({ok:false,error:e.message});}
  });
  app.post('/api/google-photos/picker/import',sameOrigin,(_req,res)=>{
    const s=photosPicker.getState();if(googlePhotos.getState().busy||s.busy||!s.linked||!s.session?.ready)return res.status(409).json({ok:false,error:'Finish other imports, connect Google Photos and finish choosing media first.'});
    if(Date.now()>=(s.session.expiresAt||Infinity))return res.status(409).json({ok:false,error:'This photo selection expired. Choose photos again.'});
    photosPicker.importSelected().catch(e=>console.error('[photos-picker]',e.message));res.json({ok:true,started:true});
  });
  app.post('/api/google-photos/import-folder',sameOrigin,async(req,res)=>{
    if(photosPicker.getState().busy)return res.status(409).json({ok:false,error:'Finish or cancel the current Google Photos selection import first.'});
    const folder=String(req.body?.folder||'').trim();
    if(folder&&!isLocalDir(folder))return res.status(400).json({ok:false,error:'Choose a folder on this PC. A network address cannot be imported.'});
    // The folder is checked first, so a wrong one is refused at once. The
    // import itself can take hours: it runs on, and the card shows how far it is.
    const takeout=require('./google-photos/takeout');
    const check=typeof googlePhotos.validateTakeoutFolder==='function'?googlePhotos.validateTakeoutFolder
      :typeof takeout.validateFolder==='function'?(dir=>takeout.validateFolder(dir,[cfg.IMAGES_DIR,cfg.LOCAL_VIDEO_DIR,cfg.FILES_DIR,cfg.DATA_DIR,paths.GOOGLE_PHOTOS_DIR])):null;
    try {
      if(!check){const result=await googlePhotos.importFolder({folder,reason:'takeout'});return res.status(result.ok?200:400).json(result);}
      if(googlePhotos.getState().busy)return res.status(409).json({ok:false,error:'Google Photos is already busy.'});
      const verdict=await check(folder);
      if(verdict&&typeof verdict==='object'&&verdict.ok===false)return res.status(400).json({ok:false,error:verdict.error||'This folder cannot be imported.'});
      googlePhotos.importFolder({folder,reason:'takeout'}).then(result=>{if(result&&result.ok===false)console.warn('[google-photos] import:',result.error);},error=>console.error('[google-photos]',error.message));
      res.json({ok:true,started:true});
    }
    catch(error){res.status(400).json({ok:false,error:error.message});}
  });
  const drives = require('./drive-import');
  for (const source of Object.keys(drives.sources || {})) {
    const base = '/api/drives/' + source;
    app.get(base + '/state', (_req,res) => res.json(drives.get(source).getState()));
    const actions = {
      connect: drive => drive.connect(),
      sync: drive => drive.start(),
      cancel: drive => drive.stop(),
      disconnect: drive => drive.disconnect(),
      options: (drive, body) => drive.configure({ minutes:body.minutes, appKey:body.appKey }),
      folder: (drive, body, req) => {
        if (!isLocalDir(body.directory || '') || req.headers.origin || !process.parentPort) return { ok:false, error:'Choose a drive folder from the Windows app.' };
        return drive.configure({ directory:body.directory });
      },
    };
    if (source === 'googledrive') actions['reset-account'] = drive => drive.getState().folder ? {ok:true} : drive.disconnect();
    for (const [action, perform] of Object.entries(actions)) app.post(base + '/' + action, sameOrigin, async (req, res) => {
      try {
        const result = await perform(drives.get(source), req.body || {}, req);
        res.status(result.ok ? 200 : 409).json(result);
      } catch (e) { res.status(400).json({ ok:false, error:e.syscall ? 'The drive folder is unavailable.' : e.message }); }
    });
  }
  const gmail=require('./gmail');
  app.get('/api/gmail/state',(_req,res)=>res.json(gmail.getState()));
  app.post('/api/gmail/sync',sameOrigin,(_req,res)=>{
    const state=gmail.getState();
    if(state.busy||!state.linked)return res.status(409).json({ok:false,error:state.busy?'Gmail is already busy.':'Connect Gmail first.'});
    gmail.sync({reason:'manual'}).catch(error=>console.error('[gmail]',error.message));res.json({ok:true,started:true});
  });
  for(const [route,method] of [['connect','beginConnect'],['cancel','stop'],['disconnect','disconnect'],['retry-skipped','retrySkipped']])app.post('/api/gmail/'+route,sameOrigin,async(req,res)=>{
    try{const result=await gmail[method]();res.status(result.ok?200:409).json(result);}catch(error){res.status(400).json({ok:false,error:error.message});}
  });
  app.get('/api/google-photos/state', (req, res) => res.json(googlePhotos.getState()));
  for (const action of ['connect', 'scan']) {
    app.post('/api/google-photos/' + action, sameOrigin, (req, res) => {
      const current = googlePhotos.getState();
      if(photosPicker.getState().busy)return res.status(409).json({error:'Finish or cancel the current Google Photos selection import first.'});
      if (current.busy) return res.status(409).json({ error: 'Google Photos is already busy.' });
      if (action === 'scan' && !current.linked && !current.hasSavedSession) return res.status(409).json({ error: 'Connect Google Photos first.' });
      googlePhotos[action]({ reason: 'manual' }).catch(error => console.error('[google-photos]', error.message));
      res.json({ ok: true, started: true });
    });
  }
  app.post('/api/google-photos/cancel', sameOrigin, (req, res) => {
    const result = googlePhotos.cancel();
    res.status(result.ok ? 200 : 409).json(result);
  });
  app.post('/api/google-photos/disconnect', sameOrigin, async (req, res) => {
    try { const result = await googlePhotos.disconnect(); res.status(result.ok ? 200 : 409).json(result); }
    catch (error) { res.status(500).json({ error: error.message }); }
  });
  app.post('/api/google-photos/check', sameOrigin, async (req, res) => res.json({ linked: await googlePhotos.checkLink() }));

  // ---- Backup: what is actually on pCloud ----
  const backup = require('./backup');
  // The dashboard asks every minute and uses the ids only while it can filter by
  // them (Backup.canFilter in app.js). In a large archive without a cloud folder
  // they are every id there is. With ids=1 they always come.
  app.get('/api/backup/status', async (req, res) => {
    try {
      const { onlyHereIds, ...status } = await backup.status({ ids: req.query.ids !== '0' });
      const usable = status.configured && status.available && !status.unknown;
      res.json(usable || req.query.ids === '1' ? { ...status, onlyHereIds } : status);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get('/api/backup/progress', (req, res) => res.json(typeof backup.progress === 'function' ? backup.progress() : { running: !!backup.statusBusy?.() }));
  // The copy can take a long time, so it is started and answered at once;
  // /api/backup/progress says how far it is.
  app.post('/api/backup/sweep', sameOrigin, async (req, res) => {
    if (!cfg.CLOUD_ROOT) return res.status(400).json({ ok: false, error: 'No cloud folder is set. Choose one in Settings first.' });
    if (backup.statusBusy?.()) return res.json({ ok: true, running: true });
    if (cfg.CLOUD_ORGANIZING) return res.status(409).json({ ok: false, error: 'Cloud folders are being organized. Try backup again afterward.' });
    if (!await backup.available()) return res.status(409).json({ ok: false, error: 'The cloud folder cannot be reached right now. Check that the drive is connected.' });
    Promise.resolve().then(() => backup.sweep({ reason: 'manual' }))
      .then(result => { if (result && result.ok === false) console.warn('[backup] sweep:', result.error); }, error => console.error('[backup] sweep failed:', error.message));
    res.json({ ok: true, running: true });
  });
  const organizer=require('./cloud-organizer');
  app.get('/api/backup/organize/status',(_req,res)=>res.json(organizer.status()));
  app.post('/api/backup/organize/preview', sameOrigin, async (req, res) => {
    try { res.json(await organizer.preview(req.body?.layout || 'content')); }
    catch (error) { res.status(400).json({ error: error.message }); }
  });
  app.post('/api/backup/organize/start', sameOrigin, (req, res) => {
    const result = organizer.start(req.body?.layout || 'content', req.body?.previewId || '');
    res.status(result.ok ? 200 : 409).json(result);
  });
  for (const action of ['undo','stop']) app.post('/api/backup/organize/' + action, sameOrigin, (_req, res) => {
    const result = organizer[action]();
    res.status(result.ok ? 200 : 409).json(result);
  });

  // ---- Conversations and the index, copied to the cloud folder ----
  const archiveBackup = require('./archive-backup');
  app.get('/api/archive-backup', (req, res) => res.json(archiveBackup.status()));
  app.post('/api/archive-backup/run', sameOrigin, async (req, res) => {
    try { res.json(await archiveBackup.run({ force: !!(req.body && req.body.force), reason: 'asked' })); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // ---- Clean up ----
  const cleanup = require('./cleanup');
  app.get('/api/cleanup/ready', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(cleanup.ready()); }
    catch { res.status(503).json({ error: 'Duplicate review is unavailable. Check the Library and try again.' }); }
  });
  app.post('/api/cleanup/ready', sameOrigin, async (req, res) => {
    const invalid = { ok: false, moved: 0, skipped: 0 };
    if (typeof req.body?.token !== 'string' || !/^[a-f0-9]{64}$/.test(req.body.token) || Object.keys(req.body).length !== 1) {
      return res.status(400).json({ ...invalid, error: 'Confirm the current duplicate review.' });
    }
    try {
      const result = await cleanup.confirmReady(req.body.token);
      res.status(result.ok ? 200 : 409).json(result);
    } catch { res.status(503).json({ ...invalid, error: 'Check Set aside and refresh the duplicate review.' }); }
  });
  app.get('/api/cleanup/exact',(_req,res)=>res.json(cleanup.exactStatus()));
  app.post('/api/cleanup/exact/scan',sameOrigin,(_req,res)=>res.json(cleanup.scanExact()));
  app.post('/api/cleanup/exact/stop',sameOrigin,(_req,res)=>res.json(cleanup.stopExact()));
  app.get('/api/cleanup/suggest', async (req, res) => { try { res.json(await cleanup.suggest({ heldOnly: req.query.held === '1' })); } catch (e) { res.status(500).json({ error: e.message }); } });
  app.get('/api/cleanup/list', (req, res) => res.json(cleanup.list()));
  // Quarantined files are still shown, so a choice can be checked before it is final.
  app.use('/quarantine', express.static(cleanup.QUARANTINE_DIR, { index: false, dotfiles: 'ignore', setHeaders: mediaHeaders }));
  // The JSON body limit bounds the request. Never silently act on part of a selection.
  const ids = req => {
    const selected = req.body?.ids;
    if (!Array.isArray(selected) || !selected.length || selected.some(id => typeof id !== 'string' || !id)) {
      throw Error('Choose one or more files and try again.');
    }
    return selected;
  };
  app.post('/api/cleanup/quarantine', sameOrigin, async (req, res) => {
    try {
      const reason = req.body?.reason;
      if (reason !== undefined && !['chosen', 'Selected in ChatGPT', 'import-staged', 'import-review', 'import-skipped'].includes(reason)) {
        return res.status(400).json({ error:'Unknown Trash action. Check the selection and try again.' });
      }
      const mode = reason?.startsWith('import-') ? reason : 'chosen';
      res.json(await cleanup.quarantine(ids(req), mode));
    } catch (e) { res.status(400).json({error:e.message}); }
  });
  app.get('/api/cleanup/skipped-imports',(req,res)=>{
    try { res.json(require('./import-screen').history(req.query.offset, { localOnly: req.query.local === '1' })); }
    catch (_) { res.status(503).json({error:'The skipped list could not be read. Please try again.'}); }
  });
  app.post('/api/cleanup/skip-imports',sameOrigin,(req,res)=>{
    try {
      const result = require('./import-screen').skipReviewed(ids(req));
      res.status(result.ok?200:409).json(result);
    } catch (_) { res.status(503).json({error:'The decision could not be saved. Please check again.'}); }
  });
  app.post('/api/cleanup/recover-import',sameOrigin,(req,res)=>{
    try {
      const id = typeof req.body?.id === 'string' && req.body.id.length < 300 ? req.body.id : '';
      const screening = require('./import-screen');
      const result = req.body?.cancel === true ? screening.cancelRetry(id) : screening.recover(id);
      if (!result.ok) return res.status(409).json(result);
      if (result.queued) {
        // The receipt can only requeue its own connector. No caller-supplied
        // account, URL, filename or directory is accepted here.
        if (result.source==='gmail') {
          const s=gmail.getState();
          if (s.enabled && s.linked && !s.busy && !s.needsReconnect && !s.lastError)
            gmail.sync({reason:'restore'}).catch(()=>{});
        } else if (Object.hasOwn(drives.sources,result.source)) {
          const drive=drives.get(result.source), s=drive.getState();
          if (s.enabled && s.linked && !s.busy && !s.needsReconnect && !s.lastError) drive.start();
        }
      }
      res.json(result);
    } catch (_) { res.status(503).json({error:'Could not restore this import. Check the list and try again.'}); }
  });
  app.post('/api/cleanup/keep-imports', sameOrigin, async (req, res) => {
    try {
      const result = await cleanup.keepImports(ids(req));
      if (!result.ok) return res.status(409).json(result);
      res.json(result);
    } catch (error) { res.status(400).json({error: error.message}); }
  });
  app.post('/api/cleanup/restore', sameOrigin, async (req, res) => {try{res.json(await cleanup.restore(ids(req)));}catch(e){res.status(400).json({error:e.message});}});
  // Final. Only reaches what is already in quarantine, and the page asks twice.
  app.post('/api/cleanup/purge', sameOrigin, async (req, res) => {try{res.json(await cleanup.purge(ids(req)));}catch(e){res.status(400).json({error:e.message});}});

  // ---- AI sorting ----
  const ai = require('./ai');

  app.get('/api/ai/status', (req, res) => res.json(ai.status()));
  // The few numbers a progress bar needs, cheap enough to ask for every second.
  app.get('/api/ai/progress', (req, res) => res.json(typeof ai.progress === 'function' ? ai.progress() : ai.status()));
  app.get('/api/ai/auto-routing', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { const preview = req.query.preview === '1'; await ai.prepareAutoRouting(req.query.refresh === '1', preview); res.json({ autoRouting: ai.autoRoutingStatus(preview) }); }
    catch (_) { res.status(503).json({ error: 'Could not check automatic model availability.' }); }
  });
  app.get('/api/ai/models', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const result = await ai.listModels({ provider: req.query.provider || 'openai', force: req.query.refresh === '1' });
      res.status(result.ok ? 200 : result.kind === 'auth' ? 401 : 400).json(result);
    } catch (_) { res.status(503).json({ ok: false, error: 'Could not load the model list. Your saved model is unchanged.', models: [] }); }
  });
  // Models running on this PC are not offered: the sorting is meant to run on
  // free online providers that keep working without a machine kept awake.
  const HIDDEN_PRESETS = new Set(['ollama', 'lmstudio']);
  app.get('/api/ai/presets', (req, res) => res.json({
    presets: Object.entries(ai.PRESETS).filter(([id]) => !HIDDEN_PRESETS.has(id)).map(([id, p]) => ({
      id, label: p.label, keyRequired: p.keyRequired, keyHint: p.keyHint,
      baseUrl: p.baseUrl || '', models: p.models || [], defaultModel: p.defaultModel || '', local: !!p.local,
    })),
  }));
  app.get('/api/ai/estimate', (req, res) => {
    try { res.json(ai.estimate()); } catch (e) { res.status(500).json({ error: e.message }); }
  });
  // Every provider in the chain, each with its own saved key at its own address.
  app.post('/api/ai/probe-chain', sameOrigin, async (req, res) => {
    try { res.json({ results: await ai.probeChain() }); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/ai/probe', sameOrigin, async (req, res) => {
    try { res.json(await ai.probe(req.body || {})); }
    catch (e) { res.status(500).json({ reachable: { ok: false, detail: e.message } }); }
  });
  app.post('/api/ai/run', sameOrigin, async (req, res) => {
    const body = req.body || {};
    res.json(await ai.run({ arrangeOnly: !!body.arrangeOnly, indexOnly: !!body.indexOnly, vectorsOnly: body.vectorsOnly === true, asYiddish: body.asYiddish === true, ids: Array.isArray(body.ids) ? body.ids.filter(x => typeof x === 'string').slice(0, 10000) : null }));
  });
  app.post('/api/content/search', sameOrigin, async (req, res) => {
    try { res.json(await require('./content/search').search({ query: req.body?.query, understand: req.body?.understand === true, scope: ['content', 'names'].includes(req.body?.scope) ? req.body.scope : 'all' })); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/content/read-documents', sameOrigin, (req, res) => res.json(require('./content/documents').run()));
  app.get('/api/content/item/:id', (req, res) => {
    const rec = store.get(req.params.id);
    if (!rec) return res.status(404).json({ error: 'File not found.' });
    // A voice note's label is filed under "audio"; looked up as an image it was never found.
    const row = ai.store.getLabel(require('./ai/label').kindOf(rec), rec.id);
    const label = row?.label ? { ...row.label, yiddishJobId: undefined } : null;
    res.json({ label, current: require('./ai/label').currentLabel(row),
      canUseYiddish: rec.kind === 'voice' && ai.hasYiddishToolsKey(), canResumeYiddish: !!row?.label?.yiddishJobId });
  });
  app.get('/api/content/issues', (req, res) => res.json([...require('./content/documents').status().issues, ...ai.store.db().prepare("SELECT type,ref_id,state,error FROM ai_jobs WHERE state IN ('error','skipped') ORDER BY updated_at DESC LIMIT 25").all().map(row => ({ ...row, name: store.get(row.ref_id)?.docName || store.get(row.ref_id)?.chat || 'Archived item' }))].slice(0, 25)));
  app.post('/api/ai/cancel', sameOrigin, (req, res) => res.json(ai.cancel()));
  app.post('/api/ai/wipe', sameOrigin, (req, res) => {
    // A run in progress would write half its labels straight back.
    let running = false;
    try { running = !!ai.status().running; } catch (_) {}
    if (running) return res.status(409).json({ ok: false, error: 'AI sorting is running. Stop it first, then delete the labels.' });
    if (require('./content/documents').status().running) return res.status(409).json({ ok:false, error:'Wait for local document indexing to finish.' });
    settings.write({ autoReadImportedDocuments:false });
    ai.store.wipe();
    res.json({ ok: true });
  });

  // Everything the AI would send, shown verbatim, so the promise on the
  // consent screen can be checked rather than trusted.
  app.get('/api/ai/preview', (req, res) => {
    const out = { image: null, chat: null, document: null };
    const rec = store.listRecords({ kind: 'image' })[0];
    if (rec) {
      out.image = {
        file: rec.filename,
        sentBytes: rec.size,
        text: `This photo was ${rec.dir === 'out' ? 'sent by the owner' : 'received'} in a chat called "${rec.chat}".`
          + (rec.caption ? `\ncaption: ${rec.caption}` : ''),
      };
    }
    const chat = messages.listChats()[0];
    if (chat) out.chat = { name: chat.chatName, text: messages.digest(chat.chatId).slice(0, 4000) };
    // A document: its words leave this PC only when the owner switched that on.
    const doc = store.listRecords({ kind: 'document' })[0];
    if (doc) {
      const sendsText = settings.read().aiSendDocumentText === true;
      const name = doc.docName || doc.filename;
      let words = '';
      try { words = String(ai.store.getLabel('document', doc.id)?.label?.text_excerpt || '').slice(0, 600); } catch (_) {}
      out.document = {
        file: name,
        sendsText,
        text: sendsText
          ? `file name: ${name}\n${doc.dir === 'out' ? 'sent by the owner' : 'received'} in a chat called "${doc.chat}" on ${new Date(doc.ts).toISOString().slice(0, 10)}.`
            + (doc.caption ? `\nmessage with it: ${String(doc.caption).slice(0, 200)}` : '')
            + '\n\ntext:\n' + (words ? words + ' …' : '') + '\n(up to 9,000 characters of the document text)'
          : 'The text of this document stays on this PC. Pages that are scans are sent as pictures, up to the number set under "Scanned pages per document".',
      };
    }
    res.json(out);
  });

  // Groups: list, rename, and move an item. A move or rename is a correction —
  // it is remembered and replayed into the next arrange.
  // The label and album lists are megabytes on a big library and are asked
  // for again after every change. A tag made of everything that can change
  // them lets an unchanged list be answered "not modified" before the
  // database is read. Without the album counter a move would go unseen, so
  // then the list is always sent in full, as before.
  const unchanged = (req, res, what) => {
    if (typeof ai.store.groupsRevision !== 'function') return false;
    const parts = [what, store.catalogRevision(), ai.store.revision(), ai.store.groupsRevision()];
    res.set({ ETag: '"' + parts.map(part => String(part).replace(/[^\w.:-]/g, '_')).join('/') + '"', 'Cache-Control': 'private, no-cache' });
    return req.fresh;
  };
  app.get('/api/ai/groups', (req, res) => {
    const kind = req.query.kind === 'chat' ? 'chat' : 'media';
    if (unchanged(req, res, 'groups-' + kind)) return res.status(304).end();
    const groups = ai.store.listGroups(kind).map((g) => ({ ...g, items: ai.store.membersOf(g.id).map((m) => m.ref_id) }));
    res.json({ kind, groups });
  });
  app.post('/api/ai/group/rename', sameOrigin, (req, res) => {
    const { id, name } = req.body || {};
    if (!id || !name) return res.status(400).json({ ok: false });
    ai.store.renameGroup(id, String(name).slice(0, 60));
    res.json({ ok: true });
  });
  app.post('/api/ai/group/assign', sameOrigin, (req, res) => {
    const { kind, refId, groupId } = req.body || {};
    if (!['image', 'video', 'document', 'audio', 'chat'].includes(kind)) return res.status(400).json({ ok: false, message: 'unknown kind' });
    if (!refId) return res.status(400).json({ ok: false });
    const groups = ai.store.listGroups(kind === 'chat' ? 'chat' : 'media');
    const g = groupId ? groups.find((x) => x.id === groupId) : null;
    // An id that names no album would otherwise leave a row pointing at nothing.
    if (groupId && !g) return res.status(400).json({ ok: false, message: 'no such album' });
    // A voice note's label is filed under "audio" whatever the caller called
    // it; filed under another kind, the move would never show up again.
    const rec = kind === 'chat' ? null : store.get(refId);
    const k = rec ? require('./ai/label').kindOf(rec) : kind;
    ai.store.setMember(k, refId, g ? g.id : ai.store.UNFILED, 'user');
    const lbl = ai.store.getLabel(k, refId);
    // A correction without a description teaches the next arrange nothing.
    if (lbl && lbl.label) ai.store.addCorrection(k, g ? 'move' : 'unfile', JSON.stringify({ groupName: g ? g.name : null, summary: lbl.label.caption || lbl.label.summary || '' }));
    res.json({ ok: true, kind: k });
  });
  app.post('/api/ai/group/delete', sameOrigin, (req, res) => {
    const { id } = req.body || {};
    const row = ai.store.db().prepare('SELECT kind, name FROM ai_groups WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ ok: false });
    if (typeof ai.store.deleteGroup === 'function') ai.store.deleteGroup(id);
    else {
      ai.store.db().prepare('DELETE FROM ai_group_members WHERE group_id = ?').run(id);
      ai.store.db().prepare('DELETE FROM ai_groups WHERE id = ?').run(id);
    }
    ai.store.addCorrection(row.kind, 'reject', JSON.stringify({ name: row.name }));
    res.json({ ok: true });
  });

  // The labels themselves, for the gallery and the chat list — one query,
  // album included, rather than one lookup per label.
  app.get('/api/ai/labels', (req, res) => {
    const kind = req.query.kind;
    const kinds = kind === 'chat' ? ['chat'] : ['image', 'video', 'document', 'audio'];
    // Chat labels carry the chat's current name, which no counter here follows,
    // so only the media list is answered "not modified".
    if (kind !== 'chat' && unchanged(req, res, 'labels-media')) return res.status(304).end();
    // Chat labels are keyed by chat id, but a media record only knows the chat's
    // display name — so send the name too and the two can be matched up.
    let names = null;
    if (kind === 'chat') {
      try { names = new Map(messages.listChats().map((c) => [c.chatId, c.chatName])); } catch (_) {}
    }
    const rows = ai.store.labelsWithGroups(kinds, kind === 'chat' ? 'chat' : 'media');
    // The transcript and the document text are long; the gallery needs the
    // short facts. The lightbox asks for one item in full.
    for (const r of rows) {
      if (r.label && r.kind === 'document') r.label = { ...r.label, chunks: undefined, text_excerpt: undefined };
      if (r.label?.yiddishJobId) r.label = { ...r.label, yiddishJobId: undefined };
      if (r.label && r.label.transcript && r.label.transcript.length > 200) r.label = { ...r.label, transcript: r.label.transcript.slice(0, 200) + '…', transcriptLong: true };
      if (names) r.chatName = names.get(r.refId) || null;
    }
    return sendRows(res, rows);
  });

  // ---- Conversations ----
  // The name beside a group message: the one saved with it, else the address
  // book's answer for the raw id, else the id with its server stripped.
  const prettyId = (a) => String(a || '').replace(/@.*$/, '');
  const withNames = (rows) => {
    for (const r of rows) {
      if (!r.author || r.author === 'me') continue;
      const n = r.authorName || contacts.resolve(r.author);
      r.author = n || (/@(c\.us|lid|s\.whatsapp\.net)$/.test(r.author) ? '+' + prettyId(r.author) : r.author);
    }
    return rows;
  };

  // The chat list is two lists folded together: what has text saved (with its
  // last line), and what WhatsApp reports exists (so a chat whose messages
  // were never captured is still there to open, name and sync).
  app.get('/api/chats', (req, res) => {
    try {
      const withText = messages.listChats();
      const seen = new Set(withText.map((c) => c.chatId));
      let known = [];
      try { known = messages.allChats(); } catch (_) {}
      const byId = new Map(known.map((c) => [c.id, c]));
      const out = withText.map((c) => {
        const k = byId.get(c.chatId);
        const name = (c.chatName && c.chatName !== 'unknown') ? c.chatName : ((k && k.name) || contacts.resolve(c.chatId) || c.chatName);
        return { ...c, chatName: name, isGroup: k ? !!k.is_group : /@g\.us$/.test(c.chatId), waLastTs: k ? k.last_ts : 0, syncedTs: k ? k.synced_ts : 0, behind: !!(k && k.last_ts > (k.synced_ts || 0) && k.last_ts > (c.lastTs || 0) + 60000) };
      });
      if (req.query.all !== '0') {
        for (const k of known) {
          if (seen.has(k.id) || k.id === 'status@broadcast') continue;
          out.push({ chatId: k.id, chatName: k.name || contacts.resolve(k.id) || prettyId(k.id), lastTs: k.last_ts || 0, lastBody: '', lastType: null, lastFromMe: 0, cnt: 0,
            isGroup: !!k.is_group, waLastTs: k.last_ts, syncedTs: k.synced_ts, behind: k.last_ts > (k.synced_ts || 0), empty: true });
        }
      }
      out.sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
      res.json(out);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/chats/repair-names', sameOrigin, async (req, res) => { try { res.json(await require('./whatsapp').repairNames()); } catch (e) { res.status(500).json({ error: e.message }); } });
  // Pull one chat's recent messages and media now, or every chat that moved.
  app.post('/api/chats/sync', sameOrigin, async (req, res) => {
    const { chatId, limit } = req.body || {};
    try {
      const wa = require('./whatsapp');
      res.json(chatId ? await wa.syncChat(String(chatId), parseInt(limit, 10) || 200) : await wa.catchUp());
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });
  app.post('/api/contacts/sync', sameOrigin, async (req, res) => {
    try { res.json(await require('./whatsapp').syncContacts()); } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });
  app.get('/api/contacts', (req, res) => {
    const q = String(req.query.q || '').trim();
    try { res.json(q ? messages.searchContacts(q, 30) : { count: messages.contactCount(), loaded: contacts.size() }); } catch (e) { res.json([]); }
  });
  // Resolve numbers in the desktop renderer. No Keyphone address or text ever
  // needs to be submitted to the archive to look up a WhatsApp contact.
  app.post('/api/contacts/directory', sameOrigin, (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      res.json(messages.allContacts().filter(c => !c.is_group).map(
        ({ id, number, lid, name, pushname, short_name, is_me, is_my_contact }) =>
          ({ id, number, lid, name, pushname, short_name, is_me, is_my_contact })
      ));
    } catch (_) { res.status(503).json({ error: 'Contacts unavailable' }); }
  });
  app.get('/api/sync/state', (req, res) => res.json(require('./whatsapp').getSyncState()));
  app.get('/api/thread', (req, res) => {
    const chat = req.query.chat;
    if (!chat) return res.status(400).json({ error: 'chat required' });
    const limit = Math.min(500, parseInt(req.query.limit || '200', 10));
    try {
      // "after=0" means the caller has nothing yet: it gets the latest page,
      // not the oldest messages of the chat.
      const after = parseInt(req.query.after, 10);
      if (after > 0) return res.json(withNames(messages.getNewer(chat, after, limit)));
      const before = req.query.before ? parseInt(req.query.before, 10) : undefined;
      res.json(withNames(messages.getThread(chat, before, limit, req.query.beforeId || '')));
    } catch (e) { res.status(500).json([]); }   // still a list, so a caller that reads the body as one keeps working
  });
  app.get('/api/search', (req, res) => {
    const q = (req.query.q || '').trim();
    if (q.length < 2) return res.json([]);
    try { res.json(withNames(messages.search(q, 200, { chatId: req.query.chat || undefined }))); } catch (e) { res.status(500).json([]); }
  });

  // ---- Search, every angle ----
  app.get('/api/search/all', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ query: q, media: [], messages: [], chats: [], topics: [], contacts: [], counts: {} });
    try {
      // The words typed here go to the AI service only when AI is switched
      // on, the notice was accepted, "search by meaning" is not off and the
      // monthly budget has room. Otherwise the search stays on this PC.
      const st = settings.read();
      const allowed = !!st.aiEnabled && !!st.aiConsent && st.aiEmbeddings !== false
        && (typeof ai.remainingBudget !== 'function' || ai.remainingBudget() >= 0.001);
      let semantic = req.query.semantic === '0' || !allowed ? null : ai.embedConfig();
      let meter = null;
      if (semantic) {
        // Booked like every other AI call, so the monthly budget sees it.
        try {
          meter = require('./ai/request-meter').createRequestMeter({ store: ai.store, kind: 'search', provider: semantic.provider, model: semantic.embedModel });
          semantic = { ...semantic, onUsage: meter.onUsage };
        } catch (_) { meter = null; }
      }
      let result, ok = false;
      try { result = await require('./search').searchAll(q, { limit: Math.min(100, parseInt(req.query.limit || '30', 10) || 30), semanticCfg: semantic }); ok = true; }
      finally { try { meter?.finish({ ok }); } catch (_) {} }
      if (!semantic) result.semanticOff = true;
      res.json(result);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get('/api/search/parse', (req, res) => res.json(require('./search').parseQuery(String(req.query.q || ''))));

  // ---- Ask anything: one search over everything the app knows ----
  // The request is searched with its own words on this PC first. With AI on
  // and its notice accepted it is then read by the AI in whatever language it
  // is in, searched by meaning, and the best findings checked (src/find).
  // `stream: true` sends each step as a line of JSON as soon as it is ready;
  // closing the connection stops the steps that have not been sent yet.
  const find = require('./find');
  // A citation fragment names a saved result, never a URL or an action.
  // Resolve it on this PC, under the dashboard's same-site checks. The
  // fragment can carry a Gemini alias but never the underlying URL token.
  let citationIds;
  app.post('/api/find/citation', sameOrigin, (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const key = req.body?.id;
    if (typeof key !== 'string' || key.length > 2048 || Object.keys(req.body).length !== 1 ||
        !/^(media|message|chat|contact|topic|album):[^\x00-\x1f\x7f]+$/.test(key) || key.startsWith('media:gemini_')) {
      return res.status(400).json({ error: 'Invalid archive reference.' });
    }
    const missing = () => res.status(404).json({ error: 'Archive item unavailable.' });
    citationIds ||= require('./mcp/context').identifiers();
    let id;
    try { id = citationIds.internal(key); } catch { return missing(); }
    const item = require('./mcp/archive').citation(id);
    return item ? res.json(item) : missing();
  });
  // Read-only questions and transforms. Only explicit submissions can query
  // a provider. A reference photo stays on the PC and is never persisted.
  const deskRoute = handler => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    try {
      await handler(req, res, controller.signal);
    } catch (error) {
      if (controller.signal.aborted || res.headersSent) return;
      const status = error.status >= 400 && error.status < 500 ? error.status : 500;
      res.status(status).json({error: status < 500 ? error.message : 'Could not finish this check. Please try again.'});
    }
  };
  for (const action of ['status', 'list', 'start', 'pause', 'edit', 'reject', 'clear']) {
    app.post('/api/people/' + action, sameOrigin, deskRoute(async (req,res) => {
      res.json(await require('./people').action(action, req.body || {}));
    }));
  }
  app.get('/api/find/connections', deskRoute(async (_req,res,signal) => {
    res.json(await require('./find/connections').status({signal}));
  }));
  app.post('/api/find/verify', sameOrigin, deskRoute(async (req,res,signal) => {
    const ids = ['google','local','gmail','googledrive','dropbox','pcloudsource','photofolder','pcloud','whatsapp','chatgpt','gemini','keyphone'].filter(id => Array.isArray(req.body?.ids) && req.body.ids.includes(id));
    res.json(await require('./find/connections').status({signal,verify:true,ids}));
  }));
  app.post('/api/find/assistant', sameOrigin, deskRoute(async (req,res,signal) => {
    const q = typeof req.body?.q === 'string' ? req.body.q.trim() : '';
    if (!q || q.length > 500) return res.status(400).json({error: 'Enter a request of up to 500 characters.'});
    if (require('./people').request(q)) return res.json({archiveQuery:q, answer:'', services:[], actions:[], cost:0});
    res.json(await require('./find/assistant').understand(q, {ai:req.body.ai === true, signal, verify: false}));
  }));
  app.post('/api/find/similar', sameOrigin, express.raw({type:'application/octet-stream', limit:'10mb'}), deskRoute(async (req,res,signal) => {
    if (!Buffer.isBuffer(req.body)) return res.status(400).json({error:'Choose a photo first.'});
    res.json(await require('./find/assets').similar(req.body, {signal, offset: Math.max(0,parseInt(req.query.offset,10) || 0)}));
  }));
  app.post('/api/find/extract', sameOrigin, deskRoute(async (req,res,signal) => {
    const {id, crop, original, format} = req.body || {};
    if (typeof id !== 'string' || !id || id.length > 1000) return res.status(400).json({error:'Choose a saved picture.'});
    const vector = format === 'svg';
    const out = await require('./find/assets').extract(id, {signal, crop, original:original === true, format:vector ? 'svg' : 'png'});
    res.set('X-Asset-Note', encodeURIComponent(out.note || ''));
    res.set('X-Asset-Size', out.width + ' × ' + out.height);
    res.set('Content-Disposition', vector ? 'attachment; filename="trace.svg"' : 'inline; filename="image.png"');
    res.set('Content-Security-Policy', "sandbox; default-src 'none'");
    res.type(vector ? 'image/svg+xml' : 'image/png').send(out.data);
  }));

  app.get('/api/find/start', (req, res) => {
    try { res.json(find.start()); } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/find', sameOrigin, async (req, res) => {
    const body = req.body || {};
    const q = String(body.q || '').trim();
    if (q.length > 500) return res.status(400).json({ error: 'That request is too long.' });
    const stop = new AbortController();
    res.on('close', () => { if (!res.writableEnded) stop.abort(); });
    const options = { ai: body.ai !== false, check: body.check !== false, expand: typeof body.expand === 'string' ? body.expand.slice(0, 12) : '', origin: typeof body.origin === 'string' ? body.origin.slice(0, 12) : '', sort: typeof body.sort === 'string' ? body.sort.slice(0, 12) : '', signal: stop.signal };
    try {
      if (body.deep === true && options.ai && options.check && !options.expand) {
        options.deep = true; options.offset = Number.isSafeInteger(body.offset) && body.offset > 0 ? body.offset : 0;
      }
      if (body.stream !== true) return res.json(await find.find(q, options));
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      await find.find(q, { ...options, emit: (event) => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(event) + '\n'); } });
      res.end();
    } catch (e) {
      if (!res.headersSent) return res.status(500).json({ error: e.message });
      try { res.write(JSON.stringify({ type: 'error', text: e.message }) + '\n'); } catch (_) {}
      res.end();
    }
  });
  // A spoken request. The recording is the body of the request; the speech
  // model writes it out and it is kept nowhere.
  app.post('/api/find/voice', sameOrigin, express.raw({ type: () => true, limit: find.MAX_SPOKEN_BYTES }), async (req, res) => {
    try { res.json(await find.hear({ bytes: Buffer.isBuffer(req.body) ? req.body : null, mimetype: req.headers['content-type'] })); }
    catch (e) { res.status(e.status || 500).json({ error: e.message }); }
  });

  // A question answered from what the search finds, with the sources named.
  app.post('/api/ai/ask', sameOrigin, async (req, res) => {
    const st = settings.read();
    if (!st.aiEnabled || !st.aiConsent) return res.status(403).json({ error: 'Switch on AI sorting and accept the notice first.' });
    await ai.prepareAutoRouting();
    if (ai.remainingBudget() < 0.005) return res.status(429).json({ error: 'The monthly AI budget is reached.' });
    const cfg = ai.pickProvider({ task: 'archive_answer', complex: true, request: { question: String(req.body?.question || '') } });
    if (!cfg) return res.status(503).json({ error: 'No AI provider is available right now.' });
    try { res.json(await require('./ai/ask').ask(cfg, (req.body || {}).question, { semanticCfg: ai.embedConfig() })); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ---- Topics ----
  app.get('/api/topics', (req, res) => {
    const chat = req.query.chat ? String(req.query.chat) : null;
    const names = new Map(messages.listChats().map((c) => [c.chatId, c.chatName]));
    const themes = new Map();
    for (const g of ai.store.listGroups('topic')) for (const m of ai.store.membersOf(g.id)) themes.set(m.ref_id, { id: g.id, name: g.name, emoji: g.emoji });
    const rows = (chat ? ai.store.topicsOf(chat) : ai.store.allTopics()).map((t) => ({ ...t, chatName: names.get(t.chatId) || t.chatId, theme: themes.get(t.id) || null }));
    const limit = parseInt(req.query.limit, 10);
    res.json({ topics: limit > 0 ? rows.slice(0, limit) : rows, total: rows.length, themes: ai.store.listGroups('topic').map((g) => ({ id: g.id, name: g.name, emoji: g.emoji, description: g.description, members: g.members })) });
  });
  app.get('/api/topics/:id', (req, res) => {
    const t = ai.store.getTopic(String(req.params.id));
    if (!t) return res.status(404).json({ error: 'not found' });
    const rows = messages.getNewer(t.chatId, t.fromTs, 400).filter((m) => m.ts <= t.toTs);
    res.json({ ...t, chatName: (messages.listChats().find((c) => c.chatId === t.chatId) || {}).chatName || t.chatId, messages: withNames(rows) });
  });

  // ---- Finals: versions of one thing, and which to keep ----
  const finalsMod = require('./ai/finals');
  app.get('/api/finals/sets', (req, res) => {
    try { res.json({ sets: finalsMod.listSets(req.query.status ? String(req.query.status) : undefined), dirs: finalsMod.finalsDirs() }); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get('/api/finals/marks', (req, res) => {
    try { res.json(ai.store.allFinalMarks().map((m) => ({ id: m.ref_id, setId: m.set_id, localPath: m.local_path, cloudPath: m.cloud_path, at: m.marked_at }))); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.post('/api/finals/keep', sameOrigin, async (req, res) => {
    const { refId, setId } = req.body || {};
    if (!refId) return res.status(400).json({ ok: false, error: 'refId required' });
    try { res.json(await finalsMod.keep(String(refId), { setId: setId ? String(setId) : null })); }
    catch (e) { res.status(400).json({ ok: false, error: e.message }); }
  });
  app.post('/api/finals/unkeep', sameOrigin, (req, res) => {
    const { refId } = req.body || {};
    if (!refId) return res.status(400).json({ ok: false, error: 'refId required' });
    try { res.json(finalsMod.unkeep(String(refId))); } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
  });
  app.post('/api/finals/dismiss', sameOrigin, (req, res) => { try { res.json(finalsMod.dismiss(String((req.body || {}).setId))); } catch (e) { res.status(400).json({ ok: false, error: e.message }); } });
  app.post('/api/finals/reopen', sameOrigin, (req, res) => { try { res.json(finalsMod.reopen(String((req.body || {}).setId))); } catch (e) { res.status(400).json({ ok: false, error: e.message }); } });
  // Look for new sets now and have them judged (a background pass).
  app.post('/api/finals/detect', sameOrigin, async (req, res) => {
    try {
      const n = await ai.queueSecondPass();
      ai.kick();
      // Whether AI sorting is running now, so the page can say when the sets are judged.
      let running;
      try { running = !!(typeof ai.progress === 'function' ? ai.progress() : ai.status()).running; } catch (_) { running = undefined; }
      res.json({ ok: true, queued: n, ...(running === undefined ? {} : { running }) });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // One item in full: the label, the transcript, the document text, whether
  // it is kept as a final and what set it belongs to.
  app.get('/api/media/:id/label', (req, res) => {
    const rec = store.get(String(req.params.id || ''));
    if (!rec) return res.status(404).json({ error: 'not found' });
    const kind = rec.kind === 'video' ? 'video' : rec.kind === 'document' ? 'document' : (rec.kind === 'voice' || rec.kind === 'audio') ? 'audio' : 'image';
    const row = ai.store.getLabel(kind, rec.id);
    const m = ai.store.groupOf(kind, rec.id);
    const g = m && ai.store.listGroups('media').find((x) => x.id === m.group_id);
    const mark = ai.store.finalMark(rec.id);
    const set = ai.store.listFinalSets().find((s) => s.members.includes(rec.id) && s.status !== 'not_versions');
    const label = row && row.label ? { ...row.label, chunks: undefined, yiddishJobId: undefined } : null;
    res.json({ id: rec.id, kind, label, model: row && row.model, groupId: g ? g.id : null, groupName: g ? g.name : null,
      final: mark ? { localPath: mark.local_path, cloudPath: mark.cloud_path, markedAt: mark.marked_at } : null,
      set: set ? { id: set.id, status: set.status, suggestedId: set.suggestedId, members: set.members.length, reason: set.reason } : null });
  });
  app.post('/api/export', sameOrigin, async (req, res) => {
    try { res.json({ ok: true, ...(await exporter.exportTranscript()) }); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // Merge another WhatsBackUp data folder into this one — records, media
  // files and everything the AI wrote — taking only what this one lacks. Built
  // for the day a copy of the archive was found to have been written to a
  // sandboxed shadow of the real folder; general enough to fold in a backup.
  // A picture is the same picture when its bytes are, whatever id the other
  // copy gave it (Gemini hands out a new token per scan): such records are
  // not added, and the AI's notes about them are carried over to our id.
  app.post('/api/maintenance/merge-from', sameOrigin, (req, res) => {
    const fsx = require('fs');
    const crypto = require('crypto');
    const from = String((req.body && req.body.from) || '').trim();
    const dry = !!(req.body && req.body.dryRun);
    // Sources listed in `skip` are not brought over as records: a source this
    // copy has already scanned for itself (Gemini re-fetches the whole library,
    // re-encoded, so bytes will not match) would only come in twice.
    const skip = new Set(Array.isArray(req.body && req.body.skip) ? req.body.skip.map(String) : []);
    if (isNetworkDir(from)) return res.status(400).json({ error: 'Network folders cannot be merged. Copy the folder to this PC first.' });
    if (!from || !fsx.existsSync(from)) return res.status(400).json({ error: 'folder not found: ' + from });
    if (isInside(cfg.APP_HOME, from)) return res.status(400).json({ error: 'that is this folder' });
    if (!fsx.existsSync(path.join(from, 'data', 'index.ndjson'))) return res.status(400).json({ error: 'That folder holds no WhatsBackUp archive: data/index.ndjson is missing.' });
    const out = { from, dryRun: dry, records: { there: 0, new: 0, samePicture: 0, skipped: 0, added: 0 }, files: { copied: 0, missing: 0 }, ai: {}, backup: null, errors: [] };
    const dirFor = (r) => r.kind === 'video' ? cfg.VIDEO_DIR : (r.kind === 'image' || r.kind === 'sticker') ? cfg.IMAGES_DIR : cfg.FILES_DIR;
    const subFor = (r) => r.kind === 'video' ? 'videos' : (r.kind === 'image' || r.kind === 'sticker') ? 'images' : 'files';
    const md5 = (f) => { try { return crypto.createHash('md5').update(fsx.readFileSync(f)).digest('hex'); } catch (_) { return null; } };
    try {
      // 1. records the other index has and this one does not
      const otherIndex = path.join(from, 'data', 'index.ndjson');
      const news = [];
      if (fsx.existsSync(otherIndex)) {
        for (const line of fsx.readFileSync(otherIndex, 'utf8').split('\n')) {
          if (!line.trim()) continue;
          let r; try { r = JSON.parse(line); } catch (_) { continue; }
          out.records.there++;
          // A file name is a name and nothing more: one that points elsewhere
          // would be copied to wherever it points.
          if (!r || typeof r.id !== 'string' || !r.id || !safeName(r.filename)) { if (out.errors.length < 50) out.errors.push('skipped a record with an unusable id or file name'); continue; }
          if (!store.has(r.id)) news.push(r);
        }
      }
      // 2. of those, the ones that are a picture we already hold under another id
      const idMap = {}; // their id -> our id, for pictures we already have
      if (news.length) {
        const oursByHash = new Map();
        for (const r of store.listRecords({})) {
          if (!r.source || r.source === 'whatsapp' || !safeName(r.filename)) continue; // WhatsApp ids are stable; only the scanned sources re-key
          const h = md5(path.join(dirFor(r), r.filename));
          if (h) oursByHash.set((r.source || '') + ':' + h, r.id);
        }
        for (const r of news) {
          if (!r.source || r.source === 'whatsapp') continue;
          const h = md5(path.join(from, 'media', subFor(r), r.filename));
          const ours = h && oursByHash.get(r.source + ':' + h);
          if (ours) idMap[r.id] = ours;
        }
      }
      const dropped = new Set(news.filter((r) => !idMap[r.id] && skip.has(r.source || 'whatsapp')).map((r) => r.id));
      const fresh = news.filter((r) => !idMap[r.id] && !dropped.has(r.id));
      out.records.new = fresh.length;
      out.records.skipped = dropped.size;
      out.records.samePicture = news.length - fresh.length - dropped.size;
      // 3. their files, only where ours are missing
      for (const r of fresh) {
        const src = path.join(from, 'media', subFor(r), r.filename);
        const dst = path.join(dirFor(r), r.filename);
        if (fsx.existsSync(dst)) continue;
        if (!fsx.existsSync(src)) { out.files.missing++; continue; }
        if (!dry) { fsx.mkdirSync(path.dirname(dst), { recursive: true }); fsx.copyFileSync(src, dst); }
        out.files.copied++;
      }
      // 4. what the AI wrote, row by row, ids translated where the picture was already ours
      const otherDb = path.join(from, 'data', 'messages.db');
      if (fsx.existsSync(otherDb)) {
        const db = messages.init();
        if (!dry) {
          const bk = path.join(cfg.DATA_DIR, 'messages.before-merge-' + Date.now() + '.db');
          // Not a copy of the file: the newest messages can still be in SQLite's own log beside it.
          db.exec("VACUUM INTO '" + bk.replace(/'/g, "''") + "'");
          out.backup = bk;
        }
        db.exec("ATTACH DATABASE '" + otherDb.replace(/'/g, "''") + "' AS other");
        try {
          const tr = (id) => idMap[id] || id;
          const count = (schema, tb) => db.prepare('SELECT COUNT(*) c FROM ' + schema + '.' + tb).get().c;
          const both = (tb) => { try { return { there: count('other', tb), here: count('main', tb) }; } catch (e) { return null; } };
          const insertRows = (tb, rows, keyed) => {
            if (!rows.length) return;
            // Only columns this copy has too: the other file's column names are not trusted as SQL.
            const mine = new Set(db.prepare('PRAGMA main.table_info(' + tb + ')').all().map((c) => c.name));
            const cols = Object.keys(rows[0]).filter((c) => mine.has(c));
            if (!cols.length) return;
            const st = db.prepare('INSERT OR IGNORE INTO main.' + tb + ' (' + cols.join(',') + ') VALUES (' + cols.map(() => '?').join(',') + ')');
            for (const row of rows) {
              if (keyed.some((c) => dropped.has(row[c]))) continue; // about a record we chose not to take
              st.run(...cols.map((c) => keyed.includes(c) ? tr(row[c]) : row[c]));
            }
          };
          for (const tb of ['ai_labels', 'ai_groups', 'ai_group_members', 'ai_corrections', 'ai_runs', 'ai_jobs']) {
            const c = both(tb); if (!c) { out.ai[tb] = 'absent on one side'; continue; }
            out.ai[tb] = c;
            if (dry) continue;
            if (tb === 'ai_jobs') db.exec('DELETE FROM main.ai_jobs'); // state, not history: theirs replaces ours
            const rows = db.prepare('SELECT * FROM other.' + tb).all();
            // autoincrement ids must not collide with ours: let SQLite assign them
            if (tb === 'ai_corrections' || tb === 'ai_runs' || tb === 'ai_jobs') rows.forEach((r) => { delete r.id; });
            insertRows(tb, rows, ['ref_id']);
            out.ai[tb].after = count('main', tb);
          }
        } finally {
          try { db.exec('DETACH DATABASE other'); } catch (_) {}
          // Labels arrived by SQL, not through the store: what it holds in
          // memory (and every cache keyed on its revision) must look again.
          if (!dry) ai.store.changedOutside();
        }
      }
      // 5. the records themselves, appended last so their files exist first
      if (!dry) for (const r of fresh) { if (store.addRecord(r)) out.records.added++; }
      // what is in quarantine there is not carried; what is hidden there stays hidden there
    } catch (e) { out.errors.push(e.message); }
    res.json(out);
  });

  // The same picture, saved more than once. Gemini minted a new id for a
  // picture on every visit until this was fixed, so a library could be held
  // several times over. Sameness is the bytes, not the name or the id. This
  // only counts them: setting copies aside is done in Clean up, where it can
  // be undone.
  app.post('/api/maintenance/dedupe', sameOrigin, (req, res) => {
    if(!req.body?.dryRun)return res.status(409).json({ok:false,error:'Use Clean up → Find exact duplicates, then Set aside selected. The older permanent deduplication action has been replaced with restorable cleanup.'});
    const fsx = require('fs');
    const crypto = require('crypto');
    const dry = !!(req.body && req.body.dryRun);
    const only = String((req.body && req.body.source) || '').trim();
    const out = { dryRun: dry, source: only || 'every source', looked: 0, pictures: 0, extra: 0, bytesFreed: 0, errors: [] };
    const localOf = (r) => path.join(r.kind === 'video' ? cfg.VIDEO_DIR : (r.kind === 'image' || r.kind === 'sticker') ? cfg.IMAGES_DIR : cfg.FILES_DIR, r.filename);
    try {
      const groups = new Map();                       // hash -> records, oldest first
      for (const r of store.listRecords({})) {
        if (only && (r.source || 'whatsapp') !== only) continue;
        out.looked++;
        let h = r.hash;
        if (!h) { try { h = crypto.createHash('sha1').update(fsx.readFileSync(localOf(r))).digest('hex'); } catch (_) { continue; } }
        // The same picture sent to two people is two pictures: it belongs in
        // both conversations, and collapsing them would empty one. Only a
        // picture repeated within one chat is the same picture twice.
        const key = (r.source || 'whatsapp') + ':' + (r.chat || '') + ':' + h;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
      }
      out.pictures = groups.size;
      const doomed = [];
      for (const list of groups.values()) {
        if (list.length < 2) continue;
        list.sort((a, b) => (a.ts - b.ts) || String(a.id).localeCompare(String(b.id)));
        for (const r of list.slice(1)) doomed.push(r);   // everything but the oldest
      }
      out.extra = doomed.length;
      out.bytesFreed = doomed.reduce((s, r) => s + (r.size || 0), 0);
    } catch (e) { out.errors.push(e.message); }
    res.json(out);
  });

  // ChatGPT photos were saved with the prompt behind them as their caption:
  // conversation text, which the import promises not to keep. Taken off here.
  app.post('/api/maintenance/clear-captions', sameOrigin, (req, res) => {
    const fsx = require('fs');
    const source = String((req.body && req.body.source) || '');
    if (source !== 'chatgpt') return res.status(400).json({ error: 'only chatgpt captions are cleared this way' });
    const affected = store.listRecords({}).filter((r) => r.source === source && r.caption).length;
    if (req.body && req.body.dryRun) return res.json({ dryRun: true, source, affected });
    const backup = path.join(cfg.DATA_DIR, 'index.before-captions-' + Date.now() + '.ndjson');
    fsx.copyFileSync(cfg.INDEX_FILE, backup);
    res.json({ dryRun: false, source, cleared: store.clearCaptions(source), backup });
  });

  // Read-only preparation. Only the desktop shell can recycle local copies.
  app.get('/api/pcloud-cache', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await require('./pcloud-cache').plan()); }
    catch { res.json({ ids: [], bytes: 0, error: 'Could not check the local archive.' }); }
  });
  app.get('/api/pcloud-cache/:id', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await require('./pcloud-cache').prepare(req.params.id)); }
    catch { res.json({ ok: false }); }
  });

  // Where one item's files are: the copy on this PC and the one in the cloud
  // folder, and whether each is actually there. For "Show in folder".
  app.get('/api/media/:id/where', async (req, res) => {
    const rec = store.get(String(req.params.id || ''));
    if (!rec) return res.status(404).json({ error: 'not found' });
    res.set('Cache-Control', 'no-store');
    try {
      // Dragging a local original must not wait for a second, cloud copy.
      // localPathFor already falls back to the mounted drive if necessary.
      if (req.query.preferred === '1') return res.json({ preferred: await require('./backup').localPathFor(rec) });
      const location = await require('./media-locations').locate(rec);
      // Only a preview needs the originating chat. Bulk file actions skip
      // this lookup. Imported files can have the same name as a WhatsApp file.
      if (req.query.origin === '1' && (!rec.source || rec.source === 'whatsapp')) {
        try {
          const msg = messages.getById(rec.id);
          if (msg && !msg.revoked && msg.id === rec.id && msg.mediaId === rec.id &&
              msg.chatId && msg.chatId !== 'unknown' && msg.ts > 0) {
            const { id, chatId, chatName, ts } = msg;
            location.origin = { id, chatId, chatName, ts };
          }
        } catch (_) { /* A missing message index must not block local file actions. */ }
      }
      res.json(location);
    }
    catch (_) { res.status(503).json({ error: 'Could not check file locations. Check that the storage drive is connected and try again.' }); }
  });

  // Documents saved with a broken extension, renamed (see maintenance.js).
  app.post('/api/maintenance/fix-doc-names', sameOrigin, (req, res) => {
    res.json(require('./maintenance').fixDocNames({ dryRun: !!(req.body && req.body.dryRun) }));
  });

  // Sent messages filed under your own number, moved back (see messages.js).
  app.post('/api/maintenance/refile-sent', sameOrigin, (req, res) => {
    try {
      const dry = !!(req.body && req.body.dryRun);
      res.json(messages.refileSentMessages({ dryRun: dry, backupDir: dry ? null : cfg.DATA_DIR }));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.get('/healthz', (req, res) => res.json({ ok: true }));

  // Whatever went wrong above is answered here, as JSON the dashboard can
  // show, instead of a web page with a stack trace or no answer at all.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = Number(err && (err.status || err.statusCode)) || 500;
    if (status >= 500) console.error('[web] ' + req.method + ' ' + req.path + ' failed: ' + ((err && (err.stack || err.message)) || err));
    const error = status === 413 ? 'That request is too large.'
      : status === 400 ? 'That request could not be read.'
      : (err && err.message) || 'Something went wrong.';
    res.status(status).json({ ok: false, error });
  });
  return app;
}

module.exports = createApp;
// For tests: the checks themselves, without a server.
Object.assign(module.exports, { safeName, isInside, mediaHeaders, coerce, SETTING_SPEC, sameSiteOnly });

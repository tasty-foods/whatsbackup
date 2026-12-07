'use strict';
const express = require('express');
const archiver = require('archiver');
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

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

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

function safeName(name) {
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) return null;
  if (path.basename(name) !== name) return null;
  return name;
}

// One place that says what each setting is, so the POST handler can validate
// generically instead of growing an if-branch per field.
const SETTING_SPEC = {
  uiTheme: { type: 'enum', values: ['system', 'light', 'dark'] },
  uiLayout: { type: 'enum', values: ['grid', 'masonry', 'list'] },
  uiDensity: { type: 'enum', values: ['comfortable', 'compact'] },
  uiStartView: { type: 'enum', values: ['overview', 'media', 'convo'] },
  uiReduceMotion: { type: 'bool' },
  uiVideoPreview: { type: 'bool' },
  uiShowCaptions: { type: 'bool' },
  performanceMode: { type: 'enum', values: ['quiet', 'balanced', 'fast'] },
  port: { type: 'int', min: 1, max: 65535, restart: true },
  mediaRoot: { type: 'path', restart: true },
  cloudRoot: { type: 'path', restart: true },
  cloudLayout: {type:'enum',values:['flat','source-date']},
  gmailEnabled:{type:'bool'},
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
  autoUpdate: { type: 'bool' },
  logMaxMB: { type: 'int', min: 1, max: 100, restart: true },
  retentionDays: { type: 'int', min: 0, max: 3650 },
  setupComplete: { type: 'bool' },
  consentAccepted: { type: 'bool' },
  aiEnabled: { type: 'bool' },
  aiConsent: { type: 'bool' },
  aiProvider: { type: 'path', restart: false },
  aiModel: { type: 'model' },
  aiBaseUrl: { type: 'path' },
  aiOpenaiApiMode: { type: 'enum', values: ['auto', 'responses', 'chat'] },
  aiOpenaiModelMode: { type: 'enum', values: ['manual', 'auto'] },
  aiOpenaiStrength: { type: 'enum', values: ['light', 'balanced', 'strong'] },
  aiOpenaiReasoningEffort: { type: 'enum', values: ['auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
  aiMode: { type: 'enum', values: ['manual', 'assist', 'auto'] },
  aiAnalyseImages: { type: 'bool' },
  aiAnalyseChats: { type: 'bool' },
  aiAnalyseVideos: { type: 'bool' },
  aiAnalyseDocuments: { type: 'bool' },
  aiVideoFrames: { type: 'int', min: 2, max: 12 },
  aiDocumentPages: { type: 'int', min: 1, max: 200 },
  aiOcrPages: { type: 'int', min: 0, max: 12 },
  aiPaused: { type: 'bool' },
  aiResumeOnLaunch: { type: 'bool' },
  aiTranscribeAudio: { type: 'bool' },
  aiTopics: { type: 'bool' },
  aiEmbeddings: { type: 'bool' },
  aiFinals: { type: 'bool' },
  aiMonthlyBudget: { type: 'int', min: 0, max: 10000 },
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
  statusFolder: { type: 'path' },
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
  googlePhotosScanHours: { type: 'int', min: 1, max: 168 },
};

function coerce(spec, value) {
  if (spec.type === 'model') {
    if (typeof value !== 'string') return undefined;
    const model = value.trim();
    return model.length <= 1024 && !/^sk-/i.test(model) && !/\s|[<>"'`]/.test(model) ? model : undefined;
  }
  if (spec.type === 'enum') return spec.values.includes(value) ? value : undefined;
  if (spec.type === 'bool') return typeof value === 'boolean' ? value : undefined;
  if (spec.type === 'int') {
    const n = typeof value === 'number' ? Math.floor(value) : parseInt(value, 10);
    if (!Number.isFinite(n) || n < spec.min || n > spec.max) return undefined;
    return n;
  }
  if (spec.type === 'path') return typeof value === 'string' ? value.trim() : undefined;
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
async function folderSize(dir, ttlMs = 60000) {
  const hit = sizeCache.get(dir);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  let bytes = 0, files = 0;
  const walk = async (d, depth) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else { try { bytes += (await fs.promises.stat(p)).size; files++; } catch (_) {} }
    }
  };
  await walk(dir, 0);
  const value = { bytes, files };
  sizeCache.set(dir, { at: Date.now(), value });
  return value;
}

function createApp() {
  const app = express();
  const performance = require('./performance');
  app.get('/api/performance', localHostOnly, (req, res, next) => performance().then(sample => res.json(sample), next));
  app.disable('x-powered-by');
  app.use(localHostOnly);
  // Routes that take a list of ids take thousands of them: "select all" in
  // Clean up sends up to 5,000, which is three times the default 100 KB limit
  // and was refused before the route ever saw it.
  app.use(['/api/export/prepare', '/api/library/favorites', '/api/cleanup', '/api/ai/run'], express.json({ limit: '6mb' }));
  app.use(express.json());

  // Images: static (fast, safe). Videos and files: dynamic so we always serve
  // from the current folder and fall back to the local folder if the cloud
  // drive isn't reachable — instead of a silent 404.
  app.use('/media/images', express.static(cfg.IMAGES_DIR, { maxAge: '1h' }));
  const serveFrom = (dirs, kind) => async (req, res) => {
    const name = safeName(req.params.name); // express already URL-decodes params
    if (!name) return res.status(400).end();
    let candidate;
    const record = kind && store.listRecords({}).find(rec => rec.filename === name && (kind === 'file' ? !['image','sticker','video'].includes(rec.kind) : rec.kind === kind));
    const options = [...dirs.map(dir => path.join(dir, name)), ...(record ? require('./backup').pathsFor(record) : [])];
    for (const p of [...new Set(options)]) { try { if ((await fs.promises.stat(p)).isFile()) { candidate = p; break; } } catch (_) {} }
    if (!candidate) return res.status(404).end();
    if(kind==='file') {
      res.set('X-Content-Type-Options','nosniff');res.set('Content-Security-Policy',"sandbox; default-src 'none'");
      if(/\.(html?|xhtml|svg|xml|mhtml?|js|mjs|css)$/i.test(record?.docName||name)||/^(text\/html|image\/svg\+xml|application\/(xhtml\+xml|javascript))/.test(record?.mimetype||''))res.attachment(record?.docName||name);
    }
    res.sendFile(candidate, (err) => { if (err && !res.headersSent) res.status(404).end(); });
  };
  app.get('/media/videos/:name', (req, res) => serveFrom([cfg.LOCAL_VIDEO_DIR, cfg.VIDEO_DIR], 'video')(req, res));
  app.get('/media/images/:name', (req, res) => serveFrom([cfg.IMAGES_DIR], 'image')(req, res));
  // A video gets its poster when it is indexed; before that, a frame is pulled
  // by the desktop shell (or sharp, from source), so the grid never shows a
  // placeholder for a clip that can be decoded.
  const imaging = require('./imaging');
  const previewFormat = require('../public/preview-format');
  app.get(['/api/thumbnail/:id', '/thumb/:id'], async (req, res) => {
    const rec = store.get(req.params.id);
    const document = rec?.kind === 'document' && ['pdf', 'image', 'video'].includes(previewFormat.of(rec));
    if (!rec || (!document && !['image', 'sticker', 'video'].includes(rec.kind))) return res.status(404).end();
    try {
      const large = document && previewFormat.of(rec) === 'image' && req.query.size === 'large';
      let file = await require('./content/files').thumbnail(rec, large);
      if (!file && rec.kind === 'video') {
        const local = await require('./backup').localPathFor(rec);
        if (local) { try { file = await imaging.thumbnail(rec, local); } catch (_) { file = null; } }
      }
      if (!file) return res.type('svg').set('Cache-Control', 'no-cache').send('<svg xmlns="http://www.w3.org/2000/svg" width="440" height="300"><rect width="440" height="300" fill="#20392e"/><path d="m202 117 53 33-53 33z" fill="#acc5b5"/></svg>');
      res.set('Cache-Control', 'private, max-age=86400').sendFile(file);
    }
    catch (_) {
      if (document) return res.status(422).set('Cache-Control', 'no-store').end();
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
  app.get('/media/status/:name', (req, res) => serveFrom([require('./status/renderer').STATUS_DIR])(req, res));

  // The dashboard's own files must never be served from a stale cache: after an
  // update the browser could hold yesterday's app.js against today's index.html,
  // which shows the new markup with none of the code behind it. They come off
  // local disk, so revalidating every time costs nothing.
  app.use(express.static(cfg.PUBLIC_DIR, {
    etag: true,
    maxAge: 0,
    setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
  }));

  // So the dashboard can show which version it is, with or without the desktop
  // bridge — the engine is told WB_VERSION when the shell starts it.
  app.get('/api/state', (req, res) => res.json({ ...getState(), labelsRevision: ai.store.revision(), version: process.env.WB_VERSION || null }));
  app.get('/api/health', (req, res) => res.json(getHealth()));

  app.get('/api/list', (req, res) => {
    const { kind, dir, chat } = req.query;
    const since = req.query.since ? parseInt(req.query.since, 10) : 0;
    const records = store.listRecords({ kind: kind || undefined, direction: dir || undefined, chat: chat || undefined, since: since || undefined });
    res.set('X-Archive-Revision', store.catalogRevision()).json(records);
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
    pathsFor: async record => {
      const backup = require('./backup');
      return backup.pathsFor(record);
    },
  });

  // Download every image as a single zip. (Videos may live on a cloud drive.)
  app.get('/api/zip', (req, res) => {
    const recs = store.listRecords({ kind: 'image' });
    if (!recs.length) return res.status(404).json({ error: 'No images to download yet.' });
    res.attachment(`whatsapp-images-${new Date().toISOString().slice(0, 10)}.zip`);
    const archive = archiver('zip', { zlib: { level: 5 } });
    archive.on('error', (err) => { console.error('zip error', err); try { res.status(500).end(); } catch (_) {} });
    archive.pipe(res);
    for (const r of recs) {
      const p = path.join(cfg.IMAGES_DIR, r.filename);
      if (fs.existsSync(p)) archive.file(p, { name: r.filename });
    }
    archive.finalize();
  });

  // The stored key is DPAPI ciphertext, but it has no business in the settings
  // payload or a support report either.
  const publicSettings = () => {
    const s = { ...settings.read() };
    s.aiKeyStored = !!s.aiKeyEnc;
    delete s.aiKeyEnc;
    delete s.aiKeysEnc;
    s.gmailSecretStored = !!s.gmailClientSecretEnc;
    delete s.gmailClientSecretEnc;
    delete s.gmailTokensEnc;
    delete s.googlePhotosTokensEnc;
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
    if (patch.aiProvider && patch.aiProvider !== current.aiProvider && current.aiKeyEnc) {
      patch.aiKeysEnc = { ...(current.aiKeysEnc || {}) };
      if (!patch.aiKeysEnc[current.aiProvider]) patch.aiKeysEnc[current.aiProvider] = current.aiKeyEnc;
      patch.aiKeyEnc = '';
    }
    settings.write(patch);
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
    let dir = (req.body && req.body.path || '').trim();
    const sub = (req.body && req.body.sub) || 'Videos';
    if (!dir) return res.json({ ok: false, writable: false, message: 'Empty path' });
    if (dir.startsWith('\\\\') || dir.startsWith('//')) return res.json({ ok: false, writable: false, message: 'Network (UNC) paths are not allowed.' });
    const target = sub ? path.join(dir, sub) : dir;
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
  app.get('/api/sources/summary', (req, res) => {
    const hidden = store.hiddenIds();
    const out = { whatsapp: { count: 0, bytes: 0 }, chatgpt: { count: 0, bytes: 0 }, gemini: { count: 0, bytes: 0 }, googlephotos: { count: 0, bytes: 0 }, gmail:{count:0,bytes:0} };
    for (const r of store.listRecords({})) {
      if (hidden.has(r.id) || r.sample) continue;
      const k = Object.hasOwn(out, r.source) ? r.source : 'whatsapp';
      out[k].count++; out[k].bytes += r.size || 0;
    }
    res.json({
      ...out,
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
    const videoStats=async()=>{let bytes=0,files=0;const seen=new Set();for(const rec of store.listRecords({kind:'video'})){const file=await require('./backup').localPathFor(rec);if(!file||seen.has(file.toLowerCase()))continue;try{const info=await fs.promises.stat(file);bytes+=info.size;files++;seen.add(file.toLowerCase());}catch(_){}}return {bytes,files};};
    const [images, files, videos, data] = await Promise.all([folderSize(cfg.IMAGES_DIR),folderSize(cfg.FILES_DIR),videoStats(),folderSize(cfg.DATA_DIR)]);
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

  // ---- Status Studio ----
  const statusMod = () => require('./status/scheduler');
  const statusStore = () => require('./status/store');

  app.get('/api/status/summary', (req, res) => {
    try { res.json(statusMod().summary()); } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get('/api/status/slots', (req, res) => res.json(statusStore().listSlots()));
  app.post('/api/status/slots', sameOrigin, (req, res) => {
    const b = req.body || {};
    try {
      if (b.id) {
        statusStore().updateSlot(b.id, { ...b, nextRunAt: null });   // times changed: recompute on next tick
        return res.json({ ok: true, id: b.id });
      }
      const id = statusStore().addSlot(b);
      res.json({ ok: true, id });
    } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
  });
  app.post('/api/status/slots/delete', sameOrigin, (req, res) => {
    statusStore().deleteSlot((req.body || {}).id);
    res.json({ ok: true });
  });

  app.get('/api/status/queue', (req, res) => res.json(statusStore().listQueue()));
  app.post('/api/status/queue', sameOrigin, (req, res) => {
    const b = req.body || {};
    try {
      let item = null;
      if (b.recordId) {
        const rec = store.get(b.recordId);
        if (!rec) return res.status(404).json({ ok: false, error: 'No such gallery item.' });
        if (rec.kind !== 'image' && rec.kind !== 'video') return res.status(400).json({ ok: false, error: 'Only photos and videos can be queued.' });
        const base = rec.kind === 'video' ? cfg.VIDEO_DIR : cfg.IMAGES_DIR;
        item = { type: rec.kind, body: path.join(base, rec.filename), caption: b.caption || '' };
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
  app.post('/api/reset', sameOrigin, (req, res) => {
    const all = !!(req.body && req.body.all);
    res.json({ ok: true, ...maintenance.clearGallery({ all }) });
  });

  // Restarting is the shell's job — it owns the process. From source there is
  // no shell, so say so rather than pretending.
  app.post('/api/restart', sameOrigin, (req, res) => {
    if (!process.parentPort) return res.json({ ok: false, message: 'Restart the app manually when running from source.' });
    res.json({ ok: true, message: 'Restarting…' });
    try { process.parentPort.postMessage({ type: 'restart-requested' }); } catch (_) {}
  });

  // A single blob of everything useful for support, without asking anyone to
  // find a log file. Paths only — no message content.
  app.get('/api/diagnostics', (req, res) => {
    const st = getState();
    let tail = '';
    try {
      const raw = fs.readFileSync(logger.FILE, 'utf8');
      tail = raw.slice(-8000);
    } catch (_) {}
    res.json({
      app: { version: process.env.WB_VERSION || 'dev', packaged: cfg.PACKAGED, home: cfg.APP_HOME },
      versions: { node: process.versions.node, electron: process.versions.electron || null, chrome: process.versions.chrome || null },
      state: { status: st.status, me: st.me ? 'linked' : null, lastError: st.lastError, needsRelink: st.needsRelink, health: st.health },
      counts: st.counts,
      conversations: st.conversations,
      cloud: { configured: cfg.CLOUD_CONFIGURED, available: cfg.CLOUD_AVAILABLE, root: cfg.CLOUD_ROOT },
      settings: publicSettings(),
      logTail: tail,
    });
  });

  // ---- ChatGPT as a source ----
  const chatgpt = require('./chatgpt');
  app.get('/api/chatgpt/state', (req, res) => res.json(chatgpt.getState()));
  // Connecting opens a real window for the person to sign in; nothing is typed
  // for them. It runs to completion in the background and state says how it went.
  app.post('/api/chatgpt/connect', sameOrigin, (req, res) => { chatgpt.connect(); res.json({ ok: true, started: true }); });
  app.post('/api/chatgpt/scan', sameOrigin, (req, res) => { chatgpt.scan({ reason: 'manual' }); res.json({ ok: true, started: true }); });
  app.post('/api/chatgpt/disconnect', sameOrigin, async (req, res) => res.json(await chatgpt.disconnect()));
  app.post('/api/chatgpt/check', sameOrigin, async (req, res) => res.json({ linked: await chatgpt.checkLink() }));

  // ---- Gemini as a source ----
  const gemini = require('./gemini');
  app.get('/api/gemini/state', (req, res) => res.json(gemini.getState()));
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
    photosPicker.importSelected().catch(e=>console.error('[photos-picker]',e.message));res.json({ok:true,started:true});
  });
  app.post('/api/google-photos/import-folder',sameOrigin,async(req,res)=>{
    if(photosPicker.getState().busy)return res.status(409).json({ok:false,error:'Finish or cancel the current Google Photos selection import first.'});
    try {const result=await googlePhotos.importFolder({folder:String(req.body?.folder||''),reason:'takeout'});res.status(result.ok?200:400).json(result);}
    catch(error){res.status(400).json({ok:false,error:error.message});}
  });
  const gmail=require('./gmail');
  app.get('/api/gmail/state',(_req,res)=>res.json(gmail.getState()));
  app.post('/api/gmail/sync',sameOrigin,(_req,res)=>{
    const state=gmail.getState();
    if(state.busy||!state.linked)return res.status(409).json({ok:false,error:state.busy?'Gmail is already busy.':'Connect Gmail first.'});
    gmail.sync({reason:'manual'}).catch(error=>console.error('[gmail]',error.message));res.json({ok:true,started:true});
  });
  for(const [route,method] of [['connect','beginConnect'],['cancel','stop'],['disconnect','disconnect']])app.post('/api/gmail/'+route,sameOrigin,async(req,res)=>{
    try{const result=await gmail[method]();res.status(result.ok?200:409).json(result);}catch(error){res.status(400).json({ok:false,error:error.message});}
  });
  app.get('/api/google-photos/state', (req, res) => res.json(googlePhotos.getState()));
  for (const action of ['connect', 'scan']) {
    app.post('/api/google-photos/' + action, sameOrigin, (req, res) => {
      const current = googlePhotos.getState();
      if(photosPicker.getState().busy)return res.status(409).json({error:'Finish or cancel the current Google Photos selection import first.'});
      if (current.busy) return res.status(409).json({ error: 'Google Photos is already busy.' });
      if (action === 'scan' && !current.linked) return res.status(409).json({ error: 'Connect Google Photos first.' });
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
  app.get('/api/backup/status', async (req, res) => { try { res.json(await backup.status({ ids: req.query.ids !== '0' })); } catch (e) { res.status(500).json({ error: e.message }); } });
  app.post('/api/backup/sweep', sameOrigin, async (req, res) => res.json(await backup.sweep({ reason: 'manual' })));
  const organizer=require('./cloud-organizer');
  app.get('/api/backup/organize/status',(_req,res)=>res.json(organizer.status()));
  app.post('/api/backup/organize/preview',sameOrigin,async(_req,res)=>{try{res.json(await organizer.preview());}catch(e){res.status(400).json({error:e.message});}});
  for(const action of ['start','undo','stop'])app.post('/api/backup/organize/'+action,sameOrigin,(_req,res)=>{const r=organizer[action]();res.status(r.ok?200:409).json(r);});

  // ---- Conversations and the index, copied to the cloud folder ----
  const archiveBackup = require('./archive-backup');
  app.get('/api/archive-backup', (req, res) => res.json(archiveBackup.status()));
  app.post('/api/archive-backup/run', sameOrigin, async (req, res) => {
    try { res.json(await archiveBackup.run({ force: !!(req.body && req.body.force), reason: 'asked' })); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // ---- Clean up ----
  const cleanup = require('./cleanup');
  app.get('/api/cleanup/exact',(_req,res)=>res.json(cleanup.exactStatus()));
  app.post('/api/cleanup/exact/scan',sameOrigin,(_req,res)=>res.json(cleanup.scanExact()));
  app.post('/api/cleanup/exact/stop',sameOrigin,(_req,res)=>res.json(cleanup.stopExact()));
  app.get('/api/cleanup/suggest', async (req, res) => { try { res.json(await cleanup.suggest()); } catch (e) { res.status(500).json({ error: e.message }); } });
  app.get('/api/cleanup/list', (req, res) => res.json(cleanup.list()));
  // Quarantined files are still shown, so a choice can be checked before it is final.
  app.use('/quarantine', express.static(cleanup.QUARANTINE_DIR, { index: false, dotfiles: 'ignore' }));
  const ids = (req) => (req.body && Array.isArray(req.body.ids)) ? req.body.ids.filter((x) => typeof x === 'string').slice(0, 5000) : [];
  app.post('/api/cleanup/quarantine', sameOrigin, async (req, res) => {try{res.json(await cleanup.quarantine(ids(req), req.body && req.body.reason));}catch(e){res.status(400).json({error:e.message});}});
  app.post('/api/cleanup/restore', sameOrigin, async (req, res) => {try{res.json(await cleanup.restore(ids(req)));}catch(e){res.status(400).json({error:e.message});}});
  // Final. Only reaches what is already in quarantine, and the page asks twice.
  app.post('/api/cleanup/purge', sameOrigin, async (req, res) => {try{res.json(await cleanup.purge(ids(req)));}catch(e){res.status(400).json({error:e.message});}});

  // ---- AI sorting ----
  const ai = require('./ai');

  app.get('/api/ai/status', (req, res) => res.json(ai.status()));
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
    res.json(await ai.run({ arrangeOnly: !!body.arrangeOnly, indexOnly: !!body.indexOnly, ids: Array.isArray(body.ids) ? body.ids.filter(x => typeof x === 'string').slice(0, 10000) : null }));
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
    res.json({ label: row?.label || null, current: require('./ai/label').currentLabel(row) });
  });
  app.get('/api/content/issues', (req, res) => res.json([...require('./content/documents').status().issues, ...ai.store.db().prepare("SELECT type,ref_id,state,error FROM ai_jobs WHERE state IN ('error','skipped') ORDER BY updated_at DESC LIMIT 25").all().map(row => ({ ...row, name: store.get(row.ref_id)?.docName || store.get(row.ref_id)?.chat || 'Archived item' }))].slice(0, 25)));
  app.post('/api/ai/cancel', sameOrigin, (req, res) => res.json(ai.cancel()));
  app.post('/api/ai/wipe', sameOrigin, (req, res) => { ai.store.wipe(); res.json({ ok: true }); });

  // Everything the AI would send, shown verbatim, so the promise on the
  // consent screen can be checked rather than trusted.
  app.get('/api/ai/preview', (req, res) => {
    const out = { image: null, chat: null };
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
    res.json(out);
  });

  // Groups: list, rename, and move an item. A move or rename is a correction —
  // it is remembered and replayed into the next arrange.
  app.get('/api/ai/groups', (req, res) => {
    const kind = req.query.kind === 'chat' ? 'chat' : 'media';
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
    ai.store.setMember(kind, refId, g ? g.id : ai.store.UNFILED, 'user');
    const lbl = ai.store.getLabel(kind, refId);
    const summary = lbl && lbl.label ? (lbl.label.caption || lbl.label.summary || '') : '';
    ai.store.addCorrection(kind, g ? 'move' : 'unfile', JSON.stringify({ groupName: g ? g.name : null, summary }));
    res.json({ ok: true });
  });
  app.post('/api/ai/group/delete', sameOrigin, (req, res) => {
    const { id } = req.body || {};
    const row = ai.store.db().prepare('SELECT kind, name FROM ai_groups WHERE id = ?').get(id);
    if (!row) return res.status(404).json({ ok: false });
    ai.store.db().prepare('DELETE FROM ai_group_members WHERE group_id = ?').run(id);
    ai.store.db().prepare('DELETE FROM ai_groups WHERE id = ?').run(id);
    ai.store.addCorrection(row.kind, 'reject', JSON.stringify({ name: row.name }));
    res.json({ ok: true });
  });

  // The labels themselves, for the gallery and the chat list — one query,
  // album included, rather than one lookup per label.
  app.get('/api/ai/labels', (req, res) => {
    const kind = req.query.kind;
    const kinds = kind === 'chat' ? ['chat'] : ['image', 'video', 'document', 'audio'];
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
      if (r.label && r.label.transcript && r.label.transcript.length > 200) r.label = { ...r.label, transcript: r.label.transcript.slice(0, 200) + '…', transcriptLong: true };
      if (names) r.chatName = names.get(r.refId) || null;
    }
    res.json(rows);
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
    } catch (e) { res.json([]); }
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
  app.get('/api/sync/state', (req, res) => res.json(require('./whatsapp').getSyncState()));
  app.get('/api/thread', (req, res) => {
    const chat = req.query.chat;
    if (!chat) return res.status(400).json({ error: 'chat required' });
    const limit = Math.min(500, parseInt(req.query.limit || '200', 10));
    try {
      if (req.query.after) return res.json(withNames(messages.getNewer(chat, parseInt(req.query.after, 10), limit)));
      const before = req.query.before ? parseInt(req.query.before, 10) : undefined;
      res.json(withNames(messages.getThread(chat, before, limit, req.query.beforeId || '')));
    } catch (e) { res.json([]); }
  });
  app.get('/api/search', (req, res) => {
    const q = (req.query.q || '').trim();
    if (q.length < 2) return res.json([]);
    try { res.json(withNames(messages.search(q, 200, { chatId: req.query.chat || undefined }))); } catch (e) { res.json([]); }
  });

  // ---- Search, every angle ----
  app.get('/api/search/all', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ query: q, media: [], messages: [], chats: [], topics: [], contacts: [], counts: {} });
    try {
      const semantic = req.query.semantic === '0' ? null : ai.embedConfig();
      res.json(await require('./search').searchAll(q, { limit: Math.min(100, parseInt(req.query.limit || '30', 10) || 30), semanticCfg: semantic }));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get('/api/search/parse', (req, res) => res.json(require('./search').parseQuery(String(req.query.q || ''))));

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
    res.json({ topics: rows, themes: ai.store.listGroups('topic').map((g) => ({ id: g.id, name: g.name, emoji: g.emoji, description: g.description, members: g.members })) });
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
  app.post('/api/finals/keep', sameOrigin, (req, res) => {
    const { refId, setId } = req.body || {};
    if (!refId) return res.status(400).json({ ok: false, error: 'refId required' });
    try { res.json(finalsMod.keep(String(refId), { setId: setId ? String(setId) : null })); }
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
      res.json({ ok: true, queued: n });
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
    const label = row && row.label ? { ...row.label, chunks: undefined } : null;
    res.json({ id: rec.id, kind, label, model: row && row.model, groupId: g ? g.id : null, groupName: g ? g.name : null,
      final: mark ? { localPath: mark.local_path, cloudPath: mark.cloud_path, markedAt: mark.marked_at } : null,
      set: set ? { id: set.id, status: set.status, suggestedId: set.suggestedId, members: set.members.length, reason: set.reason } : null });
  });
  app.post('/api/export', sameOrigin, (req, res) => {
    try { res.json({ ok: true, ...exporter.exportTranscript() }); }
    catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // What this engine actually resolves to on disk. The same path string can
  // name two different files under Windows app virtualisation; this says
  // which one is in use, with sizes, so a mismatch is visible in one call.
  app.get('/api/diag', (req, res) => {
    const fsx = require('fs'); const osx = require('os');
    const st = (f) => { try { const s = fsx.statSync(f); return { size: s.size, mtime: new Date(s.mtimeMs).toISOString(), real: fsx.realpathSync.native(f) }; } catch (e) { return { error: e.code || e.message }; } };
    res.json({
      pid: process.pid, user: osx.userInfo().username,
      env: { LOCALAPPDATA: process.env.LOCALAPPDATA, WB_HOME: process.env.WB_HOME, APPDATA: process.env.APPDATA, TEMP: process.env.TEMP },
      home: cfg.APP_HOME, cwd: process.cwd(), exec: process.execPath,
      index: st(cfg.INDEX_FILE), db: st(path.join(cfg.DATA_DIR, 'messages.db')), log: st(logger.FILE), images: st(cfg.IMAGES_DIR),
      recordsInMemory: store.listRecords({}).length,
    });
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
    if (!from || !fsx.existsSync(from)) return res.status(400).json({ error: 'folder not found: ' + from });
    if (path.resolve(from) === path.resolve(cfg.APP_HOME)) return res.status(400).json({ error: 'that is this folder' });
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
          if (!store.has(r.id)) news.push(r);
        }
      }
      // 2. of those, the ones that are a picture we already hold under another id
      const idMap = {}; // their id -> our id, for pictures we already have
      if (news.length) {
        const oursByHash = new Map();
        for (const r of store.listRecords({})) {
          if (!r.source || r.source === 'whatsapp') continue; // WhatsApp ids are stable; only the scanned sources re-key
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
          fsx.copyFileSync(path.join(cfg.DATA_DIR, 'messages.db'), bk);
          out.backup = bk;
        }
        db.exec("ATTACH DATABASE '" + otherDb.replace(/'/g, "''") + "' AS other");
        try {
          const tr = (id) => idMap[id] || id;
          const count = (schema, tb) => db.prepare('SELECT COUNT(*) c FROM ' + schema + '.' + tb).get().c;
          const both = (tb) => { try { return { there: count('other', tb), here: count('main', tb) }; } catch (e) { return null; } };
          const insertRows = (tb, rows, keyed) => {
            if (!rows.length) return;
            const cols = Object.keys(rows[0]);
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
  // several times over. Sameness is the bytes, not the name or the id: the
  // oldest record of each picture is kept and the rest let go, file and cloud
  // copy with them. A backup of the index is written first.
  app.post('/api/maintenance/dedupe', sameOrigin, (req, res) => {
    if(!req.body?.dryRun)return res.status(409).json({ok:false,error:'Use Clean up → Find exact duplicates, then Set aside selected. The older permanent deduplication action has been replaced with restorable cleanup.'});
    const fsx = require('fs');
    const crypto = require('crypto');
    const dry = !!(req.body && req.body.dryRun);
    const only = String((req.body && req.body.source) || '').trim();
    const out = { dryRun: dry, source: only || 'every source', looked: 0, pictures: 0, extra: 0,
                  removed: 0, filesDeleted: 0, cloudDeleted: 0, bytesFreed: 0, backup: null, errors: [] };
    const localOf = (r) => path.join(r.kind === 'video' ? cfg.VIDEO_DIR : (r.kind === 'image' || r.kind === 'sticker') ? cfg.IMAGES_DIR : cfg.FILES_DIR, r.filename);
    const cloudOf = (r) => cfg.CLOUD_ROOT ? path.join(cfg.CLOUD_ROOT, r.kind === 'video' ? 'Videos' : 'Images', r.filename) : null;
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
      if (!doomed.length || dry) {
        out.bytesFreed = doomed.reduce((s, r) => s + (r.size || 0), 0);
        return res.json(out);
      }
      const bk = path.join(cfg.DATA_DIR, 'index.before-dedupe-' + Date.now() + '.ndjson');
      fsx.copyFileSync(cfg.INDEX_FILE, bk);
      out.backup = bk;
      const namedBy = new Map();                       // filename -> how many records name it
      for (const r of store.listRecords({})) namedBy.set(r.filename, (namedBy.get(r.filename) || 0) + 1);
      for (const r of doomed) {
        if ((namedBy.get(r.filename) || 0) <= 1) {       // never delete a file another record still names
          try { const p = localOf(r); if (fsx.existsSync(p)) { out.bytesFreed += fsx.statSync(p).size; fsx.unlinkSync(p); out.filesDeleted++; } }
          catch (e) { out.errors.push('local ' + r.filename + ': ' + e.message); }
          const c = cloudOf(r);
          try { if (c && fsx.existsSync(c)) { fsx.unlinkSync(c); out.cloudDeleted++; } }
          catch (e) { out.errors.push('cloud ' + r.filename + ': ' + e.message); }
        }
      }
      out.removed = store.removeRecords(doomed.map((r) => r.id));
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

  // Where one item's files are: the copy on this PC and the one in the cloud
  // folder, and whether each is actually there. For "Show in folder".
  app.get('/api/media/:id/where', async (req, res) => {
    const rec = store.get(String(req.params.id || ''));
    if (!rec) return res.status(404).json({ error: 'not found' });
    try { res.json(await require('./media-locations').locate(rec)); }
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
  return app;
}

module.exports = createApp;

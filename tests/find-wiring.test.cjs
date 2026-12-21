'use strict';
// Ask anything, where it meets the rest of the app: the message index, the
// start-view setting, the demo provider, the web routes, the page itself, the
// vectors-only run and the desktop shell's microphone rule.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');

const temp = (t, name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-find-' + name + '-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const forget = (...names) => { for (const key of Object.keys(require.cache)) if (new RegExp('[\\\\/]src[\\\\/](' + names.join('|') + ')\\.js$').test(key)) delete require.cache[key]; };

/* ---------------- the message index ---------------- */
test('messages are found with a ready expression, inside a chat, a time and a direction', (t) => {
  const before = process.env.WB_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-find-messages-'));
  process.env.WB_HOME = home;
  forget('messages', 'config', 'settings', 'paths');
  const messages = require('../src/messages');
  messages.init();
  // The database is closed before its folder is taken away.
  t.after(() => {
    messages.close();
    forget('messages', 'config', 'settings', 'paths');
    if (before === undefined) delete process.env.WB_HOME; else process.env.WB_HOME = before;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const row = (id, chatId, ts, fromMe, body) => ({ id, chatId, chatName: chatId === 'a@c.us' ? 'Anna' : 'Ben', ts, fromMe, type: 'chat', body });
  messages.addMany([
    row('1', 'a@c.us', 1000, false, 'The invoice was paid on Monday'),
    row('2', 'a@c.us', 2000, true, 'Invoices for March are attached'),
    row('3', 'b@c.us', 3000, false, 'De factuur is betaald'),
    row('4', 'b@c.us', 4000, true, 'See you at the bakery'),
    row('5', 'b@c.us', 5000, false, 'החשבונית שולמה אתמול'),
    row('6', 'b@c.us', 6000, false, ''),
  ]);
  const found = (query) => messages.find(query).map((m) => m.id).sort();
  const expr = '("invoice"* OR "factuur"* OR "חשבונית"* OR "החשבונית"*)';
  const all = messages.find({ expr });
  assert.deepEqual(all.map((m) => m.id).sort(), ['1', '2', '3', '5']);
  assert.ok(all.every((m) => typeof m.rank === 'number'), 'answered by the word index, best match first');
  assert.deepEqual(Object.keys(all[0]).sort(), ['author', 'authorName', 'body', 'chatId', 'chatName', 'fromMe', 'id', 'mediaKind', 'mediaServe', 'rank', 'ts', 'type']);
  assert.deepEqual(found({ expr: expr + ' AND ("paid" OR "betaald")' }), ['1', '3']);
  assert.deepEqual(found({ expr, chatIds: ['a@c.us'] }), ['1', '2']);
  assert.deepEqual(found({ expr, from: 2000, to: 5000 }), ['2', '3']);                     // "to" is not included
  assert.deepEqual(found({ expr, fromMe: true }), ['2']);
  assert.deepEqual(found({ expr, fromMe: false, chatIds: ['b@c.us'] }), ['3', '5']);
  assert.equal(messages.find({ expr, limit: 2 }).length, 2);
  // A long list of spellings is still answered by the index.
  const long = '(' + Array.from({ length: 300 }, (_, i) => '"word' + i + '"*').concat('"bakery"*').join(' OR ') + ')';
  assert.deepEqual(messages.find({ expr: long }).map((m) => [m.id, typeof m.rank]), [['4', 'number']]);
  // An expression the index cannot read falls back to the plain word, or to nothing.
  const plain = messages.find({ expr: '"unbalanced AND (', like: 'factuur' });
  assert.deepEqual(plain.map((m) => m.id), ['3']);
  assert.equal(plain[0].rank, undefined);
  assert.deepEqual(messages.find({ expr: '"unbalanced AND (' }), []);
  assert.deepEqual(messages.find({ expr: '"unbalanced AND (', like: '100%_' }), []);        // a wildcard typed by the owner is just text
  // Without words: the newest messages inside the filters, empty ones left out.
  assert.deepEqual(messages.find({ chatIds: ['b@c.us'] }).map((m) => m.id), ['5', '4', '3']);
  assert.deepEqual(messages.find({ limit: 2 }).map((m) => m.id), ['5', '4']);
  assert.equal(messages.find({ limit: 1e9 }).length, 5);
});

/* ---------------- the start view ---------------- */
test('the app opens on Ask anything unless the owner chose another screen', (t) => {
  const home = temp(t, 'settings');
  const before = process.env.WB_HOME;
  const load = () => { process.env.WB_HOME = home; forget('paths', 'settings'); return require('../src/settings'); };
  t.after(() => { if (before === undefined) delete process.env.WB_HOME; else process.env.WB_HOME = before; forget('paths', 'settings'); });
  let settings = load();
  assert.equal(settings.read().uiStartView, 'search');                                    // a new install
  // An install from before saved Home with every other default; nobody chose it.
  settings.write({ uiTheme: 'dark' });
  const file = path.join(home, 'data', 'settings.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...stored, uiStartView: 'overview', uiStartViewChosen: undefined }));
  settings = load();
  assert.equal(settings.read().uiStartView, 'search');
  assert.equal(settings.read().uiTheme, 'dark');
  // Chosen on purpose, it stays, also after a restart and an unrelated change.
  settings.write({ uiStartView: 'overview' });
  settings = load();
  assert.equal(settings.read().uiStartView, 'overview');
  settings.write({ uiTheme: 'light' });
  assert.equal(load().read().uiStartView, 'overview');
  // And back to Ask anything is a choice like any other.
  settings.write({ uiStartView: 'search' });
  assert.equal(load().read().uiStartView, 'search');
});

/* ---------------- the demo provider ---------------- */
test('the demo provider answers the three steps, so the screen can be tried without a key', async () => {
  const demo = require('../src/ai/demo');
  const planner = require('../src/find/plan');
  const request = planner.planRequest('invoices from last month');
  const plan = (await demo.complete({}, request)).json;
  assert.equal(plan.doc_type, 'invoice');
  assert.match(plan.date_from, /^\d{4}-\d{2}-01$/);
  assert.match(plan.date_to, /^\d{4}-\d{2}-(28|29|30|31)$/);
  const read = planner.fromAi(plan, 'invoices from last month');
  assert.equal(read.ai, true);
  assert.equal(read.docType, 'invoice');
  assert.deepEqual([read.from, read.to], [planner.localPlan('last month').from, planner.localPlan('last month').to]);
  const schema = require('../src/find').JUDGE_SCHEMA;
  const question = (await demo.complete({}, { schema, schemaName: 'find_judge', user: 'Request (a question to answer): x\n\nCandidates:\n1. [image] a\n2. [message] b\n3. [message] c' })).json;
  assert.deepEqual(question.matches.map((m) => m.n), [1, 2, 3]);
  assert.ok(question.answer.length > 0);
  assert.deepEqual(question.sources, [1, 2]);
  const things = (await demo.complete({}, { schema, schemaName: 'find_judge', user: 'Request (things to find): x\n\nCandidates:\n1. [image] a' })).json;
  assert.deepEqual([things.matches.length, things.answer, things.sources], [1, '', []]);
  assert.equal((await demo.transcribe({}, { filename: 'request.webm', bytes: Buffer.alloc(900) })).text, 'invoices from last month');
  assert.match((await demo.transcribe({}, { filename: 'note.ogg', prompt: 'A voice note in a chat with Anna.' })).text, /voice note from Anna/);
});

/* ---------------- the web routes ---------------- */
test('the search routes pass on what was asked, stream each step, and answer only to the dashboard', async (t) => {
  const root = temp(t, 'web');
  const cfg = { PUBLIC_DIR: path.resolve(__dirname, '../public'), DATA_DIR: root, IMAGES_DIR: root, VIDEO_DIR: root, FILES_DIR: root, CLOUD_ROOT: '', APP_HOME: root };
  const moduleLoad = (file, overrides) => {
    const context = { module: { exports: {} }, console, process, Buffer, URL, AbortController, setTimeout, clearTimeout, setImmediate,
      require: (name) => (name in overrides ? overrides[name] : name.startsWith('./') ? {} : require(name)) };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src', file), 'utf8'), context);
    return context.module.exports;
  };
  const settings = moduleLoad('settings.js', { './paths': { DATA_DIR: root } });
  const calls = [], heard = [], runs = [];
  const find = {
    MAX_SPOKEN_BYTES: 4096,
    start: () => ({ ai: { on: true, why: '' }, counts: { messages: 3 } }),
    find: async (q, options) => {
      calls.push({ q, ai: options.ai, check: options.check, expand: options.expand, sort: options.sort, emit: typeof options.emit, signal: options.signal instanceof AbortSignal });
      if (q === 'boom') throw new Error('the index could not be read');
      if (options.emit) {
        options.emit({ type: 'results', stage: 'words', total: 1 });
        if (q === 'late boom') throw new Error('gave way');
        options.emit({ type: 'done', ms: 1 });
      }
      return { query: q, total: 1 };
    },
    hear: async ({ bytes, mimetype }) => {
      heard.push({ size: bytes ? bytes.length : null, mimetype });
      if (!bytes) throw Object.assign(new Error('Nothing was recorded.'), { status: 400 });
      return { text: 'invoices from last month', language: 'en' };
    },
  };
  const createApp = moduleLoad('web.js', {
    './find': find,
    './ai': { run: async (options) => { runs.push(options); return { ok: true, started: true }; }, prepareAutoRouting: async () => {}, autoRoutingStatus: () => ({ enabled: false, routes: [] }) },
    './config': cfg, './paths': { DATA_DIR: root }, './settings': settings, './library': moduleLoad('library.js', { './paths': { DATA_DIR: root } }),
    './logger': { FILE: path.join(root, 'log') }, './store': { get: () => null, listRecords: () => [], hiddenIds: () => new Set() },
    './cleanup': { QUARANTINE_DIR: root }, './media-export': require('../src/media-export'),
  });
  const server = await new Promise((resolve) => { const s = createApp().listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (url, body, headers = {}) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body) });

  // The opening screen.
  assert.deepEqual(await (await fetch(base + '/api/find/start')).json(), { ai: { on: true, why: '' }, counts: { messages: 3 } });

  // One answer: what was asked is passed on trimmed, and nothing but the known options.
  let r = await post('/api/find', { q: '  boxes  ', ai: false, check: false, expand: 'message-and-a-lot-more', sort: 'newest', now: 0, signal: 'mine', emit: 'x' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { query: 'boxes', total: 1 });
  assert.deepEqual(calls.pop(), { q: 'boxes', ai: false, check: false, expand: 'message-and-', sort: 'newest', emit: 'undefined', signal: true });
  await post('/api/find', { q: 'x' });
  assert.deepEqual(calls.pop(), { q: 'x', ai: true, check: true, expand: '', sort: '', emit: 'undefined', signal: true });
  await post('/api/find', { q: 'x', ai: 0, check: null, expand: ['image'], sort: { a: 1 } });
  assert.deepEqual(calls.pop(), { q: 'x', ai: true, check: true, expand: '', sort: '', emit: 'undefined', signal: true });       // only a plain false switches a step off
  r = await post('/api/find', { q: 'y'.repeat(501) });
  assert.equal(r.status, 400);
  assert.equal(calls.length, 0);
  r = await post('/api/find', { q: 'boom' });
  assert.equal(r.status, 500);
  assert.deepEqual(await r.json(), { error: 'the index could not be read' });
  calls.length = 0;

  // Step by step: one line of JSON for each, as it is ready.
  r = await post('/api/find', { q: 'boxes', stream: true });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /^application\/x-ndjson/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await r.text()).trim().split('\n').map((line) => JSON.parse(line)), [{ type: 'results', stage: 'words', total: 1 }, { type: 'done', ms: 1 }]);
  assert.equal(calls.pop().emit, 'function');
  // A step that fails after others were sent is told as a last line.
  r = await post('/api/find', { q: 'late boom', stream: true });
  assert.deepEqual((await r.text()).trim().split('\n').map((line) => JSON.parse(line)), [{ type: 'results', stage: 'words', total: 1 }, { type: 'error', text: 'gave way' }]);
  r = await post('/api/find', { q: 'boom', stream: true });
  assert.deepEqual((await r.text()).trim().split('\n').map((line) => JSON.parse(line)), [{ type: 'error', text: 'the index could not be read' }]);
  calls.length = 0;

  // Another site may not search the archive, by words or by voice.
  r = await post('/api/find', { q: 'boxes' }, { Origin: 'https://evil.example' });
  assert.equal(r.status, 403);
  r = await post('/api/find/voice', Buffer.alloc(2000, 1), { 'Content-Type': 'audio/webm', Origin: 'https://evil.example' });
  assert.equal(r.status, 403);
  assert.deepEqual([calls.length, heard.length], [0, 0]);

  // A recording is the body of the request, whatever its type says it is.
  r = await post('/api/find/voice', Buffer.alloc(2000, 1), { 'Content-Type': 'audio/webm;codecs=opus' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { text: 'invoices from last month', language: 'en' });
  assert.deepEqual(heard.pop(), { size: 2000, mimetype: 'audio/webm;codecs=opus' });
  // Something that is not a recording is not handed on as one.
  r = await post('/api/find/voice', { not: 'sound' });
  assert.equal(r.status, 400);
  assert.deepEqual(await r.json(), { error: 'Nothing was recorded.' });
  assert.deepEqual(heard.pop(), { size: null, mimetype: 'application/json' });
  // Longer than a spoken request can be: refused before it is read into memory.
  r = await post('/api/find/voice', Buffer.alloc(find.MAX_SPOKEN_BYTES + 1, 1), { 'Content-Type': 'audio/webm' });
  assert.equal(r.status, 413);
  assert.equal(heard.length, 0);

  // Building the vectors is asked for by its own name, and only by a plain true.
  await post('/api/ai/run', { vectorsOnly: true });
  assert.equal(runs.pop().vectorsOnly, true);
  await post('/api/ai/run', { vectorsOnly: 'yes', indexOnly: true });
  assert.deepEqual([runs.at(-1).vectorsOnly, runs.at(-1).indexOnly], [false, true]);

  // The start view can be set to Ask anything, and to nothing the app does not have.
  r = await post('/api/settings', { uiStartView: 'search' });
  assert.deepEqual((await r.json()).rejected, []);
  assert.equal(settings.read().uiStartView, 'search');
  r = await post('/api/settings', { uiStartView: 'find' });
  assert.deepEqual((await r.json()).rejected, ['uiStartView']);
  assert.equal(settings.read().uiStartView, 'search');
});

/* ---------------- the page ---------------- */
test('the page has every part the Ask anything script reaches for, and opens with it', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '../public', file), 'utf8');
  const html = read('index.html'), script = read('find.js'), css = read('find.css'), app = read('app.js'), workspace = read('workspace.js');
  const wanted = [...new Set([...script.matchAll(/\bel\('([^']+)'\)/g)].map((m) => m[1]))];
  assert.ok(wanted.length >= 18);
  for (const id of wanted) assert.equal(html.split('id="' + id + '"').length - 1, 1, 'index.html should have exactly one #' + id);
  // The styles and the script are loaded from the app's own files, the script after what it builds on.
  assert.match(html, /<link rel="stylesheet" href="\/find\.css" \/>/);
  const order = ['/app.js', '/workspace.js', '/content-search.js', '/find.js'].map((src) => html.indexOf('<script src="' + src + '"></script>'));
  assert.ok(order.every((at) => at > 0) && order.every((at, i) => i === 0 || at > order[i - 1]), 'find.js must load after the dashboard scripts');
  // It is the first screen in the sidebar, and the old "Search & ask" is gone.
  const toggle = html.slice(html.indexOf('id="viewtoggle"'));
  assert.match(toggle.slice(0, toggle.indexOf('</button>')), /data-v="search"[\s\S]*Ask anything/);
  assert.ok(!/Search (&amp;|&) ask/.test(html));
  assert.equal(html.split('data-v="search"').length - 1, 1);
  // The box takes any language and any direction of writing.
  const box = /<textarea[^>]*id="find-q"[^>]*>/.exec(html)[0];
  assert.match(box, /dir="auto"/);
  assert.match(box, /maxlength="500"/);
  assert.match(box, /role="searchbox"/);
  assert.match(/<form[^>]*id="find-form"[^>]*>/.exec(html)[0], /role="search"/);
  // Results and status are announced; the microphone says what it is.
  assert.match(/<[a-z]+[^>]*id="find-status"[^>]*>/.exec(html)[0], /aria-live="polite"/);
  assert.match(/<button[^>]*id="find-mic"[^>]*>/.exec(html)[0], /aria-label="[^"]+"/);
  assert.match(/<button[^>]*id="find-mic"[^>]*>/.exec(html)[0], /type="button"/);
  // The setting offers it first, and the dashboard falls back to it.
  const options = [.../<select[^>]*id="set-uiStartView"[^>]*>([\s\S]*?)<\/select>/.exec(html)[1].matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(options, ['search', 'overview', 'media', 'convo']);
  assert.match(app, /\['search', ?'overview', ?'media', ?'convo'\]/);
  assert.match(workspace, /search:'Ask anything'/);
  // The page's own rules: no script or handler written into the markup the script makes.
  assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(script.replace(/aria-[a-z]+=/g, '')), 'no inline event handlers');
  assert.ok(!/\beval\(|new Function\(|javascript:/.test(script));
  assert.ok(!/<script[^>]*>[^<]/.test(html.slice(html.indexOf('id="view-search"'), html.indexOf('id="view-search"') + 6000)));
  // Everything written into the page from a result goes through the escaper.
  assert.match(script, /const esc = /);
  // Motion can be switched off.
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /html\[data-reduce-motion="true"\]/);
});

/* ---------------- vectors only ---------------- */
function runner(t, { embeddings }) {
  const { AiError } = require('../src/ai/provider');
  const load = (file, deps) => {
    const context = { module: { exports: {} }, require: (name) => { if (!(name in deps)) throw new Error('Unexpected dependency: ' + name); return deps[name]; }, console: { ...console, log() {}, warn() {} }, setTimeout, clearTimeout, Buffer };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/ai', file), 'utf8'), context);
    return context.module.exports;
  };
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ledger = load('store.js', { crypto: require('node:crypto'), '../messages': { handle: () => db } });
  const prefs = { aiEnabled: true, aiConsent: true, aiProvider: 'test', aiModel: 'fixture', aiAnalyseImages: true, aiAnalyseVideos: true, aiAnalyseDocuments: true, aiAnalyseChats: true, aiMonthlyBudget: 5, aiMode: 'manual', aiPaused: true, aiResumeOnLaunch: true, performanceMode: 'quiet' };
  const records = [{ id: 'one', kind: 'image' }, { id: 'two', kind: 'image' }];
  const seen = { labelled: [], embedded: [], arranged: 0 };
  const deps = {
    '../settings': { read: () => ({ ...prefs }), write: (patch) => Object.assign(prefs, patch) },
    '../store': { get: (id) => records.find((r) => r.id === id), listRecords: () => records },
    '../messages': { chatsWithText: () => new Set(), listChats: () => [] }, '../config': {}, './store': ledger,
    './label': { eachCandidate: (fn) => records.forEach((r) => fn(r, 'image', null)), currentLabel: () => false, census: () => ({}), labelImage: async (cfg, rec) => { seen.labelled.push(rec.id); return {}; } },
    './arrange': new Proxy({}, { get: () => () => { seen.arranged++; return { message: 'arranged' }; } }),
    './probe': {}, './presets': { PRESETS: { test: { keyRequired: false, ...(embeddings ? { embeddings: { model: 'vec', dims: 8 } } : {}) } } }, './provider': { AiError },
    '../content/documents': { status: () => ({ running: false }) },
    './limits': require('../src/ai/limits').create({ file: null }),
    './embed': { BATCH: 32, pending: () => records.map((r) => ({ kind: 'image', refId: r.id })), embedBatch: async (who, jobs) => { seen.embedded.push(Array.from(jobs, (j) => j.ref_id).sort()); return { results: new Map(jobs.map((j) => [j.id, {}])) }; } },
  };
  return { ai: load('index.js', deps), ledger, seen, prefs };
}
const idle = async (ai) => { const end = Date.now() + 5000; while (ai.status().running) { if (Date.now() > end) throw new Error('The run did not finish'); await new Promise((r) => setTimeout(r, 10)); } };

test('building search by meaning makes the vectors and nothing else', async (t) => {
  const h = runner(t, { embeddings: true });
  h.ledger.enqueue('label_image', 'one');                                         // work that was already waiting
  const started = await h.ai.run({ vectorsOnly: true, arrangeOnly: true, ids: ['one'] });
  assert.deepEqual([started.ok, started.started], [true, true]);
  await idle(h.ai);
  assert.deepEqual(h.seen.embedded, [['image:one', 'image:two']]);                // everything, whatever else was passed along
  assert.deepEqual(h.seen.labelled, []);                                          // no file was read again
  assert.equal(h.seen.arranged, 0);                                               // nothing was sorted again
  assert.equal(h.ai.status().message, 'Search by meaning is ready.');
  assert.equal(h.ledger.jobCounts().queued, 1);                                   // the waiting work is still waiting
});

test('building search by meaning is refused when no provider makes vectors', async (t) => {
  const h = runner(t, { embeddings: false });
  const out = await h.ai.run({ vectorsOnly: true });
  assert.equal(out.ok, false);
  assert.match(out.message, /No provider in the AI chain makes vectors/);
  assert.equal(h.ai.status().running, false);
  assert.deepEqual(h.seen.embedded, []);
});

/* ---------------- the desktop shell ---------------- */
function shell(t) {
  const root = temp(t, 'shell');
  const app = new EventEmitter();
  Object.assign(app, { isPackaged: false, getVersion: () => '2.5.2', setPath() {}, setAppUserModelId() {}, requestSingleInstanceLock: () => true, whenReady: () => ({ then() {} }), quit() {}, exit() {} });
  const windows = [];
  class TestWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.gone = false;
      this.webContents = { getURL: () => this.url, on() {}, setWindowOpenHandler() {}, setAudioMuted() {}, setFrameRate() {}, executeJavaScript: async () => null };
      windows.push(this);
    }
    async loadURL(url) { this.url = url; }
    isDestroyed() { return this.gone; } isVisible() { return true; } isMinimized() { return false; }
    show() {} focus() {} maximize() {}
  }
  const context = vm.createContext({
    module: { exports: {} }, __dirname: path.resolve(__dirname, '../electron'), console, Buffer, URL,
    process: { env: { LOCALAPPDATA: root }, resourcesPath: root, argv: [] },
    setTimeout: () => ({ unref() {} }), clearTimeout() {}, setInterval: () => ({ unref() {} }), setImmediate,
    require: (name) => (name === 'electron' ? { app, BrowserWindow: TestWindow, shell: { openExternal() {} }, nativeImage: { createEmpty() {}, createFromPath() {} }, ipcMain: { handle() {} }, Notification: { isSupported: () => false } }
      : name === './migrate' ? { findOldInstall: () => null }
        : name.endsWith('src' + path.sep + 'settings.js') ? { read: () => ({ closeToTray: true }) }
          : name.startsWith('./') ? require(path.resolve(__dirname, '../electron', name)) : require(name)),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../electron/main.js'), 'utf8') + `
    startEngine = () => {};
    module.exports = { engineListening, permissionAllowed };
  `, context);
  return { ...context.module.exports, windows };
}

test('the desktop window may use the microphone for its own page, and nothing more', (t) => {
  const h = shell(t);
  const stranger = { id: 'another window' };
  // Before the dashboard is open nothing may record.
  assert.equal(h.permissionAllowed(stranger, 'media', { mediaTypes: ['audio'], securityOrigin: 'http://127.0.0.1:8799/' }), false);
  h.engineListening(8799);
  const page = h.windows[0].webContents;
  const own = 'http://127.0.0.1:8799/';
  assert.equal(h.permissionAllowed(page, 'media', { mediaTypes: ['audio'], securityOrigin: own }), true);
  assert.equal(h.permissionAllowed(page, 'media', { mediaTypes: ['audio'], requestingUrl: own + 'index.html', isMainFrame: true }), true);
  // Never the camera, with or without sound, and never an unnamed device.
  assert.equal(h.permissionAllowed(page, 'media', { mediaTypes: ['video'], securityOrigin: own }), false);
  assert.equal(h.permissionAllowed(page, 'media', { mediaTypes: ['audio', 'video'], securityOrigin: own }), false);
  assert.equal(h.permissionAllowed(page, 'media', { mediaTypes: [], securityOrigin: own }), false);
  assert.equal(h.permissionAllowed(page, 'media', { securityOrigin: own }), false);
  assert.equal(h.permissionAllowed(page, 'media', undefined), false);
  // Only the dashboard's own page, in its own window, in its main frame.
  assert.equal(h.permissionAllowed(page, 'media', { mediaTypes: ['audio'], securityOrigin: 'https://example.com/' }), false);
  assert.equal(h.permissionAllowed(page, 'media', { mediaTypes: ['audio'], securityOrigin: 'http://127.0.0.1:9999/' }), false);
  assert.equal(h.permissionAllowed(page, 'media', { mediaTypes: ['audio'], securityOrigin: 'not an address' }), false);
  assert.equal(h.permissionAllowed(stranger, 'media', { mediaTypes: ['audio'], securityOrigin: own }), false);
  assert.equal(h.permissionAllowed(page, 'media', { mediaTypes: ['audio'], securityOrigin: own, isMainFrame: false }), false);
  // What the dashboard always had, and what it never gets.
  assert.equal(h.permissionAllowed(page, 'clipboard-sanitized-write', {}), true);
  assert.equal(h.permissionAllowed(page, 'fullscreen', {}), true);
  for (const other of ['geolocation', 'notifications', 'mediaKeySystem', 'display-capture', 'midi', 'openExternal', 'clipboard-read', 'unknown']) {
    assert.equal(h.permissionAllowed(page, other, { mediaTypes: ['audio'], securityOrigin: own }), false, other);
  }
  // A window that has been closed may not record.
  h.windows[0].gone = true;
  assert.equal(h.permissionAllowed(page, 'media', { mediaTypes: ['audio'], securityOrigin: own }), false);
});

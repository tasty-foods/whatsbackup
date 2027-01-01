'use strict';
// Dashboard behaviour that broke quietly once: what the owner typed, ticked or
// scrolled to must survive a background refresh, and a failure must say so.
// The real scripts run against a stand-in page: no browser, engine or archive.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '../public', file), 'utf8').replace(/\r\n/g, '\n');
function part(file, from, to) {
  const source = read(file), start = source.indexOf(from), end = source.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, file + ': ' + from);
  return source.slice(start, end);
}
const settle = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)));

// Just enough of a page: elements remember what is written to them and pass on
// events. A part asked for by selector is made on first use and then kept.
function makePage() {
  const page = { byId: new Map(), body: null, activeElement: null, hidden: false, listeners: {} };
  class Element {
    constructor(tag = 'div') {
      Object.assign(this, { tagName: tag.toUpperCase(), dataset: {}, style: {}, attributes: {}, listeners: {}, children: [], parts: {}, options: [], elements: [], selectedOptions: [],
        value: '', checked: false, disabled: false, hidden: false, open: false, textContent: '', isConnected: true, scrollTop: 0, className: '', markup: '' });
    }
    get classList() {
      const names = () => this.className.split(/\s+/).filter(Boolean), set = list => { this.className = [...new Set(list)].join(' '); };
      return {
        contains: name => names().includes(name),
        add: (...add) => set([...names(), ...add]),
        remove: (...drop) => set(names().filter(name => !drop.includes(name))),
        toggle: (name, on = !names().includes(name)) => { set(on ? [...names(), name] : names().filter(x => x !== name)); return on; },
      };
    }
    get innerHTML() { return this.markup; }
    set innerHTML(html) { this.empty(); this.markup = String(html); }
    // What is taken off the page loses the focus, and an emptied list its place.
    empty() {
      if (this !== page.activeElement && this.contains(page.activeElement)) page.activeElement = page.body;
      for (const child of this.children) child.isConnected = false;
      Object.assign(this, { markup: '', children: [], parts: {}, scrollTop: 0 });
    }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    removeAttribute(name) { delete this.attributes[name]; }
    hasAttribute(name) { return name in this.attributes; }
    get firstChild() { return this.children[0] || null; }
    append(...nodes) { this.children.push(...nodes); }
    appendChild(node) { this.children.push(...(node.fragment ? node.children : [node])); return node; }
    prepend(...nodes) { this.children.unshift(...nodes); }
    replaceChildren(...nodes) { this.empty(); this.children = nodes; }
    insertBefore(node) { this.children.unshift(node); }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    load() {}
    before() {} after() {} remove() { this.isConnected = false; } scrollIntoView() {}
    insertAdjacentHTML(_where, html) { this.markup += html; }
    querySelector(selector) { return this.parts[selector] ||= new Element(); }
    querySelectorAll(selector) { return this.lists?.[selector] || []; }
    closest(selector) { return this.near?.[selector] || null; }
    contains(node) { return node === this || this.children.some(child => child.contains?.(node)); }
    getBoundingClientRect() { return { top: 0, left: 0, width: 10, height: 10 }; }
    addEventListener(type, run) { (this.listeners[type] ||= []).push(run); }
    removeEventListener() {}
    focus() { page.activeElement = this; }
    async fire(type, more = {}) {
      const event = { type, target: this, preventDefault() { event.defaultPrevented = true; }, stopPropagation() {}, ...more };
      await Promise.all([this['on' + type]?.(event), ...(this.listeners[type] || []).map(run => run(event))]);
      return event;
    }
    click() { return this.disabled ? undefined : this.fire('click'); }
  }
  page.Element = Element;
  page.body = page.activeElement = new Element('body');
  page.get = id => { if (!page.byId.has(id)) page.byId.set(id, Object.assign(new Element(), { id })); return page.byId.get(id); };
  page.document = {
    body: page.body, documentElement: new Element('html'),
    get hidden() { return page.hidden; },
    get activeElement() { return page.activeElement; },
    getElementById: page.get,
    createElement: tag => new Element(tag),
    createDocumentFragment: () => Object.assign(new Element(), { fragment: true }),
    querySelector: selector => page.body.querySelector(selector),
    querySelectorAll: () => [],
    addEventListener: (type, run) => { (page.listeners[type] ||= []).push(run); },
  };
  page.show = visible => { page.hidden = !visible; for (const run of page.listeners.visibilitychange || []) run(); };
  return page;
}
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

/* ---------------- Ask anything: the microphone ---------------- */
function microphone() {
  const page = makePage(), streams = [], timers = new Map();
  let grant, timer = 0;
  const context = {
    streams, timers, view: page.get('view-search'), mic: page.get('find-mic'), levelEl: page.get('level'), listenEl: page.get('listen'), listenText: page.get('text'),
    info: { voice: true }, aiReady: () => true, setStatus: text => { context.status = text; }, seq: 0, live: null, busy: on => { context.isBusy = on; }, box: {}, recorders: [], boxChanged() {}, order: '', search() {},
    fetch: async () => json({ text: '' }), Blob, AbortSignal, AbortController, Uint8Array, window: {}, Date,
    setInterval: run => { timers.set(++timer, run); return timer; }, clearInterval: id => timers.delete(id),
    navigator: { mediaDevices: { getUserMedia: () => new Promise(resolve => { grant = () => {
      const track = { stopped: false, stop() { this.stopped = true; } }, stream = { track, getTracks: () => [track] };
      streams.push(stream); resolve(stream);
    }; }) } },
  };
  context.window.MediaRecorder = context.MediaRecorder = class {
    constructor() { this.state = 'inactive'; context.recorders.push(this); }
    static isTypeSupported() { return true; }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.onstop(); }
  };
  vm.runInNewContext(part('find.js', 'const canRecord =', '/* ---------- the controls ---------- */') + '\nthis.hear = hear; this.stopHearing = stopHearing; this.leave = typeof leave === "function" ? leave : null;', context);
  context.allow = async () => { grant(); await settle(); };
  return context;
}

test('a double click on the microphone starts one recording, and stopping it frees the microphone', async () => {
  const m = microphone();
  const asked = [];
  const ask = m.navigator.mediaDevices.getUserMedia;
  m.navigator.mediaDevices.getUserMedia = () => { asked.push(1); return ask(); };
  m.hear(); m.hear();
  assert.equal(asked.length, 1);
  await m.allow();
  assert.equal(m.timers.size, 1);
  assert.equal(m.mic.getAttribute('aria-pressed'), 'true');
  m.stopHearing(false);
  assert.ok(m.streams.every(s => s.track.stopped));
  assert.equal(m.timers.size, 0);
  // The button works again afterwards, also when the microphone was refused.
  m.hear();
  await m.allow();
  assert.equal(m.streams.length, 2);
  m.stopHearing(false);
  m.navigator.mediaDevices.getUserMedia = async () => { throw Object.assign(new Error(), { name: 'NotAllowedError' }); };
  await m.hear();
  assert.match(m.status, /blocked/);
  m.status = '';
  await m.hear();
  assert.match(m.status, /blocked/);
});

test('leaving Ask anything stops the microphone, also while it is still starting', async () => {
  const m = microphone();
  m.hear();
  await m.allow();
  m.view.classList.add('hidden');
  m.leave();
  assert.ok(m.streams[0].track.stopped);
  assert.equal(m.mic.getAttribute('aria-pressed'), 'false');
  m.view.classList.remove('hidden');
  m.hear();
  m.view.classList.add('hidden');
  m.leave();
  await m.allow();
  assert.ok(m.streams[1].track.stopped);
  assert.equal(m.timers.size, 0);
  assert.match(part('app.js', 'function setView(', '/* ---------- Conversations'), /from === 'search' && v !== 'search'\) window\.Find\?\.leave\(\)/);
});

test('speech still being written out when the owner leaves changes nothing afterwards', async () => {
  const speak = async (m, late) => {
    m.box.value = 'typed'; m.searched = []; m.asked = 0; m.search = text => m.searched.push(text);
    m.fetch = (_url, { signal }) => { m.asked++; return new Promise((resolve, reject) => { m.answer = () => resolve(json({ text: 'spoken' })); if (!late) signal.addEventListener('abort', () => reject(signal.reason)); }); };
    m.hear(); await m.allow();
    m.recorders.at(-1).ondataavailable({ data: new Blob(['x'.repeat(900)]) });
  };
  for (const late of [false, true]) {
    const m = microphone();
    await speak(m, late);
    m.stopHearing(true); await settle();
    assert.equal(m.asked, 1);
    assert.match(m.status, /Writing out/);
    m.leave(); await settle();
    m.answer(); await settle();
    assert.deepEqual([m.searched, m.box.value, m.status, m.isBusy], [[], 'typed', '', false], late ? 'answered anyway' : 'request ended');
    // Staying still works, also after having left before.
    await speak(m, late);
    m.stopHearing(true); await settle();
    m.answer(); await settle();
    assert.deepEqual([m.searched, m.box.value], [['spoken'], 'spoken']);
  }
  // Leaving in the moment between Done and the recorder handing over the sound.
  const m = microphone();
  await speak(m);
  let handOver;
  const recorder = m.recorders.at(-1);
  recorder.stop = () => { recorder.state = 'inactive'; handOver = () => recorder.onstop(); };
  m.stopHearing(true);
  m.leave();
  handOver(); await settle();
  assert.deepEqual([m.asked, m.searched], [0, []]);
});

/* ---------------- Settings: unsaved AI choices ---------------- */
const { createValidationState } = require('../public/ai-models.js');
function aiSettings(saved, bridge = null) {
  const page = makePage(), $ = page.get, models = createValidationState();
  const context = {
    $, $$: $, document: page.document, console, setTimeout() {}, clearTimeout() {}, requestAnimationFrame() {}, bridge, posts: [], cloudLayoutLabel: String, noteSettingsRestored() {},
    window: { addEventListener() {}, AiModels: { setSaved: models.setSaved, saved: models.saved, providerChanged() {} } },
    S: { modal: $('settings'), save: $('settings-save'), saveStatus: $('save-status'), tabs: $('settabs'), open: $('open-settings'), close: $('settings-close'), limit: $('backfill-limit'), pathStatus: $('path-status'), paths: $('paths'), version: $('version-line') },
    state: {}, escapeHtml: String, preset: () => context.state.presets.find(p => p.id === $('set-aiProvider').value) || {}, keyProviders: null, aiTabLoaded: false,
    fetch: async url => json(url === '/api/settings' ? { settings: saved } : url === '/api/ai/presets' ? { presets: [
      { id: 'openai', label: 'OpenAI', baseUrl: 'https://one.test', defaultModel: 'gpt-default' }, { id: 'groq', label: 'Groq', baseUrl: 'https://two.test', defaultModel: 'llama' }] } : null),
    requestJson: async (_url, options) => {
      if (options?.method === 'POST') context.posts.push(JSON.parse(options.body)); else if (context.held) await context.held;
      return { settings: saved, paths: {} };
    },
  };
  for (const name of ['refreshYiddishKey', 'showSpend', 'showCapabilities', 'refreshEstimate', 'showRunState', 'refreshKeys', 'showKeyHint', 'watch', 'openSettings']) context[name] = () => {};
  $('settings-save').parentNode = { insertBefore() {} };
  vm.runInNewContext([
    part('app.js', 'const FIELDS = {', 'const S = {'), part('app.js', 'const FIELD_IDS =', 'let settingsOpener'),
    'let settingsOpener = null, appInfo = null; function restartCapture() {}',
    part('app.js', 'const settingsDirty = new Set();', "S.modal.addEventListener('click', (e) => { if (e.target === S.modal)"),
    part('app.js', '  async function loadSettingsTab() {', '  // The settings on screen are only safe'),
    part('app.js', '  function onProviderChange(event) {', '  async function refreshEstimate()'),
    part('app.js', 'let settingsLoaded = false;', 'async function loadStorage()'),
    'this.api = { loadSettings, loadSettingsTab, closeSettings, clearDirty, dirty: () => settingsDirty };',
  ].join('\n'), context);
  const type = async (id, value) => { const target = Object.assign($(id), { id, value }); await $('settings').fire('input', { target }); };
  const choose = async (id, value) => {
    const target = Object.assign($(id), { id, value, tagName: 'SELECT', options: [{}] });
    await target.fire('change'); await $('settings').fire('change', { target });
  };
  const flip = (id, checked) => $('settings').fire('change', { target: Object.assign($(id), { id, checked }) });
  return { ...context.api, dirty: () => [...context.api.dirty()], context, $, type, choose, flip };
}
const savedAi = { aiProvider: 'openai', aiModel: 'gpt-saved', aiBaseUrl: 'https://one.test', aiMonthlyBudget: 5, aiOpenaiModelMode: 'manual', aiOpenaiApiMode: 'auto' };

test('AI settings that were typed stay on screen when the tab is opened again', async () => {
  const s = aiSettings(savedAi);
  await s.loadSettingsTab();
  assert.equal(s.$('set-aiModel').value, 'gpt-saved');
  await s.type('set-aiModel', 'my-model');
  await s.type('set-aiMonthlyBudget', '25');
  await s.loadSettingsTab();
  assert.equal(s.$('set-aiModel').value, 'my-model');
  assert.equal(s.$('set-aiMonthlyBudget').value, '25');
  s.clearDirty();
  await s.loadSettingsTab();
  assert.equal(s.$('set-aiModel').value, 'gpt-saved');
  assert.equal(s.$('set-aiMonthlyBudget').value, 5);
});

test('another AI provider or model choice counts as unsaved until it is saved', async () => {
  const s = aiSettings(savedAi);
  await s.loadSettingsTab();
  await s.choose('set-aiProvider', 'groq');
  assert.deepEqual(s.dirty().sort(), ['aiBaseUrl', 'aiModel', 'aiProvider']);
  assert.equal(s.$('set-aiModel').value, 'llama');
  assert.equal(s.closeSettings(), false);
  assert.match(s.$('save-status').innerHTML, /unsaved changes/);
  await s.loadSettingsTab();
  assert.equal(s.$('set-aiProvider').value, 'groq');
  assert.equal(s.$('set-aiModel').value, 'llama');
  s.clearDirty();
  await s.choose('set-aiOpenaiModelMode', 'auto');
  assert.deepEqual(s.dirty(), ['aiOpenaiModelMode']);
  s.clearDirty();
  await s.choose('set-aiOpenaiStrength', 'light');   // this one saves itself
  assert.deepEqual(s.dirty(), []);
  assert.equal(s.closeSettings(), true);
});

test('going back to the saved provider or menu choice leaves nothing unsaved', async () => {
  const s = aiSettings(savedAi);
  await s.loadSettingsTab();
  await s.choose('set-aiProvider', 'groq');
  await s.choose('set-aiProvider', 'openai');
  assert.deepEqual(s.dirty(), []);
  assert.equal(s.$('set-aiModel').value, 'gpt-saved', 'with the saved model, not the usual one');
  assert.equal(s.$('set-aiBaseUrl').value, 'https://one.test');
  for (const id of ['set-aiOpenaiModelMode', 'set-aiOpenaiApiMode', 'set-aiOpenaiReasoningEffort']) {
    const before = s.$(id).value;
    await s.choose(id, before === 'auto' ? 'other' : 'auto');
    assert.equal(s.dirty().length, 1);
    await s.choose(id, before);
    assert.deepEqual(s.dirty(), []);
  }
  // Something else that is unsaved stays unsaved.
  await s.type('set-aiMonthlyBudget', '25');
  await s.choose('set-aiProvider', 'groq');
  await s.choose('set-aiProvider', 'openai');
  assert.deepEqual(s.dirty(), ['aiMonthlyBudget']);
});

test('a setting changed while Settings is still loading is kept, and stays unsaved', async () => {
  let give, startup;
  const s = aiSettings({ ...savedAi, mediaRoot: 'D:/Media', cloudRoot: 'P:/Old', notifyTasks: true, startWithWindows: true }, { getStartup: () => new Promise(resolve => { startup = () => resolve({ enabled: true }); }), setStartup: async on => on, info: async () => ({ version: '1' }) });
  s.context.held = new Promise(resolve => { give = resolve; });
  const loading = s.loadSettings();
  await s.type('set-cloudRoot', 'P:/New');
  await s.flip('set-notifyTasks', false);
  give(); await settle();
  await s.type('set-mediaRoot', 'E:/Media');       // the form is filled, Windows has not answered yet
  await s.flip('set-startWithWindows', false);
  startup(); await loading;
  assert.deepEqual([s.$('set-cloudRoot').value, s.$('set-mediaRoot').value], ['P:/New', 'E:/Media']);
  assert.deepEqual([s.$('set-notifyTasks').checked, s.$('set-startWithWindows').checked], [false, false]);
  assert.deepEqual(s.dirty().sort(), ['cloudRoot', 'mediaRoot']);
  assert.equal(s.closeSettings(), false, 'closing asks');
  // Discarded: the next time the saved values are shown again.
  s.closeSettings(true);
  const again = s.loadSettings(); await settle(); startup(); await again;
  assert.equal(s.$('set-cloudRoot').value, 'P:/Old');
  assert.deepEqual(s.dirty(), []);
});

/* ---------------- Settings: ChatGPT access ---------------- */
async function access(state) {
  const page = makePage(), calls = [];
  let observe;
  const context = {
    document: page.document, calls, asked: [], answer: true,
    confirm: text => { context.asked.push(text); return context.answer; },
    setTimeout: () => 1, clearTimeout() {},
    MutationObserver: class { constructor(run) { observe = run; } observe() {} },
    window: { addEventListener() {}, desktop: { mcp: async (action, input) => { calls.push([action, input]); return typeof state === 'function' ? state(action) : state; } } },
  };
  page.get('settings').classList.add('hidden');
  page.get('setpane-mcp').parentElement = page.get('body');
  vm.runInNewContext(read('mcp.js'), context);
  const open = async on => { page.get('settings').classList.toggle('hidden', !on); observe(); await settle(); };
  return { page, context, calls, open, field: name => page.get('mcp-' + name) };
}

test('ChatGPT access keeps what was typed when the window is minimised, but not the key', async () => {
  const { page, open, field } = await access({ state: 'off', saved: false, tunnelId: '', write: false, phone: false });
  await open(true);
  field('id').value = 'tunnel_abc';
  field('key').value = 'secret';
  field('write').checked = true;
  page.show(false);
  assert.equal(field('key').value, '');
  page.show(true);
  await settle();
  assert.equal(field('id').value, 'tunnel_abc');
  assert.equal(field('write').checked, true);
  // Closing Settings and opening it again starts from what is saved.
  await open(false);
  await open(true);
  assert.equal(field('id').value, '');
  assert.equal(field('write').checked, false);
});

test('a reconnect that finished while the window was hidden closes the form on return', async () => {
  let done;
  const state = { state: 'ready', saved: true, tunnelId: 'one', write: false, phone: false };
  const { page, open, field } = await access(action => action === 'connect' ? new Promise(resolve => { done = () => resolve({ ...state, tunnelId: 'two' }); }) : state);
  await open(true);
  field('edit').onclick();
  assert.equal(field('fields').hidden, false);
  field('form').onsubmit({ preventDefault() {} });
  page.show(false);
  state.tunnelId = 'two';
  done();
  await settle();
  page.show(true);
  await settle();
  assert.equal(field('fields').hidden, true);
  assert.equal(field('tunnel').textContent, 'two');
});

test('ChatGPT access asks before it disconnects', async () => {
  const { context, calls, open, field } = await access({ state: 'ready', saved: true, tunnelId: 'one', write: false, phone: false });
  await open(true);
  context.answer = false;
  await field('disconnect').click();
  assert.equal(context.asked.length, 1);
  assert.ok(!calls.some(([action]) => action === 'disconnect'));
  context.answer = true;
  await field('disconnect').click();
  await settle();
  assert.equal(calls.filter(([action]) => action === 'disconnect').length, 1);
});

/* ---------------- Library: search and favourites keep their place ---------------- */
function librarySearch() {
  const page = makePage(), asked = [], drawn = [], answers = [];
  const context = {
    document: page.document, console, performance, window: {}, F: {}, allItems: [], filteredCache: [], listLoaded: true, lbId: null, lbRecord: null, currentView: 'media',
    els: { empty: page.get('empty'), lbMeta: page.get('lb-meta'), lbStage: page.get('lb-stage') }, FilePreviews: { isRecording: () => false },
    openSettingsTab() {}, setView() {}, pollWhenVisible() {}, escapeHtml: String, clearTimeout() {}, searchT: 0, setTimeout, AI: {}, Workspace: {},
    render: () => drawn.push('top'), renderKeepingPlace: () => drawn.push('place'),
    requestJson: (_url, options) => { asked.push(JSON.parse(options.body)); return new Promise((resolve, reject) => answers.push({ resolve, reject })); },
  };
  page.get('content-scope').value = 'all';
  vm.runInNewContext(read('content-search.js'), context);
  const reply = async (ids, more) => { answers.shift().resolve({ matches: ids.map(id => ({ id, score: 1 })), concepts: ['paper'], ...more }); await settle(); };
  const fail = async () => { answers.shift().reject(new Error('busy')); await settle(); };
  return { search: context.window.ContentSearch, context, asked, drawn, answers, reply, fail };
}

test('new AI labels look a Library search up again without emptying it or moving the page', async () => {
  const s = librarySearch();
  s.search.query('Invoice');
  await s.reply(['a']);
  assert.deepEqual(s.drawn, ['top']);
  s.search.labelsChanged();
  assert.equal(s.search.state('invoice'), 'ready');
  assert.ok(s.search.matches('a'), 'what was found stays until the answer is here');
  await s.reply(['a', 'b']);
  assert.ok(s.search.matches('b'));
  assert.deepEqual(s.drawn, ['top', 'place']);
  // A look that fails leaves the results alone, and a newer search wins.
  s.search.labelsChanged();
  await s.fail();
  assert.equal(s.search.state('invoice'), 'ready');
  assert.ok(s.search.matches('b'));
  s.search.labelsChanged();
  s.search.query('letter');
  await s.reply(['old']);
  assert.equal(s.search.matches('old'), false);
  s.search.labelsChanged();
  assert.equal(s.answers.length, 1, 'a search under way already sees the new labels');
  await s.reply(['c']);
  assert.ok(s.search.matches('c'));
});

test('new AI labels leave a search that the AI interpreted as it is', async () => {
  const s = librarySearch();
  s.search.query('something to pay', true);
  await s.reply(['a'], { understood: true });
  s.search.labelsChanged();
  assert.equal(s.asked.length, 1);
  assert.ok(s.search.matches('a'));
  s.search.query('something to pay');
  await s.reply(['b']);
  s.search.labelsChanged();
  assert.equal(s.asked.length, 3);
  assert.equal(s.asked[2].understand, false);
});

test('a failed Library search recovers when new labels arrive', async () => {
  const s = librarySearch();
  s.search.query('invoice');
  await s.fail();
  assert.equal(s.search.state('invoice'), 'failed');
  s.search.labelsChanged();
  await s.reply(['a']);
  assert.equal(s.search.state('invoice'), 'ready');
  assert.ok(s.search.matches('a'));
});

test('removing a favourite keeps the place in Favourites', () => {
  const drawn = [], context = { F: { favorite: true }, allItems: [], library: {}, favoriteIds: new Set(), renderSavedViews() {}, onRender: () => drawn.push('counts'), render: () => drawn.push('top'), renderKeepingPlace: () => drawn.push('place') };
  const setLibrary = vm.runInNewContext(part('workspace.js', '  function setLibrary(data) {', '  function renderSavedViews()') + '\nsetLibrary', context);
  setLibrary({ favorites: ['a'] });
  assert.deepEqual(drawn, ['place']);
  context.F.favorite = false;
  setLibrary({ favorites: ['a'] });
  assert.deepEqual(drawn, ['place', 'counts']);
});

/* ---------------- Ask anything: a search that failed ---------------- */
test('a search that failed says so and offers to try again, instead of nothing found', () => {
  const context = { aiWanted: () => true, unreadText: () => ({ n: 0 }), esc: String };
  const empty = vm.runInNewContext(part('find.js', '  function emptyHtml(s) {', '  const everything =') + '\nemptyHtml', context);
  const failed = empty({ query: 'invoice', full: true, submitted: true, done: true, failed: true });
  assert.doesNotMatch(failed, /Nothing found|Nothing with/);
  assert.match(failed, /did not finish/);
  assert.match(failed, /data-search-again/);
  assert.match(empty({ query: 'invoice', full: false, done: true }), /Nothing found/);
  assert.match(empty({ query: 'invoice', full: true, done: false }), /reading your request/);
  assert.match(read('find.js'), /hasAttribute\('data-search-again'\)\) \{ search\(state\.query, \{ full: state\.submitted \}\); return; \}/);
});

test('a search that was not answered is not shown as the results of the one before', async () => {
  const page = makePage(), $ = page.get, started = [];
  const context = {
    console, AbortController, TextDecoder, performance, JSON, box: $('find-q'), form: $('form'), outEl: $('out'), groupsEl: $('groups'), bestEl: $('best'), document: page.document,
    typing: 0, live: null, seq: 0, state: null, tab: 'all', origin: '', order: '', loadOrigin() {}, clearTimeout() {}, money: String, num: String, unreadText: () => ({ n: 0 }), esc: String,
    TYPES: [{ type: 'image' }], TYPE: new Map(), groupHtml: s => 'RESULTS ' + s.query, bestHtml: () => '', shapeOf: s => JSON.stringify(s.groups), aiWanted: () => false, remember() {},
    desk: { reset() {} }, displayDesk() {}, busy() {}, setStatus: (text, bad) => { context.status = [text, !!bad]; }, boxChanged() {}, showStart: () => started.push(1),
    index() {}, renderUnderstood() {}, renderNotices() {}, renderAnswer() {}, renderTabs() {},
    fetch: (_url, { body }) => new Promise((resolve, reject) => { context.asked = { q: JSON.parse(body).q, resolve, reject }; }),
  };
  vm.runInNewContext(part('find.js', '  function emptyHtml(s) {', '  // Everything on screen that can be opened') + part('find.js', '  function foundText(s) {', '  // Everything of one kind') + '\nfunction render() { renderBest(); renderGroups(); } this.search = search;', context);
  const found = q => new Response(JSON.stringify({ type: 'results', groups: { image: [{ key: q }] }, counts: { image: 1 }, total: 1 }) + '\n' + JSON.stringify({ type: 'done' }) + '\n');
  const shown = () => $('groups').innerHTML;
  const ask = async (q, answer) => { const run = context.search(q); const held = context.asked; if (answer) { answer(held); await run; } return { run, held }; };
  const failures = [h => h.reject(new TypeError('Failed to fetch')), h => h.resolve(new Response('{"error":"The index is locked."}', { status: 500 })), h => h.resolve(new Response('gone', { status: 502 }))];
  for (const fail of failures) {
    await ask('boat', h => h.resolve(found('boat')));
    assert.equal(shown(), 'RESULTS boat');
    const { run, held } = await ask('train');
    assert.equal(shown(), 'RESULTS boat', 'the last results stay while the next search runs');
    fail(held); await run;
    assert.match(shown(), /did not finish[\s\S]*data-search-again/);
    assert.equal(context.status[1], true);
    assert.match(context.status[0], /did not answer|index is locked|could not be run/);
    await ask(context.state.query, h => h.resolve(found('train')));       // what Try again does
    assert.equal(shown(), 'RESULTS train');
    // Replaced by another search, or cleared: the late failure says nothing.
    const old = await ask('bus'), next = await ask('car');
    fail(old.held); await old.run;
    assert.equal(shown(), 'RESULTS train');
    next.held.resolve(found('car')); await next.run;
    assert.equal(shown(), 'RESULTS car');
    const cancelled = await ask('van');
    await context.search('');
    fail(cancelled.held); await cancelled.run;
    assert.equal(context.state, null);
    assert.equal(context.status[0], '');
  }
  assert.equal(started.length, 3);
  // Cut off after the first results: those are answers to these words, so they stay.
  const { run, held } = await ask('ship');
  held.resolve(new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify({ type: 'results', groups: { image: [{ key: 's' }] }, counts: { image: 1 }, total: 1 }) + '\n')); setTimeout(() => c.error(new TypeError('terminated')), 5); } })));
  await run;
  assert.equal(shown(), 'RESULTS ship');
  assert.equal(context.status[1], true);
});

/* ---------------- Status Studio ---------------- */
async function studio(replies) {
  const page = makePage(), $ = page.get, sent = [], polls = [];
  const summary = { consent: true, dryRun: true, paused: false, postsToday: 1, folder: 'C:/statuses', slots: [] };
  const context = {
    document: page.document, console, asked: [], answer: true, currentView: 'status', AbortSignal, setTimeout: () => 1, clearTimeout() {},
    confirm: text => { context.asked.push(text); return context.answer; },
    pollWhenVisible: run => polls.push(run),
    // null: the app does not answer. A list or an object: what it answers.
    replies: { '/api/status/summary': summary, '/api/status/queue': [], '/api/status/history': [], '/api/settings': { ok: true, settings: { statusAiPrompt: 'greet' } }, ...replies },
    fetch: async (url, options) => {
      if (options?.method === 'POST') { sent.push({ url, body: JSON.parse(options.body) }); if (context.held) await context.held; }
      let reply = context.replies[(options?.method === 'POST' ? 'POST ' : '') + url] ?? (options?.method === 'POST' ? { ok: true } : context.replies[url]);
      if (reply === 'down') throw new TypeError('Failed to fetch');
      if (reply.status) return json(reply.body, reply.status);
      return json(reply);
    },
  };
  $('ns-kind').value = 'daily'; $('ns-source').value = 'queue'; $('ns-at').value = '09:00';
  for (const id of ['st-note', 'ns-note', 'st-consent-note']) $(id).classList.add('hidden');
  const view = vm.runInNewContext([
    part('app.js', 'function escapeHtml(', '// Stickers sit with images'),
    part('app.js', 'async function requestJson(', '// The overview exposes'),
    part('app.js', 'const StatusView = (function () {', '/* ---------- The provider chain'),
    'StatusView',
  ].join('\n'), context);
  await view.enter();
  await settle();
  return { $, view, sent, context, summary, posts: url => sent.filter(s => s.url === url) };
}
const down = { status: 500, body: { error: 'database is locked' } };

test('a refresh that failed leaves Status Studio as it was and says so', async () => {
  const s = await studio();
  s.summary.slots = [{ id: 1, kind: 'daily', at: '09:00', source: 'queue', enabled: 1 }];
  s.context.replies['/api/status/queue'] = [{ id: 1, type: 'text', body: 'hello' }];
  await s.view.refresh();
  const before = () => [s.$('st-pill-mode').textContent, s.$('st-pill-today').textContent, s.$('st-dryrun').checked, s.$('st-folder-line').textContent, s.$('st-slots').children.length, s.$('st-queue').children.length];
  const good = before();
  assert.equal(good[0], 'dry run — nothing sends');
  assert.deepEqual(good.slice(4), [1, 1]);
  for (const reply of [down, 'down']) {
    Object.assign(s.context.replies, { '/api/status/summary': reply, '/api/status/queue': reply, '/api/status/history': reply });
    await s.view.refresh();
    assert.deepEqual(before(), good);
    assert.equal(s.$('st-note').classList.contains('hidden'), false);
    assert.match(s.$('st-note').children[0].textContent, /out of date/);
  }
  Object.assign(s.context.replies, { '/api/status/summary': s.summary, '/api/status/queue': [], '/api/status/history': [] });
  await s.$('st-note').children[1].click();
  await settle();
  assert.equal(s.$('st-note').classList.contains('hidden'), true);
  assert.equal(s.$('st-queue').children.length, 0);
});

test('a queue or history that never loaded is not shown as empty', async () => {
  const s = await studio({ '/api/status/queue': down, '/api/status/history': 'down' });
  assert.match(s.$('st-queue').innerHTML, /Could not load the queue/);
  assert.match(s.$('st-history').innerHTML, /Could not load the history/);
  assert.equal(s.$('st-note').classList.contains('hidden'), false);
  Object.assign(s.context.replies, { '/api/status/queue': [], '/api/status/history': [] });
  await s.view.refresh();
  assert.match(s.$('st-queue').innerHTML, /Empty/);
  assert.match(s.$('st-history').innerHTML, /Nothing yet/);
  assert.equal(s.$('st-note').classList.contains('hidden'), true);
});

test('a second click on Add makes one schedule, and a refused one says why', async () => {
  const s = await studio();
  await Promise.all([s.$('ns-add').fire('click'), s.$('ns-add').fire('click')]);
  assert.equal(s.posts('/api/status/slots').length, 1);
  assert.equal(s.$('ns-add').disabled, false);
  s.context.replies['POST /api/status/slots'] = { status: 400, body: { ok: false, error: 'That schedule entry is not valid.' } };
  await s.$('ns-add').click();
  assert.match(s.$('ns-note').textContent, /not valid/);
  assert.equal(s.$('ns-note').classList.contains('hidden'), false);
  s.context.replies['POST /api/status/slots'] = 'down';
  await s.$('ns-add').click();
  assert.match(s.$('ns-note').textContent, /did not answer/);
  delete s.context.replies['POST /api/status/slots'];
  await s.$('ns-add').click();
  assert.equal(s.$('ns-note').classList.contains('hidden'), true);
});

test('Paused, Dry run and schedule switches go back when they could not be saved', async () => {
  const s = await studio();
  s.summary.slots = [{ id: 1, kind: 'daily', at: '09:00', source: 'queue', enabled: 1 }];
  await s.view.refresh();
  for (const reply of [down, 'down']) {
    s.context.replies['POST /api/settings'] = reply;
    s.$('st-paused').checked = true;
    await s.$('st-paused').fire('change');
    await settle();
    assert.equal(s.$('st-paused').checked, false);
    assert.match(s.$('st-note').children[0].textContent, /not saved/);
    s.$('st-dryrun').checked = false;
    await s.$('st-dryrun').fire('change');
    await settle();
    assert.equal(s.$('st-dryrun').checked, true);
  }
  s.context.replies['POST /api/status/slots'] = s.context.replies['/api/status/summary'] = 'down';
  const box = s.$('st-slots').children[0].querySelector('input');
  box.checked = false;
  await box.fire('change');
  await settle();
  assert.equal(box.checked, true);
  assert.match(s.$('ns-note').textContent, /did not answer/);
  delete s.context.replies['POST /api/settings'];
  s.context.replies['/api/status/summary'] = { ...s.summary, paused: true };
  s.$('st-paused').checked = true;
  await s.$('st-paused').fire('change');
  await settle();
  assert.equal(s.$('st-paused').checked, true);
  assert.equal(s.$('st-note').classList.contains('hidden'), true);
});

test('accepting the status notice reports a failure and can be tried again', async () => {
  const s = await studio();
  s.context.replies['POST /api/settings'] = down;
  await s.$('st-consent-go').click();
  assert.match(s.$('st-consent-note').textContent, /not saved/i);
  assert.equal(s.$('st-consent-go').disabled, false);
});

test('Write one asks before it replaces text, writes once and reports a failure', async () => {
  const s = await studio();
  const write = s.$('st-ai-write'), text = s.$('st-text');
  s.context.replies['POST /api/status/preview'] = { text: 'A draft' };
  s.$('st-ai-prompt').value = 'greet';
  let go;
  s.context.held = new Promise(resolve => { go = resolve; });
  const both = [write.fire('click'), write.fire('click')];
  await settle();
  assert.equal(text.readOnly, true, 'nothing typed now can be lost when the draft arrives');
  go();
  await Promise.all(both);
  assert.equal(s.posts('/api/status/preview').length, 1);
  assert.equal(s.context.asked.length, 0);
  assert.equal(text.value, 'A draft');
  assert.equal(text.readOnly, false);
  text.value = 'My own words';
  s.context.answer = false;
  await write.click();
  assert.equal(s.context.asked.length, 1);
  assert.equal(s.posts('/api/status/preview').length, 1);
  assert.equal(text.value, 'My own words');
  s.context.answer = true;
  for (const [reply, says] of [['down', /did not answer/], [{ status: 400, body: { error: 'Monthly limit reached.' } }, /Monthly limit reached/]]) {
    s.context.replies['POST /api/status/preview'] = reply;
    await write.click();
    assert.match(s.$('st-ai-note').textContent, says);
    assert.equal(text.value, 'My own words');
    assert.equal(write.disabled || text.readOnly, false);
  }
});

/* ---------------- Viewer and media ---------------- */
test('a picture that fails late does not replace what the viewer shows now', () => {
  const page = makePage(), $ = page.get;
  const context = {
    document: page.document, KIND_ICON: {}, DashPure: { isKeyphonePreview: () => true }, FilePreviews: { layout() {}, isRecording: () => false }, libraryTitle: r => r.id,
    allItems: [], lbId: 'a', lbRecord: { id: 'a', kind: 'image', serve: '/a', filename: 'a', ts: 1 }, filteredCache: [], currentIndex: () => -1, lightboxOpener: null,
    els: { lightbox: $('lightbox'), lbStage: $('stage'), lbMeta: $('meta'), lbPrev: $('prev'), lbNext: $('next'), lbClose: $('close') },
  };
  vm.runInNewContext([
    part('app.js', 'function escapeHtml(', '// Stickers sit with images'),
    part('app.js', 'function showCurrent(', 'async function fillLightboxExtra('),
    part('app.js', 'function openSingleMedia(', '/* ---------- View switching'),
  ].join('\n'), context);
  for (const open of [() => context.showCurrent(), () => context.openSingleMedia('/x', 'image')]) {
    open();
    const picture = $('stage').children[0];
    $('stage').innerHTML = 'the next one';
    picture.onerror();
    assert.equal($('stage').innerHTML, 'the next one');
    open();
    $('stage').children[0].onerror();
    assert.match($('stage').innerHTML, /lb-unavailable/);
  }
});

test('saved media in a conversation opens from the keyboard, media that was not saved is only text', () => {
  const page = makePage(), opened = [];
  const context = {
    document: page.document, AI: { labelFor: () => null }, activeChat: null, dayLabel: () => 'Today', prettyType: type => type, fmtT: () => '', receipt: () => '', sourceMark: () => '', showTranscript() {},
    openSingleMedia: (...what) => opened.push(what),
  };
  vm.runInNewContext(part('app.js', 'function escapeHtml(', '// Stickers sit with images') + part('app.js', '  function buildBubbles(', '  // Appends rows newer'), context);
  const draw = m => context.buildBubbles([{ id: 'x', ts: 1, type: m.mediaKind, ...m }]).children.at(-1);
  for (const [mediaKind, name] of [['image', 'Open photo'], ['video', 'Open video'], ['document', 'Open document'], ['sticker', 'Open sticker']]) {
    const saved = draw({ mediaKind, mediaServe: '/f' });
    const buttonClass = mediaKind === 'video' ? 'b-media b-video' : mediaKind === 'image' ? 'b-media' : 'b-mediatag';
    assert.match(saved.innerHTML, new RegExp('<button type="button" class="b-open ' + buttonClass + '" aria-label="' + name + '">'), mediaKind);
    if (mediaKind === 'video') assert.match(saved.innerHTML, /<img loading="lazy" decoding="async" src="\/api\/thumbnail\/x"/);
    assert.equal(saved.querySelector('.b-media, .b-mediatag').dataset.previewId, 'x');
    saved.querySelector('.b-media, .b-mediatag').click();
    assert.deepEqual([...opened.pop()], ['/f', mediaKind]);
    assert.doesNotMatch(draw({ mediaKind }).innerHTML, /<button/, mediaKind + ' not saved');
  }
});

test('version thumbnails in Finals are buttons with a name', () => {
  const app = read('app.js');
  assert.doesNotMatch(app, /<(img|div)[^>]*data-open=/);
  const context = { KIND_ICON: {}, KIND_LABEL: { document: 'Document' }, PreviewFormat:require('../public/preview-format') };
  vm.runInNewContext(part('quick-preview.js', '  const visual =', '  let owner') + 'this.QuickPreview = { visual };', context);
  vm.runInNewContext(part('app.js', 'function escapeHtml(', '// Stickers sit with images') + part('app.js', '  const thumb = (m) =>', '  function setCard(').replace('const thumb', 'thumb'), context);
  assert.match(context.thumb({ id: '1', kind: 'image', ts: 1 }), /^<button type="button" class="th-open" data-open="1" aria-label="Open photo from [^"]+"><img class="th" [^>]*alt=""><\/button>$/);
  assert.match(context.thumb({ id: '2', kind: 'document', ts: 1, docName: 'a "b".pdf' }), /aria-label="Open a &quot;b&quot;\.pdf"><img class="th" loading="lazy" src="\/api\/thumbnail\/2"/);
  assert.match(context.thumb({ id: '3', kind: 'document', ts: 1, docName: 'archive.zip' }), /aria-label="Open archive\.zip"><span class="th file">/);
  assert.match(part('app.js', '  async function renderHistory()', '  /* ---- compose actions'), /<img loading="lazy" alt=""/);
});

/* ---------------- Conversations ---------------- */
async function conversations(state) {
  const page = makePage(), $ = page.get, timers = [];
  const chat = (chatId, more) => ({ chatId, chatName: 'Chat ' + chatId, lastTs: 1000 - chatId.charCodeAt(0), lastBody: 'hello', cnt: 1, ...more });
  const context = {
    document: page.document, console, crypto, AbortSignal, Date, currentView: 'convo', $, stateFails: false, lastStateSeen: { status: 'ready' },
    window: state ? { desktop: { keyphone: async action => action === 'state' ? state : [] } } : {},
    setTimeout: run => timers.push(run), clearTimeout: id => { timers[id - 1] = null; },
    AI: { chatLabelFor: () => null, chatGroups: () => [], ensureChatGroups: async () => {}, matchesChat: () => false, labelFor: () => null },
    chats: [chat('a'), chat('b'), chat('c')], hits: [], held: null,
    fetch: async url => {
      if (url.startsWith('/api/search') && context.held) await context.held;
      return json(url === '/api/chats' ? context.chats : url.startsWith('/api/search') ? context.hits : url.startsWith('/api/topics') ? { topics: [] } : []);
    },
  };
  vm.runInNewContext([
    read('phone-threads.js'), read('phone-view.js'),
    part('app.js', 'const Dash2Pure = (() => {', '\n})();\n') + '\n})();',
    part('app.js', 'function escapeHtml(', '// Stickers sit with images'),
    part('app.js', 'async function requestJson(', '// The overview exposes'),
    part('app.js', 'const Convo = (function () {', '/* ---------- AI sorting ---------- */').replace('const Convo', 'var Convo'),
  ].join('\n'), context);
  const list = $('chats');
  await context.Convo.enter();
  await settle();
  const type = async text => { $('convo-search').value = text; $('convo-search').fire('input'); await flush(); };
  const flush = async () => { for (const run of timers.splice(0)) run?.(); await settle(); await settle(); };
  return { page, $, context, chat, list, view: context.Convo, type, flush, rows: () => list.children.map(x => x.dataset.chat) };
}

test('refreshing the conversation list keeps the focused chat and the place in the list', async () => {
  const c = await conversations();
  assert.deepEqual(c.rows(), ['a', 'b', 'c']);
  const before = [...c.list.children];
  before[1].focus();
  c.list.scrollTop = 120;
  await c.view.enter();
  assert.ok(before.every((row, i) => row === c.list.children[i]), 'nothing changed, so nothing is drawn again');
  assert.equal(c.page.activeElement, before[1]);
  await c.view.openChat(c.context.chats[1]);
  c.context.chats = [c.chat('c', { lastTs: 5000, lastBody: 'new' }), c.chat('a'), c.chat('b')];
  await c.view.enter();
  assert.deepEqual(c.rows(), ['c', 'a', 'b']);
  assert.match(c.list.children[0].innerHTML, /new/);
  assert.equal(c.page.activeElement.dataset.chat, 'b');
  assert.equal(c.list.scrollTop, 120);
  assert.deepEqual(c.list.children.map(x => x.classList.contains('active')), [false, false, true]);
  c.context.chats = [];
  await c.view.enter();
  c.context.chats = [c.chat('c', { lastTs: 5000, lastBody: 'new' }), c.chat('a'), c.chat('b')];
  await c.view.enter();
  assert.deepEqual(c.rows(), ['c', 'a', 'b'], 'drawn again after the list was replaced by something else');
});

test('the project filter appears when projects are available and resets if removed', async () => {
  const c = await conversations();
  const select = c.$('convo-projects');
  assert.equal(select.hidden, true);
  c.context.AI.chatGroups = () => [{ id: 'work', name: 'Work' }];
  c.context.AI.chatLabelFor = id => id === 'b' ? { groupId: 'work', groupName: 'Work' } : null;
  await c.view.enter();
  assert.equal(select.hidden, false);
  select.value = 'work';
  select.fire('change');
  assert.deepEqual(c.rows(), ['b']);
  c.context.AI.chatGroups = () => [];
  await c.view.enter();
  assert.equal(select.hidden, true);
  assert.deepEqual(c.rows(), ['a', 'b', 'c']);
});

test('without a phone, leaving Conversations keeps the search and the list', async () => {
  for (const state of [null, { paired: false, messages: 0 }]) {
    const c = await conversations(state);
    c.context.hits = [{ id: 'm1', chatId: 'b', chatName: 'Chat b', ts: 1, body: 'invoice' }];
    await c.type('invoice');
    assert.match(c.list.children[1].innerHTML, /invoice/);
    const found = [...c.list.children];
    c.page.show(false); c.page.show(true);
    c.view.leave(); await c.view.enter(); await settle();
    assert.equal(c.$('convo-search').value, 'invoice');
    assert.ok(found.length === 2 && found.every((row, i) => row === c.list.children[i]));
    // Leaving while a search is under way does not lose its answer.
    let answer;
    c.context.held = new Promise(resolve => { answer = resolve; });
    c.context.hits = [{ id: 'm2', chatId: 'c', chatName: 'Chat c', ts: 1, body: 'receipt' }];
    await c.type('receipt');
    c.view.leave();
    answer(); await settle();
    await c.view.enter(); await settle();
    assert.match(c.list.children[1].innerHTML, /receipt/);
  }
});

test('with a phone, leaving Conversations still releases the list and the search', async () => {
  for (const state of [{ paired: true, messages: 0 }, { paired: false, messages: 3 }]) {
    const c = await conversations(state);
    await c.type('chat');
    assert.ok(c.list.children.length);
    c.page.show(false);
    assert.equal(c.$('convo-search').value, '');
    assert.equal(c.list.children.length, 0);
  }
});

/* ---------------- Quick play ---------------- */
test('Quick play takes the keyboard, leaves its buttons to work, and gives the focus back', async () => {
  const page = makePage(), $ = page.get, root = $('reels'), track = $('reels-track'), opener = $('tile');
  root.className = 'hidden';
  const buttons = ['reels-back', 'reels-mute', 'reels-close'].map($);
  root.children = [...buttons, track];
  for (const button of buttons) button.near = { button };
  const context = { document: page.document, setTimeout: () => 1, clearTimeout() {}, Dash2Pure: {}, requestAnimationFrame: run => run() };
  vm.runInNewContext(part('app.js', 'function escapeHtml(', '// Stickers sit with images') + part('app.js', 'const Reels = (() => {', '\n})();\n').replace('const Reels', 'var Reels') + '\n})();', context);
  const press = async (key, target, more) => {
    const event = { key, target, preventDefault() { event.defaultPrevented = true; }, ...more };
    for (const run of page.listeners.keydown) run(event);
    return !!event.defaultPrevented;
  };
  opener.focus();
  context.Reels.open([{ id: 'v', serve: '/v', ts: 1 }], 0);
  const video = track.children[0].querySelector('video');
  assert.equal(page.activeElement, root);
  assert.equal(await press(' ', root), true);
  assert.equal(video.paused, true, 'Space pauses');
  assert.equal(await press(' ', buttons[2]), false, 'Space on Close closes');
  assert.equal(video.paused, true);
  await buttons[1].fire('click', { detail: 1 });
  assert.equal(page.activeElement, root, 'after a mouse click Space pauses again');
  await press('Escape', root);
  assert.ok(root.classList.contains('hidden'));
  assert.equal(page.activeElement, opener);
});

/* ---------------- The provider chain ---------------- */
async function providerChain(setUp = () => {}) {
  const page = makePage(), $ = page.get, posts = [], keys = [];
  const context = {
    document: page.document, console, AbortSignal, Date, posts, keys, savedKey: { ok: true }, bridge: { setAiKey: async (...key) => { keys.push(key); if (context.savedKey === 'throws') throw new Error('gone'); return context.savedKey; } },
    status: { chainEnabled: false, chain: [{ provider: 'openai', model: 'a' }, { provider: 'groq', keyRequired: true, editableModel: true, model: 'llama' }, { provider: 'gemini', keyRequired: true }] },
    saved: { ok: true }, settings: { aiChain: ['groq', 'gemini'], aiChainModels: { groq: 'llama' } }, presets: [{ id: 'mistral', label: 'Mistral' }],
    fetch: async (url, options) => {
      if (url === '/api/ai/status') return context.status ? json(context.status) : json({ error: 'no' }, 500);
      if (url === '/api/ai/presets') return context.presets ? json({ presets: context.presets }) : json({ error: 'no' }, 500);
      if (options?.method !== 'POST') return json({ ok: true, settings: context.settings });
      posts.push(JSON.parse(options.body));
      if (context.saved === 'down') throw new TypeError('Failed to fetch');
      return json(context.saved, context.saved.ok ? 200 : 500);
    },
  };
  const chain = vm.runInNewContext([
    part('app.js', 'function escapeHtml(', '// Stickers sit with images'),
    part('app.js', 'async function requestJson(', '// The overview exposes'),
    part('app.js', 'const Chain = (function () {', '/* ---------- Backup: what is actually on pCloud'), 'Chain',
  ].join('\n'), context);
  setUp(context);
  await chain.refresh(true);
  const list = $('ai-chain-list'), rows = name => list.children.filter(row => row.className === name);
  return { page, $, context, chain, list, rows, keyBox: i => rows('chain-key-row')[i].querySelector('input') };
}

test('a key typed for one provider survives saving another, and a failed save keeps it', async () => {
  const c = await providerChain();
  c.keyBox(0).value = 'gsk_one'; c.keyBox(1).value = 'AIza_two';
  c.keyBox(1).focus();
  c.context.savedKey = { ok: false, message: 'Windows refused' };
  await c.rows('chain-key-row')[0].querySelector('.ck-save').click();
  assert.equal(c.keyBox(0).value, 'gsk_one');
  assert.match(c.rows('chain-key-row')[0].querySelector('.ck-msg').textContent, /Windows refused/);
  c.context.savedKey = 'throws';
  await c.rows('chain-key-row')[0].querySelector('.ck-save').click();
  assert.match(c.rows('chain-key-row')[0].querySelector('.ck-msg').textContent, /not saved/);
  c.context.savedKey = { ok: true };
  await c.rows('chain-key-row')[0].querySelector('.ck-save').click();
  await settle();
  assert.deepEqual([c.keyBox(0).value, c.keyBox(1).value], ['', 'AIza_two']);
  assert.equal(c.page.activeElement, c.keyBox(1));
  await c.chain.refresh(true);
  assert.equal(c.keyBox(1).value, '', 'opening the AI tab again starts without typed keys');
});

test('a chain change that was not saved says so and goes back', async () => {
  const c = await providerChain();
  for (const saved of ['down', { ok: false, error: 'The disk is full.' }]) {
    c.context.saved = saved;
    const says = saved === 'down' ? /did not answer/ : /disk is full/;
    const row = c.rows('chain-row')[1], model = row.querySelector('.chain-model');
    model.value = 'other';
    await model.fire('change');
    assert.equal(model.value, 'llama');
    assert.match(row.querySelector('.ck-msg').textContent, says);
    await row.querySelector('button.drop').click();
    assert.equal(row.querySelector('button.drop').disabled, false);
    assert.ok(c.list.children.includes(row));
    const box = c.$('set-aiChainEnabled');
    box.checked = true;
    await box.fire('change');
    assert.equal(box.checked, false);
    assert.match(c.$('chain-test-status').textContent, says);
    c.$('chain-test-status').textContent = '';
    c.$('ai-chain-pick').value = 'mistral';
    await c.$('btn-chain-add').click();
    assert.match(c.$('chain-test-status').textContent, says);
    assert.equal(c.$('btn-chain-add').disabled, false);
  }
  c.context.saved = { ok: true };
  await c.$('btn-chain-add').click();
  assert.deepEqual(c.context.posts.at(-1), { aiChain: ['groq', 'gemini', 'mistral'], aiChainEnabled: true });
  assert.equal(c.$('chain-test-status').textContent, '');
  c.context.status = null;
  const before = [...c.list.children];
  await c.chain.refresh();
  assert.deepEqual(c.list.children, before, 'a failed refresh does not show an empty chain');
});

test('a fallback chain that keeps failing to load can be tried again each time', async () => {
  const c = await providerChain(context => { context.savedStatus = context.status; context.status = null; });
  for (let i = 0; i < 2; i++) {
    c.list.children = [new c.page.Element()];                   // the message itself is in the list now
    const button = c.list.querySelector('[data-retry]');
    await button.click(); await settle();
    assert.equal(button.textContent, 'Trying again…');
    assert.notEqual(c.list.querySelector('[data-retry]'), button, 'a new message with a working button');
  }
  c.context.status = c.context.savedStatus;
  await c.list.querySelector('[data-retry]').click(); await settle();
  assert.equal(c.rows('chain-row').length, 3);
  c.context.status = null;
  const before = [...c.list.children];
  await c.chain.refresh();
  assert.deepEqual(c.list.children, before);
});

test('a list of providers that did not load is not shown as a full chain', async () => {
  const c = await providerChain(context => { context.presets = null; });
  const pick = c.$('ai-chain-pick'), add = c.$('btn-chain-add');
  assert.match(pick.innerHTML, /could not be loaded/);
  assert.equal(add.textContent, 'Try again');
  pick.value = '';
  await add.click();
  assert.match(pick.innerHTML, /could not be loaded/);
  assert.equal(add.disabled, false);
  c.context.presets = [{ id: 'mistral', label: 'Mistral' }];
  await add.click();
  assert.match(pick.innerHTML, /Mistral/);
  assert.equal(add.textContent, 'Add to chain');
  assert.deepEqual(c.context.posts, [], 'trying again adds nothing');
  c.context.status.chain.push({ provider: 'mistral' });
  await c.chain.refresh();
  assert.match(pick.innerHTML, /every provider is already in the chain/);
});

/* ---------------- Clean up ---------------- */
test('Clean up shows what is kept as a thumbnail, never the original file', () => {
  const context = { escapeHtml: value => value };
  vm.runInNewContext(part('cleanup.js', '  function keeperLabel(row)', '  const trashIcon'), context);
  const item = (id, kind) => ({ id, kind, keep: { id: 'k ' + id, serve: '/media/full-' + id } });
  const html = context.keeperLabel(item('a','image')) + context.keeperLabel(item('b','video'));
  assert.doesNotMatch(html, /\/media\/full-/);
  assert.match(html, /Keeping <img loading="lazy" decoding="async" src="\/api\/thumbnail\/k%20a" alt="">/);
  assert.match(html, /Keeping <span>Original<\/span>/);
});

/* ---------------- Background polls ---------------- */
test('Clean up asks for the duplicate scan often only while one runs', async () => {
  const page = makePage(), $ = page.get, asked = [];
  let tick, now = 100000;
  $('set-cloudRoot').near = { '.sec': new page.Element() };
  $('settings').className = 'hidden';
  const context = {
    window: {}, document: page.document, Workspace: { toast() {} }, FilePreviews: {}, currentView: 'cleanup', Date: { now: () => now },
    scan: { phase: 'idle', running: false }, pollWhenVisible: run => { tick = run; },
    requestJson: async url => { asked.push(url); if (context.scan === 'down') throw new Error('no'); return context.scan; },
  };
  vm.runInNewContext(read('archive-tools.js'), context);
  const during = async ms => { asked.length = 0; for (let t = 0; t < ms; t += 2500) { tick(); await settle(); now += 2500; } return asked.filter(url => url === '/api/cleanup/exact').length; };
  assert.equal(await during(2500), 1, 'opening Clean up looks at once');
  assert.ok(await during(60000) <= 2);
  context.scan = { phase: 'scanning', running: true, processed: 1, total: 9 };
  await $('duplicates-scan').click(); await settle();
  assert.equal(await during(10000), 4);
  assert.match($('duplicates-progress').textContent, /Reading 1 of 9/);
  context.currentView = 'media';
  assert.equal(await during(5000), 2, 'a scan that runs is followed from every view');
  context.scan = { phase: 'done', running: false, groups: [], finishedAt: 5 };
  let looked = 0;
  $('cl-refresh').addEventListener('click', () => { looked++; });
  await during(5000);
  assert.equal(looked, 1, 'the suggestions are read again when it ends');
  context.currentView = 'cleanup';
  context.scan = 'down';
  await during(30000);
  assert.ok(await during(5000) === 2, 'after a failure it tries again soon');
});

test('phone photo import is not polled while the window is hidden', async () => {
  const page = makePage(), timers = [];
  let asked = 0;
  const context = {
    window: { refreshKeyphoneLibrary: async () => {} }, document: page.document, SourceCards: [], fillSourceWhere() {}, Date,
    setTimeout: (run, ms) => timers.push({ run, ms }), clearTimeout: id => { if (id) timers[id - 1] = null; },
    requestJson: async () => { asked++; return { available: true, enabled: true, running: false, total: 1 }; },
  };
  const photos = vm.runInNewContext(part('keyphone.js', 'const KeyphonePhotos = (() => {', '// The Windows preload keeps') + 'KeyphonePhotos', context);
  const waiting = () => timers.filter(Boolean).length;
  photos.watch('phone', true); await settle();
  assert.deepEqual([asked, waiting()], [1, 1]);
  page.show(false);
  assert.equal(waiting(), 0);
  photos.watch('settings', false); await settle();
  assert.equal(waiting(), 0, 'nothing is planned again while hidden');
  asked = 0;
  page.show(true); await settle();
  assert.deepEqual([asked, waiting()], [1, 1]);
  photos.watch('phone', false);
  asked = 0;
  page.show(false); page.show(true); await settle();
  assert.deepEqual([asked, waiting()], [0, 0], 'and not at all when neither panel is open');
});

/* ---------------- Favourites and settings that did not load ---------------- */
test('favourites that did not load are tried again and not shown as none', async () => {
  const timers = [], waits = [], toasts = [], drawn = [], views = [];
  const context = {
    down: true, F: { favorite: true }, allItems: [], viewChanges: 0, viewsAtStart: 0, currentView: 'media', preferences: { uiStartView: 'overview' }, ready: false, window: {},
    applyPreferences() {}, restored: [], setLibrary: data => drawn.push(data), renderKeepingPlace: () => drawn.push('failed'), toast: text => toasts.push(text), setView: view => views.push(view),
    setTimeout: (run, ms) => { waits.push(ms); return timers.push(run); }, clearTimeout: id => { if (id) timers[id - 1] = null; },
    requestJson: async url => { if (context.down) throw new Error('no answer'); return url === '/api/settings' ? { settings: { settingsRestoredAt: 5 } } : { favorites: ['a'] }; },
  };
  context.window.noteSettingsRestored = at => context.restored.push(at);
  const space = vm.runInNewContext(part('workspace.js', '  let retryTimer', '  const whenReady') + '({ init, failed: () => loadFailed })', context);
  await space.init();
  assert.equal(space.failed(), true);
  assert.deepEqual(drawn, ['failed']);
  timers.at(-1)(); await settle();
  assert.equal(toasts.length, 1, 'said once, not at every try');
  assert.ok(waits.length === 2 && waits[1] > waits[0], 'and less often as it goes on');
  context.down = false;
  await space.init();
  assert.equal(space.failed(), false);
  assert.deepEqual([...drawn.at(-1).favorites], ['a']);
  assert.deepEqual(context.restored, [5]);
  assert.deepEqual(views, [], 'a late answer does not move the owner to another view');
  assert.equal(timers.at(-1), null);

  const page = makePage(), library = { document: page.document, window: {}, F: { favorite: true }, allItems: [{ id: 'a' }], els: { empty: page.get('empty'), tabs: page.get('tabs'), search: page.get('search') }, clearOne() {}, clearAll() {}, fEl: page.get };
  const empty = vm.runInNewContext(part('app.js', 'function escapeHtml(', '// Stickers sit with images') + part('app.js', 'function libraryEmptyState()', 'function render(all) {') + 'libraryEmptyState', library);
  library.window.Workspace = { isFavorite: () => false };
  assert.match(empty(), /No favourites yet/);
  let again = 0;
  library.window.Workspace = { isFavorite: () => false, loadFailed: () => true, load: () => { again++; } };
  assert.match(empty(), /Could not load your favourites[\s\S]*data-library-action="favourites"/);
  const button = Object.assign(new page.Element('button'), { dataset: { libraryAction: 'favourites' } });
  button.near = { '[data-library-action]': button };
  await page.get('empty').fire('click', { target: button });
  assert.equal(again, 1);
});

test('the Google setup steps open by themselves once, and can then be closed', () => {
  const page = makePage(), $ = page.get;
  page.document.querySelector = () => null;
  const context = { $, note() {}, date: String, fillSourceWhere() {}, refreshCounts() {}, loadOptions() {}, refresh() {}, active: false, timer: null, lastGmailImport: null, setInterval: () => 1, clearInterval() {} };
  const card = vm.runInNewContext('let setupShown = false;' + part('connections.js', '  function renderGmail(state) {', '  async function refreshCounts()') + part('connections.js', '  function start() {', '  setupPhotos(); setupGmail();') + '({ renderGmail, start, stop })', context);
  card.start();
  card.renderGmail({ configured: false });
  assert.equal($('gmail-setup').open, true);
  $('gmail-setup').open = false;
  card.renderGmail({ configured: false });
  assert.equal($('gmail-setup').open, false);
  card.stop(); card.start();
  card.renderGmail({ configured: false });
  assert.equal($('gmail-setup').open, true);
});

test('settings that came back from the backup copy are mentioned once', () => {
  const store = new Map(), now = Date.now(), well = { status: 'ready', health: { ok: true } };
  const open = (blocked) => {
    const page = makePage();
    page.get('health-banner').classList.add('hidden');
    const context = { $: page.get, S: {}, bridge: null, escapeHtml: String, Date, lastStateSeen: well, localStorage: {
      getItem: key => { if (blocked) throw new Error('blocked'); return store.get(key) ?? null; }, setItem: (key, value) => { if (blocked) throw new Error('blocked'); store.set(key, value); } } };
    const health = vm.runInNewContext(part('app.js', "const healthBanner = $('health-banner');", '/* ---------- WhatsApp linking ----------') + '({ updateConn, noteSettingsRestored })', context);
    return { ...health, dismiss: () => page.get('health-dismiss').click(), update: page.get('health-update'), shown: () => !page.get('health-banner').classList.contains('hidden') && page.get('health-text').textContent };
  };
  const text = /^Your settings were restored from the backup copy\. Check the last thing you changed\.$/;
  let bar = open();
  for (const at of [undefined, 0, now - 8 * 86400000]) { bar.noteSettingsRestored(at); assert.equal(bar.shown(), false); }
  bar.noteSettingsRestored(now - 3600000);
  assert.match(bar.shown(), text);
  assert.ok(bar.update.classList.contains('hidden'), 'an app update does not help here');
  bar.updateConn(well);
  assert.match(bar.shown(), text);
  // What stops new files from being saved comes first; dismissing that is not dismissing this.
  bar.updateConn({ ...well, health: { ok: true, storageOk: false } });
  assert.match(bar.shown(), /New files cannot be saved/);
  bar.dismiss();
  bar.updateConn(well);
  assert.match(bar.shown(), text);
  bar.dismiss();
  assert.equal(bar.shown(), false);
  bar.updateConn(well);
  assert.equal(bar.shown(), false);
  bar = open();
  bar.noteSettingsRestored(now - 3600000);
  assert.equal(bar.shown(), false, 'nor the next time the app is opened');
  bar.noteSettingsRestored(now - 60000);
  assert.match(bar.shown(), text, 'a later restore is a new one');
  bar = open(true);
  bar.noteSettingsRestored(now - 60000);
  bar.dismiss(); bar.updateConn(well);
  assert.equal(bar.shown(), false, 'Dismiss works without storage too');
});

test('the import line speaks of messages and files that are missing', () => {
  const page = makePage(), line = vm.runInNewContext(part('app.js', 'function syncLine(s) {', '/* ---------- Version and updates') + 'syncLine', { document: page.document, ago: () => 'today', Date });
  const say = gaps => { line({ backfill: {}, sync: { gaps } }); return page.get('last-sync-line').textContent; };
  assert.match(say(1), / · 1 chat has missing messages or files - run Import history$/);
  assert.match(say(3), / · 3 chats have missing messages or files - run Import history$/);
  assert.equal(say(0), 'Last import: never');
});

test('small dashboard repairs: album label, reduced motion, one import status', () => {
  assert.match(read('app.js'), /<label for="lb-album">Album<\/label><select id="lb-album">/);
  assert.doesNotMatch(read('connections.js'), /behavior: 'smooth' \}/);
  assert.match(read('connections.js'), /prefers-reduced-motion: reduce/);
  assert.doesNotMatch(read('workspace.js'), /renderBackfill/);
  assert.match(read('app.js'), /^function renderBackfill\(/m);
});

test('the report button says when the report could not be made', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const from = source.indexOf("$('btn-copy-diag').addEventListener"), to = source.indexOf('});', from) + 3;
  for (const [copyDiagnostics, note] of [[async () => true, /^Diagnostic report copied/], [async () => { throw new Error('no'); }, /could not be made/]]) {
    let click;
    const S = { restartNote: {} };
    vm.runInNewContext(source.slice(from, to), { S, bridge: { copyDiagnostics }, $: () => ({ addEventListener: (_, fn) => { click = fn; } }) });
    await click();
    assert.match(S.restartNote.textContent, note);
  }
});

test('going back to the search box after a few idle minutes gets the search ready again', async () => {
  let clock = 1000, back; const asked = [];
  const context = { Promise, Date: { now: () => clock }, state: { query: 'boat' }, showStart: () => assert.fail('the results were replaced'), syncAi() {},
    box: { addEventListener: (_, fn) => { back = fn; } }, requestJson: async url => { asked.push(url); return { ai: {} }; } };
  const source = read('find.js'), from = source.indexOf("  box.addEventListener('focus'");
  vm.runInNewContext('let info = null, infoAt = 0, infoLoading = null;' + part('find.js', '  function loadInfo(force) {', '  // The two things on the opening screen')
    + source.slice(from, source.indexOf('\n', from)) + '\nthis.loadInfo = loadInfo;', context);
  back(); assert.equal(asked.length, 0, 'opening the page asks by itself');
  await context.loadInfo();
  clock += 3 * 60 * 1000; back(); assert.equal(asked.length, 1);
  clock += 2 * 60 * 1000; back(); back();
  await new Promise(setImmediate);
  back(); assert.deepEqual(asked, ['/api/find/start', '/api/find/start']);
});

test('a list of saved files that is damaged or cannot be read is said on the dashboard', () => {
  const page = makePage();
  page.get('health-banner').classList.add('hidden');
  const context = { $: page.get, S: {}, bridge: null, escapeHtml: String, Date, lastStateSeen: null, localStorage: { getItem: () => null, setItem() {} } };
  const { updateConn } = vm.runInNewContext(part('app.js', "const healthBanner = $('health-banner');", '/* ---------- WhatsApp linking ----------') + '({ updateConn })', context);
  const shown = () => !page.get('health-banner').classList.contains('hidden') && page.get('health-text').textContent, dismiss = () => page.get('health-dismiss').click();
  const say = (listProblem, health = { ok: true }) => { updateConn({ status: 'ready', health, listProblem }); return shown(); };
  const unreadable = { text: 'It could not be read.', unreadable: true }, restored = { text: 'It was restored.', unreadable: false }, failing = { ok: false, consecutiveFailures: 5 };
  assert.equal(say(null), false);
  assert.equal(say(unreadable), unreadable.text);
  assert.ok(page.get('health-update').classList.contains('hidden'));
  assert.equal(say(unreadable, failing), unreadable.text, 'it is why the downloads fail');
  assert.match(say(unreadable, { ok: false, storageOk: false }), /New files cannot be saved/);
  assert.equal(say(unreadable), unreadable.text);
  dismiss();
  assert.equal(say(unreadable), false);
  assert.equal(say(null), false);
  assert.equal(say(unreadable), unreadable.text, 'a next time is said again');
  assert.equal(say(restored), restored.text);
  assert.match(say(restored, failing), /5 downloads failed/, 'what goes wrong now comes before what was put right');
  dismiss();
  assert.equal(say(restored, failing), restored.text);
  dismiss();
  assert.equal(say(restored, failing), false);
});

test('the button that installs a waiting update is shown on every page and at every width', () => {
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'archive-desk.css'), 'utf8');
  const hides = css.lastIndexOf('.update-btn {display:none;}'), shows = css.indexOf('.workspace-top-actions #update-btn.ready {display:inline-flex;');
  assert.ok(shows > hides && hides > 0, 'after the rules that hide it, and by its id');
});

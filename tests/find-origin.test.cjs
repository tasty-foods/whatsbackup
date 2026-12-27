'use strict';
// Real photos or AI images, chosen in one click from the search results: which
// picture counts as which, how the search counts and narrows them, and what
// the page shows. The archive, the messages and the AI's tables are real.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-find-origin-'));
process.env.WB_HOME = root;
fs.mkdirSync(path.join(root, 'data'), { recursive: true });
const messages = require('../src/messages');
messages.init();
const store = require('../src/store');
store.loadAll();
const ai = require('../src/ai/store');
const origins = require('../src/find/origin');
const engine = require('../src/find');
after(() => { engine.reset(); require('../src/content/search').invalidate(); messages.close(); fs.rmSync(root, { recursive: true, force: true }); });

const DAY = 86400000, NOW = new Date(2026, 11, 17, 12).getTime();
const table = () => ai.db().exec('CREATE TABLE IF NOT EXISTS ai_fingerprints(ref_id TEXT PRIMARY KEY, hash TEXT, width INTEGER, height INTEGER, created_at INTEGER NOT NULL);');
let clock = Date.now();
const print = (id, hash, width = 1200, height = 800) => { table(); ai.db().prepare('INSERT OR REPLACE INTO ai_fingerprints VALUES (?,?,?,?,?)').run(id, hash, width, height, ++clock); };
const label = (id, kind) => ai.putLabel({ kind: 'image', refId: id, contentHash: id, label: { caption: 'Herring', kind } });
const add = (id, over = {}) => { const rec = { id, ts: NOW - 5 * DAY, dir: 'in', kind: 'image', source: 'whatsapp', chat: 'Shop', caption: 'herring', filename: id + '.jpg', size: 1000, ...over }; assert.ok(store.addRecord(rec), id); return rec; };
const of = (rec) => origins.originsOf([rec]).get(rec.id);

const DETAILED = 'a5c3965a3cc3a569';            // 32 of 64 bits set
const flip = (hex, bits) => { let n = BigInt('0x' + hex); for (const b of bits) n ^= 1n << BigInt(b); return n.toString(16).padStart(16, '0'); };

test('ChatGPT and Gemini pictures are AI images; what was uploaded there is not', () => {
  assert.equal(of(add('gem', { source: 'gemini', chat: 'Gemini', generated: true, hash: 'h-gem' })), 'ai');
  assert.equal(of(add('gem-old', { source: 'gemini', chat: 'Gemini' })), 'ai');
  assert.equal(of(add('gpt', { source: 'chatgpt', chat: 'Label', generated: true })), 'ai');
  assert.equal(of(add('gpt-upload', { source: 'chatgpt', chat: 'Label', generated: false, dir: 'out' })), 'real');
  assert.equal(of(add('phone')), 'real');
});

test('a file that an AI maker named is an AI image, a name that only mentions one is not', () => {
  assert.equal(of(add('n1', { docName: 'ChatGPT Image Dec 3, 2026, 10_12_00 AM.png' })), 'ai');
  assert.equal(of(add('n2', { originalFilename: 'Gemini_Generated_Image_k2j3.png' })), 'ai');
  assert.equal(of(add('n3', { docName: 'DALL·E 2025-01-02 herring.png' })), 'ai');
  for (const [i, docName] of ['Dallas trip.jpg', 'My ChatGPT image.jpg', 'Firefly.jpg', 'chatgpt images.png'].entries()) assert.equal(of(add('m' + i, { docName })), 'real', docName);
});

test('a copy shared later is recognised by its bytes or its fingerprint', () => {
  add('src', { source: 'gemini', generated: true, hash: 'same-bytes', ts: NOW - 4 * DAY });
  print('src', DETAILED);
  assert.equal(of(add('bytes', { hash: 'same-bytes' })), 'ai');
  const copy = add('copy', { ts: NOW - 3 * DAY });
  assert.equal(of(copy), 'real', 'nothing is known of it yet');
  // Made smaller and compressed again: up to seven bits apart, wherever they are.
  for (const bits of [[], [0], [5, 21, 40], [63, 62, 61], [1, 17, 33, 49], [0, 9, 18, 27, 36, 45, 54]]) { print('copy', flip(DETAILED, bits), 600, 400); assert.equal(of(copy), 'ai', String(bits)); }
  print('copy', flip(DETAILED, [0, 9, 18, 27, 36, 45, 54, 63])); assert.equal(of(copy), 'real', 'eight bits apart');
  print('copy', DETAILED, 800, 800); assert.equal(of(copy), 'real', 'another shape');
  print('copy', DETAILED, 0, 0); assert.equal(of(copy), 'real', 'a size nobody knows');
});

test('your own photo stays a real photo when AI edited it afterwards, and plain cards are never compared', () => {
  const photo = add('before', { ts: NOW - 4 * DAY - 3600000 });
  print('before', DETAILED);
  assert.equal(of(photo), 'real');
  // Sent again after AI edited it: still your photo. And so is what looks like it from then on.
  const again = add('again', { ts: NOW - DAY });
  print('again', flip(DETAILED, [3, 30]));
  assert.equal(of(again), 'real');
  add('blank-ai', { source: 'gemini', generated: true, ts: NOW - 9 * DAY });
  for (const plain of ['0000000000000000', '0100000000000010', '40807878c0200000', 'ffffffffffffffff']) {
    print('blank-ai', plain);
    const card = store.get('card') || add('card');
    print('card', plain);
    assert.equal(of(card), 'real', plain);
  }
});

test('designs, screenshots and stickers are neither, and a changed description is noticed', () => {
  const rec = add('shot');
  label('shot', 'screenshot'); assert.equal(of(rec), 'made');
  label('shot', ' Design '); assert.equal(of(rec), 'made');
  label('shot', 'photo'); assert.equal(of(rec), 'real');
  label('shot', 'receipt'); assert.equal(of(rec), 'real');
  assert.equal(of(add('stick', { kind: 'sticker' })), 'made');
  label('gem', 'design'); assert.equal(of(store.get('gem')), 'ai', 'where it was made counts first');
  assert.equal(origins.originsOf([]).size, 0);
});

test('a search counts every picture once, and shows one origin in full, also beyond the first screenful', async () => {
  for (let i = 0; i < 260; i++) add('many' + i, { caption: 'matjes', ts: NOW - DAY - i * 1000, ...(i % 2 ? { source: 'gemini', generated: true } : {}) });
  for (let i = 0; i < 4; i++) { add('drawn' + i, { caption: 'matjes' }); label('drawn' + i, 'design'); }
  const all = await engine.find('matjes', { ai: false, now: NOW });
  assert.equal(all.counts.image, 264);
  assert.deepEqual(all.origins, { real: 130, ai: 130, made: 4 });
  assert.equal(all.groups.image.length, 120, 'the first screenful is as it was');
  assert.ok(all.groups.image.every((it) => ['real', 'ai', 'made'].includes(it.origin)));
  for (const [origin, n] of Object.entries(all.origins)) {
    const only = await engine.find('matjes', { ai: false, now: NOW, expand: 'image', origin });
    assert.equal(only.groups.image.length, n);
    assert.ok(only.groups.image.every((it) => it.origin === origin));
    assert.equal(only.counts.image, 264, 'the other counts stay');
    assert.deepEqual(only.origins, all.origins);
  }
  const newest = await engine.find('matjes', { ai: false, now: NOW, expand: 'image', origin: 'ai', sort: 'newest' });
  assert.deepEqual(newest.groups.image.map((it) => it.ts), newest.groups.image.map((it) => it.ts).sort((a, b) => b - a));
  // Something the app does not know, or without the full list: everything, as before.
  for (const options of [{ expand: 'image', origin: 'nonsense' }, { expand: 'image', origin: '' }]) assert.equal((await engine.find('matjes', { ai: false, now: NOW, ...options })).groups.image.length, 264);
  assert.equal((await engine.find('matjes', { ai: false, now: NOW, origin: 'ai' })).groups.image.length, 120);
});

test('without the AI tables the search still answers', async (t) => {
  const was = ai.db;
  t.after(() => { ai.db = was; origins.forget(); });
  ai.db = () => { throw new Error('locked'); };
  origins.forget();
  assert.deepEqual([...origins.originsOf([store.get('gem'), store.get('bytes'), store.get('phone')]).values()], ['ai', 'ai', 'real']);
});

/* ---------------- the page ---------------- */
const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'find.js'), 'utf8').replace(/\r\n/g, '\n');
const piece = (from, to) => { const a = page.indexOf(from), b = page.indexOf(to, a + from.length); assert.ok(a >= 0 && b > a, from); return page.slice(a, b); };
function screen(over = {}) {
  const context = { num: String, esc: String, tileHtml: (it) => '[' + it.id + ']', rowHtml: String, asked: [], state: null, order: 'newest', status: [], setStatus: (...a) => context.status.push(a), renders: 0, indexed: 0, renderGroups() {}, render: () => context.renders++, index: () => context.indexed++,
    post: (url, body) => { context.asked.push(body); return context.answer(body); }, ...over };
  vm.runInNewContext(piece('  const ORIGINS = ', '  let origin') + 'var origin = "";\n' + piece('  async function loadOrigin', '  /* ---------- what one result says') + piece('  function originsHtml', '  function unreadText'), context);
  return context;
}
const PHOTOS = { type: 'image', name: 'Photos', preview: 2, tiles: true };
const found = () => ({ query: 'herring', done: true, full: false, counts: { image: 5 }, origins: { real: 2, ai: 3, made: 0 }, expanded: {}, picked: {},
  groups: { image: [{ id: 'a', origin: 'ai' }, { id: 'b', origin: 'real' }, { id: 'c', origin: 'ai' }] } });

test('the buttons stand above the photos, say how many there are and which is chosen', () => {
  const c = screen(), s = found();
  let html = c.originsHtml(s, '');
  assert.match(html, /data-origin="all" aria-pressed="true">All<i>5</);
  assert.match(html, /data-origin="real" aria-pressed="false">Real photos<i>2</);
  assert.match(html, /data-origin="ai" aria-pressed="false">AI images<i>3</);
  assert.doesNotMatch(html, /Screenshots/, 'nothing of that kind was found');
  assert.match(c.groupHtml(s, PHOTOS, false), /\[a\]\[b\]/);
  c.origin = 'real';
  assert.match(c.originsHtml(s, 'real'), /data-origin="real" aria-pressed="true"/);
  html = c.groupHtml(s, PHOTOS, true);
  assert.match(html, /<i>2<\/i><\/h3>/);
  assert.match(html, /find-grid">\[b\]<\/div>/);
  assert.match(html, /Loading the rest/);
  assert.match(html, /can still be under Real photos/, 'what the app cannot know is said');
  s.origins = { real: 0, ai: 5, made: 0 }; c.origin = '';
  assert.match(c.originsHtml(s, ''), /data-origin="real" aria-pressed="false" disabled/);
  assert.equal(c.originsHtml({ ...found(), counts: { image: 1 } }, ''), '', 'nothing to choose between');
  // Under All and Photos, and nowhere else; not for pictures compared by look.
  const bar = { innerHTML: '', replaceChildren() { this.innerHTML = ''; } };
  const tabs = screen({ tabsEl: bar, TYPES: [PHOTOS, { type: 'video', name: 'Videos' }], tab: 'all', order: '', everything: () => tabs.tab === 'all' });
  vm.runInContext(piece('  function renderTabs', '  function bestHtml'), tabs);
  tabs.state = { ...found(), total: 8, counts: { image: 5, video: 3 } }; tabs.origin = 'ai';
  tabs.renderTabs(); assert.match(bar.innerHTML, /data-origin="all" aria-pressed="true"/);
  tabs.tab = 'image'; tabs.renderTabs(); assert.match(bar.innerHTML, /data-origin="ai" aria-pressed="true"/);
  tabs.tab = 'video'; tabs.renderTabs(); assert.doesNotMatch(bar.innerHTML, /data-origin/);
  tabs.tab = 'all'; tabs.state.origins = null; tabs.renderTabs(); assert.doesNotMatch(bar.innerHTML, /data-origin/);
});

test('All skips photos already shown at the top while Photos keeps the full set', () => {
  const c = screen(), s = found();
  for (const photo of s.groups.image) photo.key = 'image:' + photo.id;
  s.featured = new Set(['image:a', 'message:b']);
  const rest = c.groupHtml(s, PHOTOS, false);
  assert.match(rest, /More photos<i>4</);
  assert.match(rest, /Show all 5/);
  assert.match(rest, /find-grid">\[b\]\[c\]<\/div>/);
  assert.match(c.groupHtml(s, PHOTOS, true), /\[a\]\[b\]\[c\]/);
  c.origin = 'ai';
  assert.match(c.groupHtml(s, PHOTOS, true), /\[a\]\[c\]/);
  s.counts.image = 3;
  s.featured = new Set(s.groups.image.map(it => it.key));
  assert.equal(c.groupHtml(s, PHOTOS, false), '', 'no empty section below the top results');
});

test('the rest is fetched once, only when it is missing, and a failure can be tried again', async () => {
  const c = screen(), s = c.state = found();
  c.origin = 'ai';
  c.answer = async () => { throw new Error('The app did not answer.'); };
  await c.loadOrigin(s);
  assert.match(c.status[0][0], /did not answer/);
  assert.match(c.groupHtml(s, PHOTOS, true), /data-origin="ai">Show all 3</);
  let release;
  c.answer = () => new Promise((resolve) => { release = resolve; });
  const first = c.loadOrigin(s), second = c.loadOrigin(s);
  assert.equal(c.asked.length, 2, 'a second click does not ask twice');
  assert.deepEqual({ ...c.asked[1] }, { q: 'herring', ai: false, check: false, expand: 'image', origin: 'ai', sort: 'newest' });
  release({ groups: { image: [{ id: 'a', origin: 'ai' }, { id: 'c', origin: 'ai' }, { id: 'd', origin: 'ai' }] } });
  await Promise.all([first, second]);
  assert.match(c.groupHtml(s, PHOTOS, true), /\[a\]\[c\]\[d\]/);
  await c.loadOrigin(s);
  c.origin = 'real'; s.groups.image.push({ id: 'e', origin: 'real' });
  await c.loadOrigin(s);
  assert.equal(c.asked.length, 2, 'what is already here is not asked for');
});

test('while the AI still reads the request, the rest waits for it instead of paying for that twice', async () => {
  const c = screen(), s = c.state = found();
  c.origin = 'ai'; s.done = false; c.answer = async () => ({ groups: { image: [] } });
  await c.loadOrigin(s);
  assert.equal(c.asked.length, 0);
  s.done = true; await c.loadOrigin(s);
  assert.equal(c.asked.length, 1);
});

test('an answer that arrives after another choice, or after a new order with the same pictures, is not lost', async () => {
  const c = screen(), s = c.state = found(); let release;
  c.origin = 'ai'; c.answer = () => new Promise((resolve) => { release = resolve; });
  let load = c.loadOrigin(s);
  c.origin = ''; release({ groups: { image: [{ id: 'd', origin: 'ai' }] } }); await load;
  assert.equal(c.renders, 0); assert.equal(c.indexed, 1, 'its pictures can be opened when they are shown later');
  s.picked = {}; c.origin = 'ai'; load = c.loadOrigin(s);
  c.state = { ...found(), picked: s.picked };          // the same first screenful in a new order shares them
  release({ groups: { image: [{ id: 'd', origin: 'ai' }] } }); await load;
  assert.equal(c.renders, 1, 'no "Loading the rest" that stays');
});

test('a new search draws everything again, and a choice does not outlive the tab it was made in', () => {
  const search = piece('    if (!keep) {', '    if (!query)');
  const again = (state) => { const c = { keep: false, state, tab: 'image', origin: 'ai' }; vm.runInNewContext(search, c); return c; };
  const c = again({ shape: 'same' });
  assert.equal(c.state.shape, '', 'not taken for what is already on screen'); assert.equal(c.tab + c.origin, 'all');
  assert.equal(again(null).origin, '');
  const drop = { tab: 'image', origin: 'ai', next: { counts: {} } };
  vm.runInNewContext(piece("      if (tab !== 'all' && !next.counts[tab])", '\n'), drop);
  assert.equal(drop.tab + drop.origin, 'all');
});

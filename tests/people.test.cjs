'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const home = process.env.WB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-people-'));
process.env.WB_NO_WHATSAPP = '1';
delete process.env.WA_CLOUD_DIR;
const store = require('../src/store'), cfg = require('../src/config');
const people = require('../src/people'), { action } = people;
const file = path.join(cfg.DATA_DIR, 'people.sqlite');
const { find } = require('../src/find');
store.ensureDirs();
after(() => {
  people.shutdown();
  require('../src/messages').close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

function add(id, extra = {}) {
  const rec = { id, filename: id + '.jpg', kind: 'image', ts: Date.now(), dir: 'in', source: 'whatsapp', ...extra };
  store.addRecord(rec);
  return rec;
}
async function done() {
  const deadline = Date.now() + 60000;
  while ((await action('status')).running && Date.now() < deadline) await wait(100);
  const result = await action('status');
  assert.equal(result.running, false);
  assert.equal(result.failed, false);
  return result;
}

test('People is opt-in and offline. The worker reads local photos once, skips unavailable files and respects pause and erasure', async () => {
  people.init();
  assert.equal((await action('list')).configured, false);
  assert.ok(!fs.existsSync(file));
  add('welcome', { sample: true });
  add('held', { importScreen: { action: 'review' } });
  add('hidden');
  store.hide(['hidden']);
  add('bad', { filename: '../escape.jpg' });
  add('missing');
  add('plain');
  await require('sharp')({ create: { width: 220, height: 200, channels: 3, background: 'white' } }).jpeg().toFile(path.join(cfg.IMAGES_DIR, 'plain.jpg'));
  const first = await action('start');
  assert.equal(first.total, 2);
  const result = await done();
  assert.equal(result.scanned, 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual((await action('list')).items, []);
  await action('pause');
  people.shutdown();
  people.init();
  assert.equal((await action('status')).enabled, false);
  await assert.rejects(action('edit', { id: 'held', name: 'Sam' }), { status: 400 });
  await assert.rejects(action('clear'), { status: 400 });
  const retry = await action('start');
  assert.equal(retry.scanned, 1);
  await action('clear', { confirm: true });
  assert.equal(fs.existsSync(file), false);
  assert.ok(fs.existsSync(path.join(cfg.IMAGES_DIR, 'plain.jpg')));
});

// Exercise review and search with controlled unit vectors. No personal
// photos or embeddings are checked into the test suite.
function seed() {
  const db = new DatabaseSync(file);
  try {
    const photo = db.prepare("INSERT OR REPLACE INTO photo VALUES(?,?,'done')");
    const face = db.prepare('INSERT INTO face(id,key,box,vector,pose) VALUES(?,?,?,?,?)');
    for (const [id, key, x, pose, vector] of [
      ['group', 'a', .25, 'standing', [1,0]], ['group', 'b', .75, 'sitting', [0,1]],
      ['solo', 'c', .5, 'sitting', [.8,.6]], ['other', 'd', .5, '', [0,1]],
    ]) {
      if (key !== 'b') photo.run(id, require('../src/people/scan').stamp(store.get(id)));
      face.run(id, key, JSON.stringify([x,.4,.18,.18]), new Float32Array(vector), pose);
    }
  } finally { db.close(); }
}

test('Only confirmed names match. Pose, details, accents, group context, rename, removal, rejection and hidden photos are respected', async () => {
  add('group', { caption: 'Someone sitting by a blue table' });
  add('solo', { source: 'google-photos', caption: 'Garden party' });
  add('other', { chat: 'Sam', caption: 'Sam sitting' });
  await action('start');
  await done();
  await action('pause');
  seed();
  const edit = (id, key, name, pose = '', note = '') => action('edit', { id, key, name, pose, note });
  await edit('group', 'a', 'Sám', 'standing');
  assert.equal(people.request('messages from Sam'), null);
  assert.equal(people.request('Sammy'), null);
  assert.equal((await find('sam sitting…')).total, 0);
  const review = { filter: 'matches', name: 'Sám' };
  const suggestions = await action('list', review);
  assert.deepEqual(suggestions.items.map(f => f.id), ['solo']);
  assert.doesNotMatch(JSON.stringify(suggestions), /vector|stamp|score/);
  await action('reject', { key: 'c', id: 'solo', name: 'Sám' });
  assert.equal((await action('list', review)).total, 0);
  await edit('solo', 'c', 'Sam', 'sitting', 'reading a book');
  await edit('group', 'b', 'Jo', 'sitting');
  await assert.rejects(edit('other', 'c', 'Sam'), { status: 400 });
  people.shutdown();
  people.init();
  const state = await find('photos of Sam seated...');
  assert.equal(state.ai.used, false);
  const server = require('../src/web')().listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const post = (path, body, headers = {}) => fetch('http://127.0.0.1:' + server.address().port + path,
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const req = { q: 'Sam sitting...', ai: true };
    const assistant = await (await post('/api/find/assistant', req)).json();
    assert.deepEqual(assistant, { archiveQuery:req.q, answer:'', services:[], actions:[], cost:0 });
    const found = await (await post('/api/find', req)).json();
    assert.deepEqual(found.groups.image.map(h => h.id), ['solo']);
    assert.doesNotMatch(JSON.stringify(found), /vector|rejected/);
    assert.equal((await post('/api/people/clear', { confirm:true }, { Origin:'https://elsewhere.example' })).status, 403);
  } finally {
    server.closeAllConnections();
    server.close();
  }
  assert.deepEqual(state.groups.image.map(h => h.id), ['solo']);
  assert.equal((await find('SAM reading garden')).total, 1);
  assert.equal((await find('Sam')).total, 2);
  assert.equal((await find('Jo standing')).total, 0);
  assert.equal((await find('Sam sitting blue')).total, 0);
  await edit('group', 'a', 'Sam', '');
  assert.equal((await find('Sam sitting blue')).total, 0);
  await edit('group', 'a', 'Alex');
  assert.equal((await find('Alex')).total, 1);
  store.hide(['solo']);
  assert.equal(people.request('Sam'), null);
  store.unhide(['solo']);
  assert.equal((await find('Sam')).total, 1);
  await edit('other', 'd', 'Lee');
  assert.equal((await find('Lee sitting')).total, 1);
  await edit('other', undefined, 'Kim');
  assert.equal((await find('Kim sitting')).total, 0);
  await edit('other', 'd', 'Lee', 'sitting');
  assert.equal((await find('Lee sitting')).total, 1);
  await edit('group', 'a', '');
  assert.equal(people.request('Alex'), null);
  people.forget('solo');
  assert.equal(people.request('Sam'), null);
  await action('clear', { confirm: true });
});

test('Pose checks leave a wide stance and an obscured body unclassified', () => {
  const { posture } = require('../src/people/vision');
  const points = new Float32Array(51);
  for (const i of [5,6]) {
    points.set([.2,.5,.92], i * 3);
    points.set([.5,.5,.92], (i + 6) * 3);
    points.set([.55,.65,.92], (i + 8) * 3);
    points.set([.85,.65,.92], (i + 10) * 3);
  }
  assert.equal(posture(points), 'sitting');
  points[46] = .1;
  assert.equal(posture(points), '');
  points.fill(0);
  assert.equal(posture(points), '');
});

if (process.env.WB_TEST_CITATION_CHROME) test('People dialog names a face, searches with a pose, opens a photo, and erases the local data', async t => {
  require('../src/settings').write({ setupComplete: true, uiStartView: 'search', aiEnabled: false });
  if ((await action('status')).configured) await action('clear', { confirm: true });
  for (const id of ['group','solo','other']) if (!store.get(id)) add(id);
  if (process.env.WB_PEOPLE_TEST_PHOTO) {
    fs.copyFileSync(process.env.WB_PEOPLE_TEST_PHOTO, path.join(cfg.IMAGES_DIR, 'group.jpg'));
  } else {
    await require('sharp')({ create: { width: 220, height: 200, channels: 3, background: 'white' } }).jpeg().toFile(path.join(cfg.IMAGES_DIR, 'group.jpg'));
    await action('start'); await done(); await action('pause'); seed();
  }
  const server = require('../src/web')().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await require('puppeteer').launch({ executablePath: process.env.WB_TEST_CITATION_CHROME, headless: true });
  const page = await browser.newPage(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    server.close();
  });
  const click = async selector => { await page.waitForSelector(selector, { visible: true }); await page.click(selector); };
  page.setDefaultTimeout(15000);
  await page.setViewport({ width: 1320, height: 880 });
  await page.goto(base);
  await click('#people-open');
  if (process.env.WB_PEOPLE_TEST_PHOTO) await click('#people-intro button');
  await page.waitForFunction(() => [...document.querySelectorAll('.people-tile')].some(b => b.textContent.includes('sitting')));
  await page.evaluate(() => [...document.querySelectorAll('.people-tile')].find(b => b.textContent.includes('sitting')).click());
  await page.type('#people-name', 'Sam');
  if (process.env.WB_PEOPLE_SCREEN) {
    await page.waitForFunction(() => document.querySelector('#people-frame img').naturalWidth > 0);
    await page.screenshot({ path: process.env.WB_PEOPLE_SCREEN });
  }
  await click('#people-save');
  await click('#people-tabs [data-filter="named"]:enabled');
  await page.select('#people-filter', 'Sam');
  await click('#people-search');
  await page.waitForSelector('#find-results [data-key="media:group"]');
  await page.focus('#find-q');
  await page.keyboard.press('End');
  await page.keyboard.type(' sitting...');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('#find-q').value === 'Sam sitting...' && document.querySelector('#find-results [data-key="media:group"]'));
  await page.waitForFunction(() => !document.querySelector('#find-form').classList.contains('is-busy'));
  assert.doesNotMatch(await page.evaluate(() => localStorage.getItem('whatsbackup-find') || ''), /Sam/);
  await click('#find-results [data-key="media:group"]');
  await click('#lb-people');
  await click('#people [data-act="clear"]');
  await click('#people [data-act="erase"]');
  await page.waitForSelector('#people-intro', { visible:true });
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(errors, []);
});

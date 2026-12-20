'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-citations-'));
process.env.WB_HOME = home;
process.env.WB_NO_WHATSAPP = '1';
delete process.env.WA_CLOUD_DIR;
const store = require('../src/store');
const messages = require('../src/messages');
const labels = require('../src/ai/store');
const { identifiers, context } = require('../src/mcp/context');
const ts = Date.parse('2026-12-15T12:00Z');
const chatId = '111@c.us';
const chatName = 'Café Sunrise';
const gemini = 'gemini_fixture-url-token';
const publicGeminiId = identifiers().external('media:' + gemini);
let server, base, topic, album;

before(async () => {
  store.ensureDirs();
  require('../src/settings').write({ setupComplete: true, uiStartView: 'media' });
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvMbAAAAABJRU5ErkJggg==';
  fs.writeFileSync(path.join(require('../src/config').IMAGES_DIR, 'fruit.png'), Buffer.from(png, 'base64'));
  const image = { ts, kind: 'image', dir: 'in', chat: 'Gemini', source: 'gemini',
    filename: 'fruit.png', serve: '/media/images/fruit.png', caption: 'Apricots' };
  store.addRecord({ ...image, id: gemini });
  store.addRecord({ ...image, id: 'hidden' });
  store.hide(['hidden']);
  labels.putLabel({ kind: 'image', refId: gemini, contentHash: 'hash', label: { caption: 'Fruit' } });
  messages.addMany([
    { id: 'hello', chatId, chatName, ts, body: 'Saved words' },
    { id: 'private', chatId, chatName, ts, body: 'Not a citation', mediaId: 'hidden' },
  ]);
  messages.upsertContacts([{ id: chatId, name: chatName }, { id: 'alone', name: '<b>Fixture</b>', number: '3212345678' }]);
  [topic] = labels.putTopics(chatId, [{ title: 'Breakfast', fromTs: ts, toTs: ts }]);
  album = labels.createGroup({ kind: 'media', name: 'Breakfast' });
  labels.setMember('image', gemini, album);
  server = require('../src/web')().listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});

after(() => {
  server?.close();
  server?.closeAllConnections();
  messages.close();
  fs.rmSync(home, { recursive: true, force: true });
});

const resolve = (id, headers = {}, extra = {}) => fetch(base + '/api/find/citation', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers },
  body: JSON.stringify({ id, ...extra }),
});

test('a local citation opens an existing item without a search, including aliases after restarting', async () => {
  assert.ok(!publicGeminiId.includes(gemini));
  for (const [id, expected] of [
    [publicGeminiId, { type: 'media', id: gemini }],
    ['message:hello', { type: 'message', id: 'hello', chat: chatName, chatId, ts }],
    ['chat:' + chatId, { type: 'chat', id: chatId, chatId, title: chatName }],
    ['topic:' + topic, { type: 'topic', id: topic, chatId, fromTs: ts }],
    ['album:' + album, { type: 'album', id: album, groupKind: 'media' }],
    ['contact:alone', { type: 'contact', id: 'alone', title: '<b>Fixture</b>', number: '3212345678', hasChat: false }],
  ]) {
    const response = await resolve(id);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.deepEqual(await response.json(), expected);
  }
});

test('references cannot select actions, hidden content, raw Gemini tokens or cross-site access', async () => {
  assert.equal((await resolve('message:hello', { Origin: 'http://127.0.0.1:1' })).status, 403);
  assert.equal((await resolve('message:hello', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await resolve('message:hello', {}, { action: 'run' })).status, 400);
  for (const id of ['https://example.invalid', 'action:run', 'media:' + gemini, null]) assert.equal((await resolve(id)).status, 400);
  for (const id of ['message:private', 'media:hidden', 'media:missing', 'media:wbimg_' + 'f'.repeat(64)]) {
    assert.equal((await resolve(id)).status, 404);
  }
});

// Opt in with WB_TEST_CITATION_CHROME pointing at the packaged chrome.exe.
// Regular builds test the API before Chromium has been downloaded.
if (process.env.WB_TEST_CITATION_CHROME) test('dashboard opens a real citation on startup and on hash change', async () => {
  const browser = await require('puppeteer').launch({ executablePath: process.env.WB_TEST_CITATION_CHROME, headless: true });
  try {
    const page = await browser.newPage();
    const unexpected = [], errors = [];
    await page.setRequestInterception(true);
    page.on('request', req => {
      const url = new URL(req.url());
      if (url.protocol === 'data:' || url.protocol === 'blob:') return req.continue();
      if (url.origin !== base || (req.method() !== 'GET' && url.pathname !== '/api/find/citation')) {
        unexpected.push(url.pathname);
        return req.abort();
      }
      return req.continue();
    });
    page.on('pageerror', err => errors.push(err.message));
    const { link } = context({ port: server.address().port, ids: identifiers() });
    await page.goto(link('media:' + gemini));
    await page.waitForSelector('#lightbox:not(.hidden) img[src="/media/images/fruit.png"]', { timeout: 8000 });
    assert.ok(!page.url().includes(gemini));
    await page.goto(link('message:hello'));
    await page.waitForSelector('#thread-body .search-hit[data-message-id="hello"]', { timeout: 8000 });
    await page.goto(link('album:' + album));
    await page.waitForFunction('document.body.dataset.view === "media" && F.album !== ""', { timeout: 8000 });
    await page.goto(link('contact:alone'));
    await page.waitForFunction(() => document.getElementById('find-status').textContent.includes('3212345678'), { timeout: 8000 });
    assert.equal(await page.$('#find-status b'), null);
    await page.goto(link('action:run'));
    await page.waitForFunction(() => document.getElementById('workspace-toast').textContent.includes('unavailable'), { timeout: 8000 });
    assert.equal(new URL(page.url()).origin, base);
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
  } finally { await browser.close(); }
});

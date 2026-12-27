'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');

if (process.env.WB_TEST_CITATION_CHROME) test('Search follows the archive and shows each result once, including after an AI check', async t => {
  const home = process.env.WB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-find-screen-'));
  process.env.WB_NO_WHATSAPP = '1';
  delete process.env.WA_CLOUD_DIR;
  let server, browser;
  t.after(async () => {
    await browser?.close();
    server?.close();
    server?.closeAllConnections();
    require('../src/messages').close();
    assert.ok(path.basename(home).startsWith('wb-find-screen-'));
    fs.rmSync(home, { recursive: true, force: true });
  });
  const store = require('../src/store'), settings = require('../src/settings');
  store.ensureDirs();
  settings.write({ setupComplete: true, uiStartView: 'search', aiEnabled: false, aiProvider: 'demo', aiModel: 'demo' });
  server = require('../src/web')().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  browser = await require('puppeteer').launch({ executablePath: process.env.WB_TEST_CITATION_CHROME, headless: true });
  const page = await browser.newPage(), errors = [], searches = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', request => {
    if (['/api/find', '/api/find/assistant'].includes(new URL(request.url()).pathname)) searches.push(JSON.parse(request.postData()));
  });
  const visible = selector => page.waitForSelector(selector, { visible: true });
  const shortcuts = () => page.$$eval('.browse-types button:not([hidden])', buttons => buttons.map(b => b.textContent));
  const results = () => page.$$eval('#find-results [data-key]', nodes => nodes.map(n => n.dataset.key).sort());
  await page.goto(base);
  await visible('#desk-empty');
  await page.evaluate(() => window.Find.refresh());
  assert.deepEqual(await shortcuts(), []);
  assert.ok(await page.$('#find-ai-wrap[hidden]'));
  assert.ok(await page.$('#find-mic.hidden'));

  const now = Date.now();
  require('../src/messages').addMessage({ id: 'boat', chatId: 'travel', chatName: 'Travel', ts: now, body: 'Harbour ferry' });
  await page.evaluate(() => loadState());
  await visible('[data-desk="conversations"]');
  assert.deepEqual(await shortcuts(), ['Open conversations']);
  assert.ok(await page.$('#desk-empty[hidden]'));
  for (const name of ['Map', 'Schedule']) {
    store.addRecord({ id: name, filename: name + '.pdf', docName: 'Harbour ' + name + '.pdf', kind: 'document', ts: now, dir: 'in', source: 'whatsapp' });
  }
  await page.evaluate(() => loadItems(true));
  await visible('[data-browse="document"]');
  assert.deepEqual(await shortcuts(), ['Documents']);
  await page.focus('#find-q');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.browse), 'document');
  await page.type('#find-q', 'Harbour');
  await visible('#find-results .find-best');
  const all = await results();
  assert.equal(all.length, 3);
  assert.equal(new Set(all).size, 3);
  assert.equal(await page.$('#find-understood .find-tag'), null);
  await page.click('#find-tabs [data-tab="document"]');
  assert.equal((await results()).length, 2);
  await page.click('#find-tabs [data-tab="all"]');
  assert.deepEqual(await results(), all);

  settings.write({ aiEnabled: true, aiConsent: true });
  await page.evaluate(() => window.Find.refresh());
  await visible('#find-ai');
  await page.click('#find-ai');
  await page.click('#find-ai');
  await visible('#find-form:not(.is-busy)');
  assert.ok(searches.length && searches.every(s => !s.ai), 'typing and changing the preference stay local');
  await page.click('#find-go');
  await visible('.find-best .find-badge');
  assert.ok(searches.some(s => s.ai));
  assert.deepEqual(await results(), all);
  assert.deepEqual(errors, []);
});

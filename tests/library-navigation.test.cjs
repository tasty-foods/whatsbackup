'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');

if (process.env.WB_TEST_CITATION_CHROME) test('Library controls keep a narrow window navigable and preserve selected files across filters', async () => {
  const home = process.env.WB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-library-controls-'));
  process.env.WB_NO_WHATSAPP = '1';
  delete process.env.WA_CLOUD_DIR;
  let server, browser;
  const errors = [];
  try {
    const store = require('../src/store');
    store.ensureDirs();
    require('../src/settings').write({ setupComplete: true, uiStartView: 'media' });
    require('../src/library').saveView('Cloud files', { backup: 'cloud' });
    store.addRecord({ id: 'photo', sample: true, filename: 'Pier.jpg', kind: 'image', ts: Date.now(), dir: 'in', source: 'whatsapp' });
    store.addRecord({ id: 'voice', sample: true, filename: 'Directions.ogg', kind: 'voice', ts: Date.now() - 5000, dir: 'in', source: 'whatsapp' });
    store.addRecord({ id: 'doc', filename: 'Timetable.pdf', kind: 'document', mimetype: 'application/pdf', ts: Date.now() - 9000, dir: 'in', source: 'whatsapp' });
    server = require('../src/web')().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    browser = await require('puppeteer').launch({ executablePath: process.env.WB_TEST_CITATION_CHROME, headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => errors.push(error.message));
    await page.setRequestInterception(true);
    const mark = fs.readFileSync(path.join(__dirname, '../public/wb-monogram.svg'));
    let retries = 0;
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.protocol === 'data:' || url.protocol === 'blob:') return request.continue();
      if (url.origin !== base) { errors.push(url.origin); return request.abort(); }
      if (url.pathname.startsWith('/api/thumbnail/')) return request.respond({ contentType: 'image/svg+xml', body: mark });
      if (url.pathname === '/api/content/search' && !retries++) return request.respond({ status: 503, body: 'Offline' });
      return request.continue();
    });
    const click = async selector => {
      await page.waitForSelector(selector, { visible: true });
      await page.click(selector);
    };
    const tiles = () => page.$$eval('#gallery .tile', items => items.map(item => item.dataset.id).sort());
    const fits = async selector => {
      const box = await page.$eval(selector, e => {
        const rect = e.getBoundingClientRect();
        return { left: rect.left, right: rect.right, width: innerWidth, content: e.scrollWidth, panel: e.clientWidth };
      });
      assert.ok(box.left >= 0 && box.right <= box.width && box.content <= box.panel, selector + ' ' + JSON.stringify(box));
    };
    const snap = async name => {
      if (process.env.WB_CONVO_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.WB_CONVO_SCREENSHOTS, 'library-' + name + '.png') });
    };
    await page.setViewport({ width: 1024, height: 740 });
    await page.goto(base);
    await page.waitForSelector('.tile[data-id="photo"]', { visible: true });
    await fits('#media-toolbar');
    await snap('toolbar');
    assert.ok(await page.$('#f-backup:disabled'));
    await click('#saved-views button');
    assert.equal(await page.$('#gallery .tile'), null);
    await click('#empty [data-library-action="clear-backup"]');
    assert.deepEqual(await tiles(), ['doc', 'photo', 'voice']);
    for (const category of ['photos', '']) {
      await click('[data-v="search"]');
      await click('[data-browse="document"]');
      assert.deepEqual(await tiles(), ['doc']);
      assert.ok(await page.$('#kind [data-kind="files"][aria-pressed="true"]'));
      await click('#kind [data-kind="' + category + '"]');
      assert.deepEqual(await tiles(), category ? ['photo'] : ['doc', 'photo', 'voice']);
      assert.equal(await page.$eval('#f-exact', n => n.value), '');
    }
    await click('#select-mode');
    await click('.tile[data-id="photo"] .tile-open');
    assert.ok(await page.$('.tile[data-id="photo"] input:checked'));
    await click('#kind [data-kind="files"]');
    assert.match(await page.$eval('#selection-count', n => n.textContent), /1 outside this view/);
    await click('#select-all');
    assert.match(await page.$eval('#selection-count', n => n.textContent), /3 selected/);
    await click('#selection-location');
    await fits('#selection-paths');
    await page.keyboard.press('Escape');
    await click('#selection-reset');
    assert.equal(await page.$eval('#selection-export', n => n.disabled), true);
    await click('#selection-clear');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'select-mode');
    await page.setViewport({ width: 390, height: 800 });
    await fits('#media-toolbar');
    await click('#filters-open');
    await page.select('#f-exact', 'voice');
    assert.deepEqual(await tiles(), ['voice']);
    await page.select('#document-type', 'pdf');
    assert.deepEqual(await tiles(), ['doc']);
    await page.select('#f-exact', 'voice');
    assert.deepEqual(await tiles(), ['voice']);
    await page.select('#f-exact', 'image');
    assert.ok(await page.$('.tile[data-id="photo"]'));
    assert.ok(await page.$('#kind [data-kind="photos"][aria-pressed="true"]'));
    await click('.library-search-options > summary');
    await fits('#filterbar');
    await snap('filters');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'filters-open');
    await click('#kind [data-kind="files"]');
    assert.ok(await page.$('.tile[data-id="voice"]'));
    await page.select('#library-source', 'gmail');
    await click('#empty [data-library-action="all-sources"]');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'library-source');
    await click('#library-view');
    await fits('#library-menu');
    await snap('view');
    await page.select('#f-sort', 'old');
    await click('#library-menu [data-layout="list"]');
    await page.waitForSelector('html[data-layout="list"]');
    await click('#save-view');
    await click('#save-view-cancel');
    await page.waitForFunction(() => document.activeElement.id === 'library-view');
    await page.type('#search', 'no such file');
    await page.keyboard.press('Enter');
    await click('#empty [data-library-action="retry"]');
    await click('#empty [data-library-action="clear"]');
    assert.deepEqual(await tiles(), ['doc', 'photo', 'voice']);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server?.close();
    server?.closeAllConnections();
    require('../src/messages').close();
    assert.ok(path.basename(home).startsWith('wb-library-controls-'));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

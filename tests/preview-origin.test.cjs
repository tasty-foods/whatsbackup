'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');

// Real file and message indexes in a throwaway archive, with no account or phone.
const home = process.env.WB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-preview-origin-'));
process.env.WB_NO_WHATSAPP = '1';
delete process.env.WA_CLOUD_DIR;
const messages = require('../src/messages');
const origin = { id: 'photo', chatId: '12025550151@c.us', chatName: 'Boat club', ts: Date.UTC(2026, 6, 15, 11) };
// WhatsApp timestamps can tie. A time-only jump would select this message instead.
const neighbour = { ...origin, id: 'a-neighbour', body: 'Where is the meeting point?' };
const unlinked = ['orphan', 'mismatch', 'revoked', 'gmail'];
let server, base;

before(async () => {
  const store = require('../src/store');
  store.ensureDirs();
  require('../src/settings').write({ setupComplete: true, uiStartView: 'media' });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const rows = [neighbour];
  for (const [index, id] of [origin.id, ...unlinked].entries()) {
    const filename = id + '.png';
    const serve = '/media/images/' + filename;
    const ts = origin.ts - index * 1000;
    fs.writeFileSync(path.join(home, 'media', 'images', filename), png);
    store.addRecord({ id, ts, filename, serve, kind: 'image', source: id === 'gmail' ? 'gmail' : 'whatsapp',
      dir: 'in', chat: origin.chatName, caption: id === origin.id ? 'Boathouse map' : id, size: png.length });
    if (id !== 'orphan') rows.push({ ...origin, id, ts, type: 'image', body: 'Saved photo',
      mediaId: id === 'mismatch' ? 'different' : id, mediaKind: 'image', mediaServe: serve });
  }
  messages.addMany(rows);
  messages.markRevoked('revoked');
  server = require('../src/web')().listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});

after(() => {
  server?.close();
  server?.closeAllConnections();
  messages.close();
  assert.equal(path.dirname(home), os.tmpdir());
  assert.ok(path.basename(home).startsWith('wb-preview-origin-'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('preview locations return only an exact, available WhatsApp origin on request', async () => {
  const where = async (id, query = '?origin=1') => {
    const response = await fetch(base + '/api/media/' + id + '/where' + query);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const result = await response.json();
    assert.equal(result.local, path.join(home, 'media', 'images', id + '.png'));
    return result.origin;
  };
  assert.deepEqual(await where(origin.id), origin);
  assert.equal(await where(origin.id, ''), undefined, 'ordinary file actions omit conversation details');
  for (const id of unlinked) assert.equal(await where(id), undefined, id);
});

if (process.env.WB_TEST_CITATION_CHROME) test('preview opens the exact message and Back returns to Library or Search', async () => {
  const browser = await require('puppeteer').launch({ headless: true, executablePath: process.env.WB_TEST_CITATION_CHROME });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(6500);
    await page.setViewport({ width: 1100, height: 760 });
    const errors = [];
    let missing = false;
    page.on('pageerror', error => errors.push(error.message));
    await page.setRequestInterception(true);
    page.on('request', request => {
      const url = new URL(request.url());
      if (['data:', 'blob:'].includes(url.protocol)) return request.continue();
      if (url.origin !== base) { errors.push('External request'); return request.abort(); }
      // The index knew the message when preview opened, but the thread no longer has it.
      if (missing && url.pathname === '/api/thread') {
        return request.respond({ contentType: 'application/json', body: JSON.stringify([neighbour]) });
      }
      return request.continue();
    });
    const click = async selector => {
      await page.waitForSelector(selector, { visible: true });
      await page.click(selector);
    };
    const details = '#lb-meta .file-location-card details';
    const tile = id => '#gallery [data-id="' + id + '"] .tile-open';
    const recent = '#desk-strip [data-recent][title="Boathouse map"]';
    const highlighted = () => page.$$eval('#thread-body .bubble:is(.search-hit,.hl)', rows => rows.map(row => row.dataset.messageId));
    await page.goto(base);
    await click(tile(origin.id));
    await page.waitForSelector('#lb-original', { visible: true });
    assert.equal(await page.$eval('#lb-original', el => el.textContent), 'Show original message');
    assert.equal(await page.$eval(details, el => el.open), false);
    await click(details + ' summary');
    await page.waitForSelector(details + ' .file-action-buttons button', { visible: true });
    assert.equal(path.basename(await page.$eval(details + ' input', el => el.value)), 'photo.png');
    await click('#lb-original');
    await page.waitForSelector('#lightbox', { hidden: true });
    await page.waitForSelector('#view-convo .bubble.search-hit', { visible: true });
    assert.equal(await page.$eval('#thread-head .th-name', el => el.textContent), origin.chatName);
    assert.deepEqual(await highlighted(), [origin.id]);
    await click('#workspace-back');
    await page.waitForSelector('body[data-view="media"] #gallery', { visible: true });
    await click(tile('gmail'));
    await page.waitForSelector(details + ' summary', { visible: true });
    assert.equal(await page.$('#lb-original'), null, 'previous shortcut must not leak into imported files');
    await click('#lb-close');
    await click('[data-v="search"]');
    await click(recent);
    await page.waitForSelector('#lb-original', { visible: true });
    missing = true;
    await click('#lb-original');
    await page.waitForSelector('#view-convo .bubble[data-message-id="a-neighbour"]', { visible: true });
    await page.waitForFunction(() => /message is unavailable/.test(document.getElementById('workspace-toast').textContent));
    assert.deepEqual(await highlighted(), [], 'do not highlight a different message from the same second');
    await click('#workspace-back');
    await page.waitForSelector('body[data-view="search"] ' + recent, { visible: true });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

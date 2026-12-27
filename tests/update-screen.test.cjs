'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

if (process.env.WB_TEST_CITATION_CHROME) test('one update button in App checks, protects unsaved settings and confirms before restarting', async t => {
  const home = process.env.WB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-update-screen-'));
  process.env.WB_NO_WHATSAPP = '1';
  delete process.env.WA_CLOUD_DIR;
  let browser, server;
  t.after(async () => {
    await browser?.close();
    server?.close();
    server?.closeAllConnections();
    require('../src/messages').close();
    assert.ok(path.basename(home).startsWith('wb-update-screen-'));
    fs.rmSync(home, { recursive: true, force: true });
  });
  require('../src/store').ensureDirs();
  require('../src/settings').write({ setupComplete: true, uiStartView: 'search' });
  server = require('../src/web')().listen(0, '127.0.0.1');
  await once(server, 'listening');
  browser = await require('puppeteer').launch({ executablePath: process.env.WB_TEST_CITATION_CHROME, headless: true });
  const page = await browser.newPage(), errors = [], confirmations = [];
  let approve = false;
  page.on('dialog', dialog => {
    confirmations.push(dialog.message());
    return approve ? dialog.accept() : dialog.dismiss();
  });
  page.setDefaultTimeout(7000);
  page.on('pageerror', e => errors.push(e.message));
  await page.evaluateOnNewDocument(() => {
    const update = { packaged: true, current: '1.0.0', status: 'idle' };
    window.installCount = 0;
    window.desktop = {
      available: true, info: async () => ({ version: update.current, packaged: true }), keyphone: async () => ({ paired: false }),
      updateStatus: async () => ({ ...update }),
      checkUpdates: async () => Object.assign(update, { status: 'ready', version: '1.1.0' }),
      installUpdate: async () => { window.installCount++; update.status = 'installing'; return true; },
    };
  });
  const click = async selector => { await page.waitForSelector(selector, { visible: true }); await page.click(selector); };
  await page.goto('http://127.0.0.1:' + server.address().port);
  await click('#open-settings');
  await click('#settab-app');
  await click('#btn-check-updates');
  await page.waitForSelector('#btn-check-updates.ready');
  const installButtons = () => page.$$eval('#setpane-app button', buttons => buttons.filter(b => /install/i.test(b.textContent)).map(b => b.textContent));
  assert.deepEqual(await installButtons(), ['Install 1.1.0 and restart']);
  await click('#settab-storage');
  await page.type('#set-cloudRoot', 'C:\\Test');
  await click('#settab-app');
  await click('#btn-check-updates');
  await page.waitForSelector('#settings-discard', { visible: true });
  assert.equal(await page.evaluate(() => window.installCount), 0);
  assert.equal(confirmations.length, 0);
  await click('#settings-discard');
  await page.setViewport({ width: 900, height: 640 });
  await page.waitForSelector('#update-btn.ready', { visible: true });
  await click('#update-btn');
  assert.equal(confirmations.length, 1);
  assert.equal(await page.evaluate(() => window.installCount), 0);
  approve = true;
  await click('#update-btn');
  await page.waitForSelector('#btn-check-updates.busy:disabled');
  assert.equal(confirmations.length, 2);
  assert.equal(await page.evaluate(() => window.installCount), 1);
  assert.deepEqual(errors, []);
});

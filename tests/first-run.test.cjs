'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { once } = require('node:events');

// Same opt-in Chromium as the other dashboard journeys. Exercise the actual
// settings writer in a disposable home. No phone, accounts or real QR codes.
if (process.env.WB_TEST_CITATION_CHROME) test('First run and returning to the WhatsApp code', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-first-run-'));
  process.env.WB_HOME = home;
  process.env.WB_NO_WHATSAPP = '1';
  delete process.env.WA_CLOUD_DIR;
  let server, browser;
  try {
    require('../src/store').ensureDirs();
    const settings = require('../src/settings');
    server = require('../src/web')().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    browser = await require('puppeteer').launch({ executablePath: process.env.WB_TEST_CITATION_CHROME, headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    let state = { status:'qr', qr:'/wb-monogram.svg', counts:{ images:0, videos:0, total:0 }, health:{ ok:true } };
    await page.setRequestInterception(true);
    page.on('request', req => {
      const url = new URL(req.url());
      if (url.protocol === 'data:' || url.protocol === 'blob:') return req.continue();
      if (url.origin !== base) { errors.push('Unexpected external request'); return req.abort(); }
      if (url.pathname === '/api/state') return req.respond({ contentType:'application/json', body:JSON.stringify(state) });
      return req.continue();
    });
    const visible = selector => page.waitForSelector(selector, { visible:true });
    const hidden = selector => page.waitForSelector(selector, { hidden:true });
    const focused = selector => page.waitForFunction(sel => document.activeElement.matches(sel), {}, selector);
    const fits = () => page.$eval('#wizard', el => el.scrollWidth <= el.clientWidth);
    const setup = async () => {
      await page.goto(base);
      await focused('[data-step=welcome] h1');
      assert.ok(await fits());
      assert.equal(await page.$eval('#wz-consent-next', el => el.disabled), true);
      await page.keyboard.press('Tab');
      await focused('#wz-consent');
      await page.keyboard.press('Space');
      await page.click('#wz-consent-next');
      await visible('#wz-archive[aria-current=step]');
      assert.equal(settings.read().consentAccepted, true);
    };
    await page.setViewport({ width:390, height:680 });
    await setup();
    await focused('[data-step=storage] h1');
    await page.click('[name=wz-loc][value=custom]');
    await page.click('#wz-storage-next');
    await focused('#wz-media-root[aria-invalid=true]');
    assert.equal(settings.read().setupComplete, false);
    await page.click('[name=wz-loc][value=default]');
    await hidden('#wizard-error');
    await page.click('#wz-cloud-options summary');
    assert.ok(await fits());
    assert.equal(await page.$eval('#wz-mirror', el => el.disabled), true);
    await page.click('#wz-storage-next');
    await focused('[data-step=startup] h1');
    await visible('#wz-options[aria-current=step]');
    await page.click('[data-step=startup] .wz-back');
    await focused('[data-step=storage] h1');
    await page.click('#wz-storage-next');
    await visible('#wz-later');
    await page.click('#wz-convos + .switch');
    await page.click('#wz-later');
    await hidden('#wizard');
    assert.equal(settings.read().captureConversations, false);
    assert.equal(settings.read().setupComplete, true);
    assert.equal(settings.read().mirrorImages, false);
    await page.setViewport({ width:1100, height:720 });
    await page.evaluate(() => setView('search'));
    await visible('#status-qr');
    await page.click('#status-qr');
    await focused('#link-title');
    await visible('#qrwrap img');
    await hidden('#status-qr');
    await page.click('#link-toggle');
    await visible('#link-toggle[aria-expanded=false]');
    assert.equal(await page.$('#qrwrap img'), null);
    await page.evaluate(() => openSettingsTab('connection'));
    await visible('#btn-show-qr');
    // A QR shortcut must not discard changes from another Settings tab.
    await page.evaluate(() => { settingsDirty.add('mediaRoot'); });
    await page.click('#btn-show-qr');
    await visible('#settings-discard');
    await page.evaluate(() => clearDirty());
    await page.click('#btn-show-qr');
    await hidden('#settings');
    await focused('#link-title');
    await visible('#qrwrap img');
    await page.click('#link-toggle');
    await page.evaluate(() => loadState());
    assert.equal(await page.$('#qrwrap img'), null);
    await page.click('#link-toggle');
    await visible('#qrwrap img');
    state = { ...state, qr:null, status:'disconnected' };
    await page.evaluate(() => loadState());
    await visible('#link-settings');
    assert.equal(await page.$('#qrwrap img'), null);
    state.status = 'ready';
    await page.evaluate(() => loadState());
    await hidden('#link');

    // A direct link request starts in Library. A code can be late, and
    // choosing Link later during the wait must keep the next code hidden.
    state.status = 'starting';
    settings.write({ setupComplete:false, consentAccepted:false });
    await setup();
    await page.click('#wz-storage-next');
    await visible('#wz-later');
    await page.click('#wz-finish');
    await focused('#link-title');
    assert.match(await page.$eval('#link-status', el => el.textContent), /Waiting/);
    await page.click('#link-toggle');
    await visible('#link-toggle[aria-expanded=false]');
    state = { ...state, status:'qr', qr:'/wb-monogram.svg' };
    await page.evaluate(() => loadState());
    assert.equal(await page.$('#qrwrap img'), null);
    await page.click('#link-toggle');
    await visible('#qrwrap img');
    await page.setViewport({ width:390, height:680 });
    assert.ok(await page.$eval('#link', el => el.scrollWidth <= el.clientWidth));
    await page.setViewport({ width:1100, height:720 });

    // No code to wait for in archive-only mode.
    state = { ...state, status:'disconnected', link:{ disabled:true } };
    settings.write({ setupComplete:false, consentAccepted:false });
    await setup();
    await page.click('#wz-storage-next');
    await visible('#wz-finish');
    await hidden('#wz-later');
    assert.equal(await page.$eval('#wz-finish', el => el.textContent), 'Open archive');
    await page.click('#wz-finish');
    await hidden('#wizard');
    await hidden('#link');

    // A real migration must always get a fresh replacement decision, even
    // when the user visits the next step and then returns.
    settings.write({ setupComplete:false, consentAccepted:false });
    await page.evaluateOnNewDocument(() => {
      window.calls = [];
      window.desktop = {
        available:true,
        info:async () => ({ oldInstall:{ path:'earlier', images:3, records:5, messages:7 } }),
        migrate:async options => {
          window.calls.push(options?.force === true);
          return options?.force
            ? { ok:true, complete:false, message:'Some messages did not copy.' }
            : { needsConfirm:true, existing:{ records:1 }, incoming:{ records:5 } };
        },
      };
    });
    await setup();
    await page.click('#wz-import-go');
    await focused('#wz-import-skip');
    await page.click('#wz-import-skip');
    await page.click('[data-step=storage] .wz-back');
    await page.click('#wz-import-go');
    await focused('#wz-import-skip');
    assert.deepEqual(await page.evaluate(() => window.calls), [false, false]);
    await page.click('#wz-import-go');
    await hidden('#wz-import-skip');
    assert.match(await page.$eval('#wz-import-status', el => el.textContent), /did not copy/);
    assert.deepEqual(await page.evaluate(() => window.calls), [false, false, true]);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server?.close();
    server?.closeAllConnections();
    require('../src/messages').close();
    fs.rmSync(home, { recursive:true, force:true });
  }
});

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { once } = require('node:events');

// Use the same opt-in, headless Chromium as the other dashboard checks.
// Always run a temporary archive and stub every device and import.
if (process.env.WB_TEST_CITATION_CHROME) test('Home separates message sources, media copies and recent file origins', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-home-test-'));
  process.env.WB_HOME = temp;
  process.env.WB_NO_WHATSAPP = '1';
  delete process.env.WA_CLOUD_DIR;
  let server, browser;
  try {
    require('../src/store').ensureDirs();
    require('../src/settings').write({ setupComplete: true, uiStartView: 'media' });
    server = require('../src/web')().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    browser = await require('puppeteer').launch({ executablePath: process.env.WB_TEST_CITATION_CHROME, headless: true });
    const page = await browser.newPage();
    const problems = [];
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => problems.push(error.message));
    const ts = Date.now();
    const items = [
      { kind: 'voice', chat: 'Mira Cohen', filename: 'audio.ogg' },
      { kind: 'image', source: 'keyphone', chat: 'Keyphone', originalFilename: 'WhatsBackUp logo.png', filename: 'logo.png' },
      { kind: 'document', source: 'gmail', docName: 'Studio invoice.pdf', filename: 'doc.pdf' },
      { kind: 'audio', chat: 'Book club', filename: 'audio.mp3' },
    ].map((item, i) => ({ id: 'home-' + i, ts: ts - (i + 1) * 180000, dir: 'in', ...item }));
    const wa = { status: 'ready', me: 'Ari Weiss', counts: { total: items.length, images: 1, videos: 0 },
      health: { ok: true, lastCaptureAt: ts - 180000 }, backfill: { lastImportAt: ts - 86400000 } };
    let cloud = { total: items.length, onCloud: items.length, configured: true, available: true, root: 'P:\\Photos and files', onlyHere: 0, unknown: 0 };
    const thumbnail = fs.readFileSync(path.join(__dirname, '../public/wb-monogram.svg'));
    await page.setRequestInterception(true);
    page.on('request', r => {
      const url = new URL(r.url());
      if (url.protocol === 'blob:' || url.protocol === 'data:') return r.continue();
      if (url.origin !== base) { problems.push('Unexpected external request'); return r.abort(); }
      const json = data => r.respond({ contentType: 'application/json', body: JSON.stringify(data) });
      if (url.pathname === '/api/state') return json(wa);
      if (url.pathname === '/api/list') return json(items);
      if (url.pathname === '/api/backup/status') return cloud ? json(cloud) : r.respond({ status: 503 });
      if (url.pathname === '/api/contacts/directory') return json([]);
      if (url.pathname === '/api/keyphone/photos') return json({ revision: 'none', items: [] });
      if (url.pathname.startsWith('/api/thumbnail/')) return r.respond({ contentType: 'image/svg+xml', body: thumbnail });
      return r.continue();
    });
    await page.evaluateOnNewDocument(ts => {
      window.phoneCalls = [];
      window.phoneState = { paired: true, automatic: true, lastSync: new Date(ts - 60000).toISOString(), messages: 52 };
      window.desktop = {
        available: true,
        info: async () => ({ version: 'test' }),
        pickFolder: async () => 'P:\\Media',
        keyphone: async (action, data) => {
          window.phoneCalls.push(action);
          if (action === 'messages') return Array.from({ length: Math.min(51, 52 - data.offset) }, (_, i) => ({
            Id: 'sample-' + (i + data.offset), Address: '+12025550123', Direction: 'received', Body: 'Hello',
            Time: new Date(ts - 60000 * (i + data.offset)).toISOString()
          }));
          if (action !== 'state') throw Error('Unexpected phone action');
          return window.phoneState;
        }
      };
    }, ts);
    const capture = async label => {
      if (process.env.WB_HOME_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.WB_HOME_SCREENSHOTS, 'home-' + label + '.png') });
    };
    const show = async width => {
      await page.setViewport({ width, height: 826 });
      await page.waitForFunction(() => document.getElementById('view-overview').offsetHeight > 0);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Home must fit ' + width);
    };
    await page.goto(base);
    await page.click('[data-v=overview]');
    await page.waitForSelector('#ov-phone [data-source-action=keyphone-chat]');
    await page.waitForSelector('#ov-next [data-source-action=whatsapp-chat]');
    await page.waitForSelector('#ov-sweep');
    await page.waitForSelector('.home-file');
    const text = selector => page.$eval(selector, el => el.textContent);
    const labels = await page.$$eval('.home-origin', rows => rows.map(el => el.textContent));
    assert.deepEqual(labels, ['WhatsApp', 'Phone', 'Gmail', 'WhatsApp']);
    assert.doesNotMatch(await text('#home-recent-files'), /Keyphone/);
    assert.equal(await page.$eval('.home-file b', el => el.textContent), 'Mira Cohen');
    assert.match(await text('#ov-phone'), /52 texts/);
    assert.match(await text('#ov-phone'), /Paired/);
    assert.doesNotMatch(await text('#ov-phone'), /Connected/);
    assert.match(await text('#ov-backup'), /All files copied/);
    assert.doesNotMatch(await text('#ov-backup'), /WhatsApp|SMS|Linked/);
    assert.ok((await page.evaluate(() => window.phoneCalls)).every(c => c === 'state'));
    for (const width of [1214, 940, 768, 390]) {
      await show(width);
      await capture(String(width));
    }
    await show(1152);
    const phone = async state => {
      await page.evaluate(state => { Object.assign(window.phoneState, state); SourceOverview.refresh(); }, state);
    };
    await page.focus('#ov-phone [data-source-action=keyphone-chat]');
    await phone({ automatic: false });
    await page.waitForFunction(() => document.getElementById('ov-phone').textContent.includes('Auto backup off'));
    assert.equal(await page.evaluate(() => document.activeElement.dataset.sourceAction), 'keyphone-chat');
    await phone({ automatic: true, failed: true });
    await page.waitForFunction(() => document.getElementById('ov-phone').textContent.includes('Backup failed'));
    await phone({ failed: false, paired: false });
    await page.waitForFunction(() => document.getElementById('ov-phone').textContent.includes('Set up phone'));
    await phone({ paired: true });
    await page.waitForSelector('#ov-phone .home-settings');
    const full = cloud;
    cloud = null;
    await page.evaluate(() => Backup.refresh());
    await page.waitForSelector('#ov-recheck');
    assert.doesNotMatch(await text('#ov-backup'), /All files copied/);
    cloud = { ...full, onCloud: 1, unknown: 2, onlyHere: 1 };
    await page.click('#ov-recheck');
    await page.waitForSelector('#ov-backup progress');
    assert.match(await text('#ov-backup'), /2 unchecked/);
    cloud = { ...cloud, available: false };
    await page.evaluate(() => Backup.refresh());
    assert.match(await text('#ov-backup'), /Offline/);
    assert.match(await text('#ov-backup'), /unchecked/);
    await page.waitForSelector('#ov-local');
    assert.doesNotMatch(await text('#ov-backup'), /All files copied/);
    await page.evaluate(async () => {
      document.documentElement.dataset.theme = 'dark';
      await Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished));
    });
    await capture('offline-dark');
    cloud = { ...cloud, configured: false, root: null };
    await page.evaluate(() => Backup.refresh());
    await page.waitForSelector('#ov-cloud-set');
    // A discarded selection can be chosen again straight from Home.
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.click('#ov-cloud-set');
      await page.waitForSelector('#setpane-storage #cloud-sec #set-cloudRoot:focus', { visible: true });
      await page.waitForFunction(() => document.getElementById('cloud-status').textContent.includes('No cloud folder'));
      assert.equal(await page.$eval('#cloud-sweep', el => el.getClientRects().length), 0);
      assert.equal(await page.$eval('#set-cloudRoot', el => el.value), 'P:\\Media');
      await page.click('#settings-close');
      await page.waitForSelector('#settings-discard', { visible: true });
      await page.click('#settings-discard');
    }

    // One click on a source goes to that source, even towards the bottom of Settings.
    await page.click('#home-connections > summary');
    const gmail = '#ov-connections [data-source-name="Gmail"]';
    await page.waitForSelector(gmail, { visible: true });
    await page.click(gmail);
    const settingsScroll = () => page.$eval('#settings .modal-body', el => el.scrollTop);
    assert.equal(await page.evaluate(() => document.activeElement.closest('.sec')?.id), 'gmail-sec');
    assert.ok(await settingsScroll() > 0);
    await page.click('#settings-close');
    await page.evaluate(() => openSettings());
    assert.equal(await settingsScroll(), 0, 'reopening starts at the top');
    await page.click('.source-shortcuts [data-source-name="Cloud folder"]');
    assert.equal(await page.evaluate(() => document.activeElement.closest('.sec')?.id), 'cloud-sec');
    await page.waitForSelector('#setpane-storage #cloud-sec #set-mirrorImages');
    await page.waitForSelector('#cloud-sec #btn-browse-cloud', { visible: true });
    await capture('cloud-setup');
    assert.equal(await page.$eval('#set-cloudRoot', el => el.value), '', 'discard left the saved path unchanged');
    cloud = full;
    await page.click('#settab-connection');
    await page.click('#settab-storage');
    await page.waitForSelector('#cloud-sec #cloud-sweep:enabled', { visible: true });
    assert.match(await text('#cloud-counts'), /4 backed up/);
    await page.evaluate(() => {
      document.getElementById('settab-capture').hidden = true;
      document.getElementById('settab-connection').focus();
    });
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'settab-storage');
    assert.equal(await settingsScroll(), 0, 'switching sections starts at the top');
    await page.evaluate(() => { document.getElementById('settab-capture').hidden = false; });
    await page.click('#settings-close');
    await page.click('#ov-next [data-source-action=whatsapp-chat]');
    await page.waitForSelector('[data-channel=whatsapp][aria-pressed=true]');
    await page.waitForSelector('#chats [data-source-action=history]', { visible: true });
    await page.focus('#chats [data-source-action=history]');
    wa.status = 'qr';
    await page.evaluate(() => loadState());
    await page.waitForSelector('#chats [data-source-action=link]', { visible: true });
    assert.equal(await page.evaluate(() => document.activeElement.dataset.sourceAction), 'link');
    wa.status = 'ready';
    await page.evaluate(() => loadState());
    await page.waitForSelector('#chats [data-source-action=history]', { visible: true });
    await page.click('#chats [data-source-action=history]');
    await page.waitForSelector('#setpane-history', { visible: true });
    await page.click('#settings-close');
    await page.click('[data-v=overview]');
    await page.click('#ov-phone [data-source-action=keyphone-chat]');
    await page.waitForSelector('[data-channel=sms][aria-pressed=true]');
    assert.deepEqual(problems, []);
  } finally {
    await browser?.close();
    server?.close();
    server?.closeAllConnections();
    require('../src/messages').close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

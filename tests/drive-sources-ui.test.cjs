'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { once } = require('node:events');

// The real dashboard and local HTTP routes, with a disposable archive. Neither
// the source accounts nor the Windows folder chooser are used by this test.
if (process.env.WB_TEST_CITATION_CHROME) test('Sources, connection health and file filters stay in sync', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sources-ui-'));
  process.env.WB_HOME = temp;
  process.env.WB_NO_WHATSAPP = '1';
  delete process.env.WA_CLOUD_DIR;
  let server, browser;
  const screenshots = process.env.WB_HOME_SCREENSHOTS;
  const errors = [], calls = [];
  try {
    const store = require('../src/store');
    store.ensureDirs();
    const settings = require('../src/settings');
    settings.write({ setupComplete: true, uiStartView: 'media', uiTheme: 'cobalt', gmailEnabled: true, googlePhotosEnabled: true, googlePhotosScanHours: 6 });
    const now = Date.now();
    const fixtures = [
      { id: 'mail-pdf', source: 'gmail', kind: 'document', filename: 'receipt.pdf', docName: 'Receipt.pdf' },
      { id: 'mail-image', source: 'gmail', kind: 'image', filename: 'garden.png' },
      { id: 'shared', source: 'pcloud', kind: 'image', filename: 'lake.png', alsoFrom: { gmail: 'Lake.png' } },
      { id: 'other', source: 'dropbox', kind: 'image', filename: 'outside.png' },
    ];
    for (const [i, row] of fixtures.entries()) store.addRecord({
      ...row, ts: now - (i + 1) * 60000, dir: 'in', chat: row.source, size: 256,
      mimetype: row.kind === 'image' ? 'image/png' : 'application/pdf',
      serve: '/media/images/' + row.filename,
    });
    const failed = { saved: 0, images: 0, failed: 1, complete: false, at: now - 60000, finishedAt: now - 55000 };
    const timeline = { enabled: true, status: 'error', hasSavedSession: true, connectionVerified: false,
      lastRun: failed, lastBrowserRun: failed, nextScanAt: now + 840000, lastError: 'Could not read the Google Photos timeline.' };
    t.mock.method(require('../src/google-photos'), 'getState', () => timeline);
    const probe = t.mock.method(require('../src/google-photos'), 'checkLink', async () => false);
    t.mock.method(require('../src/google-photos/picker'), 'checkLink', async () => true);
    t.mock.method(require('../src/google-photos/picker'), 'getState', () => ({ configured: true, linked: true, status: 'linked' }));
    t.mock.method(require('../src/gmail'), 'getState', () => ({ enabled: true, configured: true, hasSavedConnection: true,
      status: 'error', needsReconnect: true, linked: false, lastError: 'Google authorization expired. Connect Gmail again.', lastRun: { ...failed, saved: 2, held: 1 } }));
    const driveState = {};
    const drives = require('../src/drive-import');
    for (const key of Object.keys(drives.sources)) {
      const drive = drives.get(key);
      const state = driveState[key] = { configured: key !== 'dropbox', folder: '', linked: false, syncMinutes: 15 };
      t.mock.method(drive, 'getState', () => state);
      t.mock.method(drive, 'configure', options => {
        if (options.appKey) state.configured = true;
        if (options.minutes !== undefined) state.syncMinutes = options.minutes;
        calls.push([key, 'options', options.minutes ?? options.appKey]);
        return { ok: true };
      });
      t.mock.method(drive, 'start', () => {
        calls.push([key, 'sync']); state.busy = true; state.status = 'scanning';
        state.progress = { total: 7, saved: 2, duplicates: 1, unchanged: 4 };
        return { ok: true };
      });
      t.mock.method(drive, 'stop', () => {
        calls.push([key, 'stop']); state.busy = false; state.status = 'linked';
        state.lastRun = { ...state.progress, cancelled: true, finishedAt: now };
        state.progress = null;
        return { ok: true };
      });
    }
    server = require('../src/web')().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await require('puppeteer').launch({ executablePath: process.env.WB_TEST_CITATION_CHROME, headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', e => errors.push(e.message));
    await page.setViewport({ width: 1224, height: 826 });
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    const logo = fs.readFileSync(path.join(__dirname, '../public/wb-monogram.svg'));
    await page.setRequestInterception(true);
    page.on('request', req => {
      const url = new URL(req.url());
      if (['data:', 'blob:'].includes(url.protocol)) return req.continue();
      if (url.origin !== origin) { errors.push('Unexpected external request to ' + url.origin); return req.abort(); }
      const json = value => req.respond({ contentType: 'application/json', body: JSON.stringify(value) });
      if (url.pathname === '/api/state') return json({ status: 'ready', me: 'Demo Archive', counts: store.counts(), health: { ok: true }, backfill: {} });
      if (url.pathname === '/api/contacts/directory') return json([]);
      if (url.pathname === '/api/keyphone/photos') return json({ revision: 'none', items: [] });
      if (url.pathname.startsWith('/api/thumbnail/') || url.pathname.startsWith('/media/')) return req.respond({ contentType: 'image/svg+xml', body: logo });
      return req.continue();
    });
    await page.exposeFunction('mockDrive', (key, action) => {
      calls.push([key, action]);
      Object.assign(driveState[key], { linked: true, enabled: true, status: 'linked', nextScanAt: now + 900000 },
        action === 'folder' ? { folder: 'P:\\' } : { account: 'demo@example.org' });
      return { ok: true };
    });
    await page.evaluateOnNewDocument(() => {
      window.desktop = {
        available: true, info: async () => ({ version: 'test', packaged: true, paths: {} }),
        getStartup: async () => ({ enabled: false }), hasAiKey: async () => ({}),
        pcloudLinks: async action => ({ connected:true, verified:action === 'check' }),
        keyphone: async () => ({ paired: false }), updateStatus: async () => ({ status: 'idle' }),
        configureGmail: async options => {
          window.googleChangeAttempts = (window.googleChangeAttempts || 0) + 1;
          return options.replace ? { ok: true, changed: true } : { ok: false, confirm: ['Gmail', 'Google Photos Picker', 'Google Drive'] };
        },
        watchFolder: key => window.mockDrive(key, 'folder'), connectDrive: key => window.mockDrive(key, 'connect'),
      };
    });
    const capture = async name => {
      if (!screenshots) return;
      await page.evaluate(() => Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished)));
      await page.screenshot({ path: path.join(screenshots, 'sources-' + name + '.png') });
    };
    const visible = selector => page.waitForSelector(selector, { visible: true });
    const text = selector => page.$eval(selector, el => el.textContent);
    const waitText = (selector, value) => page.waitForFunction((s, v) => document.querySelector(s)?.textContent.includes(v), {}, selector, value);
    const provider = name => '#desk-services [data-provider="' + name + '"]';
    const jump = async (name, key) => {
      await page.click('.source-shortcuts [data-source-name="' + name + '"]');
      await page.waitForFunction(id => document.activeElement.closest('.sec')?.id === id, {}, key + '-sec');
    };
    const button = (key, cmd) => '#' + key + '-sec [data-drive="' + cmd + '"]';
    await page.goto(origin);
    await visible('#connection-button');
    await page.waitForFunction(() => document.documentElement.dataset.palette === 'cobalt');
    await page.click('#connection-button');
    await visible(provider('Gmail'));
    await capture('popover');
    assert.match(await text(provider('Gmail')), /Reconnect/);
    assert.match(await text(provider('Google Photos')), /Timeline scan failed/);
    for (const name of ['pCloud', 'Dropbox', 'Google Drive', 'Backup folder']) await visible(provider(name));
    // The opening health refresh can replace the button between layout and click.
    await page.locator(provider('Google Photos')).click();
    await visible('#gp-browser-details[open]');
    await page.click('#check-sources');
    await waitText('#source-check-status', 'Checked ');
    assert.equal(probe.mock.callCount(), 1);
    await waitText('#source-check-results', 'Timeline scan failed');
    await waitText('#source-check-results', 'Picker access verified');
    await waitText('#source-check-results', 'Reconnect');
    await waitText('#source-check-results', 'pCloud sharing');
    await waitText('#source-check-results', 'Sign-in verified');
    await page.$$eval('#source-check-results button', buttons => buttons.find(b => b.textContent === 'Local drive').click());
    await visible('#set-mediaRoot');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Media folder');
    await page.click('#settab-connection');
    await waitText('#gp-status', 'Could not read');
    await waitText('#gp-picker-connect', 'Switch Picker account');
    assert.equal(await page.$eval('#gp-picker-choose', el => el.classList.contains('primary')), true);
    assert.equal(await page.$eval('#gp-scan', el => el.disabled), false);
    await page.waitForFunction(() => document.querySelector('#set-googlePhotosScanHours').value === '6');
    await Promise.all([
      page.waitForResponse(r => r.url() === origin + '/api/settings' && r.request().method() === 'POST' && r.ok()),
      page.select('#set-googlePhotosScanHours', '0.25'),
    ]);
    assert.equal(settings.read().googlePhotosScanHours, 0.25);
    await capture('timeline');
    await page.click('.source-shortcuts [data-source-name="WhatsApp"]');
    await visible('#conn-status');
    await capture('settings');
    await jump('Photo folder', 'photofolder');
    await visible(button('photofolder', 'folder'));
    await jump('pCloud', 'pcloud');
    await capture('drives');
    await page.click(button('pcloud', 'folder'));
    await waitText('#pcloud-state', 'P:');
    await page.select('#pcloud-interval', '5');
    await visible('#pcloud-interval:enabled');
    await page.click(button('pcloud', 'sync'));
    await waitText('#pcloud-run', '7 checked');
    assert.match(await text('#pcloud-run'), /2 saved.*1 duplicates?.*4 unchanged/);
    await page.click(button('pcloud', 'cancel'));
    await waitText('#pcloud-run', 'Stopped');
    await jump('Google Drive', 'googledrive');
    await page.click(button('googledrive', 'connect'));
    await waitText('#googledrive-state', 'demo@example.org');
    await jump('Dropbox', 'dropbox');
    assert.equal(await page.$eval(button('dropbox', 'connect'), el => el.disabled), true);
    await page.click('#dropbox-sec details summary');
    await page.type('#dropbox-key', 'example123');
    await page.click(button('dropbox', 'save'));
    await visible(button('dropbox', 'connect') + ':enabled');
    await page.click(button('dropbox', 'connect'));
    await waitText('#dropbox-state', 'demo@example.org');
    assert.deepEqual(calls, [['pcloud', 'folder'], ['pcloud', 'options', 5], ['pcloud', 'sync'], ['pcloud', 'stop'],
      ['googledrive', 'connect'], ['dropbox', 'options', 'example123'], ['dropbox', 'connect']]);
    await jump('Gmail', 'gmail');
    await waitText('#gmail-status', 'expired');
    assert.match(await text('#gmail-count'), /2 saved attachments.*1 images?.*1 also found elsewhere/);
    assert.match(await text('#gmail-connect'), /Reconnect/);
    assert.match(await text('#gmail-last'), /1 saved to Library · 1 for review/);
    assert.equal(await page.$('#gmail-enabled'), null);
    for (const value of ['15', '0', '60']) {
      await visible('#gmail-sync-minutes:enabled');
      await Promise.all([
        page.waitForResponse(r => r.url() === origin + '/api/settings' && r.request().method() === 'POST' && r.ok()),
        page.select('#gmail-sync-minutes', value),
      ]);
      assert.equal(settings.read().gmailEnabled, value !== '0');
      assert.equal(settings.read().gmailSyncMinutes, Number(value));
    }
    await capture('gmail');
    await page.click('#gmail-setup summary');
    await page.type('#gmail-client-id', 'changed.apps.googleusercontent.com');
    const prompts = [];
    page.on('dialog', async dialog => {
      prompts.push(dialog.message());
      if (prompts.length === 1) await dialog.dismiss();
      else await dialog.accept();
    });
    await page.click('#gmail-save-client');
    await visible('#gmail-save-client:enabled');
    assert.equal(await page.evaluate(() => window.googleChangeAttempts), 1);
    assert.match(prompts[0], /Gmail, Google Photos Picker, Google Drive/);
    await page.click('#gmail-save-client');
    await waitText('#gmail-client-note', 'Google client saved');
    assert.equal(await page.evaluate(() => window.googleChangeAttempts), 3);
    await page.click('#gmail-setup summary');
    await jump('Gmail', 'gmail');
    const view = '#gmail-sec ::-p-text(View Gmail files)';
    await page.click(view);
    await page.waitForFunction(() => document.querySelector('#library-source').value === 'gmail');
    await visible('.tile[data-id="mail-pdf"]');
    await visible('.tile[data-id="shared"]');
    await visible('.tile[data-id="mail-image"]');
    assert.equal(await page.$('.tile[data-id="other"]'), null);
    await capture('gmail-library');
    // The smallest supported Windows app window. Make sure the popover fits,
    // its rows can be reached and the sticky shortcuts leave the section usable.
    await page.setViewport({ width: 900, height: 600 });
    await page.click('#connection-button');
    await waitText(provider('Dropbox'), 'Awaiting check');
    await waitText(provider('Google Drive'), 'Awaiting check');
    assert.doesNotMatch(await text(provider('pCloud')), /Choose source folder/);
    assert.ok(await page.$eval('#connection-list', el => {
      const rect = el.getBoundingClientRect();
      return rect.bottom <= innerHeight && rect.left >= 0 && el.scrollWidth <= el.clientWidth;
    }));
    await capture('popover-compact');
    await page.click(provider('Dropbox'));
    await visible('#dropbox-sec');
    await waitText('#dropbox-state', 'demo@example.org');
    assert.ok(await page.$eval('#settings .modal-body', el => el.scrollWidth <= el.clientWidth));
    await capture('dropbox-compact');
    await page.click(button('dropbox', 'show'));
    await page.waitForFunction(() => document.querySelector('#library-source').value === 'dropbox');
    await visible('.tile[data-id="other"]');
    assert.equal(await page.$('.tile[data-id="shared"]'), null);
    await page.setViewport({ width: 1224, height: 826 });
    await page.click('[data-v="overview"]');
    await visible('#home-connections > summary');
    await page.click('#home-connections > summary');
    const card = name => '#ov-connections [data-source-name="' + name + '"]';
    for (const name of ['Google Photos', 'Gmail', 'pCloud', 'Google Drive', 'Dropbox']) await visible(card(name));
    const cardText = name => page.$eval(card(name), el => el.closest('article').textContent);
    assert.match(await cardText('Gmail'), /Reconnect/);
    assert.match(await cardText('Google Photos'), /Check timeline/);
    assert.match(await cardText('Google Drive'), /Scheduled/);
    await page.click(card('Google Drive'));
    await page.waitForFunction(() => document.activeElement.closest('.sec')?.id === 'googledrive-sec');
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server?.close();
    server?.closeAllConnections();
    require('../src/messages').close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

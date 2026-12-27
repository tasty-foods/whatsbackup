'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { once } = require('node:events');

// Use the same opt-in browser as the other dashboard tests. The only server
// reachable from the page is the one in this test, on an ephemeral port.
const executablePath = process.env.WB_TEST_CITATION_CHROME;
test('Clean up screens new imports, keeps or skips uncertain files and restores skipped copies offline',
  { skip: !executablePath }, async t => {
    process.env.WB_NO_WHATSAPP = '1';
    delete process.env.WA_CLOUD_DIR;
    const home = process.env.WB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-screen-ui-'));
    const cfg = require('../src/config'), settings = require('../src/settings');
    const store = require('../src/store'), screen = require('../src/import-screen');
    let server, browser;
    t.after(async () => {
      await browser?.close();
      server?.close();
      server?.closeAllConnections();
      screen.close();
      require('../src/cleanup').shutdown();
      require('../src/messages').close();
      assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
      assert.ok(path.basename(home).startsWith('wb-screen-ui-'));
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    });
    assert.equal(cfg.APP_HOME, home);
    assert.equal(cfg.CLOUD_CONFIGURED, false);
    store.ensureDirs();
    settings.write({ setupComplete: true, uiTheme: 'cobalt', uiStartView: 'media', uiReduceMotion: true,
      aiEnabled: false, aiConsent: false, gmailEnabled: false, gmailHoldJunk: true, importScreening: false });
    const nudged = [], indexed = [], errors = [];
    t.mock.method(require('../src/backup'), 'nudge', r => nudged.push(r.id));
    t.mock.method(require('../src/ai'), 'noteNewMedia', r => indexed.push(r.id));
    const gmail = t.mock.method(require('../src/gmail'), 'sync', async () => ({ ok: false }));
    function add(id, originalFilename, meta) {
      const text = originalFilename.endsWith('.txt');
      const content = Buffer.from('Local preview of ' + originalFilename);
      const filename = id + (text ? '.txt' : '.png');
      const record = { id, filename, originalFilename, size: content.length, ts: Date.now(), dir: 'in',
        kind: text ? 'document' : 'image', mimetype: text ? 'text/plain' : 'image/png', source: 'gmail',
        hash: crypto.createHash('sha256').update(content).digest('hex'), ...meta };
      fs.writeFileSync(path.join(text ? cfg.FILES_DIR : cfg.IMAGES_DIR, filename), content);
      assert.ok(store.addRecord(record));
    }
    add('legacy', 'Company logo.png', { gmailAsset: { held: true, reason: 'logo', inlineMessages: 5 } });
    server = require('../src/web')().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await require('puppeteer').launch({ executablePath, headless: true, userDataDir: path.join(home, 'chromium'),
      args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', e => errors.push(e.message));
    await page.setRequestInterception(true);
    page.on('request', req => {
      const url = new URL(req.url());
      if (['blob:', 'data:'].includes(url.protocol)) return req.continue();
      if (url.origin !== origin) return req.abort();
      if (url.pathname === '/api/state') return req.respond({ contentType: 'application/json',
        body: JSON.stringify({ status: 'ready', me: 'Demo', health: { ok: true }, counts: store.counts(), backfill: {} }) });
      if (url.pathname.startsWith('/api/thumbnail/')) return req.respond({ contentType: 'image/svg+xml',
        body: fs.readFileSync(path.join(__dirname, '../public/wb-monogram.svg')) });
      return req.continue();
    });
    const text = selector => page.$eval(selector, el => el.textContent);
    const visible = selector => page.waitForSelector(selector, { visible: true });
    const enter = async () => {
      await page.goto(origin);
      await visible('#connection-button');
      await page.evaluate(() => setView('cleanup'));
      await visible('#cl-import-list input');
      await page.waitForFunction(() => document.querySelector('#cl-skipped-count').textContent.includes('total'));
    };
    const toggle = async value => {
      await page.click('#cl-screen + .switch');
      await page.waitForFunction(value => {
        const check = document.querySelector('#cl-screen');
        return !check.disabled && check.checked === value && document.querySelector('#cl-legacy-hold').hidden === value;
      }, {}, value);
      assert.equal(settings.read().importScreening, value);
      assert.equal(settings.read().aiEnabled, false);
      assert.equal(settings.read().aiConsent, false);
    };
    const layout = async (stage, focus = '#cl-imports') => {
      for (const width of [1200, 900]) {
        await page.setViewport({ width, height: width === 1200 ? 820 : 600 });
        await page.$eval(focus, el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
        const overflow = await page.$$eval('#cl-imports, .cl-import-actions, #cl-import-list, #cl-import-list, .cl-import-row',
          nodes => nodes.filter(n => n.clientWidth && n.scrollWidth > n.clientWidth + 1).map(n => n.id || n.className));
        assert.deepEqual(overflow, [], stage + ' at ' + width + 'px');
        if (process.env.WB_HOME_SCREENSHOTS) await page.screenshot({
          path: path.join(process.env.WB_HOME_SCREENSHOTS, 'import-' + stage + '-' + width + '.png') });
      }
    };
    await enter();
    await page.click('#cl-options');
    await visible('#cl-legacy-hold');
    assert.equal(await page.$eval('#cl-filter-extras', el => el.checked), true);
    for (const value of [false, true]) {
      await page.click('#cl-filter-extras + .switch');
      await page.waitForFunction(() => !document.querySelector('#cl-filter-extras').disabled);
      assert.equal(settings.read().filterImportExtras, value);
      assert.equal(settings.read().importScreening, false);
      assert.equal(settings.read().aiConsent, false);
    }
    assert.equal(await page.$eval('#cl-screen', el => el.checked), false);
    assert.equal(await page.$eval('#cl-skipped', el => el.hidden), true);
    assert.equal(await page.$eval('#cl-import-aside', el => el.hidden), true);
    assert.equal(await text('#cl-trash'), 'Move to Trash');
    await layout('disabled');
    await toggle(true);
    add('event', 'Community flyer.png', { source: 'googledrive',
      importScreen: { action: 'review', evidence: 'ai', reason: 'This may be an event announcement.' } });
    add('bulletin', 'Weekly bulletin.txt', { source: 'dropbox',
      importScreen: { action: 'review', evidence: 'text', reason: 'This looks like a newsletter.' } });
    add('small', 'Signature graphic.png', {
      importScreen: { action: 'skip', evidence: 'metadata', reason: 'Repeated signature graphic.', at: Date.now() } });
    const id = 'gmail_' + '1'.repeat(64), account = 'fixture@example.test';
    const result = await screen.before({ id, account, messageId: 'm1', source: 'gmail', inline: true,
      kind: 'image', name: 'pixel.png', mime: 'image/png', size: 70 });
    assert.equal(result.action, 'skip');
    await enter();
    assert.equal(await page.$eval('#cl-screen', el => el.checked), true);
    assert.equal(await page.$eval('#cl-import-filter', el => el.value), 'import-uncertain');
    const list = await text('#cl-import-list');
    assert.match(list, /Google Drive · AI suggestion/);
    assert.match(list, /Dropbox · Document text/);
    assert.doesNotMatch(list, /Company logo|Signature graphic|pixel\.png/);
    assert.equal(await text('#cl-import-aside'), 'Skip');
    await layout('review');
    // Turning off screening only affects future imports. Existing reviews
    // remain reachable, with selection reset before any further decision.
    await page.click('#cl-import-all');
    await toggle(false);
    await visible('#cl-import-list input[value="event"]');
    assert.equal(await page.$eval('#cl-import-keep', el => el.disabled), true);
    assert.equal(await text('#cl-import-aside'), 'Skip');
    await toggle(true);
    await page.click('#cl-import-list input[value="bulletin"] + .cl-import-preview');
    await visible('#cl-preview[open]');
    await page.waitForFunction(() => document.querySelector('#cl-preview-body').textContent.includes('Local preview of Weekly bulletin.txt'));
    await page.click('#cl-preview button');
    await page.click('#cl-import-list input[value="event"]');
    await page.click('#cl-import-keep');
    await page.waitForFunction(() => document.querySelector('#cl-import-result').textContent.includes('1 kept')
      && !document.querySelector('#cl-import-list').inert);
    assert.equal(store.get('event').importKept, true);
    assert.deepEqual(indexed, ['event']);
    assert.deepEqual(nudged, indexed);
    await page.click('#cl-import-list input[value="bulletin"]');
    await page.click('#cl-import-aside');
    await page.waitForFunction(() => document.querySelector('#cl-history-count').textContent === '3'
      && !document.querySelector('#cl-import-list').inert);
    assert.match(await text('#cl-import-result'), /1 skipped/);
    assert.equal(store.get('bulletin').importScreen.evidence, 'user');
    assert.equal(store.isImportHeld(store.get('bulletin')), true);
    assert.equal(require('../src/cleanup').list().count, 0);
    assert.deepEqual(indexed, ['event']);
    assert.deepEqual(nudged, indexed);
    await toggle(false);
    await page.click('[data-stage="skipped"]');
    await visible('#cl-import-list button');
    assert.match(await text('#cl-skipped-count'), /3 total · 1 before download/);
    await layout('skipped', '#cl-skipped');
    const skippedAction = (name, action) => page.$$eval('#cl-import-list .cl-import-row', (rows, name, action) => {
      const row = rows.find(r => r.querySelector('b').textContent === name);
      const button = [...row.querySelectorAll('button')].find(b => b.textContent === action);
      if (!button || button.disabled) throw Error('Missing action ' + action + ' for ' + name);
      button.click();
    }, name, action);
    await page.click('#cl-import-list input[value="small"] + .cl-import-preview');
    await visible('#cl-preview[open] #cl-preview-img');
    assert.equal(await text('#cl-preview-title'), 'Signature graphic.png');
    await page.click('#cl-preview button');
    for (const [name, key] of [['Signature graphic.png', 'small'], ['Weekly bulletin.txt', 'bulletin']]) {
      await skippedAction(name, 'Keep');
      await page.waitForFunction(name => !document.querySelector('#cl-import-list').inert && !document.querySelector('#cl-import-list').textContent.includes(name), {}, name);
      assert.equal(store.get(key).importKept, true);
      assert.equal(store.isImportHeld(store.get(key)), false);
    }
    assert.deepEqual(indexed, ['event', 'small', 'bulletin']);
    assert.deepEqual(nudged, indexed);
    assert.equal(store.counts().total, 3);
    assert.equal(store.isImportHeld(store.get('legacy')), true);
    await skippedAction('pixel.png', 'Import');
    await page.waitForFunction(() => document.querySelector('#cl-import-list').textContent.includes('Cancel retry'));
    assert.match(await text('#cl-import-result'), /Queued/);
    assert.equal(screen.retries('gmail', account)[0].id, id);
    await skippedAction('pixel.png', 'Cancel retry');
    await page.waitForFunction(() => document.querySelector('#cl-import-list [data-action=recover]')?.textContent === 'Import');
    assert.match(await text('#cl-import-result'), /cancelled/);
    assert.deepEqual(screen.retries('gmail', account), []);
    assert.equal(screen.history().beforeDownload, 1);
    assert.equal(gmail.mock.callCount(), 0);
    assert.deepEqual(errors, []);
  });

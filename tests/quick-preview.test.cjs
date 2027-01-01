'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');

if (process.env.WB_TEST_CITATION_CHROME) test('Local file icons enlarge, video streams only on deliberate hover and releases on exit', async () => {
  const home = process.env.WB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-quick-preview-'));
  process.env.WB_NO_WHATSAPP = '1';
  delete process.env.WA_CLOUD_DIR;
  let server, browser;
  try {
    const store = require('../src/store');
    store.ensureDirs();
    const cfg = require('../src/config');
    require('../src/settings').write({ setupComplete:true, uiStartView:'media', uiVideoPreview:true });
    const clip = path.join(cfg.LOCAL_VIDEO_DIR, 'sample.webm');
    fs.mkdirSync(cfg.LOCAL_VIDEO_DIR, { recursive:true });
    fs.mkdirSync(cfg.FILES_DIR, { recursive:true });
    execFileSync(require('ffmpeg-static'), ['-hide_banner','-loglevel','error','-nostdin','-y','-f','lavfi','-i',
      'testsrc2=size=320x180:rate=10','-t','1','-c:v','libvpx','-threads','1',clip], { windowsHide:true, timeout:20000 });
    fs.writeFileSync(path.join(cfg.FILES_DIR, 'notes.txt'), 'Blue Harbour timetable\nMorning departure at 9 am.');
    for (const [id, filename, kind, mimetype] of [
      ['clip','sample.webm','video','video/webm'],
      ['notes','notes.txt','document','text/plain'],
      ['archive','packing.zip','document','application/zip']
    ]) {
      const file = id === 'clip' ? clip : path.join(cfg.FILES_DIR, filename);
      store.addRecord({ id, kind, filename, mimetype, ts:Date.now(), dir:'in', source:'keyphone',
        size:id === 'archive' ? 4200 : fs.statSync(file).size, serve:'/media/'+(id === 'clip' ? 'videos/' : 'files/')+filename });
    }
    server = require('../src/web')().listen(0, '127.0.0.1');
    await once(server, 'listening');
    browser = await require('puppeteer').launch({ headless:true, executablePath:process.env.WB_TEST_CITATION_CHROME });
    const page = await browser.newPage();
    page.setDefaultTimeout(9000);
    const errors = [], requests = [];
    page.on('pageerror', err => errors.push(err.message));
    page.on('request', req => { if (req.url().includes('/media/videos/')) requests.push(req.url()); });
    const snap = async name => {
      if (process.env.WB_CONVO_SCREENSHOTS) await page.screenshot({ path:path.join(process.env.WB_CONVO_SCREENSHOTS, name+'.png') });
    };
    await page.setViewport({ width:1256, height:840 });
    await page.goto('http://127.0.0.1:'+server.address().port);
    await page.waitForFunction(() => document.querySelector('#gallery .video-still')?.naturalWidth > 10 && Workspace.ready());
    assert.equal(requests.length, 0);
    const playing = selector => page.waitForFunction(s => {
      const v = document.querySelector(s);
      return v && v.muted && !v.paused && v.currentTime > 0 && v.videoWidth > 0;
    }, {}, selector);
    const away = async () => {
      await page.mouse.move(1, 1);
      await page.waitForSelector('#gallery video, .quick-preview', { hidden:true });
      assert.equal(await page.$('#gallery video, .quick-preview'), null);
    };
    await page.hover('.tile[data-id="clip"] .videotile');
    await playing('.tile.previewing video');
    assert.ok(requests.length > 0);
    await away();
    await page.evaluate(() => Workspace.applyPreferences({ uiLayout:'list' }));
    await page.hover('.tile[data-id="notes"] .tile-open');
    await page.waitForFunction(() => document.querySelector('.quick-preview .preview-excerpt')?.textContent.includes('Blue Harbour'));
    await snap('quick-notes');
    await page.keyboard.press('Escape');
    assert.equal(await page.$('.quick-preview'), null);
    await page.hover('.tile[data-id="clip"] .tile-open');
    await playing('.quick-preview video');
    await snap('quick-video');
    await away();
    await page.focus('.tile[data-id="archive"] .tile-open');
    await page.waitForSelector('.quick-preview .filekind');
    assert.match(await page.$eval('.quick-preview .filekind', e => e.textContent), /ZIP/);
    await page.keyboard.press('Escape');
    await page.evaluate(() => Workspace.applyPreferences({ uiVideoPreview:false }));
    const reads = requests.length;
    await page.hover('.tile[data-id="clip"] .tile-open');
    await page.waitForSelector('.quick-preview img');
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(await page.$('.quick-preview video'), null);
    assert.equal(requests.length, reads);
    await away();
    await page.click('[data-v="search"]');
    await page.evaluate(() => Find.run('notes'));
    const result = '#find-out .find-row[data-key] .find-ico';
    await page.waitForSelector(result, {visible:true});
    await page.hover(result);
    await page.waitForFunction(() => document.querySelector('.quick-preview .preview-excerpt')?.textContent.includes('Blue Harbour'));
    assert.ok(await page.$eval(result, icon => {
      const row = icon.closest('.find-row').getBoundingClientRect();
      const preview = document.querySelector('.quick-preview').getBoundingClientRect();
      return preview.top >= row.bottom && preview.bottom < innerHeight && preview.height < 200;
    }));
    await snap('quick-search');
    await away();
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server?.close();
    server?.closeAllConnections();
    require('../src/messages').close();
    assert.ok(path.basename(home).startsWith('wb-quick-preview-'));
    fs.rmSync(home, { recursive:true, force:true });
  }
});

'use strict';
// Exercise real dashboard handlers with an archive generated in the browser.
// Run with WB_TEST_CITATION_CHROME pointing to the packaged Chromium binary.
// Timing is diagnostic only. Verify selection and order without machine-specific limits.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

async function run() {
  const executablePath = process.env.WB_TEST_CITATION_CHROME;
  assert.ok(executablePath, 'Set WB_TEST_CITATION_CHROME to a Chromium executable');
  const home = process.env.WB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-speed-'));
  process.env.WB_NO_WHATSAPP = '1';
  delete process.env.WA_CLOUD_DIR;
  let server, browser;
  try {
    require('../src/store').ensureDirs();
    require('../src/settings').write({ setupComplete:true, uiStartView:'media' });
    server = require('../src/web')().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    browser = await require('puppeteer').launch({ executablePath, headless:true });
    const page = await browser.newPage(), errors = [];
    await page.setViewport({ width:1256, height:840 });
    page.on('pageerror', e => errors.push(e.message));
    await page.setRequestInterception(true);
    const mark = fs.readFileSync(path.join(__dirname, '../public/wb-monogram.svg'));
    page.on('request', r => {
      const url = new URL(r.url());
      if (['data:','blob:'].includes(url.protocol)) return r.continue();
      if (url.origin !== base) { errors.push(url.origin); return r.abort(); }
      if (url.pathname.startsWith('/api/thumbnail/')) return r.respond({ contentType:'image/svg+xml', body:mark });
      if (url.pathname === '/api/ai/labels' && url.searchParams.get('kind') === 'chat') {
        return r.respond({ contentType:'application/json', body:JSON.stringify(Array.from({length:750}, (_, i) =>
          ({refId:'chat'+i, chatName:'Room '+i, groupId:'project'+(i%10)}))) });
      }
      return r.continue();
    });
    await page.goto(base);
    await page.evaluate(async () => { await Promise.all([dashboardLoaded, Workspace.whenReady]); setView('media'); });
    const rate = 4;
    await page.emulateCPUThrottling(rate);
    const result = await page.evaluate(() => {
      const items = Array.from({length:66265}, (_, i) => ({
        id:'test'+i, ts:1798000000000 - i*90000, kind:i < 64 || i%3 ? 'image':'document',
        chat:'Room '+(i%750), filename:'sample-'+i+'.jpg', serve:'/media/images/'+i+'.jpg',
        source:i<64 ? 'keyphone':'whatsapp', dir:'in'
      }));
      const measure = fn => {
        const start = performance.now();
        fn();
        void document.body.offsetHeight;
        return +(performance.now()-start).toFixed(1);
      };
      function source(value) {
        const select = document.getElementById('library-source');
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles:true }));
      }
      const first = measure(() => { render(items); renderSourceBar(); });
      const phone = [], all = [], selection = [];
      document.querySelector('[data-kind="photos"]').click();
      for (let i=0; i<5; i++) {
        phone.push(measure(() => source('keyphone')));
        if (filteredCache.length!==64 || filteredCache[0].id!=='test0') throw Error('Phone filter');
        all.push(measure(() => source('')));
      }
      const project = measure(() => { F.project='project9'; render(items); });
      const projectCount = filteredCache.length;
      F.project='';
      render(items);
      while (renderedCount < 720) appendChunk();
      document.querySelector('#select-mode').click();
      const checks = document.querySelectorAll('#gallery .tile-select input');
      for (let i=0; i<7; i++) selection.push(measure(() => checks[i].click()));
      source('keyphone');
      const kept = document.querySelectorAll('#gallery .tile.selected').length;
      const median = list => list.sort((a,b) => a-b)[Math.floor(list.length/2)];
      return {ms:{first, phone:median(phone), photos:median(all), project, selection:median(selection)}, projectCount, kept};
    });
    console.log({rate, ...result});
    assert.equal(result.kept, 7);
    assert.equal(result.projectCount, Array.from({length:66265}, (_,i) => i).filter(i => (i<64 || i%3) && i%10===9).length);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server?.close();
    server?.closeAllConnections();
    require('../src/messages').close();
    fs.rmSync(home,{recursive:true, force:true});
  }
}
run().catch(e => {console.error(e); process.exitCode = 1;});

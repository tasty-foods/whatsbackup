'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { once } = require('node:events');

if (process.env.WB_TEST_CITATION_CHROME) test('desktop sharing and duplicate review use a real user click and never publish on open', async () => {
  process.env.WB_NO_WHATSAPP = '1';
  const temp = process.env.WB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-share-dialog-'));
  delete process.env.WA_CLOUD_DIR;
  let server, browser;
  try {
    require('../src/store').ensureDirs();
    require('../src/settings').write({ setupComplete: true, uiStartView:'media' });
    server = require('../src/web')().listen(0,'127.0.0.1');
    await once(server,'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    browser = await require('puppeteer').launch({headless:true, executablePath:process.env.WB_TEST_CITATION_CHROME});
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [], submitted = [];
    page.on('pageerror', error => errors.push(error.message));
    const item = {id:'archive-a',filename:'Holiday plans.pdf',kind:'document',chat:'Book club',ts:Date.now()};
    const proposal = {count:1,bytes:500000,token:'nonce',groups:[{keeper:item,items:[{...item,id:'copy',filename:'Holiday plans (2).pdf'}]}]};
    await page.setRequestInterception(true);
    page.on('request', r => {
      const url = new URL(r.url());
      if (url.protocol === 'blob:' || url.protocol === 'data:') return r.continue();
      if (url.origin !== base || /private-link|link-password/.test(r.url() + r.postData())) { errors.push('Unexpected request'); return r.abort(); }
      const json = data => r.respond({contentType:'application/json',body:JSON.stringify(data)});
      if (url.pathname === '/api/cleanup/ready') {
        if (r.method() === 'POST') { submitted.push(JSON.parse(r.postData())); return json({ok:true,moved:1,skipped:0}); }
        return json(submitted.length ? {} : proposal);
      }
      if (url.pathname === '/api/list') return json([item]);
      if (url.pathname.endsWith('/where')) return json({local:'C:\\Archive\\plans.pdf',cloud:'P:\\Archive\\plans.pdf'});
      return r.continue();
    });
    await page.evaluateOnNewDocument(() => {
      window.shared = [];
      window.testIPC = async (channel, action, input) => {
        if (channel === 'wb:spacePass') {
          if (action === 'status') return {phase:'idle'};
          if (action === 'plan') return {phase:'ready',token:'space-review',bytes:2170000000,count:800};
          if (action === 'start') {window.checkedSpace=input; return {phase:'done',moved:1,skipped:3,released:4000};}
        }
        if (channel !== 'wb:pcloudLinks') throw Error('Wrong channel');
        if (action === 'state') return {connected:true};
        if (action === 'create') { window.shared.push(input); return {links:[{url:'https://example.invalid/private-link',name:'plans.pdf'}]}; }
        throw Error('Unexpected action');
      };
    });
    const preload = fs.readFileSync(path.resolve(__dirname,'../electron/preload.js'),'utf8');
    await page.evaluateOnNewDocument('((require)=>{' + preload + '\n})(()=>({contextBridge:{exposeInMainWorld:(key,api)=>{window.desktop={pcloudLinks:api.pcloudLinks,spacePass:api.spacePass,showInFolder:()=>false};}},ipcRenderer:{invoke:window.testIPC}}))');
    await page.setViewport({width:1070,height:720});
    await page.goto(base);
    const click = async sel => {await page.waitForSelector(sel,{visible:true}); await page.click(sel);};
    const snapshot = async tag => {
      if (process.env.WB_CONVO_SCREENSHOTS) await page.screenshot({path:path.join(process.env.WB_CONVO_SCREENSHOTS,tag+'.png')});
    };
    await click('[data-v="overview"]');
    await click('#home-duplicates button');
    await snapshot('duplicate-confirm');
    await page.$eval('#dup-confirm', el => el.click());
    assert.deepEqual(submitted, []);
    await click('#dup-confirm');
    await page.waitForSelector('#dup-confirm',{hidden:true});
    assert.deepEqual(submitted,[{token:'nonce'}]);
    await click('[data-v="media"]');
    await click('#select-mode');
    await click('#select-all');
    await click('[data-file-action=pcloud]');
    await page.waitForSelector('#pc-create',{visible:true});
    await page.$eval('#pc-create', el => el.click());
    assert.deepEqual(await page.evaluate(() => window.shared), []);
    await page.type('#pc-password','link-password');
    await click('input[value="direct"]');
    await click('#pc-create');
    await page.waitForSelector('#pc-results input');
    assert.deepEqual(await page.evaluate(() => window.shared),[{ids:[item.id],type:'direct',days:0,password:''}]);
    await click('#pc-close');
    await page.waitForFunction(() => !document.querySelector('#pc-results input'));
    await click('[data-file-action=pcloud]');
    await page.waitForSelector('#pc-create',{visible:true});
    await snapshot('pcloud-link');
    await page.setViewport({width:390,height:740});
    await page.type('#pc-password','link-password');
    assert.ok(await page.$eval('#pc-create', el => el.closest('dialog').scrollWidth <= el.closest('dialog').clientWidth));
    await click('#pc-create');
    await page.waitForSelector('#pc-results input');
    assert.deepEqual(await page.evaluate(() => window.shared[1]),{ids:[item.id],type:'share',days:7,password:'link-password'});
    await click('#pc-close');
    await page.setViewport({width:1070,height:800});
    await page.evaluate(() => openSettingsTab('storage'));
    await click('#space-review');
    await page.waitForSelector('#space-approve',{visible:true});
    await snapshot('pcloud-space');
    assert.match(await page.$eval('#space-note',el=>el.textContent), /800/);
    assert.ok(await page.evaluate(async () => (await window.desktop.spacePass('start','space-review')).error));
    assert.equal(await page.evaluate(() => window.checkedSpace),undefined);
    await click('#space-approve');
    await page.waitForFunction(() => window.checkedSpace === 'space-review');
    assert.deepEqual(errors,[]);
  } finally {
    await browser?.close(); server?.close(); server?.closeAllConnections();
    require('../src/messages').close();
    fs.rmSync(temp,{recursive:true,force:true});
  }
});

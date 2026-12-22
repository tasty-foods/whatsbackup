'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pageNames } = require('../docs/assets/demo.js');

if (process.env.WB_TEST_CITATION_CHROME) test('HTML demo keeps place, filters and sources on desktop and mobile', async t => {
  const browser = await require('puppeteer').launch({ headless:true, executablePath:process.env.WB_TEST_CITATION_CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  const base = 'http://127.0.0.1';
  const types = { html:'text/html', css:'text/css', js:'text/javascript', webp:'image/webp', svg:'image/svg+xml', ico:'image/x-icon' };
  page.on('pageerror', error => errors.push(error.message));
  await page.setRequestInterception(true);
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.origin === 'https://api.github.com') return req.respond({ status:503, body:'Offline' });
    if (url.protocol === 'data:') return req.continue();
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const extension = name.split('.').at(-1);
    if (url.origin !== base || !/^(assets\/)?[\w.-]+$/.test(name) || !types[extension]) {
      errors.push(url.pathname);
      return req.abort();
    }
    return req.respond({contentType:types[extension], body:fs.readFileSync(path.join(__dirname,'../docs',name))});
  });
  const click = async selector => {
    await page.waitForSelector(selector,{visible:true});
    await page.click(selector);
  };
  const visible = selector => page.waitForSelector(selector, {visible:true});
  const view = name => page.waitForFunction(text => document.getElementById('demo-title').textContent === text, {}, pageNames[name]);
  const noOverflow = async name => {
    const overflow = await page.evaluate(() => [document.documentElement,document.getElementById('demo-workspace')]
      .filter(Boolean).map(el => el.scrollWidth - el.clientWidth));
    assert.ok(overflow.every(n => n <= 1), name + ' overflow ' + overflow);
  };
  await page.setViewport({width:1265,height:712});
  await page.goto(base);
  await visible('.sample-picks');
  assert.ok(await page.$eval('#demo-workspace', el => el.scrollHeight <= el.clientHeight+1));
  await click('.topbar a[href="#solutions"]');
  await click('[data-action=open][data-value=lake]');
  await click('[data-action=source]');
  await visible('.bubble.highlighted');
  assert.match(await page.$eval('.bubble.highlighted',el=>el.textContent),/breakfast/);
  await click('#demo-back');
  await view('preview');
  await click('#demo-back');
  await view('search');
  await page.type('#archive-query','bring a salad');
  await page.keyboard.press('Enter');
  await click('.message-result');
  assert.match(await page.$eval('.highlighted',el=>el.textContent),/bring a salad/);
  assert.ok(!page.url().includes('salad'));
  await click('#demo-back');
  await visible('#archive-query');
  assert.equal(await page.$eval('#archive-query',el=>el.value),'bring a salad');
  await click('[data-page=library]');
  await page.select('[data-control=source]','Gmail');
  await click('[data-action=open][data-value=logo]');
  await click('[data-action=favourite]');
  await click('#demo-back');
  await view('library');
  assert.equal(await page.$eval('[data-control=source]',el=>el.value),'Gmail');
  await click('[data-page=favourites]');
  assert.equal(await page.$$eval('.file-card',els=>els.length),1);
  await click('[data-action=reset]');
  for (const width of [390,320]) {
    await page.setViewport({width,height:844});
    for (const name of Object.keys(pageNames).filter(n=> !['preview','original'].includes(n))) {
      await click('#demo-menu');
      if (await page.$eval('[data-page="'+name+'"]',el=>!!el.closest('details:not([open])'))) await click('#demo-navigation summary');
      await click('[data-page="'+name+'"]');
      await view(name);
      await noOverflow(name + ' at ' + width);
      const links = await page.$$eval('#demo-workspace a[href^="faq.html#"], #demo-workspace a[href^="privacy.html#"]', els => els.map(el=>el.getAttribute('href')));
      for (const link of links) {
        const [file,anchor] = link.split('#');
        assert.ok(fs.readFileSync(path.join(__dirname,'../docs',file),'utf8').includes('id="'+anchor+'"'), link);
      }
      assert.equal(await page.$eval('#demo-menu',el=>el.getAttribute('aria-expanded')),'false');
    }
    await click('[data-action=open-settings][data-value=alerts]');
    await visible('[data-action=alert]');
    await click('#demo-menu');
    assert.equal(await page.evaluate(()=>document.activeElement.dataset.page),'settings');
    await page.keyboard.press('Escape');
    await click('[data-action=reset]');
  }
  await page.goto(base+'/#conversations');
  await view('conversations');
  for (const width of [320,768,1280]) {
    await page.setViewport({width,height:800});
    for (const name of ['download','faq','contact','privacy','compare','404']) {
      await page.goto(base+'/'+name+'.html');
      await noOverflow(name+' at '+width);
    }
  }
  assert.deepEqual(errors,[]);
});

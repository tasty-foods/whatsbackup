'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { once } = require('node:events');

// Use the dashboard, loopback server, archive and real preload with a simulated
// OS receiver. These tests must never write the clipboard or upload user files.
if (process.env.WB_TEST_CITATION_CHROME) test('attachment selection and mouse drags use original files in Library and Search', async t => {
  process.env.WB_NO_WHATSAPP = '1';
  delete process.env.WA_CLOUD_DIR;
  const home = process.env.WB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-attachments-test-'));
  let server, browser;
  t.after(async () => {
    await browser?.close();
    server?.close();
    server?.closeAllConnections();
    require('../src/messages').close();
    assert.equal(path.dirname(home), os.tmpdir());
    assert.ok(path.basename(home).startsWith('wb-attachments-test-'));
    fs.rmSync(home, { recursive: true, force: true });
  });
  const store = require('../src/store');
  store.ensureDirs();
  require('../src/settings').write({ setupComplete: true, uiStartView: 'media' });
  const now = Date.now(), files = [];
  for (const [i, name] of ['Pier [1]', 'Boat שתים', 'Map'].entries()) {
    const filename = 'Harbour ' + name + '.png';
    const file = path.join(home, 'media', 'images', filename);
    await require('sharp')({ create: { width: 80, height: 60, channels: 3, background: ['#2e6e9a','#886644','#225544'][i] } }).png().toFile(file);
    files.push(file);
    store.addRecord({ id: 'photo' + i, ts: now - i * 1000, filename, caption: 'Harbour ' + name,
      serve: '/media/images/' + encodeURIComponent(filename), kind: 'image', source: 'keyphone', dir: 'in' });
  }
  server = require('../src/web')().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  browser = await require('puppeteer').launch({ executablePath: process.env.WB_TEST_CITATION_CHROME, headless: true });
  const page = await browser.newPage(), errors = [];
  page.setDefaultTimeout(12000);
  page.on('pageerror', e => errors.push(e.message));
  const preload = fs.readFileSync(path.join(__dirname, '../electron/preload.js'), 'utf8');
  await page.evaluateOnNewDocument('((require)=>{' + preload + '\n})(()=>({' +
    'contextBridge: { exposeInMainWorld(name, api) { window.calls = []; window.desktop = { available:true, copyFiles:api.copyFiles, dragFiles:api.dragFiles,' +
    'shareFiles:api.shareFiles, onShareProgress:api.onShareProgress, pcloudLinks:async()=>({connected:false}), showInFolder:api.showInFolder }; } },' +
    'ipcRenderer: { on(method, listener) {window.progress = listener;}, async invoke(method, paths, ids) { if (method === "wb:shareFiles") {window.calls.push([method, paths, ids]);' +
    'if (paths==="bluetooth") { window.progress({},0,ids.length); if (window.hold) return new Promise(resolve=>window.finish=resolve); }' +
    'if (paths==="stop") window.finish({stopped:true,count:0}); return {ok:true, count:ids.length, opened:paths==="windows"};}' +
    'window.calls.push([method, paths]); return {ok:true, count:paths.length}; } }}))');
  const snap = async name => {
    if (process.env.WB_CONVO_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.WB_CONVO_SCREENSHOTS, name + '.png') });
  };
  const click = async sel => { await page.waitForSelector(sel, { visible: true }); await page.click(sel); };
  const received = async (action, expected) => {
    await page.waitForFunction(() => window.calls.length > 0);
    const [method, paths] = await page.evaluate(() => window.calls.shift());
    assert.equal(method, 'wb:' + action);
    assert.deepEqual(paths.sort(), expected.slice().sort());
  };
  const drag = async (selector, expected) => {
    const handle = await page.waitForSelector(selector, { visible: true });
    await handle.scrollIntoView();
    const { x, y, width, height } = await handle.boundingBox();
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x + width / 2 + 35, y + height / 2, { steps: 6 });
    try { await received('dragFiles', expected); } finally { await page.mouse.up(); }
    assert.ok(await page.$('#lightbox.hidden'), 'drag did not open the viewer');
  };
  await page.setViewport({ width: 1222, height: 720 });
  await page.goto(base);
  const tile = n => '#gallery [data-id="photo' + n + '"]';
  await drag(tile(2) + ' img', [files[2]]);
  await click(tile(0) + ' .tile-share');
  const share = via => '#share-files [data-share-via="' + via + '"]';
  await click(share('windows'));
  assert.deepEqual(await page.evaluate(() => window.calls.shift()), ['wb:shareFiles','windows',['photo0']]);
  await click(tile(0) + ' input');
  await click(tile(1) + ' .tile-open');
  await snap('attachments-library');
  await click('[data-file-action=share]');
  assert.equal(await page.$eval('#share-title', n => n.textContent), 'Share 2 files');
  await page.keyboard.press('Escape');
  await click('[data-file-action=files]');
  await received('copyFiles', files.slice(0, 2));
  await drag(tile(1) + ' img', files.slice(0, 2));
  await drag(tile(2) + ' img', [files[2]]);
  assert.equal(await page.$eval('#selection-count', el => el.textContent), '2 selected');
  await page.keyboard.down('Shift');
  await click(tile(2) + ' .tile-open');
  await page.keyboard.up('Shift');
  await page.waitForFunction(() => document.querySelectorAll('#gallery input:checked').length === 3);
  await page.keyboard.down('Control');
  await page.keyboard.press('c');
  await page.keyboard.up('Control');
  await received('copyFiles', files);
  await click('[data-v="search"]');
  await drag('#desk-strip [data-recent="0"] img', [files[0]]);
  await click('#find-q');
  await page.type('#find-q', 'Harbour');
  const result = n => '.find-tile[data-file-drag="photo' + n + '"]';
  await drag(result(2) + ' img', [files[2]]).catch(async error => {
    await snap('search-failure');
    if (errors.length) assert.deepEqual(errors, []);
    throw error;
  });
  await snap('share-search');
  await click(result(0) + ' ~ .tile-share');
  await snap('share-chooser');
  assert.equal(await page.$eval('#share-summary', n => n.textContent), path.basename(files[0]));
  assert.ok(await page.$('#lightbox.hidden'));
  await page.$eval(share('bluetooth'), button => button.click());
  assert.deepEqual(await page.evaluate(() => window.calls), [], 'Synthetic clicks do not send');
  await click(share('bluetooth'));
  assert.deepEqual(await page.evaluate(() => window.calls.shift()), ['wb:shareFiles','bluetooth',['photo0']]);
  assert.equal(await page.evaluate(async () => (await window.desktop.shareFiles('bluetooth',['photo0'])).cancelled), true);
  await click('#share-close');
  await click(result(1) + ' + label input');
  await click(result(2));
  assert.equal(await page.$$eval('.find-file.picked input:checked', nodes => nodes.length), 2);
  assert.equal(await page.$$eval('#gallery .tile.selected input:checked', nodes => nodes.length), 3);
  await page.setViewport({ width: 900, height: 650 });
  await snap('attachments-search');
  await click('#find-share');
  await page.setViewport({ width: 390, height: 560 });
  await snap('share-compact');
  assert.ok(await page.$eval('#share-files', el => el.scrollWidth <= el.clientWidth));
  await page.evaluate(() => { window.hold = true; });
  await click(share('bluetooth'));
  assert.deepEqual(await page.evaluate(() => window.calls.shift()), ['wb:shareFiles','bluetooth',['photo1','photo2']]);
  await snap('share-progress');
  await page.keyboard.press('Escape');
  await click('#share-stop');
  assert.deepEqual(await page.evaluate(() => window.calls.shift()), ['wb:shareFiles','stop',['photo1','photo2']]);
  await page.waitForFunction(() => document.querySelector('#share-status').textContent.startsWith('Stopped.'));
  await click('#share-close');
  await page.setViewport({ width: 900, height: 650 });
  await click('#find-copy');
  await received('copyFiles', files.slice(1));
  await drag(result(1) + ' img', files.slice(1));
  assert.equal(await page.$eval('#find-selection-count', n => n.textContent), '2 selected');
  await click('#find-selection-done');
  await click(result(0));
  await page.waitForSelector('#lightbox:not(.hidden)');
  await click('#lb-share');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#share-files:not([open])');
  assert.ok(await page.$('#lightbox:not(.hidden)'), 'Escape only closes the top dialog');
  assert.deepEqual(errors, []);
});

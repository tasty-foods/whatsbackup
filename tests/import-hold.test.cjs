'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { once } = require('node:events');
const home = process.env.WB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-held-imports-'));
process.env.WB_NO_WHATSAPP = '1';
delete process.env.WA_CLOUD_DIR;
const cfg = require('../src/config');
const settings = require('../src/settings');
const store = require('../src/store');
const review = require('../src/cleanup');
const catalog = require('../src/import-catalog').create({store,cfg});
const messages = require('../src/messages');
store.ensureDirs();
settings.write({ setupComplete:true, uiTheme:'cobalt', uiStartView:'media', aiEnabled:false });
require('node:test').after(() => {
  review.shutdown();
  messages.close();
  fs.rmSync(home,{recursive:true,force:true});
});
function add(id, patch = {}) {
  const content=Buffer.from('fixture-' + id);
  const rec = {id, filename:id+'.png', originalFilename:id+'.png', size:content.length, ts:Date.now(),
    chat:'Test',dir:'in',source:'gmail',kind:'image',hash:crypto.createHash('sha256').update(content).digest('hex'),
    gmailAsset:{held:true,reason:'logo',messages:5,inlineMessages:5},...patch};
  fs.writeFileSync(path.join(cfg.IMAGES_DIR,rec.filename),content);
  assert.equal(store.addRecord(rec),true);
  return rec;
}
test('held imports stay local and deduplicate until kept, including restart and restore',async t=>{
  const nudged=[],analysed=[];
  t.mock.method(require('../src/backup'),'nudge',r=>nudged.push(r.id));
  t.mock.method(require('../src/ai'),'noteNewMedia',r=>analysed.push(r.id));
  const before=store.catalogRevision();
  const first=add('first');
  assert.equal((await catalog.find(first)).id,first.id);
  const second=add('second');
  assert.equal((await catalog.find(second)).id,second.id);
  assert.equal(store.listRecords().length,0);
  assert.equal(store.counts().total,0);
  assert.deepEqual(store.addedSince(before).added,[]);
  assert.equal(store.findByFilename(first.filename),null);
  assert.equal(store.heldImports().length,2);
  const ordinary=add('ordinary',{gmailAsset:null,importKept:true});
  assert.equal((await review.keepImports([ordinary.id])).ok,false);
  const groups=(await review.suggest()).groups;
  assert.equal(groups.find(g=>g.reason==='import-held').count,2);
  assert.equal((await review.keepImports([first.id])).kept,1);
  assert.deepEqual(nudged,[first.id]);
  assert.deepEqual(analysed,[first.id]);
  assert.equal(store.heldImports().length,1);
  store.loadAll();
  assert.equal(store.get(first.id).importKept,true);
  assert.equal(store.counts().total,2);
  assert.equal((await review.quarantine([ordinary.id],'import-review')).moved,0);
  const move = await review.quarantine([second.id],'import-review');
  assert.equal(move.moved,1,JSON.stringify(move.failed));
  assert.equal(store.heldImports().length,0);
  assert.equal(review.list().count,1);
  assert.equal((await review.restore([second.id])).restored,1);
  assert.deepEqual(store.heldImports().map(rec=>rec.id),[second.id]);
  assert.deepEqual(nudged,[first.id]);
  assert.deepEqual(analysed,[first.id]);
  assert.equal((await review.keepImports([second.id])).kept,1);
  assert.equal(store.counts().total,3);
  assert.equal((await review.suggest()).totalCount,0);
  const third=add('third');
  catalog.link(third,'pcloud','another.png');
  assert.equal(store.isImportHeld(third),false);
  assert.equal(store.heldImports().length,0);
  assert.equal((await review.suggest()).totalCount,0);
});
if (process.env.WB_TEST_CITATION_CHROME) test('Clean up shows reasons and allows keeping a selected import in a disposable archive',async t=>{
  add('logo',{originalFilename:'Company logo.png'});
  const flyer=add('event',{originalFilename:'Community flyer.png',gmailAsset:null});
  require('../src/ai/store').putLabel({kind:'image',refId:flyer.id,contentHash:'h',label:{caption:'Community flyer',cleanupHint:'flyer'}});
  add('pixel',{originalFilename:'Pixel.gif',gmailAsset:{held:true,reason:'pixel'}});
  const server=require('../src/web')().listen(0,'127.0.0.1');
  t.after(()=>{server.closeAllConnections();server.close();});
  await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  const browser=await require('puppeteer').launch({executablePath:process.env.WB_TEST_CITATION_CHROME,headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage(), errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  await page.setRequestInterception(true);
  page.on('request',req=>{
    const url=new URL(req.url());
    if(['blob:','data:'].includes(url.protocol))return req.continue();
    if(url.origin!==origin)return req.abort();
    if(url.pathname==='/api/state')return req.respond({contentType:'application/json',body:JSON.stringify({status:'ready',me:'Demo',health:{ok:true},counts:store.counts(),backfill:{}})});
    if(url.pathname.startsWith('/api/thumbnail/'))return req.respond({contentType:'image/svg+xml',body:fs.readFileSync(path.join(__dirname,'../public/wb-monogram.svg'))});
    return req.continue();
  });
  await page.setViewport({width:1200,height:820});
  await page.goto(origin);
  await page.waitForSelector('#connection-button',{visible:true});
  review.init({delay:5, interval:25});
  t.after(()=>review.shutdown());
  await page.waitForFunction(async () => (await (await fetch('/api/cleanup/ready')).json()).importReview > 0);
  await page.evaluate(()=>setView('overview'));
  await page.waitForSelector('#home-duplicates + .dup-offer button',{visible:true,timeout:10000});
  await page.click('#home-duplicates + .dup-offer button');
  await page.waitForSelector('#cl-import-list input[value="logo"]',{visible:true,timeout:10000});
  assert.doesNotMatch(await page.$eval('#cl-import-list',el=>el.textContent),/Community flyer/);
  await page.click('[data-stage="after"]');
  await page.waitForSelector('#cl-import-list input[value="event"]',{visible:true});
  assert.match(await page.$eval('#cl-import-list',el=>el.textContent),/AI suggestion/);
  await page.click('[data-stage="before"]');
  await page.waitForSelector('#cl-import-list input[value="logo"]',{visible:true});
  for (const width of [1200,900]){
    await page.setViewport({width,height:width===1200?820:600});
    await page.$eval('#cl-imports',el=>el.scrollIntoView({block:'center'}));
    assert.ok(await page.$eval('#cl-imports',el=>el.scrollWidth<=el.clientWidth+1));
    if(process.env.WB_HOME_SCREENSHOTS) await page.screenshot({path:path.join(process.env.WB_HOME_SCREENSHOTS,'cleanup-'+width+'.png')});
  }
  await page.select('#cl-import-filter','import-held');
  await page.click('.cl-import-preview');
  await page.waitForSelector('#cl-preview[open]');
  await page.click('#cl-preview button');
  await page.click('#cl-import-list input[value="logo"]');
  await page.click('#cl-import-keep');
  await page.waitForFunction(()=>document.querySelector('#cl-import-result').textContent.includes('1 kept'),{timeout:10000});
  assert.equal(store.get('logo').importKept,true);
  assert.equal(store.isImportHeld(store.get('pixel')),true);
  assert.deepEqual(errors,[]);
});

test('simultaneous imports use one file, retain references across restart and respect cleanup decisions', async () => {
  const bytes = Buffer.from('same media from multiple sources');
  const refs = [];
  let writes = 0;
  const receive = (source, id, data = bytes) => {
    const rec = { id, source, filename:id + '.png', kind:'image', size:data.length, ts:Date.now(), dir:'in' };
    const client = require('../src/import-catalog').create({ cfg, store });
    return client.saveBytes(rec, data, async () => {
      writes++;
      await fs.promises.writeFile(path.join(cfg.IMAGES_DIR, rec.filename), data, { flag:'wx' });
      return store.addRecord(rec);
    }, { onMatch: match => refs.push(match.id) });
  };
  const imported = await Promise.all([
    receive('gemini', 'gemini_first'), receive('chatgpt', 'chatgpt_second'),
    receive('whatsapp', 'message_third'), receive('keyphone', 'kp_fourth'),
  ]);
  assert.equal(writes, 1);
  assert.deepEqual(imported, [true, false, false, false]);
  assert.deepEqual(refs, Array(3).fill('gemini_first'));
  const first = store.get('gemini_first');
  assert.deepEqual(Object.keys(first.alsoFrom).sort(), ['chatgpt', 'keyphone', 'whatsapp']);
  assert.equal(JSON.stringify(first.importIds).includes('message_third'), false);
  assert.ok(await receive('whatsapp', 'different', Buffer.alloc(bytes.length, 99)));
  assert.equal(writes, 2);
  store.flushFields();
  assert.ok(store.loadAll());
  for (const id of ['message_third', 'kp_fourth', 'chatgpt_second']) {
    assert.equal(store.importMatch(id).id, first.id);
    assert.equal(store.get(id), null);
  }
  store.hide([first.id]);
  assert.equal(await receive('whatsapp', 'message_fifth'), false);
  assert.equal(refs.length, 3);
  assert.ok(store.isHidden(first.id));
  store.unhide([first.id]);
  store.updateRecords([{id:first.id, importKept:false, importScreen:{action:'review'}}]);
  assert.equal(await receive('whatsapp', 'message_sixth'), false);
  assert.equal(refs.length, 3);
  assert.equal(writes, 2);
  assert.ok(store.isImportHeld(store.get(first.id)));
});

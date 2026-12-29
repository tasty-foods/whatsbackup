'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os'), fs = require('node:fs'), path = require('node:path');
const {createCenter} = require('../electron/contact-center');
const {readClient,pickClient} = require('../electron/personal-client');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'wb-contact-check-'));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  const x = { home, written:[], reads:0, errors:[], now:0, automatic:false, opened:[],
    accounts:[{id:'old',legacy:true,email:''},{id:'work',email:'desk@example.org'},{id:'me',email:'home@example.org'}],
    cards:[
      {id:'a',accountId:'me',name:'Alex',numbers:['+12025550104'],emails:['alex@example.org']},
      {id:'b',accountId:'work',name:'Billy',numbers:['+12025550109'],emails:[]},
      {id:'c',accountId:'work',name:'Suggestion',numbers:['+12025550103'],emails:[],other:true},
      {id:'d',accountId:'me',name:'Eve',numbers:[],emails:['eve@example.org']},
    ] };
  const opts = { home, now:()=>x.now,
    safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s).reverse(),decryptString:b=>b.reverse().toString()},
    shell:{openExternal:async u=>x.opened.push(u)},
    keyphone:{request:async cmd => cmd==='state' ? {paired:true,contactsAt:100,contacts:1} :
      [{Name:'Alex',Address:'+12025550104',Copies:1}]},
    post:async route=>{
      assert.equal(route,'/api/contacts/directory');
      return [
        {is_my_contact:1,id:'12025550104@c.us',name:'Alex'},
        {is_my_contact:0,id:'12025550140@c.us',name:'Unsolicited'},
        {is_my_contact:1,id:'12025550145@lid',number:'12025550145',name:'HiddenID'},
        {is_my_contact:1,id:'12025550146@c.us',is_me:1,name:'Self'},
        {is_my_contact:1,id:'12025550147@g.us',name:'Group'},
      ];
    },
    legacy:{request:async()=>({auto:false})},
    books:{request:async (cmd,input)=>{
      if (cmd==='add') { x.written.push(input); return x.writeError ? {error:x.writeError} : {added:true}; }
      if (cmd==='enrich') { x.written.push(input); return x.writeError ? {error:x.writeError} : {updated:true}; }
      if (cmd==='list') { x.reads++; return {accounts:x.accounts,cards:x.cards,errors:x.errors}; }
      if (cmd==='disconnect') x.accounts=x.accounts.filter(a=>a.id!==input.accountId);
      return {accounts:x.accounts,configured:true};
    }},
    automatic:{state:()=>({auto:x.automatic,autoAccount:x.automatic?'work':''}),
      set:async (id,on)=>{x.automatic=on;},run:async id=>{x.ran=id;}},
  };
  x.open=(extra={})=>createCenter({...opts,...extra}).request;
  x.call=x.open();
  x.choose=async()=>assert.equal((await x.call('primary',{accountId:'work'})).primary,'work');
  x.plan=()=>x.call('plan',{accountId:'work'});
  return x;
}

test('Auto-fix adds only reviewed missing fields to existing main contacts and records the real destination',async t=>{
  const x = fixture(t);
  await x.choose();
  const target = {id:'alex',accountId:'work',name:'Alex',numbers:['+12025550104'],emails:[]};
  x.cards.push(target,
    {id:'same',accountId:'me',name:'Billy',numbers:[],emails:['different@example.org']},
    {id:'one',accountId:'me',name:'First',numbers:['+12025550166'],emails:['shared@example.org']},
    {id:'two',accountId:'work',name:'Second',numbers:['+12025550166'],emails:[]});
  const events = [];
  const request = x.open({history:{record:r=>events.push(r),list:()=>({rows:events})}});
  const preview = await request('fixes');
  assert.equal(preview.email,'desk@example.org');
  assert.deepEqual(preview.ready.map(p=>p.name),['Alex']);
  assert.deepEqual(x.written,[]);
  const keys = [preview.ready[0].key];
  assert.deepEqual(await request('apply',{token:preview.token,keys}),{added:0,updated:1,skipped:0});
  assert.deepEqual(x.written,[{accountId:'work',expected:target,numbers:[],emails:['alex@example.org']}]);
  assert.equal(events[0].to,'desk@example.org');
  assert.equal(events[0].from,'home@example.org');
  assert.match(events[0].method,/Auto-fix/);
  assert.deepEqual(events[0].emails,['alex@example.org']);
  assert.ok((await request('apply',{token:preview.token,keys})).error);
  const next = await request('fixes');
  x.cards[0].emails = ['changed@example.org'];
  assert.deepEqual(await request('apply',{token:next.token,keys}),{added:0,skipped:1});
  assert.equal(events.length,1);
});

test('ControlGrid team comparison never supplies SMS or Google data and office outages are isolated',async t=>{
  const x=fixture(t); await x.choose();
  const office = {read:async()=>({ connected:true, cards:[
    {accountId:'controlgrid',id:'1',name:'Office Alex',numbers:['+12025550104'],emails:['private@example.org']},
    {accountId:'controlgrid',id:'2',name:'Office only',numbers:['+12025550191'],emails:[]},
  ] })};
  const request = x.open({office});
  const list = await request('list');
  assert.equal(list.office.count,2);
  assert.equal(list.people.filter(p=>p.officeOnly).length,1);
  assert.equal(list.people.find(p=>p.name==='Alex').office[0].name,'Office Alex');
  assert.doesNotMatch(JSON.stringify(await request('sms')),/Office Alex|Office only|private@example/);
  const plan = await request('plan',{accountId:'work'});
  assert.doesNotMatch(JSON.stringify(plan),/Office Alex|Office only|private@example/);
  assert.ok((await request('officeOpen',{id:'arbitrary'})).error);
  assert.equal(x.opened.length,0);
  office.read=async()=>({connected:true,error:'offline'});
  assert.equal((await request('list')).people.length,4);
  assert.equal((await request('plan',{accountId:'work'})).ready.length,2);
});

test('multiple saved sources join locally without copying suggestions or arbitrary WhatsApp senders',async t=>{
  const x=fixture(t);
  const [list,sms]=await Promise.all([x.call('list'),x.call('sms')]);
  assert.equal(x.reads,1);
  assert.equal(list.people.length,4);
  assert.equal(list.people.find(p=>p.name==='Alex').accounts.length,3);
  assert.deepEqual(sms.items.map(p=>p.name),['Alex','Billy']);
  assert.doesNotMatch(JSON.stringify(sms),/@|emails|accountId|Suggestion/);
  assert.equal(list.primary,'');
  assert.ok((await x.call('primary',{accountId:'old'})).error);
  assert.ok((await x.plan()).error);
  assert.ok((await x.call('add',{accountId:'work'})).error);
  await x.choose();
  assert.equal((await x.open()('state')).primary,'work');
  await x.call('merge',{url:'https://example.org'});
  assert.deepEqual(x.opened,['https://contacts.google.com/merge']);
  assert.deepEqual(x.written,[]);
});
test('preview authorizes only existing keys once, with server-side names, numbers and emails',async t=>{
  const x=fixture(t);
  await x.choose();
  const p=await x.plan();
  assert.deepEqual(p.ready.map(p=>p.name),['Alex','Eve']);
  const input={token:p.token,keys:[p.ready[1].key],name:'Injected',accountId:'me'};
  assert.deepEqual(await x.call('apply',input),{added:1,skipped:0});
  assert.ok((await x.call('apply',input)).error);
  assert.deepEqual(x.written,[{accountId:'work',name:'Eve',numbers:[],emails:['eve@example.org']}]);
});
test('stale, duplicate, expired and unknown selections never write',async t=>{
  const x=fixture(t); await x.choose();
  for (const mode of ['empty','foreign','duplicate','oversize','wrong','expired','switch']) {
    const {token,ready}=await x.plan();
    const k=ready[0].key;
    const keys=({empty:[],foreign:[k,'unknown'],duplicate:[k,k],oversize:Array(51).fill(k)})[mode]||[k];
    if(mode==='expired') x.now+=300001;
    if(mode==='switch') await x.call('primary',{accountId:'me'});
    assert.ok((await x.call('apply',{token:mode==='wrong'?'bad':token,keys})).error,mode);
  }
  assert.deepEqual(x.written,[]);
});
test('fresh recheck skips new matches and stops after an ambiguous Google response',async t=>{
  const x=fixture(t); await x.choose();
  const {token,ready}=await x.plan();
  x.cards.push({...x.cards[0],id:'new',accountId:'work'});
  x.writeError='Check before retrying.';
  assert.deepEqual(await x.call('apply',{token,keys:ready.map(p=>p.key)}),
    {added:0,skipped:2,error:x.writeError});
  assert.deepEqual(x.written.map(c=>c.name),['Eve']);
  x.errors=[{accountId:'work',error:'offline'}];
  assert.ok((await x.plan()).error);
});
test('automatic copy has no default destination, cannot switch accounts implicitly, and can stop',async t=>{
  const x=fixture(t);
  await x.call('scheduled');
  assert.equal(x.ran,undefined);
  assert.ok((await x.call('auto',{enabled:true,accountId:'work'})).error);
  await x.choose();
  assert.ok((await x.call('auto',{enabled:true,accountId:'me'})).error);
  await x.call('auto',{enabled:true,accountId:'work'});
  await x.call('scheduled');
  assert.equal(x.ran,'work');
  assert.ok((await x.call('primary',{accountId:'me'})).error);
  assert.ok((await x.call('disconnect',{accountId:'work'})).error);
  await x.call('auto',{enabled:false});
  assert.equal((await x.call('disconnect',{accountId:'work'})).primary,'');
});
test('review can target a second verified book without changing preferred names or automatic copying', async t => {
  const x=fixture(t); await x.choose();
  await x.call('auto',{enabled:true,accountId:'work'});
  const p=await x.call('plan',{accountId:'me'});
  assert.equal(p.email,'home@example.org');
  assert.deepEqual(p.ready.map(r=>r.name),['Billy']);
  const result=await x.call('apply',{token:p.token,keys:[p.ready[0].key],accountId:'work'});
  assert.deepEqual(result,{added:1,skipped:0});
  assert.equal(x.written[0].accountId,'me');
  assert.equal((await x.call('state')).primary,'work');
  await x.call('scheduled');
  assert.equal(x.ran,'work');
  for(const accountId of ['old','phone','whatsapp','unknown']){
    assert.ok((await x.call('plan',{accountId})).error);
    assert.ok((await x.call('merge',{accountId})).error);
  }
  await x.call('merge',{accountId:'me'});
  assert.deepEqual(x.opened,['https://contacts.google.com/merge?authuser=home%40example.org']);
});
test('an existing card receives only approved additions and no rename, including after the list changes',async t=>{
  const x=fixture(t); await x.choose();
  const expected={id:'work-alex',accountId:'work',name:'ALEX',numbers:['+12025550104'],emails:[]};
  x.cards.push(expected);
  const p=await x.plan();
  const update=p.ready.find(r=>r.operation==='update');
  assert.deepEqual(update.extra,{numbers:[],emails:['alex@example.org']});
  assert.equal(update.name,'ALEX');
  assert.deepEqual(await x.call('apply',{token:p.token,keys:[update.key],emails:['unapproved@example.org']}),
    {added:0,updated:1,skipped:0});
  assert.deepEqual(x.written,[{accountId:'work',expected,...update.extra}]);
  const stale=await x.plan();
  expected.emails.push('alex@example.org');
  assert.deepEqual(await x.call('apply',{token:stale.token,keys:[update.key]}),{added:0,skipped:1});
  const next=await x.plan();
  x.accounts.find(a=>a.id==='work').email='someone@example.org';
  assert.ok((await x.call('apply',{token:next.token,keys:[next.ready[0].key]})).error);
  assert.equal(x.written.length,1);
});
test('individual merge requires shared detail, exact group and the saved target, never a transitive or name-only match',async t=>{
  const x=fixture(t); await x.choose();
  const old={id:'older',accountId:'work',name:'Alexander',numbers:['+12025550104'],emails:[]};
  x.cards.push(old);
  const list=await x.call('list');
  const keys=list.people.filter(p=>p.numbers.includes('+12025550104')).map(p=>p.key);
  assert.ok(keys.length>=2);
  const manual=()=>x.call('plan',{accountId:'work',keys});
  assert.equal((await x.plan()).ready.some(p=>p.name==='Alexander'),false);
  const preview=await manual();
  assert.equal(preview.ready.length,1);
  assert.equal(preview.ready[0].name,'Alexander');
  const input={token:preview.token,keys:[preview.ready[0].key]};
  assert.deepEqual(await x.call('apply',input),{added:0,updated:1,skipped:0});
  const stale=await manual();
  x.cards.push({id:'stranger',name:'Shared',accountId:'me',numbers:[],emails:['alex@example.org']});
  assert.ok((await x.call('apply',{...input,token:stale.token})).error);
  assert.ok((await manual()).error);
  old.name='Alex'; old.numbers=['+12025550180'];
  const sameName=(await x.call('list')).people.filter(p=>p.name==='Alex').map(p=>p.key);
  assert.ok((await x.call('plan',{accountId:'work',keys:sameName})).error);
  assert.equal(x.written.length,1);
});
test('local merge and undo use single-use approvals and leave SMS, originals and automatic rules alone',async t=>{
  const x=fixture(t); await x.choose();
  x.cards.push({id:'other',accountId:'work',name:'Alexander',numbers:['+12025550104'],emails:[]});
  const list=await x.call('list'), sms=await x.call('sms');
  const keys=list.people.filter(p=>p.numbers.includes('+12025550104')).map(p=>p.key);
  const preview=await x.call('plan',{accountId:'local-link',keys});
  assert.deepEqual(await x.call('list'),list);
  const input={token:preview.token,keys:[preview.ready[0].key]};
  assert.deepEqual(await x.call('apply',input),{linked:true});
  assert.ok((await x.call('apply',input)).error);
  const merged=(await x.open()('list')).people.find(p=>p.linked);
  assert.equal(merged.name,'Alexander');
  assert.deepEqual(await x.call('sms'),sms);
  const undo=await x.call('plan',{accountId:'local-unlink',keys:merged.linkKeys});
  assert.deepEqual(await x.call('apply',{token:undo.token,keys:[merged.key]}),{unlinked:true});
  assert.deepEqual(await x.call('list'),list);
  assert.deepEqual(x.written,[]);
});
test('Google desktop client import ignores embedded URLs and rejects web clients and oversized files',async t=>{
  const {home}=fixture(t);
  const file=path.join(home,'client.json');
  const client={client_id:'test.apps.googleusercontent.com',client_secret:'example',token_uri:'https://example.org'};
  fs.writeFileSync(file,JSON.stringify({installed:client}));
  assert.deepEqual(await pickClient({showOpenDialog:async()=>({filePaths:[file]})},{}),
    {clientId:client.client_id,clientSecret:'example'});
  fs.writeFileSync(file,JSON.stringify({web:client}));
  assert.throws(()=>readClient(file));
  fs.writeFileSync(file,' '.repeat(65537));
  assert.throws(()=>readClient(file));
});

if (process.env.WB_TEST_CITATION_CHROME) test('Contacts previews each Google destination, applies one update and undoes a local merge',async t=>{
  const x=fixture(t); await x.choose();
  const records = [];
  x.call=x.open({history:{record:r=>records.unshift({...r,at:1700000000000}),list:()=>({rows:records})},
    office:{ read:async()=>({connected:true,at:1700000000000,email:'desk@example.org',cards:[
      {accountId:'controlgrid',id:'office1',name:'Team Alex',numbers:['+12025550104'],emails:['team@example.org']},
      {accountId:'controlgrid',id:'office2',name:'Team supplier',numbers:['+12025550999'],emails:[]},
    ]}) }});
  x.cards.push({id:'alex-work',accountId:'work',name:'Alex',numbers:['+12025550104'],emails:[]},
    {id:'ben',accountId:'work',name:'Ben Park',numbers:['+12025550182'],emails:[]},
    {id:'benny',accountId:'me',name:'Benny',numbers:['+12025550182'],emails:['ben@example.org']});
  const browser=await require('puppeteer').launch({executablePath:process.env.WB_TEST_CITATION_CHROME,headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(5000);
  const read=file=>fs.readFileSync(path.join(__dirname,'../public',file),'utf8');
  const html=read('index.html');
  const book=html.slice(html.indexOf('<div id="kp-book"'),html.indexOf('<div id="kp-legacy-contacts"'));
  await page.setContent('<!doctype html><main class="kp" id="kp-contacts">'+book+'<div id="kp-legacy-contacts"></div></main>');
  for(const file of ['styles.css','workspace.css','keyphone.css']) await page.addStyleTag({content:read(file)});
  for(const file of ['phone-directory.js','contact-list.js','unified-contacts.js']) await page.addScriptTag({content:read(file)});
  await page.exposeFunction('bridge',x.call);
  await page.evaluate(async()=>{
    window.desktop={contactBooks:window.bridge};
    window.panel=createUnifiedContacts(()=>{throw Error('Phone write');});
    await window.panel.open();
  });
  const click=async selector=>{await page.waitForSelector(selector,{visible:true}); await page.click(selector);};
  const text=sel=>page.$eval(sel,el=>el.textContent);
  const idle=()=>page.waitForFunction(()=>!document.querySelector('#book-refresh').disabled);
  const snap=async name=>{
    assert.ok(await page.$eval('#kp-book',el=>el.scrollWidth<=el.clientWidth));
    if(process.env.WB_CONVO_SCREENSHOTS)await page.screenshot({path:path.join(process.env.WB_CONVO_SCREENSHOTS,name+'.png')});
  };
  assert.match(await text('#book-destination'),/desk@example.org/);
  await page.setViewport({width:1236,height:810});
  await click('#book-origins [data-origin=controlgrid]');
  assert.equal(await page.$$eval('#book-list > *',rows=>rows.length),2);
  await click('#book-list summary');
  assert.match(await text('#book-list'),/Team Alex/);
  await snap('controlgrid-compare');
  await click('#book-origins [data-origin=controlgrid]');
  await click('#book-fix'); await idle();
  assert.equal(await page.$$eval('#book-list input:checked',rows=>rows.length),1);
  assert.match(await text('#book-copy-title'),/Auto-fix.*desk@example.org/);
  assert.doesNotMatch(await text('#book-list'),/team@example.org|Team supplier/);
  await snap('auto-fix');
  await click('#book-check'); await click('#book-cancel');
  assert.equal(x.written.length,0);
  await click('#book-back');
  await click('#book-plan'); await idle();
  assert.match(await text('#book-list'),/Add alex@example.org/);
  await click('#book-select');
  await snap('compare-google');
  await page.select('#book-target','me'); await idle();
  assert.equal(await page.$eval('#book-check',el=>el.disabled),true);
  await click('#book-select'); await click('#book-check');
  assert.match(await text('#book-confirm-title'),/home@example.org/);
  await click('#book-cancel');
  await page.select('#book-target','work'); await idle();
  await click('#book-list input'); await click('#book-check');
  assert.match(await text('#book-selected'),/Saved.*12025550104.*Add.*alex@example.org/s);
  await click('#contact-approve'); await idle();
  assert.equal(x.written.length,1);
  assert.deepEqual(x.written[0].emails,['alex@example.org']);
  assert.match(await text('#book-status'),/1 contact updated/);
  await click('#book-history'); await idle();
  assert.match(await text('#book-log-rows'),/Alex.*home@example.org.*desk@example.org.*alex@example.org/s);
  await snap('contact-history');
  await click('#book-log-close');
  await click('#book-review'); await click('.book-group [data-compare=number]');
  assert.match(await text('#book-match'),/Merge details into desk@example.org/);
  await click('#book-match .btn:not(.primary)'); await idle();
  assert.match(await text('#book-confirm'),/Ben Park.*Add.*ben@example.org/s);
  await click('#book-cancel');
  await page.setViewport({width:390,height:844});
  await snap('merge-comparison');
  await click('#book-match .primary'); await idle();
  assert.match(await text('#book-confirm'),/Merge on this PC.*Ben Park.*Benny/s);
  await click('#contact-approve'); await idle();
  assert.match(await text('#book-status'),/Merged on this PC/);
  await page.select('#book-source','linked');
  await click('#book-list summary');
  assert.equal(await text('#book-list button'),'Separate on this PC');
  await click('#book-list button'); await idle();
  await click('#contact-approve'); await idle();
  assert.match(await text('#book-status'),/separated/);
  assert.equal(x.written.length,1);
  await page.evaluate(()=>window.panel.close());
  assert.doesNotMatch(await text('#kp-book'),/example\.org|Benny|Alex|120255/i);
  assert.deepEqual(errors,[]);
});

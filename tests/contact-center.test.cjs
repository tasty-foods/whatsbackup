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
      if (cmd==='list') { x.reads++; return {accounts:x.accounts,cards:x.cards,errors:x.errors}; }
      if (cmd==='disconnect') x.accounts=x.accounts.filter(a=>a.id!==input.accountId);
      return {accounts:x.accounts,configured:true};
    }},
    automatic:{state:()=>({auto:x.automatic,autoAccount:x.automatic?'work':''}),
      set:async (id,on)=>{x.automatic=on;},run:async id=>{x.ran=id;}},
  };
  x.open=()=>createCenter(opts).request;
  x.call=x.open();
  x.choose=async()=>assert.equal((await x.call('primary',{accountId:'work'})).primary,'work');
  x.plan=()=>x.call('plan',{accountId:'work'});
  return x;
}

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

'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {createOffice,project,compareOffice} = require('../electron/controlgrid-contacts');
const {createHistory} = require('../electron/contact-history');
const {combine} = require('../public/contact-list');
const id = n => '02345678-1234-4234-8234-12345678901' + n;
const vault = {isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s).reverse(),decryptString:b=>b.reverse().toString()};
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'wb-office-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  return home;
}
const body = () => ({currentUser:{id:id(1),email:'desk@example.org'},truncated:true,contacts:[
  {id:id(2),visibility:'team',displayName:'Team desk',phone:'+12025550101',whatsapp:'+12025550101',
    additionalPhones:[{value:'+12025550102'}],email:'TEAM@example.org',additionalEmails:[{value:'desk@example.org'}],
    notes:'sensitive',emailRecipients:[{email:'extra@example.org'}]},
  {id:id(3),visibility:'private',displayName:'Private Card',phone:'+12025550103'},
  {id:'../../external',visibility:'team',displayName:'Bad card'},
  {id:id(4),displayName:'Unknown visibility'},
]});
test('ControlGrid OS projection only reads team contact fields and keeps shared numbers separate',()=>{
  const book = project(body());
  assert.equal(book.truncated,true);
  assert.deepEqual(book.cards,[{id:id(2),name:'Team desk',accountId:'controlgrid',
    numbers:['+12025550101','+12025550102'],emails:['team@example.org','desk@example.org']}]);
  const people = combine(['Alex','Bob'].map((name,i)=>({id:i,accountId:'work',name,numbers:['+12025550101']})));
  const view = compareOffice(people,book.cards);
  assert.equal(view.length,3);
  assert.equal(view.find(p=>p.officeOnly).ambiguous,true);
  assert.equal(view.filter(p=>p.office).length,0);
  assert.throws(()=>project({contacts:[]}));
});
test('office sign-in uses a separate browser session, fixed read endpoint, identity check and local disconnect',async t=>{
  const home = fixture(t);
  const data = body(), requests = [];
  let win,clears=0;
  const partition = Object.assign(new EventEmitter(),{
    setPermissionRequestHandler(){},setPermissionCheckHandler(){},async clearCache(){},async clearStorageData(){clears++;},
    fetch:async (url, init) => {
      requests.push({url,init});
      return Response.json(data);
    },
  });
  class Window extends EventEmitter {
    constructor(opts) {
      super();
      win = this;
      this.options = opts;
      this.webContents = Object.assign(new EventEmitter(),{setWindowOpenHandler(){},
        getURL:()=> 'https://app.controlgridos.com/master-data/contacts'});
    }
    async loadURL(url) { this.url=url; }
    isDestroyed(){return this.closed;}
    destroy(){this.closed=true;this.emit('closed');}
  }
  const office = createOffice({home,safeStorage:vault,parent:()=>null,BrowserWindow:Window,
    session:{fromPartition:(name)=>{assert.match(name,/^persist:whatsbackup-office$/);return partition;}}});
  assert.deepEqual(await office.read(),{connected:false});
  const connect = office.connect();
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(win.url,/^https:\/\/app\.controlgridos\.com\/login/);
  assert.equal(win.options.webPreferences.nodeIntegration,false);
  assert.equal(win.options.webPreferences.preload,undefined);
  let blocked=false;
  win.webContents.emit('will-navigate',{preventDefault(){blocked=true;}},'https://app.controlgridos.com.example.org/');
  assert.ok(blocked);
  win.webContents.emit('did-finish-load');
  assert.equal((await connect).connected,true);
  assert.equal((await office.read()).cards.length,1);
  assert.equal(requests.length,1);
  assert.equal(requests[0].url,'https://app.controlgridos.com/api/contacts');
  assert.equal(requests[0].init.method,'GET');
  assert.equal(requests[0].init.body,undefined);
  data.currentUser.id=id(5);
  assert.match((await office.read(true)).error,/account changed/);
  await office.disconnect();
  assert.equal(clears,2);
  assert.deepEqual(await office.read(),{connected:false});
  const retry = office.connect();
  await new Promise(resolve=>setImmediate(resolve));
  office.cancel();
  assert.equal((await retry).cancelled,true);
  assert.deepEqual(await office.read(),{connected:false});
});
test('history survives reopening, omits unrelated fields and preserves unreadable storage',t=>{
  const home=fixture(t);
  const make=()=>createHistory({home,safeStorage:vault,now:()=>234});
  const row={action:'Details added',name:'Fixture',from:'Keyphone',to:'office@example.org',method:'Manual review'};
  make().record({...row,secret:'discard'});
  assert.deepEqual(make().list(),{rows:[{...row,at:234,numbers:[],emails:[]}],incomplete:false});
  const file=path.join(home,'contact-activity.bin');
  assert.doesNotMatch(fs.readFileSync(file,'utf8'),/Fixture|example/);
  fs.writeFileSync(file,'damaged');
  const log=make();
  log.record(row);
  assert.ok(log.list().incomplete);
  assert.equal(fs.readFileSync(file,'utf8'),'damaged');
});

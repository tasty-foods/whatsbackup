'use strict';
// Run with node tests/controlgrid-desktop-smoke.cjs. Exercise Electron's
// isolated sign-in window and session.fetch using an offline directory.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
if (!process.versions.electron) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-grid-fixture-'));
  try {
    const env = {...process.env, WB_OFFICE_FIXTURE:home,LOCALAPPDATA:home,APPDATA:home};
    delete env.ELECTRON_RUN_AS_NODE;
    const result = require('node:child_process').spawnSync(require('electron'), [
      '--disable-background-networking','--disable-component-update','--disable-sync','--disable-gpu',
      '--user-data-dir=' + path.join(home,'browser'),__filename,
    ], {env,timeout:30000,windowsHide:true,stdio:'inherit'});
    if (result.error) throw result.error;
    assert.equal(result.status,0);
    assert.ok(fs.existsSync(path.join(home,'passed')));
    console.log('ControlGrid OS offline Electron sign-in and read-only directory checks passed.');
  } finally {
    assert.equal(path.dirname(home),path.resolve(os.tmpdir()));
    assert.ok(path.basename(home).startsWith('wb-grid-fixture-'));
    fs.rmSync(home,{recursive:true,force:true,maxRetries:6,retryDelay:200});
  }
} else {
  const {app,session,BrowserWindow} = require('electron');
  const home = process.env.WB_OFFICE_FIXTURE;
  assert.ok(home && home === process.env.LOCALAPPDATA && path.basename(home).startsWith('wb-grid-fixture-'));
  app.on('window-all-closed',()=>{});
  app.whenReady().then(async()=>{
    const profile = session.fromPartition('persist:whatsbackup-office',{cache:false});
    const calls = [];
    const origin = 'https://app.controlgridos.com';
    profile.protocol.handle('https',request=>{
      const url = new URL(request.url);
      if (url.origin !== origin || request.method !== 'GET') throw Error('Unexpected destination or write');
      if (url.pathname === '/login') {
        assert.equal(url.searchParams.get('next'),'/master-data/contacts');
        return new Response('<script>location.replace("/master-data/contacts")</script>',{headers:{'Content-Type':'text/html'}});
      }
      if (url.pathname === '/master-data/contacts') return new Response('<p>Fixture</p>',{headers:{'Content-Type':'text/html'}});
      if (url.pathname === '/api/contacts') {
        calls.push(request.method);
        return Response.json({currentUser:{id:'12345678-1234-4000-8000-111111111111',email:'sample@example.org'},
          contacts:[{id:'12345678-1234-4000-8000-111111111112',visibility:'team',displayName:'Sample Company',email:'sample@example.org'},
            {id:'12345678-1234-4000-8000-111111111113',visibility:'private',displayName:'Excluded'}]});
      }
      return new Response('',{status:404});
    });
    class HiddenOwner {
      constructor(config) {
        assert.equal(config.webPreferences.session,profile);
        assert.ok(config.webPreferences.sandbox && !config.webPreferences.nodeIntegration && !config.webPreferences.preload);
        return new BrowserWindow({...config,show:false});
      }
    }
    const office = require('../electron/controlgrid-contacts').createOffice({home,session,BrowserWindow:HiddenOwner,
      parent:()=>null,safeStorage:{encryptString:s=>Buffer.from(s),decryptString:b=>b.toString(),isEncryptionAvailable:()=>true}});
    const timer=setTimeout(()=>office.cancel(),10000);
    assert.equal((await office.connect()).connected,true);
    clearTimeout(timer);
    assert.equal((await office.read()).cards.length,1);
    assert.equal((await office.read(true)).cards[0].name,'Sample Company');
    assert.deepEqual(calls,['GET','GET']);
    await office.disconnect();
    assert.equal((await office.read()).connected,false);
    fs.writeFileSync(path.join(home,'passed'),'OK');
    app.exit(0);
  }).catch(error=>{console.error(error);app.exit(1);});
}

'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { once } = require('node:events');

const home = process.env.WB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-import-trash-'));
process.env.WB_NO_WHATSAPP = '1';
delete process.env.WA_CLOUD_DIR;
const store = require('../src/store'), cfg = require('../src/config'), cleanup = require('../src/cleanup');
const screen = require('../src/import-screen');
store.ensureDirs();
require('../src/settings').write({ setupComplete:true, aiEnabled:false, importScreening:true });
after(() => {
  cleanup.shutdown();
  screen.close();
  require('../src/messages').close();
  fs.rmSync(home, { recursive:true, force:true, maxRetries:5 });
});
function add(id, action, extra = {}) {
  const bytes = Buffer.from('Copy of ' + id);
  const rec = { id, filename:id + '.txt', originalFilename:id + ' original.txt', size:bytes.length, ts:Date.now(),
    source:'dropbox', kind:'document', hash:crypto.createHash('sha256').update(bytes).digest('hex'),
    ...(action && { importScreen:{ action, at:Date.now(), reason:'Check this file', evidence:'text' } }), ...extra };
  const file = path.join(cfg.FILES_DIR,rec.filename);
  fs.writeFileSync(file,bytes);
  assert.ok(store.addRecord(rec));
  return {rec,file,bytes};
}

test('Trash and restore only affect the staged file and keep its original decision across restart', async t => {
  const restarts = [];
  t.mock.method(require('../src/backup'),'nudge', rec => restarts.push(rec.id));
  t.mock.method(require('../src/ai'),'noteNewMedia', rec => restarts.push(rec.id));
  const a = add('review','review'), b = add('skipped','skip');
  const cloud = cfg.CLOUD_ROOT = path.join(home,'archive-copies');
  t.after(() => { cfg.CLOUD_ROOT=''; });
  fs.mkdirSync(path.join(cloud,'Files'),{recursive:true});
  const unrelated = path.join(cloud,'Files',a.rec.filename);
  fs.writeFileSync(unrelated,'Unrelated cloud file');
  const read = t.mock.method(store,'listRecords', () => { throw Error('Library scan'); });
  const held = await cleanup.suggest({heldOnly:true});
  assert.equal(held.totalCount,1);
  assert.equal(held.groups[0].items[0].id,'review');
  const moved = await cleanup.quarantine(['review','skipped'],'import-review');
  assert.deepEqual(moved.movedIds,['review']);
  assert.equal(moved.failed[0].id,'skipped');
  assert.equal(fs.readFileSync(unrelated,'utf8'),'Unrelated cloud file');
  fs.renameSync(cloud,cloud+'-offline');
  assert.equal((await cleanup.quarantine(['skipped'],'import-skipped')).moved,1);
  assert.equal(read.mock.callCount(),0);
  read.mock.restore();
  assert.deepEqual(store.heldImports(),[]);
  assert.equal(screen.history().total,0);
  store.loadAll();
  const list = cleanup.list();
  assert.ok(list.items.every(i=>i.wasHeld));
  assert.ok(list.items.every(i=>i.source==='dropbox'));
  assert.equal(list.items.find(i=>i.wasSkipped).name,b.rec.originalFilename);
  assert.equal((await cleanup.restore(['review','skipped'])).restored,2);
  store.loadAll();
  assert.equal(store.counts().total,0);
  assert.equal(screen.history().items[0].id,'skipped');
  assert.equal((await cleanup.suggest({heldOnly:true})).totalCount,1);
  assert.deepEqual(restarts,[]);
  for (const { file, bytes } of [a,b]) assert.deepEqual(fs.readFileSync(file),bytes);
  assert.equal((await cleanup.quarantine(['skipped'],'import-skipped')).moved,1);
  assert.equal((await cleanup.purge(['skipped'])).removed,1);
  assert.ok(store.get('skipped').purged);
  assert.equal(screen.history().total,0);
  assert.ok(fs.existsSync(a.file));
});

test('restore keeps a changed payload even if the original path has matching bytes again', async () => {
  const {file,bytes} = add('recreated','review');
  assert.equal((await cleanup.quarantine(['recreated'],'import-review')).moved,1);
  const row = cleanup.list().items.find(i=>i.id==='recreated');
  const payload = path.join(cleanup.QUARANTINE_DIR, row.filename);
  fs.writeFileSync(file, bytes);
  const different = Buffer.alloc(bytes.length, 42);
  fs.writeFileSync(payload, different);
  const result = await cleanup.restore(['recreated']);
  assert.equal(result.restored,0);
  assert.match(result.failed[0].error,/changed/);
  assert.ok(store.isHidden('recreated'));
  assert.deepEqual(fs.readFileSync(payload),different);
  assert.deepEqual(fs.readFileSync(file),bytes);
  fs.writeFileSync(payload,bytes);
  assert.equal((await cleanup.restore(['recreated'])).restored,1);
  assert.equal(fs.existsSync(payload),false);
  assert.deepEqual(fs.readFileSync(file),bytes);
});

test('stale, shared or altered files cannot be removed with an earlier review selection', async () => {
  const held = add('held','review');
  const changed = add('changed','skip');
  const shared = add('shared','skip',{alsoFrom:{pcloud:'source.txt'}});
  const same = add('same','review');
  store.addRecord({ id:'alias', kind:'document', source:'gmail', filename:same.rec.filename, ts:1 });
  fs.writeFileSync(changed.file,'New contents');
  const skip = await cleanup.quarantine(['held','changed','shared'],'import-skipped');
  assert.equal(skip.moved,0);
  assert.equal(skip.failed.length,3);
  assert.equal((await cleanup.quarantine(['same'],'import-review')).moved,0);
  assert.ok(screen.skipReviewed(['held']).ok);
  assert.equal((await cleanup.quarantine(['held'],'import-review')).moved,0);
  for (const {rec,file} of [held,changed,shared,same]) {
    assert.ok(fs.existsSync(file));
    assert.ok(!store.isHidden(rec.id));
  }
  assert.equal(cleanup.list().count,0);
});

test('already imported review suggestions remain recoverable without modifying an external source', async t => {
  const rec = add('imported',null,{source:'pcloud',originalFilename:'~$test.xlsx'});
  const source = path.join(home,'source.xlsx');
  fs.copyFileSync(rec.file,source);
  const nudge = t.mock.method(require('../src/backup'),'nudge', () => {});
  assert.equal((await cleanup.quarantine(['imported'],'import-staged')).moved,0);
  assert.equal((await cleanup.quarantine(['imported'],'import-review')).moved,1);
  assert.equal(fs.existsSync(rec.file),false);
  assert.equal(cleanup.list().items[0].name,'~$test.xlsx');
  assert.equal((await cleanup.restore(['imported'])).restored,1);
  assert.deepEqual(fs.readFileSync(rec.file),rec.bytes);
  assert.deepEqual(fs.readFileSync(source),rec.bytes);
  assert.ok(store.get('imported').importKept);
  assert.equal(nudge.mock.callCount(),0);
  store.flushFields();
});

test('direct Library Trash refuses changed files, mismatched mirrors and other records’ cloud paths', async t => {
  const cloud = cfg.CLOUD_ROOT = path.join(home,'selection-cloud');
  t.after(() => { cfg.CLOUD_ROOT=''; });
  fs.mkdirSync(path.join(cloud,'Files'),{recursive:true});
  const local = add('replaced'), stale = add('stale', null, {hash:undefined}), shared = add('colliding');
  const correct = add('correct');
  fs.writeFileSync(local.file, Buffer.alloc(local.bytes.length));
  const mirror = rec => path.join(cloud,'Files',rec.filename);
  fs.writeFileSync(mirror(stale.rec), Buffer.alloc(stale.bytes.length));
  fs.copyFileSync(shared.file, mirror(shared.rec));
  add('other', null, {cloudFile:'Files/colliding.txt'});
  fs.copyFileSync(correct.file, mirror(correct.rec));
  const moved = await cleanup.quarantine(['replaced','stale','colliding','correct'],'chosen');
  assert.deepEqual(moved.movedIds,['correct']);
  assert.equal(moved.failed.length,3);
  assert.equal(fs.existsSync(mirror(correct.rec)),false);
  for (const {rec,file} of [local,stale,shared]) {
    assert.ok(fs.existsSync(file));
    assert.ok(!store.isHidden(rec.id));
  }
  assert.deepEqual(fs.readFileSync(mirror(stale.rec)),Buffer.alloc(stale.bytes.length));
  assert.deepEqual(fs.readFileSync(mirror(shared.rec)),shared.bytes);
  assert.equal((await cleanup.restore(['correct'])).restored,1);
  assert.deepEqual(fs.readFileSync(mirror(correct.rec)),correct.bytes);
  assert.deepEqual(fs.readFileSync(correct.file),correct.bytes);
});

test('cleanup routes page local skips separately and process every ID, including selections over 5,000', async t => {
  for (let n=0;n<41;n++) add('local-'+n,'skip');
  const remote = 'gmail_'+'9'.repeat(64);
  assert.equal(screen.before({id:remote,source:'gmail',kind:'image',account:'fixture@example.test',messageId:'id',inline:true,name:'pixel.gif',size:52,mime:'image/gif'}).action,'skip');
  const server=require('../src/web')().listen(0,'127.0.0.1');
  t.after(()=>{ server.close(); server.closeAllConnections(); });
  await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port+'/api/cleanup/';
  const request = async (url,body) => (await fetch(base+url,body && {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})).json();
  const first = await request('skipped-imports?local=1'), second = await request('skipped-imports?local=1&offset=40');
  assert.equal(first.items.length,40);
  assert.equal(first.total,first.local);
  assert.equal(first.beforeDownload,0);
  const rows=[...first.items,...second.items];
  assert.ok(rows.every(r=>r.local && r.id!==remote));
  assert.equal(new Set(rows.map(r=>r.id)).size,first.total);
  assert.equal((await request('skipped-imports')).beforeDownload,1);
  assert.ok((await request('suggest?held=1')).groups.every(g=>g.items.every(i=>i.held)));
  assert.equal((await request('quarantine',{ids:[remote],reason:'import-skipped'})).moved,0);
  assert.equal((await request('skipped-imports')).beforeDownload,1);
  const regular = add('from-library');
  for (const reason of [['chosen'],'invalid']) {
    assert.match((await request('quarantine',{ids:[regular.rec.id],reason})).error,/Unknown Trash/);
    assert.ok(fs.existsSync(regular.file));
  }
  assert.equal((await request('quarantine',{ids:[regular.rec.id],reason:'Selected in ChatGPT'})).moved,1);
  assert.equal((await request('list')).items[0].reason,'chosen');
  assert.equal((await request('restore',{ids:[regular.rec.id]})).restored,1);
  const ids=Array.from({length:5000},(_,i)=>'missing-'+i);
  ids.push('local-0');
  const result=await request('quarantine',{ids,reason:'import-skipped'});
  assert.equal(result.failed.length,5000);
  assert.deepEqual(result.movedIds,['local-0']);
  assert.equal((await request('restore',{ids:result.movedIds})).restored,1);
});

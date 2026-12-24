'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createImporter } = require('../src/drive-import');
const { setTimeout: delay } = require('node:timers/promises');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-drive-test-'));
  const input = path.join(root, 'source');
  const cfg = { CLOUD_ROOT:path.join(input, 'WhatsApp Media'), MEDIA_ROOT:path.join(input, 'Library') };
  Object.assign(cfg, { FILES_DIR:path.join(cfg.MEDIA_ROOT, 'files'), IMAGES_DIR:path.join(cfg.MEDIA_ROOT,'images'),
    LOCAL_VIDEO_DIR:path.join(cfg.MEDIA_ROOT,'videos') });
  const paths = { DATA_DIR:path.join(input, 'data'), APP_HOME:path.join(root,'app') };
  const prefs = { cloudRoot:cfg.CLOUD_ROOT, previousCloudRoots:[path.join(input,'Previous')] };
  const settings = { read:()=>({ ...prefs }), write:p=>Object.assign(prefs,p) };
  const rows = new Map(), histories = new Map(), scheduled = [], copied = [], drives = [];
  const store = { get:id=>rows.get(id), everyRecord:()=>[...rows.values()], addRecord:r=>{ if(rows.has(r.id)) return false; rows.set(r.id,r); return true; },
    setField:(id,key,value)=>{rows.get(id)[key]=value;}, isHidden:()=>false, catalogRevision:()=>String(rows.size) };
  const history = { read:s=>histories.get(s), write:(s,v)=>histories.set(s,v) };
  async function put(name,data) {
    const file=path.join(input,name); await fs.mkdir(path.dirname(file),{recursive:true}); await fs.writeFile(file,data);
    return file;
  }
  async function make(source='pcloud',remote=null) {
    const drive = createImporter({source,cfg,paths,store,history,settings,remote,
      noteNewMedia:r=>scheduled.push(r), nudgeBackup:r=>copied.push(r)});
    drives.push(drive); await drive.init(); return drive;
  }
  async function done(drive) {
    for (let i=0;i<500 && drive.getState().busy;i++) await delay(10);
    assert.equal(drive.getState().busy,false);
    return drive.getState().lastRun;
  }
  t.after(async()=>{
    await Promise.all(drives.map(d=>d.shutdown()));
    assert.equal(path.dirname(root),path.resolve(os.tmpdir()));
    assert.match(path.basename(root),/^wb-drive-test-/);
    await fs.rm(root,{force:true,recursive:true});
  });
  return { cfg, input, prefs, rows, scheduled, copied, put, make, done };
}

test('mounted pCloud reads sibling folders only, deduplicates across names and never queues a pCloud upload', async t=>{
  const f = await fixture(t), drive = await f.make();
  const original = await f.put('Camera/photo.jpg','photo');
  await f.put('Archive/renamed.jpeg','photo');
  await f.put('WhatsApp Media/Copies/avoid.jpg','backup');
  await f.put('WhatsApp Media 2/keep.pdf','pdf');
  await f.put('Previous/avoid.jpg','old');
  await f.put('data/settings.json','private');
  await f.put('Notes/letter.txt','hello world');
  await f.put('Videos/clip.mp4','video');
  await f.put('unfinished.jpg.part','partial');
  await fs.symlink(f.cfg.CLOUD_ROOT, path.join(f.input,'redirect'), 'junction');
  await assert.rejects(drive.configure({directory:f.cfg.CLOUD_ROOT}),/inside WhatsBackUp/);
  assert.ok((await drive.configure({directory:f.input,minutes:0})).ok);
  let run = await f.done(drive);
  assert.equal(run.failed,0,run.firstError); assert.equal(run.saved,4);
  assert.equal(run.duplicates,1); assert.equal(f.scheduled.length,4); assert.equal(f.copied.length,0);
  assert.deepEqual([...f.rows.values()].map(r=>r.kind).sort(),['document','document','image','video']);
  assert.equal(await fs.readFile(original,'utf8'),'photo');
  assert.equal(drive.getState().nextScanAt,null);
  assert.ok(drive.start().ok);
  run=await f.done(drive);
  assert.equal(run.unchanged,5); assert.equal(run.saved,0);
  await f.put('Camera/photo.jpg','newer version');
  const doc=[...f.rows.values()].find(r=>r.docName==='letter.txt');
  await fs.unlink(path.join(f.cfg.FILES_DIR,doc.filename));
  assert.ok(drive.start().ok);
  run=await f.done(drive);
  assert.equal(run.saved,2); assert.equal(f.rows.size,5);
  assert.equal(await fs.readFile(path.join(f.cfg.FILES_DIR,doc.filename),'utf8'),'hello world');
  await drive.disconnect();
  assert.equal(drive.start().ok,false); assert.equal(f.rows.size,5);
});

test('same bytes arriving together from Drive and Dropbox create one searchable record and retain both sources', async t=>{
  const f=await fixture(t);
  let downloads=0;
  function remote(name) {return {
    status:()=>({linked:true,account:name}), init:async()=>{}, stop(){}, shutdown:async()=>{},
    async *list(){ yield {id:'1',name,revision:'once',mime:'application/pdf',size:5}; },
    async download(item,file){downloads++; await fs.writeFile(file,'paper');},
  };}
  const a=await f.make('googledrive',remote('Report.pdf')), b=await f.make('dropbox',remote('Copy.pdf'));
  assert.ok(a.getState().nextScanAt); assert.ok(a.start().ok); assert.ok(b.start().ok);
  const runs=await Promise.all([f.done(a),f.done(b)]);
  assert.equal(runs[0].saved+runs[1].saved,1,JSON.stringify(runs));
  assert.equal(runs[0].duplicates+runs[1].duplicates,1);
  assert.equal(f.scheduled.length,1); assert.equal(f.copied.length,1);
  const row=[...f.rows.values()][0];
  assert.deepEqual([row.source,...Object.keys(row.alsoFrom)].sort(),['dropbox','googledrive']);
  assert.ok(a.start().ok); assert.ok(b.start().ok);
  await Promise.all([f.done(a),f.done(b)]);
  assert.equal(downloads,2);
});

test('photo folder sees existing untagged Library bytes, ignores documents, and adds only new media', async t=>{
  const f=await fixture(t), drive=await f.make('photofolder');
  await f.put('Library/images/already.jpg','old image');
  f.rows.set('old',{id:'old',kind:'image',size:9,filename:'already.jpg'});
  await f.put('renamed.png','old image');
  await f.put('new.png','new image');
  await f.put('ignore.txt','note');
  await drive.configure({directory:f.input, minutes:0});
  const run=await f.done(drive);
  assert.equal(run.saved,1);assert.equal(run.duplicates,1);assert.equal(run.skipped,1);
  assert.equal(f.rows.get('old').alsoFrom.googlephotos,'renamed.png');
  assert.equal(f.scheduled[0].source,'googlephotos');
});

test('stopping an import cancels its stream and retains no partial record', async t=>{
  const f=await fixture(t);
  let started;
  const ready=new Promise(resolve=>{started=resolve;});
  const drive=await f.make('dropbox',{
    status:()=>({linked:true}), init:async()=>{},stop(){},shutdown:async()=>{},
    async *list(){yield {id:'1',name:'A.txt',size:10,mime:'text/plain'};},
    async download(item,file,{signal}){await fs.writeFile(file,'short');started();await delay(10000,null,{signal});},
  });
  drive.start();await ready;drive.stop();
  assert.ok((await f.done(drive)).cancelled); assert.equal(f.rows.size,0);
  assert.deepEqual(await fs.readdir(f.cfg.FILES_DIR),[]);
});

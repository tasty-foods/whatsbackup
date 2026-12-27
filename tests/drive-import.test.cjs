'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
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
    isImportHeld:r=>!!r.importScreen && !r.importKept,
    setField:(id,key,value)=>{rows.get(id)[key]=value;}, isHidden:()=>false, catalogRevision:()=>String(rows.size) };
  const history = { read:s=>histories.get(s), write:(s,v)=>histories.set(s,v) };
  async function put(name,data) {
    const file=path.join(input,name); await fs.mkdir(path.dirname(file),{recursive:true}); await fs.writeFile(file,data);
    return file;
  }
  async function make(source='pcloud',remote=null,screen=null) {
    const drive = createImporter({source,cfg,paths,store,history,settings,remote,screen,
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
  return { cfg, input, prefs, paths, settings, store, rows, scheduled, copied, put, make, done };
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

test('drive preflight skips before any download and retries a requested restore until the revision is saved', async t => {
  const f = await fixture(t), checks = [], restored = [];
  let revision = 'r1', restore = false, downloads = 0;
  const drive = await f.make('dropbox', {
    status: () => ({ linked: true, account: 'private@example.com' }), init() {}, stop() {}, shutdown() {},
    async *list() { yield { id: '/private/file', name: 'Thumbs.db', revision, size: 4, mime: 'application/octet-stream' }; },
    async download(item, file) {
      if (++downloads === 1) throw Error('Temporary connection interruption.');
      await fs.writeFile(file, 'data');
    },
  }, {
    async before(info) {
      assert.equal(info.source, 'dropbox');
      assert.equal(info.name, 'Thumbs.db');
      assert.equal(info.kind, 'document');
      assert.equal(info.signal.aborted, false);
      assert.deepEqual(Object.keys(info).sort(), ['id', 'kind', 'mime', 'name', 'signal', 'size', 'source']);
      assert.match(info.id, /^dropbox_[a-f0-9]{64}$/);
      checks.push(info.id);
      return { action: restore ? 'keep' : 'skip' };
    },
    inspect() { throw Error('A deliberate restore must never be screened a second time.'); },
    apply(record, decision) { assert.equal(decision.action, 'keep'); return false; },
    restored(id) { assert.equal(f.rows.size, 1); restored.push(id); },
  });
  const scan = async () => { assert.ok(drive.start().ok); return f.done(drive); };
  const first = await scan();
  assert.equal(first.autoSkipped, 1);
  assert.equal(first.complete, true, first.firstError);
  assert.equal((await scan()).autoSkipped, 1);
  assert.equal(downloads, 0);
  assert.equal(f.rows.size, 0);
  restore = true;
  assert.equal((await scan()).failed, 1);
  assert.deepEqual(restored, []);
  const saved = await scan();
  assert.equal(saved.saved, 1, saved.firstError);
  assert.equal(f.scheduled[0].importKept, true);
  assert.equal(f.copied.length, 1);
  assert.deepEqual(restored, [checks[0]]);
  assert.equal((await scan()).unchanged, 1);
  assert.equal(checks.length, 4);
  assert.equal(new Set(checks).size, 1);
  revision = 'r2'; restore = false;
  assert.equal((await scan()).autoSkipped, 1);
  assert.notEqual(checks[4], checks[0]);
  assert.equal(downloads, 2);
});

test('screen only unique bytes, keep review separate from auto skips and suppress both AI and backup while held', async t => {
  const f = await fixture(t), checked = [], applied = [];
  await f.put('logo.png', 'logo');
  await f.put('duplicate.png', 'logo');
  await f.put('flyer.pdf', 'flyer');
  await f.put('family.jpg', 'family');
  const drive = await f.make('googledrive', null, {
    before() { return null; },
    async inspect(candidate) {
      assert.match(candidate.file, /\.part$/);
      assert.equal(candidate.source, 'googledrive');
      const contents = await fs.readFile(candidate.file, 'utf8');
      assert.equal(crypto.createHash('sha256').update(contents).digest('hex'), candidate.hash);
      assert.equal(candidate.size, contents.length);
      checked.push(contents);
      return contents === 'family' ? null : { action: contents === 'logo' ? 'skip' : 'review' };
    },
    async apply(record, decision) {
      assert.equal(f.rows.has(record.id), false);
      applied.push(record.id);
      if (decision) record.importScreen = decision;
      return !!decision;
    },
  });
  await drive.configure({ directory: f.input, minutes: 0 });
  const run = await f.done(drive);
  assert.equal(run.failed, 0, run.firstError);
  assert.equal(run.saved, 1);
  assert.equal(run.images, 1);
  assert.equal(run.held, 1);
  assert.equal(run.autoSkipped, 1);
  assert.equal(run.duplicates, 1);
  assert.deepEqual(checked.sort(), ['family', 'flyer', 'logo']);
  assert.equal(applied.length, 3);
  assert.equal(f.rows.size, 3);
  assert.deepEqual(f.copied.map(r => r.docName), ['family.jpg']);
  assert.deepEqual(f.scheduled.map(r => r.docName), ['family.jpg']);
  drive.start();
  assert.equal((await f.done(drive)).unchanged, 4);
  assert.equal(checked.length, 3);
});

test('restoring a preflight skip against a held duplicate releases that record once and keeps one file', async t => {
  const f = await fixture(t), released = [], restored = [];
  await f.put('Library/images/already.jpg', 'same');
  f.rows.set('old', { id: 'old', kind: 'image', source: 'gmail', filename: 'already.jpg', size: 4, importScreen: { action: 'review' } });
  await f.put('new-name.jpg', 'same');
  const drive = await f.make('pcloud', null, {
    before() { return { action: 'keep' }; },
    async release(record) { assert.equal(record.alsoFrom, undefined); record.importKept = true; released.push(record.id); },
    restored(id) { restored.push(id); },
  });
  await drive.configure({ directory: f.input, minutes: 0 });
  const run = await f.done(drive);
  assert.equal(run.failed, 0, run.firstError);
  assert.equal(run.duplicates, 1);
  assert.deepEqual(released, ['old']);
  assert.equal(restored.length, 1);
  assert.equal(f.rows.get('old').alsoFrom.pcloud, 'new-name.jpg');
  assert.deepEqual(await fs.readdir(f.cfg.IMAGES_DIR), ['already.jpg']);
  assert.equal(f.scheduled.length, 0);
});

test('cancelling during photo inspection leaves the original intact and no staged Library file', async t => {
  const f = await fixture(t);
  const original = await f.put('photo.jpg', 'original');
  const drive = await f.make('photofolder', null, {
    before() { return null; },
    async inspect(candidate) {
      assert.equal(candidate.source, 'googlephotos');
      drive.stop();
      return { action: 'review' };
    },
  });
  await drive.configure({ directory: f.input, minutes: 0 });
  assert.equal((await f.done(drive)).cancelled, true);
  assert.equal(f.rows.size, 0);
  assert.deepEqual(await fs.readdir(f.cfg.IMAGES_DIR), []);
  assert.equal(await fs.readFile(original, 'utf8'), 'original');
});

test('real preflight history survives restart and restores only the requested drive revision', async t => {
  const f = await fixture(t), downloads = [];
  const { createScreen } = require('../src/import-screen');
  f.prefs.importScreening = true;
  f.store.heldImports = () => [...f.rows.values()].filter(f.store.isImportHeld);
  const open = () => createScreen({
    settings: f.settings, store: f.store, dataDir: f.paths.DATA_DIR,
    readDocument: async candidate => ({ chunks: [{ text: await fs.readFile(candidate.file, 'utf8') }] }),
  });
  const remote = {
    status: () => ({ linked: true, account: 'owner@example.com' }), init() {}, stop() {}, shutdown() {},
    async *list() {
      yield { id: 'folder-private', name: 'desktop.ini', revision: 'rev', size: 4, mime: 'application/octet-stream' };
      yield { id: 'mail', name: 'newsletter.txt', revision: 'v1', mime: 'text/plain' };
    },
    async download(item, file) {
      downloads.push(item.name);
      await fs.writeFile(file, item.id === 'mail' ? 'Monthly newsletter. Click here to unsubscribe.' : 'meta');
    },
  };
  let screen = open();
  try {
    const first = await f.make('googledrive', remote, screen);
    first.start();
    const run = await f.done(first);
    assert.equal(run.failed, 0, run.firstError);
    assert.equal(run.autoSkipped, 1);
    assert.equal(run.held, 1);
    assert.deepEqual(downloads, ['newsletter.txt']);
    assert.equal(f.scheduled.length, 0);
    await first.shutdown();
    screen.close();
    screen = open();
    const history = screen.history();
    assert.equal(history.beforeDownload, 1);
    assert.equal(history.items[0].name, 'desktop.ini');
    assert.doesNotMatch(JSON.stringify(history), /folder-private|owner@example/);
    assert.equal(screen.recover(history.items[0].id).queued, true);
    const next = await f.make('googledrive', remote, screen);
    next.start();
    const result = await f.done(next);
    assert.equal(result.saved, 1, result.firstError);
    assert.equal(result.unchanged, 1);
    assert.deepEqual(downloads, ['newsletter.txt', 'desktop.ini']);
    assert.equal(f.scheduled[0].importKept, true);
    assert.equal(screen.history().beforeDownload, 0);
  } finally { screen.close(); }
});

test('Drive skips a verified existing file before transfer and notices same-size damage', async t => {
  const f = await fixture(t);
  const hash = crypto.createHash('sha256').update('book').digest('hex');
  const filename = await f.put('Library/files/existing.pdf','book');
  const row = {id:'prior', source:'gmail', filename:'existing.pdf', size:4, kind:'document', hash};
  f.rows.set(row.id, row);
  let transfers = 0, verified = 0;
  const drive = await f.make('googledrive', {
    status:()=>({linked:true,account:'one'}), init(){}, stop(){}, shutdown(){},
    checkLink() { verified++; return true; },
    async *list() { yield { id:'x', name:'new.pdf', mime:'application/pdf', size:4, revision:hash, sha256:hash }; },
    async download(item,target) { transfers++; await fs.writeFile(target,'book'); }
  });
  const scan = async () => { assert.ok(drive.start().ok); return f.done(drive); };
  assert.equal((await scan()).duplicates,1);
  assert.equal(row.alsoFrom.googledrive,'new.pdf');
  assert.equal((await scan()).unchanged,1);
  assert.equal(transfers,0);
  await fs.writeFile(filename,'xxxx');
  assert.equal((await scan()).saved,1);
  assert.equal(verified,3);
  assert.equal(transfers,1);
  assert.equal(await fs.readFile(filename,'utf8'),'xxxx');
});

test('a saved folder must still exist and remain outside the destination', async t => {
  const f = await fixture(t);
  await f.put('hello.txt','test');
  f.prefs.pcloudFolder = f.input;
  const drive = await f.make();
  assert.equal(await drive.checkLink(), true);
  f.prefs.pcloudFolder = f.cfg.MEDIA_ROOT;
  await fs.mkdir(f.cfg.MEDIA_ROOT);
  await assert.rejects(drive.checkLink(), /inside WhatsBackUp/);
  f.prefs.pcloudFolder = path.join(f.input,'unavailable');
  await assert.rejects(drive.checkLink(), { code:'ENOENT' });
  assert.equal(f.rows.size, 0);
});

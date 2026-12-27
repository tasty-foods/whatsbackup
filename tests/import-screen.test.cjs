'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createScreen} = require('../src/import-screen');
const rules = require('../src/cleanup/preflight');
const sample = {
  source:'gmail',id:'gmail_'+'a'.repeat(64),messageId:'123',account:'me@example.com',
  sender:'Sales <sales@example.net>', name:'signature-01.png', mime:'image/png', size:2024,
  inline:true,kind:'image',file:'temporary.part',hash:'a'.repeat(64),
};
function setup(t) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'wb-screen-'));
  const prefs={importScreening:true,aiEnabled:true,aiConsent:true,aiMode:'imports'};
  const rows=[], calls=[], ai={
    async screenImportImage(o) { calls.push(o); return {hash:sample.hash,label:{cleanupHint:'review'}}; },
    noteNewMedia:r=>calls.push('index:'+r.id), rememberImportLabel:r=>calls.push('remember:'+r.id),
  };
  const store={
    everyRecord:()=>rows,
    isHidden:()=>false, get:id=>rows.find(r=>r.id===id),
    isImportHeld:r=>!!r.importScreen&&!r.importKept,
    heldImports:()=>rows.filter(store.isImportHeld),
    updateRecords:patches=>patches.forEach(p=>Object.assign(store.get(p.id),p)),
  };
  const screen=createScreen({settings:{read:()=>prefs},store,dataDir,ai:()=>ai,labels:()=>()=>null,
    nudge:r=>calls.push('backup:'+r.id),readDocument:c=>require('../src/content/files').screenDocument(c.file,c.name,c.mime)});
  t.after(()=>{ screen.close(); fs.rmSync(dataDir,{recursive:true,force:true}); });
  return {dataDir,prefs,rows,calls,ai,store,screen};
}

test('learned Gmail skips match only verified repeated decorations and respect an explicit Keep', t=>{
  const {screen,rows}=setup(t);
  const r={...sample,gmailInline:true,gmailAccount:sample.account,mimetype:sample.mime,originalFilename:sample.name,
    gmailAsset:{reason:'signature',width:140,height:22,inlineMessages:967}};
  rows.push(r);
  for (const patch of [{sender:'another@example.net'},{account:'another@example.net'},{inline:false},{size:2025},{name:'logo.png'}])
    assert.equal(screen.before({...sample,...patch}),null);
  assert.equal(screen.before(sample).evidence,'learned');
  r.importKept=true; screen.invalidate();
  assert.equal(screen.before({...sample,id:'gmail_'+'b'.repeat(64)}),null);
});

test('older Gmail records learn only from matching inline copies in distinct messages from one sender',t=>{
  const {screen,rows}=setup(t);
  rows.push({...sample,gmailAccount:sample.account,mimetype:sample.mime,originalFilename:sample.name,
    gmailAsset:{reason:'signature',width:140,height:22,inlineMessages:19}});
  const occurrence=(id,sender=sample.sender)=>({recordId:sample.id,hash:sample.hash,provenance:{
    sender,gmailInline:true,gmailAccount:sample.account,gmailMessageId:id,originalFilename:sample.name,mimetype:sample.mime}});
  const aliases=[occurrence('1'),occurrence('1'),occurrence('2'),occurrence('3','other@example.net')];
  assert.equal(screen.before(sample,aliases),null);
  aliases.push(...Array.from({length:12},(_,i)=>occurrence(String(i+3))));
  screen.invalidate();
  assert.equal(screen.before(sample,aliases).evidence,'learned');
});

test('pre-download history survives a restart, scopes retries and serializes cancellation against commit',t=>{
  const {screen}=setup(t);
  const c={...sample,name:'pixel.gif',mime:'image/gif',size:52};
  assert.equal(screen.before(c).action,'skip');
  screen.close();
  assert.equal(screen.history().total,1);
  assert.ok(!JSON.stringify(screen.history()).includes('example.'));
  assert.ok(screen.recover(c.id).queued);
  assert.equal(screen.retries('gmail','different').length,0);
  assert.equal(screen.claimRetry(c.id,'different'),null);
  assert.ok(screen.cancelRetry(c.id).ok);
  assert.equal(screen.claimRetry(c.id,c.account),null);
  screen.recover(c.id);
  const release=screen.claimRetry(c.id,c.account);
  assert.equal(screen.cancelRetry(c.id).ok,false);
  release();
  screen.close();
  assert.equal(screen.before(c).restore,true);
  screen.restored(c.id);
  assert.equal(screen.history().total,0);
});

test('AI sees only the temporary file, expected hash and controls. Ambiguous previews wait for a decision',async t=>{
  const {screen,rows,calls,store}=setup(t);
  const decision=await screen.inspect(sample);
  assert.deepEqual(Object.keys(calls[0]).sort(),['canSend','expectedHash','file','signal']);
  assert.equal(calls[0].expectedHash,sample.hash);
  assert.equal(decision.action,'review');
  const r={...sample}; rows.push(r);
  assert.ok(screen.apply(r,decision));
  assert.equal(screen.history().total,0);
  assert.equal(screen.skipReviewed([r.id,'gone']).ok,false);
  assert.ok(screen.skipReviewed([r.id]).ok);
  assert.equal(screen.history().local,1);
  assert.equal(calls.length,1);
  assert.ok(screen.recover(r.id).restored);
  assert.ok(!store.isImportHeld(r));
  assert.equal(screen.history().total,0);
  assert.deepEqual(calls.slice(1),['backup:'+r.id,'index:'+r.id]);
  assert.equal(screen.recover(r.id).ok,false);
});

test('high-confidence AI needs supporting evidence. People, invoices and references take priority',()=>{
  const c={...sample,name:'offer.jpg',bulk:true};
  const ad={cleanupHint:'promotion',cleanupConfidence:.99,text_in_image:'Shop now for 40% off'};
  assert.equal(rules.imageDecision(c,ad).action,'skip');
  assert.equal(rules.imageDecision(c,{...ad,cleanupConfidence:.78}).action,'review');
  assert.equal(rules.imageDecision(c,{...ad,text_in_image:''}).action,'review');
  for (const field of [{people:1},{kind:'photo'},{reference_numbers:['A1']},{caption:'factuur'},{text_in_image:'Invoice. Shop now'}])
    assert.equal(rules.imageDecision(c,{...ad,...field}).action,'keep');
  assert.equal(rules.imageDecision({...c,subject:'Payment confirmation'},ad).action,'keep');
  assert.equal(rules.imageDecision({...c,source:'pcloud',name:'untitled.png'},ad).action,'review');
  assert.equal(rules.imageDecision({...c,source:'pcloud',name:'sale.png'},{...ad,text_in_image:'Shop now! Unsubscribe'}).action,'skip');
});

test('screening respects opt-in, AI consent, pause and failure without skipping unfamiliar files',async t=>{
  const {screen,prefs,ai,calls}=setup(t);
  const c={...sample,inline:false,name:'drawing.jpg'};
  prefs.importScreening=false;
  assert.equal(await screen.inspect(c),null);
  prefs.importScreening=true;
  for (const change of [{aiConsent:false},{aiPaused:true},{aiMode:'manual'},{aiEnabled:false},{aiAnalyseImages:false}]) {
    const prev={...prefs};
    Object.assign(prefs,change);
    assert.equal((await screen.inspect(c)).action,'keep');
    for (const k of Object.keys(change)) prefs[k]=prev[k];
  }
  assert.deepEqual(calls,[]);
  ai.screenImportImage=async()=>{ throw Error('budget limit'); };
  assert.equal((await screen.inspect(c)).action,'keep');
  assert.equal((await screen.inspect(sample)).action,'review');
  ai.screenImportImage=async()=>({hash:'changed'});
  await assert.rejects(screen.inspect(c), /changed/);
});

test('document screening reads a temporary file locally, protects business records and handles unreadable text',async t=>{
  const {dataDir,screen,prefs,calls}=setup(t);
  const c={...sample,kind:'document',name:'newsletter.txt',file:path.join(dataDir,'draft.part'),mime:'text/plain',bulk:true};
  const offer='Weekly newsletter. Shop now for 50% off. Click here to unsubscribe.';
  fs.writeFileSync(c.file,offer);
  assert.equal((await screen.inspect(c)).action,'skip');
  fs.writeFileSync(c.file,offer+' Invoice 723.');
  assert.equal((await screen.inspect(c)).action,'keep');
  prefs.autoReadImportedDocuments=false;
  assert.equal((await screen.inspect(c)).action,'review');
  assert.notEqual(rules.documentDecision(c,{chunks:[{text:offer}],truncated:true}).action,'skip');
  assert.deepEqual(calls,[]);
});

test('local clutter filtering is reversible with AI screening off and leaves personal documents alone', t => {
  const {screen,prefs,calls}=setup(t);
  Object.assign(prefs,{importScreening:false,filterImportExtras:true});
  const doc = {...sample,kind:'document',mime:'application/octet-stream',inline:false,name:'~$sheet.docx'};
  assert.equal(screen.before({...doc,name:'~$invoice.docx'}),null);
  assert.equal(screen.before({...doc,name:'old.docx'}),null);
  assert.equal(screen.before(doc).action,'skip');
  assert.ok(screen.recover(doc.id).queued);
  assert.ok(screen.before(doc).restore);
  assert.equal(screen.history().beforeDownload,1);
  prefs.filterImportExtras=false;
  assert.equal(screen.before({...doc,id:'gmail_'+'c'.repeat(64),name:'Thumbs.db'}),null);
  assert.deepEqual(calls,[]);
});

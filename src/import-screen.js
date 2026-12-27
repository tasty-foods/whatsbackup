'use strict';
const { createHash } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const rules = require('./cleanup/preflight');
const idFor = value => createHash('sha256').update(String(value || '').toLowerCase()).digest('hex');
const validId = id => /^(?:gmail|dropbox|googledrive|pcloud|photofolder)_[a-f0-9]{64}$/.test(id);
const restorable = rec => ({ id:rec.id, name:String(rec.originalFilename || rec.docName || rec.filename || 'File').slice(0,200),
  source:rec.source, size:rec.size, kind:rec.kind, reason:rec.importScreen.reason, at:rec.importScreen.at,
  evidence:rec.importScreen.evidence, local:true });

function createScreen({settings, store, dataDir, ai, labels, readDocument, nudge, clock=Date.now}) {
  const active = () => settings.read().importScreening === true;
  let database, predict, trained = 0;
  const claimed = new Set();
  const dbPath = path.join(dataDir, 'skipped-imports.sqlite');
  const hasHistory = () => !!database || fs.existsSync(dbPath);
  // This table contains receipts, never the original bytes or mail text. A
  // pre-download skip must be recorded before a connector advances its cursor.
  function db() {
    if (database) return database;
    fs.mkdirSync(dataDir,{recursive:true});
    const d = new (require('node:sqlite').DatabaseSync)(dbPath);
    try {
      d.exec('CREATE TABLE IF NOT EXISTS skips (id TEXT PRIMARY KEY, source TEXT NOT NULL, account TEXT NOT NULL, messageId TEXT, name TEXT, size INTEGER, reason TEXT, evidence TEXT, at INTEGER, retry INTEGER NOT NULL DEFAULT 0); CREATE INDEX IF NOT EXISTS skip_time ON skips(at DESC);');
    } catch (err) { d.close(); throw err; }
    return database=d;
  }
  function retryRows(source,account) {
    if (source!=='gmail' || !account || !hasHistory()) return [];
    return db().prepare('SELECT id,messageId FROM skips WHERE source=? AND account=? AND retry=1 ORDER BY at LIMIT 100').all(source,idFor(account));
  }
  // A user can cancel while a source is still fetching. Reserve the retry
  // immediately before changing the archive. A restart drops only the lock.
  function claimRetry(id, account) {
    if (!validId(id) || !hasHistory() || claimed.has(id) ||
        !db().prepare('SELECT 1 FROM skips WHERE id=? AND account=? AND retry=1').get(id,idFor(account))) return null;
    claimed.add(id);
    return () => claimed.delete(id);
  }
  function restored(id) {
    if (validId(id) && hasHistory()) db().prepare('DELETE FROM skips WHERE id=? AND retry=1').run(id);
    predict = null;
  }
  function rebuild(aliases) {
    const examples = [];
    const repeated = new Map();
    let lookup;
    try { lookup = labels(); } catch (_) { /* Local history can still identify repeats. */ }
    for (const r of store.everyRecord()) {
      if (r.source!=='gmail' || r.kind!=='image' || (!r.gmailInline && !(r.gmailAsset?.inlineMessages>=3)) ||
          r.size>49152 || r.purged || r.sample || store.isHidden(r.id)) continue;
      const a = r.gmailAsset, kept=r.importKept===true;
      let label;
      try { label=lookup?.('image',r.id); } catch (_) { /* Missing label. */ }
      const reason = a?.reason || (label?.cleanupHint==='logo' ? 'logo' : null);
      const candidate = {source:'gmail',kind:'image',account:r.gmailAccount,inline:true, sender:r.sender, size:r.size, reason,
        name:r.originalFilename||r.docName, mime:r.mimetype};
      // A user Keep or an important image vetoes any matching pattern.
      const protectedLabel = label?.people>0 || label?.reference_numbers?.length ||
        ['photo','receipt','product','selfie','screenshot'].includes(label?.kind);
      const junk = reason && !protectedLabel && !rules.protect(candidate) &&
        (a?.held || label?.cleanupHint==='logo' || (a?.width > 0 && a?.height > 0 && a?.inlineMessages>=3));
      const example = {candidate,junk,kept,repetitions:a?.inlineMessages};
      if (aliases && a?.inlineMessages>=3 && r.hash) repeated.set(r.id,{example,hash:r.hash});
      else if (r.gmailInline) examples.push(example);
    }
    // Older records may lack the disposition of their first occurrence.
    // Use actual inline occurrences of those exact bytes, grouped by sender.
    const groups = new Map();
    for (const row of aliases?.values() || []) {
      const prior=repeated.get(row.recordId), p=row.provenance;
      if (!prior || prior.hash!==row.hash || !p?.gmailInline || !p.gmailMessageId) continue;
      const candidate={...prior.example.candidate,account:p.gmailAccount,sender:p.sender,
        name:p.originalFilename,mime:p.mimetype};
      const key=JSON.stringify([row.recordId,rules.key(candidate)]);
      if (!groups.has(key)) groups.set(key,{...prior.example,candidate,messages:new Set()});
      groups.get(key).messages.add(p.gmailMessageId);
    }
    for (const group of groups.values()) examples.push({...group,repetitions:group.messages.size});
    predict = rules.train(examples); trained=clock();
  }

  function before(c, aliases) {
    c.signal?.throwIfAborted();
    if (!validId(c.id) || !c.id.startsWith(c.source+'_') ||
        (c.source==='gmail' && (!c.messageId || !c.account))) return null;
    if (hasHistory()) {
      const old = db().prepare('SELECT retry,reason,evidence,account FROM skips WHERE id=?').get(c.id);
      if (old && old.account===idFor(c.account)) {
        if (old.retry) return {action:'keep',restore:true};
        return rules.skip(old.reason,old.evidence);
      }
    }
    const prefs = settings.read();
    const localOnly = prefs.importScreening !== true;
    if (localOnly && !prefs.filterImportExtras) return null;
    let prediction;
    if (!localOnly && rules.smallInline(c)) {
      if (!predict || clock()-trained > 5*60000) rebuild(aliases);
      prediction = predict(c);
    }
    const decision = prefs.filterImportExtras === false && c.kind === 'document' ? null
      : rules.before(c,prediction,localOnly);
    if (!decision) return null;
    db().prepare('INSERT INTO skips (id,source,account,messageId,name,size,reason,evidence,at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(c.id,c.source,idFor(c.account),c.messageId || null,String(c.name||'File').slice(0,200),
           Number(c.size)||0,decision.reason,decision.evidence,clock());
    return decision;
  }

  async function inspect(c) {
    if (!active()) return null;
    c.signal?.throwIfAborted();
    if (!['gmail','pcloud','dropbox','googledrive','googlephotos','photofolder'].includes(c.source) ||
        !['image','document'].includes(c.kind)) return null;
    if (c.source==='gmail' && c.kind==='image' && c.inline && !rules.protect(c)) {
      if (c.asset?.reason==='pixel') return rules.skip('A tracking pixel confirmed by its dimensions.');
      if (c.asset?.reason==='signature' && c.asset.inlineMessages>=3)
        return rules.skip('A small signature graphic repeated across multiple emails.');
      if (c.asset?.reason==='logo' && c.asset.width<=320 && c.size<=32768)
        return rules.skip('A small inline logo confirmed by its dimensions and filename.');
    }
    if (rules.protect(c)) return rules.keep();
    if (c.kind==='document') {
      let data;
      if (settings.read().autoReadImportedDocuments!==false && c.size>0 && c.size<=15*1024*1024 &&
          /\.(?:pdf|txt|rtf|csv|tsv|md|html?|docx|xlsx|pptx|odt|ods|odp)$/i.test(c.name)) {
        try { data = await readDocument(c); } catch (_) { /* Never reject a file because extraction failed. */ }
      }
      c.signal?.throwIfAborted();
      return active() ? rules.documentDecision(c,data) : null;
    }
    const canSend = () => {
      const s=settings.read();
      return !!(s.importScreening && s.aiEnabled && s.aiConsent && !s.aiPaused &&
        s.aiAnalyseImages!==false && ['imports','auto','assist'].includes(s.aiMode) && !c.signal?.aborted);
    };
    let result;
    if (canSend()) {
      try { result=await ai().screenImportImage({file:c.file, expectedHash:c.hash, signal:c.signal, canSend}); }
      catch (_) { /* Fall back locally. Never skip on a timeout, refusal or budget limit. */ }
    }
    c.signal?.throwIfAborted();
    if (result && result.hash !== c.hash) throw new Error('The temporary image changed during screening. Retry the import.');
    if (!active()) return null;
    const decision = rules.imageDecision(c,result?.label);
    return result ? { ...decision, result } : decision;
  }

  function apply(rec, decision) {
    if (!decision) return false;
    if (decision.restore) rec.importKept=true;
    if (rec.gmailAsset?.held) rec.gmailAsset.held=false;
    if (!rec.importKept && (decision.action==='review' || decision.action==='skip')) {
      rec.importScreen = {action:decision.action, reason:decision.reason, evidence:decision.evidence, at:clock()};
      return true;
    }
    if (decision.result) {
      try { ai().rememberImportLabel(rec,decision.result); } catch (_) { /* Index normally after import. */ }
    }
    return false;
  }

  function release(rec) {
    if (!rec || rec.purged || store.isHidden(rec.id) || !store.isImportHeld(rec)) return false;
    store.updateRecords([{id:rec.id,importKept:true}]);
    predict=null;
    if (rec.source!=='pcloud') { try { nudge(rec); } catch (_) {} }
    try { ai().noteNewMedia(rec); } catch (_) {}
    return true;
  }

  function history(offset=0, {localOnly=false}={}) {
    const local = store.heldImports().filter(r=>r.importScreen?.action==='skip');
    const count = !localOnly && hasHistory() ? db().prepare('SELECT count(*) AS n FROM skips').get().n : 0;
    // Stable time ordering across local decisions and skipped source files.
    const total=local.length+count, start=Math.min(Math.max(0,Math.trunc(Number(offset)||0)),total);
    if (!count) {
      local.sort((a,b)=>b.importScreen.at-a.importScreen.at || a.id.localeCompare(b.id));
      return {total, beforeDownload:0, local:local.length, items:local.slice(start,start+40).map(restorable), offset:start};
    }
    const remote=db().prepare('SELECT id,source,name,size,reason,evidence,at,retry FROM skips ORDER BY at DESC,id LIMIT ? OFFSET ?')
      .all(40+Math.min(start,local.length),Math.max(0,start-local.length));
    const items = [...remote,...local.map(restorable)].sort((a,b)=>b.at-a.at||a.id.localeCompare(b.id));
    const first = Math.min(start,local.length);
    return {total, beforeDownload:count, local:local.length, items:items.slice(first,first+40),offset:start};
  }

  function recover(id) {
    const rec=store.get(id);
    if (rec?.importScreen?.action==='skip' && release(rec)) return {ok:true, restored:true};
    if (validId(id) && hasHistory()) {
      const row = db().prepare('UPDATE skips SET retry=1 WHERE id=? RETURNING source').get(id);
      if (row) return {ok:true,source:row.source,queued:true};
    }
    return {ok:false,error:'This entry changed. Refresh the skipped list.'};
  }
  function cancelRetry(id) {
    if (claimed.has(id)) return {ok:false,error:'Already saving this file. Refresh the list.'};
    const changed = validId(id) && hasHistory() &&
      db().prepare('UPDATE skips SET retry=0 WHERE id=? AND retry=1').run(id).changes;
    return changed ? {ok:true} : {ok:false,error:'This item has already changed. Refresh the list.'};
  }

  function skipReviewed(ids) {
    const entries=[...new Set(ids)].map(id=>store.get(id));
    if (!entries.length || entries.some(r=>!r || r.purged || r.importKept || store.isHidden(r.id) ||
        r.importScreen?.action!=='review' || !store.isImportHeld(r))) return {ok:false,error:'The selection changed. Check the list again.'};
    store.updateRecords(entries.map(rec=>({id:rec.id, importScreen:{...rec.importScreen,action:'skip',at:clock(),evidence:'user',reason:'You chose to skip this file.'}})));
    return {ok:true, skipped:entries.length};
  }
  return {before,inspect,apply,retries:retryRows,claimRetry,restored,history,recover,cancelRetry,skipReviewed,release,
    invalidate:()=>{predict=null;},close:()=>{database?.close(); database=null;}};
}

let instance;
function current() {
  return instance ||= createScreen({
    settings:require('./settings'),store:require('./store'),dataDir:require('./paths').DATA_DIR,
    labels:()=>require('./content/label-data').labelReader(require('./ai/store')),
    ai:()=>require('./ai'),nudge:r=>require('./backup').nudge(r),
    readDocument:c=>require('./content/files').screenDocument(c.file,c.name,c.mime),
  });
}
module.exports={createScreen};
for (const method of ['before','inspect','apply','retries','claimRetry','restored','history','recover','cancelRetry','skipReviewed','release','invalidate','close'])
  module.exports[method]=(...args)=>current()[method](...args);

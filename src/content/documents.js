'use strict';
let state = { running: false, done: 0, total: 0, failed: 0, message: '', issues: [] };
const imported = new Set(['gmail', 'googledrive', 'pcloud', 'dropbox']);
const failed = new Set();
let automatic = false, timer = null, current = null, revision = null, pending = [];
let automaticDone = 0;

function canReadImports() {
  const settings = require('../settings'), s = settings.read();
  // Assist and automatic mode already queue new documents for the AI runner.
  // The independent local reader needs no account, API key or AI permission.
  return !settings.unreadable?.() && s.autoReadImportedDocuments !== false && s.aiAnalyseDocuments !== false && !s.aiPaused
    && (s.aiMode === 'manual' || (s.aiMode === 'imports' && !s.aiSendDocumentText) || !s.aiEnabled || !s.aiConsent);
}

function candidate(rec) {
  if (!rec || rec.kind !== 'document' || rec.sample || rec.purged || failed.has(rec.id)) return false;
  if (!imported.has(rec.source) && !Object.keys(rec.alsoFrom || {}).some(source => imported.has(source))) return false;
  const formats = require('./formats');
  return !formats.readableDocument(rec) && formats.documentFormat(rec) !== 'picture';
}

function nextBatch() {
  const store = require('../store'), labels = require('../ai/store');
  const token = store.catalogRevision();
  if (token !== revision) {
    const delta = revision && store.addedSince(revision);
    if (!delta) pending = [];
    const rows = delta ? delta.added : store.listRecords({ kind: 'document' });
    for (let i = rows.length - 1; i >= 0; --i) {
      const rec = rows[i];
      if (candidate(rec) && !labels.labelMark('document', rec.id)) pending.push(rec.id);
    }
    revision = token;
  }
  // Leave gaps for manual work, even when catching up a large archive.
  const batch = [];
  while (pending.length && batch.length < 12) {
    const rec = store.get(pending.pop());
    if (rec) batch.push(rec);
  }
  return batch;
}

async function tick() {
  timer = null;
  try {
    if (!automatic || state.running) return;
    if (!canReadImports()) { revision = null; pending = []; return; }
    const ai = require('../ai');
    if (ai.progress().running && !(require('../settings').read().aiMode === 'imports' && ai.backgroundPhotosOnly?.())) return;
    const batch = nextBatch();
    if (batch.length) {
      current = read(batch, true);
      await current;
    }
  } catch (_) {
    revision = null;
    console.warn('[documents] Local indexing is temporarily unavailable.');
  } finally {
    current = null;
    if (automatic) schedule(pending.length ? 4000 : 20000);
  }
}
function schedule(delay) {
  timer = setTimeout(tick, delay);
  timer.unref?.();
}
function startAuto() {
  if (automatic) return;
  automatic = true;
  schedule(10000);
}
async function stopAuto() {
  automatic = false;
  clearTimeout(timer); timer = null; revision = null; pending = [];
  await current;
}

function run() {
  if (state.running) return { ok: true, alreadyRunning: true };
  const ai = require('../ai'), labels = require('../ai/store'), settings = require('../settings').read();
  if (ai.status().running) return { ok: false, message: 'AI indexing already includes document text. Pause it before starting a separate document scan.' };
  const records = require('../store').listRecords({ kind: 'document' }).filter(rec => !require('../ai/label').currentLabel(labels.getLabel('document', rec.id), settings));
  void read(records, false);
  return { ok: true, started: true };
}

async function read(records, background) {
  state = { running: true, done: 0, total: records.length, failed: 0, message: '', issues: background ? state.issues.slice(-25) : [] };
  const started = Date.now();
  try {
    for (let i = 0; i < records.length; i++) {
      let record = records[i];
      if (background) {
        if (!automatic || !canReadImports()) { revision = null; break; }
        if (Date.now() - started >= 2000) {
          for (let j = records.length - 1; j >= i; j--) pending.push(records[j].id);
          break;
        }
        // An item can be set aside or labelled while the worker reads another.
        const store = require('../store');
        record = store.get(record.id);
        if (!candidate(record) || store.isHidden(record.id) || require('../ai/store').labelMark('document', record.id)) continue;
      }
      try {
        await require('../ai/label').labelDocument(null, record, { localOnly: true });
        failed.delete(record.id); state.done++;
      } catch (e) {
        // An explicit local scan can retry. Avoid looping on a bad file.
        failed.add(record.id);
        state.failed++; state.issues.push({ name: record.docName || record.filename, state: 'error', error: e.message });
      }
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  } finally {
    state.running = false;
    state.message = `${state.done} documents read locally${state.failed ? ` · ${state.failed} could not be read (Show skipped & failed)` : ''}. Scanned pages need AI transcription.`;
    if (typeof process !== 'undefined' && process.parentPort) {
      const { report } = require('../desktop-events');
      if (background) {
        automaticDone += state.done;
        if (!pending.length && automaticDone) { report('indexed', automaticDone); automaticDone = 0; }
      } else {
        if (state.done) report('indexed', state.done);
        if (state.failed) report('issueAI');
      }
    }
  }
}
module.exports = { run, startAuto, stopAuto, status: () => ({ ...state, issues: state.issues.slice(-25) }) };

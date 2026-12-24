'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../src/content/documents.js'), 'utf8');

function reader(deps) {
  const timers = new Set(), events = [], module = { exports: {} };
  vm.runInNewContext(source, {
    module, process: { parentPort: {} }, console,
    require: key => {
      if (key === '../desktop-events') return { report: (...args) => events.push(args) };
      if (key === './formats') return require('../src/content/formats');
      assert.ok(deps[key], key);
      return deps[key];
    },
    setTimeout(fn, ms) {
      if (ms === 40) return queueMicrotask(fn);
      const timer = { fn, ms, unref() {} };
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); },
  });
  const docs = module.exports;
  docs.startAuto();
  const tick = () => {
    assert.equal(timers.size, 1);
    const [timer] = timers;
    timers.delete(timer);
    return timer.fn();
  };
  return { docs, tick, timers, events };
}

function fixture() {
  const prefs = { aiMode: 'manual', aiEnabled: true, aiConsent: true, aiAnalyseDocuments: true, aiSendDocumentText: true };
  const records = [], labels = new Map(), privateNames = new Set(), calls = [];
  const work = { running: false };
  let rev = 0, scans = 0;
  const add = (id, overrides) => {
    records.push({ id, filename: id + '.pdf', kind: 'document', source: 'gmail', ...overrides });
    rev++;
  };
  const deps = {
    '../settings': { read: () => prefs },
    '../ai': { progress: () => work, status: () => work },
    '../ai/store': { labelMark: (_, id) => labels.get(id), getLabel: (_, id) => labels.get(id) },
    '../ai/label': {
      currentLabel: row => !!row,
      async labelDocument(cfg, rec, options) {
        calls.push([rec.id, cfg, options.localOnly]);
        if (privateNames.has(rec.id)) throw new Error('Invalid document');
        labels.set(rec.id, { kind: 'document' });
      },
    },
    '../store': {
      listRecords() { scans++; return records; },
      get: id => records.find(rec => rec.id === id), isHidden: id => id === 'hidden',
      catalogRevision: () => String(rev),
      addedSince: cursor => ({ added: records.slice(Number(cursor)) }),
    },
  };
  return { ...reader(deps), prefs, work, add, calls, labels, deps, privateNames, scans: () => scans };
}

test('local import reader catches up supported sources, preserves all existing labels and only examines additions when idle', async () => {
  const f = fixture();
  f.add('mail'); f.add('drive', { filename: 'new.docx', source: 'googledrive' });
  f.add('alias', { source: 'whatsapp', alsoFrom: { pcloud: 'copy.pdf' } });
  f.add('dropbox', { source: 'dropbox', filename: 'book.xlsx' });
  f.add('pcloud', { source: 'pcloud', filename: 'words.txt' });
  f.add('hidden'); f.add('purged', { purged: true }); f.add('other', { source: 'whatsapp' });
  f.add('sample', { sample: true }); f.add('zip', { filename: 'file.zip' }); f.add('big', { size: 250 * 1024 * 1024 });
  f.add('picture', { filename: 'scan.jpg' }); f.add('image', { kind: 'image' });
  f.add('partial'); f.labels.set('partial', { label: { partial: true } });
  f.docs.startAuto();
  await f.tick();
  assert.deepEqual(f.calls, ['mail', 'drive', 'alias', 'dropbox', 'pcloud'].map(id => [id, null, true]));
  assert.equal(f.labels.get('partial').label.partial, true);
  assert.deepEqual(f.events, [['indexed', 5]]);
  await f.tick(); f.add('new'); await f.tick();
  assert.equal(f.scans(), 1);
  assert.equal(f.calls.length, 6);
  assert.deepEqual(f.calls.at(-1), ['new', null, true]);
  await f.docs.stopAuto();
  assert.equal(f.timers.size, 0);
});

test('local import reader respects controls, waits for active AI work and avoids repeating failed files', async () => {
  const f = fixture();
  f.add('broken'); f.privateNames.add('broken'); f.add('ok');
  f.prefs.autoReadImportedDocuments = false; await f.tick();
  f.prefs.autoReadImportedDocuments = true; f.prefs.aiPaused = true; await f.tick();
  f.prefs.aiPaused = false; f.prefs.aiAnalyseDocuments = false; await f.tick();
  f.prefs.aiAnalyseDocuments = true; f.prefs.aiMode = 'assist'; await f.tick();
  f.prefs.aiEnabled = false; f.work.running = true; await f.tick();
  assert.equal(f.calls.length, 0);
  f.work.running = false; await f.tick();
  assert.equal(f.docs.status().failed, 1); assert.equal(f.docs.status().done, 1);
  f.prefs.autoReadImportedDocuments = false; await f.tick();
  f.prefs.autoReadImportedDocuments = true; await f.tick();
  assert.equal(f.calls.length, 2);
  f.privateNames.clear();
  assert.equal(f.docs.run().started, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls.at(-1), ['broken', null, true]);
  assert.deepEqual(f.events, [['indexed', 1], ['indexed', 1]]);
  await f.docs.stopAuto();
});

test('a large background photo import does not block local text indexing or start document uploads', async () => {
  const f = fixture();
  Object.assign(f.prefs, { aiMode: 'imports', aiSendDocumentText: false });
  f.add('letter'); f.work.running = true;
  f.deps['../ai'].backgroundPhotosOnly = () => false;
  await f.tick();
  assert.equal(f.calls.length, 0);
  f.deps['../ai'].backgroundPhotosOnly = () => true;
  await f.tick();
  assert.deepEqual(f.calls, [['letter', null, true]]);
  await f.docs.stopAuto();
});

test('local catch-up yields between batches and shutdown waits only for the current extraction', async () => {
  const f = fixture();
  for (let i = 0; i < 24; i++) f.add(String(i));
  await f.tick();
  assert.equal(f.calls.length, 12);
  assert.equal(f.docs.status().running, false);
  f.work.running = true; await f.tick(); f.work.running = false;
  let finish;
  f.deps['../ai/label'].labelDocument = () => new Promise(resolve => { finish = resolve; });
  const task = f.tick();
  assert.equal(f.docs.status().running, true);
  const stopping = f.docs.stopAuto();
  finish();
  await Promise.all([stopping, task]);
  assert.equal(f.docs.status().running, false);
  assert.equal(f.docs.status().done, 1);
  assert.equal(f.timers.size, 0);
});

test('a new imported text file is searchable with real local extraction and no AI service', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-local-reader-'));
  process.env.WB_HOME = home; delete process.env.WA_CLOUD_DIR;
  const settings = require('../src/settings');
  settings.write({ aiEnabled: false, aiConsent: false, aiMode: 'manual', aiSendDocumentText: true });
  const cfg = require('../src/config'), store = require('../src/store'), labels = require('../src/ai/store');
  const f = reader({
    '../settings': settings, '../store': store, '../ai/store': labels,
    '../ai/label': require('../src/ai/label'), '../ai': require('../src/ai'),
  });
  t.after(async () => {
    await f.docs.stopAuto();
    require('../src/messages').close();
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    assert.ok(path.basename(home).startsWith('wb-local-reader-'));
    fs.rmSync(home, { recursive: true, force: true });
  });
  store.ensureDirs();
  const file = 'import.txt', text = 'The cinnamon delivery has reference ZXC2891.';
  fs.writeFileSync(path.join(cfg.FILES_DIR, file), text);
  store.addRecord({ id: 'invoice', ts: Date.now(), source: 'gmail', kind: 'document', filename: file, size: text.length });
  await f.tick();
  assert.equal(f.docs.status().failed, 0);
  const label = labels.getLabel('document', 'invoice');
  assert.equal(label.provider, 'local'); assert.equal(label.label.facts, 'off');
  const found = await require('../src/content/search').search({ query: 'ZXC2891', scope: 'content' });
  assert.deepEqual(found.matches.map(row => row.id), ['invoice']);
});

'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');

function archive(t, rows = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-read-'));
  const data = path.join(home, 'data');
  const cfg = { DATA_DIR:data, INDEX_FILE:path.join(data, 'index.ndjson') };
  const mod = { exports:{} };
  const load = vm.runInThisContext('(function(module, require) {\n' + fs.readFileSync(path.join(__dirname, '../src/store.js'), 'utf8') + '\n})');
  load(mod, key => key === './config' ? cfg : key === './paths' ? { APP_HOME:home } : require(key));
  const store = mod.exports;
  t.after(() => { store.flushFields(); fs.rmSync(home, { recursive:true, force:true }); });
  fs.mkdirSync(data);
  fs.writeFileSync(cfg.INDEX_FILE, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  store.loadAll();
  return { home, store };
}

async function dashboard(t, {home, store, ai}, onYield = () => {}) {
  const deps = { './config': { PUBLIC_DIR:path.resolve(__dirname, '../public'), IMAGES_DIR:home, FILES_DIR:home, VIDEO_DIR:home, DATA_DIR:home },
    './store':store, './ai':ai, './media-export':{ register() {} }, './cleanup':{QUARANTINE_DIR:home} };
  const mod = { exports:{} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/web.js'), 'utf8'), {
    module:mod, process, Buffer, console, URL, setTimeout, clearTimeout,
    setImmediate:fn => setImmediate(() => { onYield(); fn(); }),
    require:key => deps[key] || (key.startsWith('.') ? {} : require(key)),
  });
  const server = await new Promise(resolve => { const s = mod.exports().listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return route => fetch('http://127.0.0.1:' + server.address().port + route);
}

test('warm archive reads avoid repeated scans and preserve ordering, visibility and filename collisions', t => {
  const { store } = archive(t);
  let nameReads = 0, visibilityReads = 0;
  store.addRecord({ id:'a', kind:'image', ts:2, get filename() { nameReads++; return 'a.jpg'; },
    get importScreen() { visibilityReads++; return undefined; } });
  const rows = store.listRecords();
  rows.splice(0);
  assert.ok(store.hasFilename('a.jpg'));
  const counts = store.counts();
  counts.total = 100;
  nameReads = visibilityReads = 0;
  for (let i = 0; i < 10; i++) {
    assert.equal(store.listRecords().length, 1);
    assert.equal(store.hasFilename('incoming.jpg'), false);
    assert.equal(store.counts().total, 1);
  }
  store.addRecord({ id:'b', kind:'video', filename:'a.jpg', ts:1 });
  store.addRecord({ id:'c', kind:'image', filename:'c.jpg', ts:3, importScreen:{action:'review'} });
  assert.deepEqual(store.counts(), { images:1, videos:1, total:2 });
  assert.equal(nameReads, 0);
  assert.equal(visibilityReads, 0);
  assert.equal(store.findByFilename('a.jpg').id, 'a');
  assert.equal(store.findByFilename('a.jpg', r => r.kind === 'video').id, 'b');
  store.hide(['a']);
  assert.equal(store.findByFilename('a.jpg').id, 'b');
  assert.equal(store.hasFilename('c.jpg'), true);
  assert.equal(store.findByFilename('c.jpg'), null);
  assert.deepEqual(store.listRecords().map(r => r.id), ['b']);
  store.setField('c','importKept',true);
  assert.deepEqual(store.listRecords().map(r => r.id), ['c','b']);
  assert.equal(store.counts().total, 2);
  store.unhide(['a']);
  store.flushFields();
  assert.deepEqual(store.listRecords().map(r => r.id), ['c','a','b']);
  store.updateRecords([{id:'b',filename:'changed.mp4',ts:4}]);
  assert.equal(store.findByFilename('changed.mp4').id, 'b');
  assert.equal(store.listRecords()[0].id, 'b');
  store.markPurged(['a']);
  assert.equal(store.findByFilename('a.jpg'), null);
  assert.equal(store.hasFilename('a.jpg'), true);
  store.removeRecords(['a']);
  assert.equal(store.hasFilename('a.jpg'), false);
  assert.deepEqual(store.listRecords().map(r => r.id), ['b','c']);
});

test('compact Library keeps the initial revision while streaming and projects the same fields in deltas', async t => {
  const original = { id:'old', kind:'document', ts:0, dir:'in', chat:'Inbox', size:120, filename:'one.pdf',
    serve:'/media/files/one.pdf', docName:'one.pdf', originalFilename:'invoice.pdf', mimetype:'application/pdf',
    importedAt:100, originalTimestamp:1, source:'gmail', alsoFrom:{ googledrive:'invoice.pdf' },
    caption:'שלום', subject:'Invoice', sender:'Example', gmailAccount:'demo@example.com' };
  const internal = { contentHash:'internal', importIds:['receipt'], cloudFile:'folder/file', gmailAsset:{held:false} };
  const fixture = archive(t, [{...original, ...internal}, ...Array.from({length:1049}, (_, i) => ({id:String(i), ts:i+1, kind:'video'}))]);
  const { store } = fixture;
  const start = store.catalogRevision();
  let yields = 0;
  const get = await dashboard(t, fixture, () => {
    if (++yields === 1) store.updateRecords([{id:'old', caption:'Changed while reading'}]);
  });
  const res = await get('/api/list?compact=1');
  const rows = await res.json();
  assert.ok(yields > 0);
  assert.equal(res.headers.get('x-archive-revision'), start);
  assert.equal(rows.length, 1050);
  assert.deepEqual(rows.at(-1), original);
  assert.equal((await (await get('/api/list?compact=1&after=' + start)).json()).at(-1).caption, 'Changed while reading');
  const next = store.catalogRevision();
  store.addRecord({...original, ...internal, id:'new'});
  const delta = await (await get('/api/list?compact=1&after=' + next)).json();
  assert.deepEqual(delta, {token:store.catalogRevision(), added:[{...original, id:'new'}]});
  const complete = await (await get('/api/list?kind=document&after=' + next)).json();
  assert.deepEqual(complete.added, [{...original, ...internal, id:'new'}]);
});

test('large description lists keep their revision tag and exclude private and long text from every batch', async t => {
  const fixture = archive(t);
  const labels = Array.from({length:1025}, (_, i) => ({
    refId:String(i), kind:'document', label:{caption:'Text '+i, chunks:['long'], text_excerpt:'long', yiddishJobId:'private'}
  }));
  fixture.ai = { store: { revision:() => 17, groupsRevision:() => 9, labelsWithGroups:() => labels } };
  const get = await dashboard(t, fixture);
  const res = await get('/api/ai/labels?kind=media');
  assert.match(res.headers.get('etag'), /labels-media.*17\/9/);
  assert.match(res.headers.get('cache-control'), /private, no-cache/);
  const rows = await res.json();
  assert.equal(rows.length, labels.length);
  for (let i = 0; i < rows.length; i++) assert.deepEqual(rows[i].label, {caption:'Text '+i});
});

test('source totals update by addition and rebuild on edits, including pending imports and held items', async t => {
  const fixture = archive(t, [{id:'1',size:10,kind:'image',source:'gmail'}]);
  const { store } = fixture;
  let scans = 0;
  const list = store.listRecords;
  store.listRecords = opts => { scans++; return list(opts); };
  const get = await dashboard(t, fixture);
  const totals = async () => (await get('/api/sources/summary')).json();
  assert.deepEqual((await totals()).gmail, {count:1, bytes:10, images:1});
  assert.equal((await totals()).keyphone.count, 0);
  store.addRecord({id:'2',source:'keyphone',size:20});
  store.addRecord({id:'3',source:'keyphone',size:15,sample:true});
  store.addRecord({id:'4',source:'keyphone',size:30,importScreen:{action:'skip'}});
  assert.deepEqual((await totals()).keyphone, {count:1,bytes:20});
  assert.equal(scans, 1);
  store.setField('1', 'alsoFrom', {keyphone:'receipt'});
  assert.equal((await totals()).keyphone.shared, 1);
  store.flushFields();
  assert.equal((await totals()).keyphone.shared, 1);
  store.hide(['1']);
  assert.deepEqual((await totals()).keyphone, {count:1,bytes:20});
  assert.deepEqual((await totals()).gmail, {count:0,bytes:0});
});

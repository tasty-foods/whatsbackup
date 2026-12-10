// The index is the only list of what every saved file is. These tests hold it
// to the promise that a write, a power cut or one unreadable line can never
// leave it emptier than it was, and that naming many chats or asking for
// "what is new" does not cost a rewrite or a full reload each.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const line = (r) => JSON.stringify(r) + '\n';
const rec = (id, extra = {}) => ({ id, ts: 1700000000000 + id.length * 1000 + id.charCodeAt(id.length - 1), dir: 'in', kind: 'image', chat: 'Mum', filename: id + '.jpg', serve: '/media/images/' + id + '.jpg', size: 7, ...extra });

function freshStore(raw) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-data-store-'));
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  const index = path.join(data, 'index.ndjson');
  if (raw != null) fs.writeFileSync(index, raw);
  process.env.WB_HOME = root;
  delete process.env.WA_CLOUD_DIR;
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/]/.test(k)) delete require.cache[k];
  const quiet = { warn: console.warn, error: console.error };
  console.warn = () => {}; console.error = () => {};
  const store = require('../src/store');
  store.ensureDirs(); store.loadAll();
  const onDisk = () => fs.readFileSync(index, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  return { root, data, index, store, onDisk, done: () => { Object.assign(console, quiet); fs.rmSync(root, { recursive: true, force: true }); } };
}

// Counts how often a file takes the index's place.
function countIndexWrites(index, run) {
  const real = fs.renameSync;
  let n = 0;
  fs.renameSync = (from, to) => { if (path.resolve(to) === path.resolve(index)) n++; return real(from, to); };
  try { run(); } finally { fs.renameSync = real; }
  return n;
}

test('naming many chats is one pass and one index rewrite, and none when nothing changed', () => {
  const rows = [];
  for (let i = 0; i < 20000; i++) {
    const chat = i % 1000;
    const id = chat % 2 ? `false_${chat}@c.us_M${i}` : `false_${chat}-55@g.us_M${i}_31600000${chat}@c.us`;
    rows.push(line({ id, ts: 1700000000000 + i, kind: 'image', chat: 'Old ' + chat, filename: i + '.jpg' }));
  }
  rows.push(line({ id: 'chatgpt_7@c.us_x', ts: 5, kind: 'image', chat: 'Old 7', source: 'chatgpt', filename: 'g.jpg' }));
  const h = freshStore(rows.join(''));
  const pairs = [];
  for (let chat = 0; chat < 50; chat++) pairs.push({ chatId: chat % 2 ? `${chat}@c.us` : `${chat}-55@g.us`, name: 'New ' + chat });
  pairs.push({ chatId: '31600000' + 2 + '@c.us', name: 'A group member, not a chat' });   // only ever the author part of an id
  pairs.push({ chatId: '999@c.us', name: 'Old 999' });                                     // already under this name

  const before = h.store.catalogRevision();
  let changed = 0;
  const writes = countIndexWrites(h.index, () => { changed = h.store.retitleChats(pairs); });
  assert.equal(changed, 50 * 20);
  assert.equal(writes, 1);
  assert.equal(Number(h.store.catalogRevision().split(':')[1]), Number(before.split(':')[1]) + 1);
  assert.equal(h.store.get('false_7@c.us_M7').chat, 'New 7');
  assert.equal(h.store.get('false_2-55@g.us_M2_316000002@c.us').chat, 'New 2');
  assert.equal(h.store.get('false_50-55@g.us_M50_3160000050@c.us').chat, 'Old 50');
  assert.equal(h.store.get('chatgpt_7@c.us_x').chat, 'Old 7');                             // another source keeps its own name
  assert.equal(h.onDisk().filter((r) => /^New /.test(r.chat)).length, 1000);

  const again = h.store.catalogRevision();
  assert.equal(countIndexWrites(h.index, () => { assert.equal(h.store.retitleChats(pairs), 0); }), 0);
  assert.equal(h.store.catalogRevision(), again);

  // The other shapes a caller may hand over: a Map, and the single-chat form.
  assert.equal(h.store.retitleMany(new Map([['51@c.us', 'Fifty-one']])), 20);
  assert.equal(h.store.retitleChat('52-55@g.us', 'Fifty-two'), 20);
  assert.equal(h.store.get('false_52-55@g.us_M52_3160000052@c.us').chat, 'Fifty-two');
  h.done();
});

test('renameChats names unknown records, follows a real name, and never replaces a name with a number', () => {
  const h = freshStore([
    line({ id: 'false_1@c.us_A', ts: 1, kind: 'image', chat: 'unknown', filename: 'a.jpg' }),
    line({ id: 'false_1@c.us_B', ts: 2, kind: 'image', chat: 'Anna', filename: 'b.jpg' }),
    line({ id: 'false_2@c.us_C', ts: 3, kind: 'image', chat: 'unknown', filename: 'c.jpg' }),
    line({ id: 'false_2@c.us_D', ts: 4, kind: 'image', chat: 'Bram', filename: 'd.jpg' }),
  ].join(''));
  const writes = countIndexWrites(h.index, () => {
    assert.equal(h.store.renameChats([{ chatId: '1@c.us', name: '+31 6 1234 5678' }, { chatId: '2@c.us', name: 'Bram de Vries' }]), 3);
  });
  assert.equal(writes, 1);
  assert.deepEqual(h.store.everyRecord().sort((a, b) => a.ts - b.ts).map((r) => r.chat), ['+31 6 1234 5678', 'Anna', 'Bram de Vries', 'Bram de Vries']);
  // The single-chat form still touches only "unknown".
  h.store.addRecord({ id: 'false_3@c.us_E', ts: 5, kind: 'image', chat: 'unknown', filename: 'e.jpg' });
  h.store.addRecord({ id: 'false_3@c.us_F', ts: 6, kind: 'image', chat: 'Cees', filename: 'f.jpg' });
  assert.equal(h.store.renameChat('3@c.us', 'Cornelis'), 1);
  assert.equal(h.store.get('false_3@c.us_F').chat, 'Cees');
  h.done();
});

test('a rewrite keeps the file it replaces, and an index that comes back as empty bytes is restored from it', () => {
  const first = [rec('a'), rec('b'), rec('c')].map((r) => line({ ...r, id: 'false_1@c.us_' + r.id })).join('');
  const h = freshStore(first);
  assert.equal(h.store.retitleChat('1@c.us', 'Mother'), 3);
  assert.equal(fs.readFileSync(h.index + '.bak', 'utf8'), first);
  assert.equal(fs.existsSync(h.index + '.tmp'), false);
  assert.equal(h.store.health().ok, true);

  // A power cut: the name is there, the data never reached the disk.
  fs.writeFileSync(h.index, Buffer.alloc(first.length));
  assert.equal(h.store.loadAll(), true);
  assert.equal(h.store.listRecords({}).length, 3);
  assert.equal(h.onDisk().length, 3);                                   // written back, so the next start is clean
  assert.equal(fs.readdirSync(h.data).filter((f) => /^index\.bad-\d+\.ndjson$/.test(f)).length, 1);
  const health = h.store.health();
  assert.equal(health.ok, false);
  assert.equal(health.recovered.fromCopy, true);
  assert.equal(health.recovered.restored, 3);
  assert.match(health.message, /restored from an earlier copy/);
  // The damaged file never became the kept copy.
  assert.equal(fs.readFileSync(h.index + '.bak', 'utf8'), first);

  // Mostly damaged counts as damaged too, and what could still be read is kept on top of the copy.
  fs.writeFileSync(h.index, line(rec('new')) + '\0\0\0\n{"id":"torn\n\0\0\n');
  h.store.loadAll();
  assert.deepEqual(h.store.listRecords({}).map((r) => r.id).sort(), ['false_1@c.us_a', 'false_1@c.us_b', 'false_1@c.us_c', 'new']);
  assert.match(fs.readFileSync(path.join(h.data, 'index.damaged.ndjson'), 'utf8'), /"id":"torn/);
  h.done();
});

test('an index emptied on purpose stays empty: no recovery, and it never replaces the kept copy with nothing', () => {
  const h = freshStore([rec('a'), rec('b')].map(line).join(''));
  assert.equal(h.store.removeRecords(['a']), 1);
  const kept = fs.readFileSync(h.index + '.bak', 'utf8');
  assert.equal(h.store.removeRecords(['b']), 1);
  assert.equal(fs.readFileSync(h.index, 'utf8'), '\n');
  h.store.loadAll();
  assert.equal(h.store.everyRecord().length, 0);
  assert.equal(h.store.health().ok, true);
  assert.equal(h.store.health().recovered, null);
  assert.equal(fs.readdirSync(h.data).some((f) => /^index\.bad-/.test(f)), false);
  // An empty index is not worth keeping a copy of: the earlier one stands.
  h.store.addRecord(rec('z'));
  h.store.retitleChat('nobody@c.us', 'x');
  assert.equal(fs.readFileSync(h.index + '.bak', 'utf8'), kept);

  const blank = freshStore('');
  assert.equal(blank.store.everyRecord().length, 0);
  assert.equal(blank.store.health().ok, true);
  blank.done();
  h.done();
});

test('a torn last line does not swallow the next capture, and the fragment is kept when a rewrite would erase it', () => {
  const a = rec('false_9@c.us_a');
  const h = freshStore(line(a) + '{"id":"torn","ts":17000');           // a write cut short, no newline
  assert.deepEqual(h.store.listRecords({}).map((r) => r.id), [a.id]);
  assert.equal(h.store.health().damagedLines, 1);
  const b = rec('false_9@c.us_b');
  assert.equal(h.store.addRecord(b), true);
  h.store.loadAll();
  assert.deepEqual(h.store.listRecords({}).map((r) => r.id).sort(), [a.id, b.id]);
  assert.equal(h.store.retitleChat('9@c.us', 'Nine'), 2);
  assert.match(fs.readFileSync(path.join(h.data, 'index.damaged.ndjson'), 'utf8'), /^\{"id":"torn","ts":17000\n$/);
  assert.deepEqual(h.onDisk().map((r) => r.id).sort(), [a.id, b.id]);

  // An older app version already glued a record onto a fragment: it is read anyway.
  const glued = freshStore(line(a) + '{"id":"torn","ts":1' + line(b));
  assert.deepEqual(glued.store.listRecords({}).map((r) => r.id).sort(), [a.id, b.id]);
  glued.done();
  h.done();
});

test('an index that cannot be read leaves what is loaded in place and is never written over', () => {
  const h = freshStore([rec('false_4@c.us_a'), rec('false_4@c.us_b')].map(line).join(''));
  const before = fs.readFileSync(h.index, 'utf8');
  const real = fs.readFileSync;
  fs.readFileSync = (file, ...rest) => {
    if (path.resolve(String(file)) === path.resolve(h.index)) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return real(file, ...rest);
  };
  try { assert.equal(h.store.loadAll(), false); } finally { fs.readFileSync = real; }
  assert.equal(h.store.everyRecord().length, 2);
  assert.equal(h.store.health().ok, false);
  assert.throws(() => h.store.retitleChat('4@c.us', 'Four'), /could not be read/);
  assert.throws(() => h.store.removeRecords(['false_4@c.us_a']), /could not be read/);
  // A file is not renamed while the index that names it cannot be rewritten.
  const named = h.store.get('false_4@c.us_a'), dir = path.dirname(h.index);
  fs.writeFileSync(path.join(dir, named.filename), 'x');
  assert.equal(h.store.renameFile(named.id, 'renamed.bin', dir), false);
  assert.equal(fs.existsSync(path.join(dir, named.filename)), true);
  assert.equal(h.store.get(named.id).filename, named.filename);
  assert.equal(h.store.everyRecord().length, 2);
  assert.equal(fs.readFileSync(h.index, 'utf8'), before);
  // Readable again: everything works as before.
  assert.equal(h.store.loadAll(), true);
  assert.equal(h.store.health().ok, true);
  assert.equal(h.store.retitleChat('4@c.us', 'Four'), 2);
  h.done();
});

test('addedSince answers with just the new records, and with null whenever the list changed in another way', () => {
  const h = freshStore(line(rec('a')));
  const start = h.store.catalogRevision();
  assert.deepEqual(h.store.addedSince(start), { token: start, added: [] });
  h.store.addRecord(rec('b', { ts: 5 }));
  h.store.addRecord(rec('c', { ts: 9 }));
  const two = h.store.addedSince(start);
  assert.deepEqual(two.added.map((r) => r.id), ['c', 'b']);              // newest first, like the full list
  assert.equal(two.token, h.store.catalogRevision());
  assert.deepEqual(h.store.addedSince(two.token).added, []);

  // Anything that is not a plain addition sends the dashboard back to the full list.
  const cases = [
    () => h.store.hide(['b']), () => h.store.unhide(['b']), () => h.store.retitleChats([['x@c.us', 'n']]) || h.store.updateRecords([{ id: 'a', chat: 'Dad' }]),
    () => h.store.removeRecords(['c']), () => h.store.loadAll(),
  ];
  for (const change of cases) {
    const token = h.store.catalogRevision();
    h.store.addRecord(rec('n' + cases.indexOf(change)));
    change();
    h.store.addRecord(rec('m' + cases.indexOf(change)));
    assert.equal(h.store.addedSince(token), null);
    assert.equal(h.store.addedSince(h.store.catalogRevision()).added.length, 0);
  }
  assert.equal(h.store.addedSince('another-session:3'), null);
  assert.equal(h.store.addedSince(''), null);
  assert.equal(h.store.addedSince(null), null);
  assert.equal(h.store.addedSince(h.store.catalogRevision().replace(/\d+$/, '999999')), null);

  // The log is bounded: a token from too long ago gets the full list instead.
  const old = h.store.catalogRevision();
  for (let i = 0; i < 2001; i++) h.store.addRecord({ id: 'bulk' + i, ts: i, kind: 'image', filename: 'bulk' + i + '.jpg' });
  assert.equal(h.store.addedSince(old), null);
  const recent = h.store.catalogRevision();
  h.store.addRecord(rec('last'));
  assert.deepEqual(h.store.addedSince(recent).added.map((r) => r.id), ['last']);
  h.done();
});

test('an item deleted for good stays out of every list, and the set-aside list survives losing its file', () => {
  const h = freshStore([rec('keep'), rec('aside'), rec('gone', { caption: 'a private note', docName: 'private.pdf' })].map(line).join(''));
  h.store.hide(['aside', 'gone']);
  assert.equal(h.store.markPurged(['gone', 'no-such-id']), 1);
  assert.deepEqual(h.store.listRecords({}).map((r) => r.id), ['keep']);
  assert.equal(h.store.counts().total, 1);
  assert.equal(h.store.has('gone'), true);                              // never imported a second time
  const stored = h.onDisk().find((r) => r.id === 'gone');
  assert.equal(stored.caption, '');
  assert.equal(stored.docName, '');
  assert.ok(stored.purged > 0);
  assert.equal(h.store.findRecord((r) => r.id === 'gone'), null);
  assert.equal(h.store.findByFilename('gone.jpg'), null);
  assert.equal(h.store.findByFilename('keep.jpg').id, 'keep');

  // quarantine.json is lost: the Clean up log says what was set aside.
  fs.mkdirSync(path.join(h.root, 'quarantine'), { recursive: true });
  fs.writeFileSync(path.join(h.root, 'quarantine', 'manifest.ndjson'), [
    { op: 'in', id: 'keep' }, { op: 'out', id: 'keep' }, { op: 'in', id: 'aside' }, { op: 'in', id: 'gone' }, { op: 'purge', id: 'gone' },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n{"op":"in","id":"half');
  fs.rmSync(path.join(h.data, 'quarantine.json'));
  h.store.loadAll();
  assert.deepEqual([...h.store.hiddenIds()].sort(), ['aside', 'gone']);
  assert.deepEqual(h.store.listRecords({}).map((r) => r.id), ['keep']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.data, 'quarantine.json'), 'utf8')).sort(), ['aside', 'gone']);
  // Set aside and restored still go through a whole file each time.
  h.store.unhide(['aside']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.data, 'quarantine.json'), 'utf8')), ['gone']);
  assert.equal(fs.existsSync(path.join(h.data, 'quarantine.json.tmp')), false);
  h.done();
});

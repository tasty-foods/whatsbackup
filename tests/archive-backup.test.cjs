// Conversations and the index, copied to the cloud folder: a copy that can be
// opened, a previous one kept, nothing copied unless asked for, and a full
// copy never replaced by a nearly empty archive.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function freshHome({ on = true, cloud = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-archive-'));
  const cloudRoot = path.join(root, 'cloud');
  if (cloud) fs.mkdirSync(cloudRoot);
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'settings.json'), JSON.stringify({ cloudRoot: cloud ? cloudRoot : '', backupConversations: on }));
  fs.writeFileSync(path.join(root, 'data', 'index.ndjson'), JSON.stringify({ id: 'a', ts: 1, kind: 'image', filename: 'a.jpg' }) + '\n');
  process.env.WB_HOME = root;
  delete process.env.WA_CLOUD_DIR;
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/]/.test(k)) delete require.cache[k];
  const quiet = console.log; console.log = () => {};
  const messages = require('../src/messages');
  messages.init();
  const backup = require('../src/archive-backup');
  const dir = path.join(cloudRoot, 'Archive data');
  const count = (file) => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare('SELECT COUNT(*) c FROM messages').get().c; } finally { db.close(); } };
  return { root, dir, messages, backup, count, done: () => { console.log = quiet; messages.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}
// Makes a file look as if it was written `hours` ago.
const age = (file, hours) => { const t = new Date(Date.now() - hours * 3600 * 1000); fs.utimesSync(file, t, t); };
const msg = (i) => ({ id: 'm' + i, chatId: 'c1@c.us', chatName: 'Supplier', ts: 1000 + i, fromMe: false, body: 'message number ' + i + ' ' + 'x'.repeat(200) });

test('held and skipped imports stay out of cloud index staging, including their private details', async t => {
  const h = freshHome();
  t.after(h.done);
  const local = path.join(h.root, 'data', 'index.ndjson'), remote = path.join(h.dir, 'index.ndjson');
  const rows = [
    { id: 'legacy', source: 'gmail', kind: 'image', gmailAsset: { held: true }, sender: 'Private sender' },
    { id: 'review', source: 'gmail', importScreen: { action: 'review' }, caption: 'Private message' },
    { id: 'kept', source: 'gmail', importScreen: { action: 'review' }, importKept: true, caption: 'Saved message' },
    { id: 'skip', source: 'pcloud', importScreen: { action: 'skip' }, filename: 'Private file' },
  ];
  const original = rows.map(r => JSON.stringify(r)).join('\r\n');
  fs.writeFileSync(local, original);
  const copy = fs.promises.copyFile;
  let staged;
  fs.promises.copyFile = async (from, to) => {
    if (to === remote + '.whatsbackup-part') staged = fs.readFileSync(from, 'utf8');
    return copy(from, to);
  };
  try { assert.equal((await h.backup.run()).ok, true); }
  finally { fs.promises.copyFile = copy; }
  assert.deepEqual(JSON.parse(staged), rows[2]);
  assert.equal(fs.readFileSync(remote, 'utf8'), staged);
  assert.equal(fs.readFileSync(local, 'utf8'), original);
  fs.writeFileSync(local, '{"caption":"Private message"');
  const failed = await h.backup.run({ force: true });
  assert.equal(failed.ok, false);
  assert.doesNotMatch(failed.error, /Private message/);
  assert.equal(fs.readFileSync(remote, 'utf8'), staged);
});

test('the cloud copy holds every message and the index, and yesterday\'s copy is kept', async () => {
  const h = freshHome();
  h.messages.addMany([msg(1), msg(2), msg(3)]);
  const first = await h.backup.run();
  assert.equal(first.ok, true);
  assert.equal(h.count(path.join(h.dir, 'conversations.db')), 3);
  assert.match(fs.readFileSync(path.join(h.dir, 'index.ndjson'), 'utf8'), /"id":"a"/);
  assert.ok(fs.existsSync(path.join(h.dir, 'READ ME.txt')));
  assert.equal(fs.existsSync(path.join(h.dir, 'conversations.previous.db')), false);

  // Run again the same day: today's copy is replaced, nothing becomes "previous".
  h.messages.addMany([msg(4)]);
  assert.equal((await h.backup.run()).ok, true);
  assert.equal(h.count(path.join(h.dir, 'conversations.db')), 4);
  assert.equal(fs.existsSync(path.join(h.dir, 'conversations.previous.db')), false);
  // A day later the copy in the cloud becomes the previous one.
  age(path.join(h.dir, 'conversations.db'), 25);
  h.messages.addMany([msg(5)]);
  assert.equal((await h.backup.run()).ok, true);
  assert.equal(h.count(path.join(h.dir, 'conversations.db')), 5);
  assert.equal(h.count(path.join(h.dir, 'conversations.previous.db')), 4);
  assert.equal(fs.readdirSync(h.dir).some((f) => /whatsbackup-part|snapshot/.test(f)), false);
  assert.equal(fs.existsSync(path.join(h.root, 'data', 'archive-backup-snapshot.db')), false);
  assert.ok(h.backup.status().lastAt > 0);
  assert.equal(JSON.stringify(fs.readdirSync(h.dir)).includes('settings'), false);
  h.done();
});

test('nothing is copied on the schedule unless the switch is on, and a day has passed', async () => {
  const off = freshHome({ on: false });
  off.messages.addMany([msg(1)]);
  await off.backup.check();
  assert.equal(fs.existsSync(off.dir), false);
  off.done();

  const on = freshHome({ on: true });
  on.messages.addMany([msg(1)]);
  await on.backup.check();
  assert.equal(on.count(path.join(on.dir, 'conversations.db')), 1);
  on.messages.addMany([msg(2)]);
  await on.backup.check();                              // same day: not again
  assert.equal(on.count(path.join(on.dir, 'conversations.db')), 1);
  on.done();
});

test('a nearly empty archive does not replace a full copy unless told to', async () => {
  const h = freshHome();
  // The copy left by the old PC: a few megabytes of history.
  fs.mkdirSync(h.dir, { recursive: true });
  fs.writeFileSync(path.join(h.dir, 'conversations.db'), Buffer.alloc(3 * 1024 * 1024, 7));
  h.messages.addMany([msg(1)]);
  const r = await h.backup.run();
  assert.equal(r.ok, false);
  assert.match(r.error, /much larger/);
  assert.equal(fs.statSync(path.join(h.dir, 'conversations.db')).size, 3 * 1024 * 1024);
  assert.equal(h.backup.status().lastError, r.error);

  assert.equal((await h.backup.run({ force: true })).ok, true);
  assert.equal(h.count(path.join(h.dir, 'conversations.db')), 1);
  assert.equal(fs.statSync(path.join(h.dir, 'conversations.previous.db')).size, 3 * 1024 * 1024);
  h.done();
});

test('without a cloud folder, or with it away, the answer says so', async () => {
  const none = freshHome({ cloud: false });
  assert.match((await none.backup.run()).error, /Choose a cloud folder/);
  none.done();

  const away = freshHome();
  fs.rmSync(path.join(away.root, 'cloud'), { recursive: true });
  assert.match((await away.backup.run()).error, /not reachable/);
  away.done();
});

test('a cut-down index does not replace a whole one in the cloud unless told to', async () => {
  const h = freshHome();
  h.messages.addMany([msg(1)]);
  fs.mkdirSync(h.dir, { recursive: true });
  const whole = Buffer.alloc(200 * 1024, 'x');
  fs.writeFileSync(path.join(h.dir, 'index.ndjson'), whole);
  const r = await h.backup.run();
  assert.equal(r.ok, false);
  assert.match(r.error, /list of saved files/);
  assert.equal(fs.statSync(path.join(h.dir, 'index.ndjson')).size, whole.length);
  assert.equal(fs.existsSync(path.join(h.dir, 'conversations.db')), false);   // nothing was placed at all
  assert.equal((await h.backup.run({ force: true })).ok, true);
  assert.match(fs.readFileSync(path.join(h.dir, 'index.ndjson'), 'utf8'), /"id":"a"/);
  assert.equal(fs.statSync(path.join(h.dir, 'index.previous.ndjson')).size, whole.length);
  h.done();
});

test('a copy that fails half way leaves the cloud folder as it was, and the daily check waits before trying again', async () => {
  const h = freshHome();
  h.messages.addMany([msg(1), msg(2)]);
  assert.equal((await h.backup.run()).ok, true);
  age(path.join(h.dir, 'conversations.db'), 25);
  const before = fs.readFileSync(path.join(h.dir, 'conversations.db'));
  h.messages.addMany([msg(3)]);
  const realCopy = fs.promises.copyFile;
  fs.promises.copyFile = async (from, to) => {
    if (String(to).endsWith('index.ndjson.whatsbackup-part')) throw new Error('ENOSPC: no space left on device');
    return realCopy(from, to);
  };
  let r;
  try { r = await h.backup.run(); } finally { fs.promises.copyFile = realCopy; }
  assert.equal(r.ok, false);
  assert.deepEqual(fs.readFileSync(path.join(h.dir, 'conversations.db')), before);
  assert.equal(fs.existsSync(path.join(h.dir, 'conversations.previous.db')), false);
  assert.equal(fs.readdirSync(h.dir).some((f) => /whatsbackup-part/.test(f)), false);
  assert.equal(fs.readdirSync(path.join(h.root, 'data')).some((f) => /^archive-backup-/.test(f)), false);
  // A day has passed since the last good copy, but the failure was just now.
  const settingsFile = path.join(h.root, 'data', 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(settingsFile, 'utf8')), lastArchiveBackupAt: 1 }));
  const handle = h.messages.handle;
  let snapshots = 0;
  h.messages.handle = (...a) => { snapshots++; return handle(...a); };
  try { await h.backup.check(); } finally { h.messages.handle = handle; }
  assert.equal(snapshots, 0);
  h.done();
});

test('what was set aside in Clean up goes along', async () => {
  const h = freshHome();
  h.messages.addMany([msg(1)]);
  fs.mkdirSync(path.join(h.root, 'quarantine'), { recursive: true });
  fs.writeFileSync(path.join(h.root, 'quarantine', 'manifest.ndjson'), '{"op":"in","id":"a"}\n');
  assert.equal((await h.backup.run()).ok, true);
  assert.equal(fs.readFileSync(path.join(h.dir, 'quarantine-manifest.ndjson'), 'utf8'), '{"op":"in","id":"a"}\n');
  h.done();
});

test('an index that has not changed for days is still a fresh copy in the cloud, so a second run the same day keeps yesterday\'s', async () => {
  const h = freshHome();
  // The live index was last written days ago (a quiet archive). A copy keeps that date on Windows.
  age(path.join(h.root, 'data', 'index.ndjson'), 72);
  assert.equal((await h.backup.run()).ok, true);
  assert.ok(Date.now() - fs.statSync(path.join(h.dir, 'index.ndjson')).mtimeMs < 3600 * 1000);
  assert.equal((await h.backup.run()).ok, true);
  assert.equal(fs.existsSync(path.join(h.dir, 'index.previous.ndjson')), false);
  h.done();
});

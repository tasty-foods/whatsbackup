// The conversations copy in the cloud folder: a drive that fails at the last
// step must not cost the copy that was there, and a full copy replaced on
// purpose is still there the day after.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function open(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-fix-archive-')), cloud = path.join(root, 'cloud'), dir = path.join(cloud, 'Archive data');
  fs.mkdirSync(cloud); fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(root, 'data', 'settings.json'), JSON.stringify({ cloudRoot: cloud, backupConversations: true }));
  fs.writeFileSync(path.join(root, 'data', 'index.ndjson'), JSON.stringify({ id: 'a', ts: 1, kind: 'image', filename: 'a.jpg' }) + '\n');
  process.env.WB_HOME = root; delete process.env.WA_CLOUD_DIR;
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/]/.test(k)) delete require.cache[k];
  const quiet = { log: console.log, warn: console.warn }; console.log = console.warn = () => {};
  const messages = require('../src/messages'), backup = require('../src/archive-backup');
  messages.init();
  t.after(() => { Object.assign(console, quiet); messages.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, dir, backup, messages, file: path.join(dir, 'conversations.db'), previous: path.join(dir, 'conversations.previous.db'), names: () => fs.readdirSync(dir).sort() };
}
const age = (file, hours) => { const t = new Date(Date.now() - hours * 3600 * 1000); fs.utimesSync(file, t, t); };
// The drive refuses to give the new file its name.
async function refusing(run) {
  const real = fs.promises.rename;
  fs.promises.rename = async (from, to) => {
    if (/conversations\.db\.whatsbackup-part$/.test(from)) throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' });
    return real.call(fs.promises, from, to);
  };
  try { return await run(); } finally { fs.promises.rename = real; }
}

test('a drive that fails at the last step leaves the copy of today in place', async (t) => {
  const h = open(t);
  assert.equal((await h.backup.run()).ok, true);
  const before = fs.readFileSync(h.file);
  h.messages.addMany([{ id: 'm1', chatId: 'c', ts: 1, body: 'new' }]);
  assert.equal((await refusing(() => h.backup.run())).ok, false);
  assert.equal(fs.readFileSync(h.file).equals(before), true);
  assert.deepEqual(h.names(), ['READ ME.txt', 'conversations.db', 'index.ndjson']);
  assert.equal((await h.backup.run()).ok, true);
  assert.equal(fs.readFileSync(h.file).equals(before), false);
});

test('the same on a day when the old copy was about to become the previous one', async (t) => {
  const h = open(t);
  await h.backup.run();
  fs.writeFileSync(h.previous, 'the day before');
  age(h.file, 25);
  const before = fs.readFileSync(h.file);
  assert.equal((await refusing(() => h.backup.run())).ok, false);
  assert.equal(fs.readFileSync(h.file).equals(before), true);
  assert.equal((await h.backup.run()).ok, true);
  assert.equal(fs.readFileSync(h.previous).equals(before), true);
});

test('a full copy replaced on purpose stays as the previous one on the days after, until the archive has grown back', async (t) => {
  const h = open(t);
  await h.backup.run();
  fs.writeFileSync(h.file, Buffer.alloc(5e6, 1));
  assert.equal((await h.backup.run()).ok, false);                       // never by itself
  assert.equal((await h.backup.run({ force: true })).ok, true);
  assert.equal(fs.statSync(h.previous).size, 5e6);
  for (let day = 0; day < 3; day++) {
    age(h.file, 25);
    assert.equal((await h.backup.run()).ok, true);
    assert.equal(fs.statSync(h.previous).size, 5e6);
  }
  h.messages.addMany(Array.from({ length: 300 }, (_, i) => ({ id: 'm' + i, chatId: 'c', ts: i + 1, body: 'x'.repeat(9000) })));
  age(h.file, 25);
  assert.equal((await h.backup.run()).ok, true);                        // today's copy is large again
  age(h.file, 25);
  assert.equal((await h.backup.run()).ok, true);
  assert.ok(fs.statSync(h.previous).size < 5e6);
  assert.ok(fs.statSync(h.previous).size > 2.5e6);
});

// Three ways in which a rename cannot simply take the place of the old copy:
// a drive that never allows it, one that says it is busy, and a program that
// has the old copy open while its name can still be changed.
const KEPT = ['READ ME.txt', 'conversations.db', 'conversations.previous.db', 'index.ndjson', 'index.previous.ndjson'];
for (const how of ['EEXIST', 'EPERM', 'open', 'previous open']) test(`the copy is replaced and rotated all the same: ${how}`, async (t) => {
  const h = open(t), real = fs.promises.rename;
  t.after(() => { fs.promises.rename = real; });
  await h.backup.run();
  if (how.startsWith('E')) fs.promises.rename = async (from, to) => { if (fs.existsSync(to) && to.startsWith(h.dir)) throw Object.assign(new Error(how + ': refused, rename'), { code: how }); return real.call(fs.promises, from, to); };
  for (let day = 1; day <= 3; day++) {
    const before = fs.readFileSync(h.file);
    h.messages.addMany([{ id: 'm' + day, chatId: 'c', ts: day, body: 'new' }]);
    for (const name of ['conversations.db', 'index.ndjson']) age(path.join(h.dir, name), 25);
    for (const force of [false, true]) {                                // the daily one, then "Copy now" on the same day
      const held = how.endsWith('open') && fs.existsSync(how === 'open' ? h.file : h.previous) ? fs.openSync(how === 'open' ? h.file : h.previous, 'r') : null;
      const result = await h.backup.run({ force });
      if (held) fs.closeSync(held);
      assert.equal(result.ok, true, result.error);
      assert.equal(fs.readFileSync(h.previous).equals(before), true);
    }
    assert.deepEqual(h.names(), KEPT);
  }
});

test('an engine stopped anywhere between two renames leaves a whole copy the next run knows', async (t) => {
  const { spawnSync } = require('node:child_process'), h = open(t);
  const code = `const fs = require('fs'), real = fs.promises.rename, dir = process.argv[2]; let left = Number(process.argv[3]);
    fs.promises.rename = async (from, to) => { if (!left--) process.exit(9); if (to.startsWith(dir) && fs.existsSync(to)) throw Object.assign(new Error('refused'), { code: 'EEXIST' }); return real.call(fs.promises, from, to); };
    const rm = fs.promises.rm; fs.promises.rm = async (file, ...rest) => { if (file.startsWith(dir) && !left--) process.exit(9); return rm.call(fs.promises, file, ...rest); };
    require(process.argv[1] + '/messages').init(); require(process.argv[1] + '/archive-backup').run({ force: true }).then((r) => process.exit(r.ok ? 0 : 1));`;
  const madeNow = (file) => { let db; try { const copy = path.join(h.root, 'check.db'); fs.copyFileSync(file, copy); db = new (require('node:sqlite').DatabaseSync)(copy); return db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok' && db.prepare('SELECT COUNT(*) AS n FROM messages').get().n === 1; } catch (_) { return false; } finally { try { db.close(); } catch (_) {} } };
  h.messages.addMany([{ id: 'm1', chatId: 'c', ts: 1, body: 'x' }]);
  await h.backup.run();
  // A large copy of yesterday, which is rotated; one of an hour ago, which is replaced.
  for (const [old, hours] of [[Buffer.alloc(3e6, 5), 25], [Buffer.alloc(5000, 6), 1]]) {
    let away = 0;
    for (let stop = 0; ; stop++) {
      for (const name of h.names()) fs.rmSync(path.join(h.dir, name));
      await h.backup.run();
      fs.writeFileSync(h.previous, 'the day before'); fs.writeFileSync(h.file, old); age(h.file, hours);
      const { status } = spawnSync(process.execPath, ['--no-warnings', '-e', code, path.join(__dirname, '..', 'src'), h.dir, String(stop)], { env: process.env });
      const at = `${hours} hours, stopped at ${stop}: ${h.names()}`, whole = () => h.names().filter((name) => !name.endsWith('-part')).some((name) => fs.readFileSync(path.join(h.dir, name)).equals(old) || madeNow(path.join(h.dir, name)));
      if (status === 0) { assert.ok(stop >= 4, at); break; }
      assert.equal(status, 9, at);
      if (!fs.existsSync(h.file)) away++;
      assert.ok(whole(), at);
      const next = await h.backup.run();
      assert.ok(whole(), 'after the next run, ' + at);
      assert.ok(h.names().includes('conversations.db'), at + ' ' + next.error);
      assert.deepEqual(h.names().filter((name) => !KEPT.includes(name) && !name.endsWith('-part')), [], at + ' ' + next.error);
      // By itself it never puts the small archive in the place of a large copy that was on its way.
      if (old.length > 1e6) assert.ok(h.names().some((name) => fs.readFileSync(path.join(h.dir, name)).equals(old)), at);
    }
    assert.ok(away >= 1);
  }
});

test('a large copy that was left under its side name is not lost to a small archive', async (t) => {
  const h = open(t), side = path.join(h.dir, 'conversations.replaced.db');
  await h.backup.run();
  fs.rmSync(h.file); fs.writeFileSync(side, Buffer.alloc(5e6, 1));
  const real = fs.promises.rename;
  fs.promises.rename = async (from, to) => { if (from === side) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); return real.call(fs.promises, from, to); };
  try { assert.equal((await h.backup.run({ force: true })).ok, false); } finally { fs.promises.rename = real; }
  assert.equal(fs.statSync(side).size, 5e6);
  const auto = await h.backup.run();
  assert.equal(auto.ok, false); assert.match(auto.error, /much larger than this archive/);
  assert.equal(fs.statSync(h.file).size, 5e6);
  assert.equal(fs.existsSync(side), false);
});

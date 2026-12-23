// A cloud copy cut short must never sit under the file's real name, where it
// used to block that file's backup for good. These tests stop real copies half
// way, and hold the repair to replacing nothing but a cut-short copy of the
// same file that no item counts as its own.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MB = 1024 * 1024;
const PART = '.whatsbackup-part';
const SWEEP = `const s=require(process.argv[1]+'/store');s.ensureDirs();s.loadAll();require(process.argv[1]+'/backup').sweep().then(()=>process.exit(0));`;
const src = path.join(__dirname, '..', 'src');

function open(t, records, { layout = 'content' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-cloud-copy-')), cloud = path.join(root, 'cloud');
  fs.mkdirSync(cloud); fs.mkdirSync(path.join(root, 'data')); fs.mkdirSync(path.join(root, 'media', 'images'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'settings.json'), JSON.stringify({ cloudRoot: cloud, cloudLayout: layout, cloudLayoutChosen: true, setupComplete: true }));
  fs.writeFileSync(path.join(root, 'data', 'index.ndjson'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  process.env.WB_HOME = root; delete process.env.WA_CLOUD_DIR;
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/]/.test(k)) delete require.cache[k];
  const log = console.log; console.log = () => {};
  const store = require('../src/store'); store.ensureDirs(); store.loadAll();
  const backup = require('../src/backup'), catalog = require('../src/cloud-catalog');
  t.after(() => { console.log = log; require('../src/messages').close(); fs.rmSync(root, { recursive: true, force: true }); });
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  const target = (rec) => path.join(cloud, require('../src/storage-layout').cloudRelative(rec, 'content', catalog.evidence(rec)));
  return { root, cloud, store, backup, catalog, target, files: () => walk(cloud), local: (rec) => path.join(root, 'media', 'images', rec.filename) };
}
const picture = (id, size = 1000, extra = {}) => ({ id, ts: 1700000000000, kind: 'image', chat: 'Mum', filename: id + '.jpg', size, ...extra });
const bytes = (n, seed = 7) => Buffer.from(Array.from({ length: n }, (_, i) => 1 + (i * seed) % 251));
function leave(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); }
async function stopOnFirstFile(args, dir, env) {
  const child = spawn(process.execPath, ['--no-warnings', '-e', ...args], { stdio: 'ignore', env: { ...process.env, ...env } });
  const gone = new Promise((r) => child.once('exit', r));
  const any = (d) => { try { return fs.readdirSync(d, { withFileTypes: true, recursive: true }).some((e) => e.isFile()); } catch (_) { return false; } };
  for (let i = 0; i < 6000 && child.exitCode === null && !any(dir); i++) await new Promise((r) => setTimeout(r, 1));
  child.kill(); await gone;
}
function bigFile(file, size) {
  const fd = fs.openSync(file, 'w'), chunk = require('node:crypto').randomBytes(MB);
  for (let i = 0; i < size / MB; i++) fs.writeSync(fd, chunk);
  fs.closeSync(fd);
}

test('an engine stopped in the middle of a copy leaves nothing under the real name, and the next sweep finishes the job', async (t) => {
  const rec = picture('big', 200 * MB), f = open(t, [rec]);
  bigFile(f.local(rec), rec.size);
  await stopOnFirstFile([SWEEP, src], f.cloud, { WB_HOME: f.root });
  const named = f.files().filter((file) => !file.endsWith(PART));
  for (const file of named) assert.equal(fs.readFileSync(file).equals(fs.readFileSync(f.local(rec))), true, 'only a whole copy may carry the real name');
  const again = await f.backup.sweep();
  assert.equal(again.failed, 0);
  assert.equal(await f.backup.onCloud(rec, { fresh: true }), true);
  assert.deepEqual(f.files(), [f.target(rec)]);
});

test('a copy that 2.12.0 left half done under the real name is replaced by a whole one', async (t) => {
  const rec = picture('old', 200 * MB), f = open(t, [rec]);
  bigFile(f.local(rec), rec.size);
  fs.mkdirSync(path.dirname(f.target(rec)), { recursive: true });
  await stopOnFirstFile([`const fs=require('fs');fs.promises.copyFile(process.argv[1],process.argv[2],fs.constants.COPYFILE_EXCL)`, f.local(rec), f.target(rec)], f.cloud, {});
  assert.equal(fs.existsSync(f.target(rec)), true);
  assert.equal((await f.backup.sweep()).failed, 0);
  assert.equal(await f.backup.onCloud(rec, { fresh: true }), true);
  assert.equal(fs.readFileSync(f.target(rec)).equals(fs.readFileSync(f.local(rec))), true);
  assert.deepEqual(f.files(), [f.target(rec)]);
});

test('only the beginning of the same file, followed by nothing or by zeros, counts as a cut-short copy', async (t) => {
  const whole = bytes(3 * MB + 17), cut = (n, zeros = 0) => Buffer.concat([whole.subarray(0, n), Buffer.alloc(zeros)]);
  const cases = {
    empty: [cut(0), true], short: [cut(1234), true], chunk: [cut(MB), true], reserved: [cut(2 * MB + 5, MB + 12), true], zeros: [Buffer.alloc(whole.length), true],
    lastbyte: [Buffer.concat([whole.subarray(0, -1), Buffer.from([0])]), true],
    other: [bytes(whole.length, 11), false], longer: [Buffer.concat([whole, Buffer.alloc(1)]), false],
    tail: [Buffer.concat([cut(MB, MB), Buffer.from('mine')]), false], late: [Buffer.concat([cut(2 * MB), Buffer.from('mine'), Buffer.alloc(MB)]), false],
  };
  const recs = Object.keys(cases).map((id) => picture(id, whole.length)), f = open(t, recs);
  for (const rec of recs) { fs.writeFileSync(f.local(rec), whole); leave(f.target(rec), cases[rec.id][0]); }
  const result = await f.backup.sweep();
  for (const rec of recs) {
    const [before, replaced] = cases[rec.id], now = fs.readFileSync(f.target(rec));
    assert.equal(now.equals(replaced ? whole : before), true, rec.id);
    assert.equal(!!f.catalog.pathFor(rec), replaced, rec.id);
  }
  assert.equal(result.copied, 6); assert.equal(result.failed, 4);
  assert.match(f.backup.progress().lastError, /Another file already uses this cloud name\. Both originals were kept\./);
  assert.equal(f.files().some((file) => file.endsWith(PART)), false);
});

test('a cut-short copy that any item counts as its own is left alone', async (t) => {
  const whole = bytes(5000), a = picture('a', 5000), b = picture('b', 5000), c = picture('c', 5000);
  const f = open(t, [a, b, c]);
  const relative = (rec) => path.relative(f.cloud, f.target(rec));
  const owner = picture('owner', 100, { cloudFile: relative(b), cloudFileLayout: 'content' });
  f.store.addRecord(owner);
  for (const rec of [a, b, c]) { fs.writeFileSync(f.local(rec), whole); leave(f.target(rec), whole.subarray(0, 100)); }
  f.catalog.remember(['someone-else'], relative(a));
  const result = await f.backup.sweep();
  assert.equal(result.copied, 1); assert.equal(result.failed, 2);
  for (const rec of [a, b]) assert.equal(fs.statSync(f.target(rec)).size, 100);
  assert.equal(fs.statSync(f.target(c)).size, 5000);
});

test('a file that turns up under the name while the copy is being made is never replaced', async (t) => {
  const rec = picture('race', 1000), f = open(t, [rec]);
  fs.writeFileSync(f.local(rec), bytes(1000));
  const real = fs.promises.copyFile;
  fs.promises.copyFile = async (from, to, ...rest) => { await real.call(fs.promises, from, to, ...rest); fs.writeFileSync(f.target(rec), 'arrived meanwhile'); };
  try { assert.equal((await f.backup.sweep()).failed, 1); } finally { fs.promises.copyFile = real; }
  assert.equal(fs.readFileSync(f.target(rec), 'utf8'), 'arrived meanwhile');
  assert.deepEqual(f.files(), [f.target(rec)]);
});

// Stands in for one of the functions that name, copy or remove a file.
const own = { ...fs.promises };
function instead(t, name, make) {
  fs.promises[name] = make((...args) => own[name].apply(fs.promises, args));
  const back = () => { fs.promises[name] = own[name]; }; t.after(back);
  return back;
}
const refused = (code) => Object.assign(new Error(code + ': refused'), { code });
const whole = (f, rec) => fs.readFileSync(f.target(rec)).equals(fs.readFileSync(f.local(rec)));

for (const code of ['EEXIST', 'EPERM']) test(`on a drive where a rename cannot take the place of a file (${code}), copies are still made`, async (t) => {
  const recs = ['a', 'b', 'c', 'cut'].map((id) => picture(id)), f = open(t, recs);
  recs.forEach((rec, i) => fs.writeFileSync(f.local(rec), bytes(1000, 3 + i)));
  leave(f.target(recs[3]), fs.readFileSync(f.local(recs[3])).subarray(0, 300));      // cut short by an earlier version
  let tries = 0;
  instead(t, 'rename', (real) => async (from, to) => { tries++; if (fs.existsSync(to)) throw refused(code); return real(from, to); });
  const result = await f.backup.sweep();
  assert.deepEqual([result.copied, result.failed], [4, 0], f.backup.progress().lastError);
  for (const rec of recs) assert.equal(whole(f, rec), true, rec.id);
  assert.deepEqual(f.files().sort(), recs.map(f.target).sort());
  assert.ok(tries < 16, tries + ' tries: the waiting is done once, not for every file');
});

test('a program that keeps every new file open for longer than we wait does not stop the copy', async (t) => {
  const recs = [picture('a'), picture('b')], f = open(t, recs), held = [];
  recs.forEach((rec, i) => fs.writeFileSync(f.local(rec), bytes(1000, 3 + i)));
  instead(t, 'open', (real) => async (file, ...rest) => { const handle = await real(file, ...rest); if (rest[0] === 'wx') held.push(fs.openSync(file, 'r')); return handle; });
  const result = await f.backup.sweep();
  for (const fd of held) fs.closeSync(fd);
  assert.equal(held.length, 2);
  assert.deepEqual([result.copied, result.failed], [2, 0], f.backup.progress().lastError);
  for (const rec of recs) assert.equal(whole(f, rec), true);
  assert.deepEqual(f.files().sort(), recs.map(f.target).sort());
});

test('when no rename works at all the file is copied to its name, and a copy cut short there is taken away again', async (t) => {
  const rec = picture('busy', 1000), f = open(t, [rec]);
  fs.writeFileSync(f.local(rec), bytes(1000));
  instead(t, 'rename', () => async () => { throw refused('EBUSY'); });
  const back = instead(t, 'copyFile', (real) => async (from, to, ...rest) => {
    if (to !== f.target(rec)) return real(from, to, ...rest);
    fs.writeFileSync(to, Buffer.concat([fs.readFileSync(from).subarray(0, 400), Buffer.alloc(600)])); throw refused('ENOSPC');
  });
  assert.equal((await f.backup.sweep()).failed, 1);
  assert.deepEqual(f.files(), []);
  back();
  assert.equal((await f.backup.sweep()).copied, 1);
  assert.equal(whole(f, rec), true);
  assert.deepEqual(f.files(), [f.target(rec)]);
});

for (const replaces of [true, false]) test(`an empty file that could not be taken away again is no copy, and the next sweep puts the whole one there (${replaces})`, async (t) => {
  const rec = picture('claim', 1000), f = open(t, [rec]);
  fs.writeFileSync(f.local(rec), bytes(1000));
  const back = ['rename', 'unlink'].map((name) => instead(t, name, () => async () => { throw refused('EBUSY'); }));
  assert.deepEqual([(await f.backup.sweep()).copied, f.files().map((x) => fs.statSync(x).size)], [0, [0]]);
  assert.equal(await f.backup.onCloud(rec, { fresh: true }), false);
  assert.equal((await f.backup.status()).onlyHere, 1);
  back.forEach((undo) => undo());
  if (!replaces) instead(t, 'rename', (real) => async (from, to) => { if (fs.existsSync(to)) throw refused('EEXIST'); return real(from, to); });
  assert.deepEqual([(await f.backup.sweep()).copied, f.files()], [1, [f.target(rec)]]);
  assert.equal(whole(f, rec), true);
});

for (const cut of [false, true]) test(`a file someone else puts under the name while it is being freed is never replaced or removed (${cut})`, async (t) => {
  const rec = picture('race', 1000), f = open(t, [rec]), mine = f.target(rec);
  fs.writeFileSync(f.local(rec), bytes(1000));
  if (cut) leave(mine, bytes(1000).subarray(0, 300));
  let freed = false;
  const arrive = () => { if (!freed) { freed = true; fs.writeFileSync(mine, 'arrived meanwhile'); } };
  instead(t, 'rename', (real) => async (from, to) => { if (fs.existsSync(to)) throw refused('EEXIST'); await real(from, to); if (from === mine) arrive(); });
  instead(t, 'unlink', (real) => async (file) => { await real(file); if (file === mine) arrive(); });
  assert.equal((await f.backup.sweep()).failed, 1);
  assert.equal(freed, true);
  assert.equal(fs.readFileSync(mine, 'utf8'), 'arrived meanwhile');
  assert.equal(await f.backup.onCloud(rec, { fresh: true }), false);
});

for (const [what, code, when] of [['between two tries', 'EBUSY', 'rename'], ['between two tries, over a cut-short copy', 'EBUSY', 'leftover'], ['as soon as it is there', 'EEXIST', 'open']]) {
  test(`what another program writes into the claimed name ${what} is kept`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-cloud-copy-')), name = path.join(dir, 'a.jpg'), part = name + PART;
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(part, bytes(1000));
    if (when === 'leftover') fs.writeFileSync(name, bytes(10));
    let written = false;
    const write = () => { if (!written) { written = true; fs.writeFileSync(name, 'written by someone else'); } };
    if (when === 'open') instead(t, 'open', (real) => async (file, ...rest) => { const handle = await real(file, ...rest); if (rest[0] === 'wx') { const close = handle.close.bind(handle); handle.close = async () => { await close(); write(); }; } return handle; });
    instead(t, 'rename', (real) => async (from, to) => { if (to === name && (code === 'EEXIST' ? fs.existsSync(to) : !written)) { write(); throw refused(code); } return real(from, to); });
    const { nameCopy } = require('../src/cloud-io');
    assert.equal(await nameCopy(part, name, when === 'leftover' ? fs.lstatSync(name) : null), false);
    assert.equal(fs.readFileSync(name, 'utf8'), 'written by someone else');
    assert.equal(fs.statSync(part).size, 1000);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['a.jpg', 'a.jpg' + PART]);
  });
}

test('an empty leftover is taken away, not moved aside', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-cloud-copy-')), name = path.join(dir, 'a.jpg'), part = name + PART;
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(part, bytes(1000)); fs.writeFileSync(name, '');
  const moved = [];
  instead(t, 'rename', (real) => async (from, to) => { if (fs.existsSync(to)) throw refused('EEXIST'); moved.push(from); return real(from, to); });
  assert.equal(await require('../src/cloud-io').nameCopy(part, name, fs.lstatSync(name)), true);
  assert.deepEqual(moved, [part]);
  assert.equal(fs.statSync(name).size, 1000);
  assert.deepEqual(fs.readdirSync(dir), ['a.jpg']);
});

test('a leftover comes back when the whole copy cannot be put in its place, and a better name is reached on such a drive too', async (t) => {
  const rec = picture('named', 5000), f = open(t, [rec]);
  fs.writeFileSync(f.local(rec), bytes(5000));
  const old = f.target(rec); leave(old, bytes(5000).subarray(0, 700));
  const back = [instead(t, 'rename', (real) => async (from, to) => { if (fs.existsSync(to) || from === old + PART) throw refused('EEXIST'); return real(from, to); }),
    instead(t, 'copyFile', (real) => async (from, to, ...rest) => { if (to === old) throw refused('ENOSPC'); return real(from, to, ...rest); })];
  assert.equal((await f.backup.sweep()).failed, 1);
  assert.deepEqual(f.files().map((x) => [x, fs.statSync(x).size]), [[old, 700]]);
  back.forEach((undo) => undo());
  instead(t, 'rename', (real) => async (from, to) => { if (fs.existsSync(to)) throw refused('EEXIST'); return real(from, to); });
  assert.equal((await f.backup.sweep()).copied, 1);
  require('../src/ai/store').putLabel({ kind: 'image', refId: rec.id, contentHash: 'h', model: 'm', provider: 'p', label: { caption: 'Blue van at the dock' } });
  f.backup.labelReady(rec.id);
  assert.equal((await f.backup.sweep()).failed, 0);
  assert.notEqual(f.target(rec), old);
  assert.deepEqual(f.files(), [f.target(rec)]);
  assert.equal(whole(f, rec), true);
});

test('a rename to a better name that was cut short is finished, not given up', async (t) => {
  const rec = picture('named', 5000), whole = bytes(5000), f = open(t, [rec]);
  fs.writeFileSync(f.local(rec), whole);
  await f.backup.sweep();
  const first = f.target(rec), ai = require('../src/ai/store');
  ai.putLabel({ kind: 'image', refId: rec.id, contentHash: 'h', model: 'm', provider: 'p', label: { caption: 'Blue van at the dock' } });
  assert.notEqual(f.target(rec), first);
  leave(f.target(rec), Buffer.concat([whole.subarray(0, 700), Buffer.alloc(4300)]));
  f.backup.labelReady(rec.id);
  assert.equal((await f.backup.sweep()).failed, 0);
  assert.deepEqual(f.files(), [f.target(rec)]);
  assert.equal(fs.readFileSync(f.target(rec)).equals(whole), true);
});

test('an abandoned part file goes only when it is ours by name and a day old', async (t) => {
  const rec = picture('kept', 1000), f = open(t, [rec]);
  fs.writeFileSync(f.local(rec), bytes(1000));
  await f.backup.sweep();
  const folder = path.dirname(f.target(rec));
  const ours = path.join(folder, 'Red van - 0123456789abcdef.jpg' + PART), theirs = path.join(folder, 'holiday.jpg' + PART), plain = path.join(folder, 'Red van - 0123456789abcdee.jpg');
  for (const file of [ours, theirs, plain]) fs.writeFileSync(file, 'x');
  const { removeAbandonedParts } = require('../src/cloud-io'), mine = (name) => / - [0-9a-f]{16}\./.test(name);
  assert.equal(await removeAbandonedParts([folder], mine), 0);                      // made a moment ago
  assert.equal(fs.existsSync(ours), true);
  assert.equal(await removeAbandonedParts([folder], mine, Date.now() + 25 * 3600 * 1000), 1);
  assert.deepEqual([ours, theirs, plain, f.target(rec)].map((file) => fs.existsSync(file)), [false, true, true, true]);
});

test('the part of a capture written straight to the cloud folder is known by the name before its random ending', async (t) => {
  const rec = picture('20260101__in__Mum__AAAA', 1000), f = open(t, [rec], { layout: 'flat' });
  fs.writeFileSync(f.local(rec), bytes(1000));
  const now = Date.now, copy = path.join(f.cloud, 'Images', rec.filename), at = (name) => path.join(f.cloud, 'Images', name);
  const ours = at(rec.filename + '.0a1b2c3d4e5f' + PART);
  const others = ['holiday.jpg.0a1b2c3d4e5f', rec.filename + '.0a1b2c3d4e5', rec.filename + '.0a1b2c3d4e5f.txt'].map((name) => at(name + PART)).concat(at(rec.filename + '.0a1b2c3d4e5f'));
  for (const file of [ours, ...others]) leave(file, 'x');
  assert.equal(await require('../src/cloud-io').removeAbandonedParts([path.dirname(copy)], f.store.hasFilename), 0);
  assert.equal(fs.existsSync(ours), true);                                          // it may be on its way
  Date.now = () => now() + 25 * 3600 * 1000;
  try { assert.equal((await f.backup.sweep()).copied, 1); } finally { Date.now = now; }
  assert.equal(fs.existsSync(ours), false);
  assert.deepEqual([copy, ...others].filter((file) => !fs.existsSync(file)), []);
});

test('the first full sweep of a run clears such part files, one item at a time does not', async (t) => {
  const rec = picture('kept', 1000), f = open(t, [rec]);
  fs.writeFileSync(f.local(rec), bytes(1000));
  leave(f.target(rec) + PART, 'x');
  const ours = path.join(path.dirname(f.target(rec)), 'Red van - 0123456789abcdef.jpg' + PART);
  leave(ours, 'x');
  const now = Date.now;
  Date.now = () => now() + 25 * 3600 * 1000;
  try {
    await f.backup.sweep({ ids: [rec.id] });
    assert.deepEqual(f.files().sort(), [f.target(rec), ours].sort());
    assert.equal((await f.backup.sweep()).failed, 0);
  } finally { Date.now = now; }
  assert.deepEqual(f.files(), [f.target(rec)]);
});

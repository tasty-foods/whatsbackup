'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { setTimeout: wait } = require('node:timers/promises');

async function until(done) {
  const end = Date.now() + 15000;
  while (!done()) {
    assert.ok(Date.now() < end, 'Timed out waiting for a scan');
    await wait(10);
  }
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-ready-'));
  const src = path.resolve(__dirname, '../src') + path.sep;
  for (const key of Object.keys(require.cache)) if (key.startsWith(src)) delete require.cache[key];
  Object.assign(process.env, { WB_HOME: home, WA_CLOUD_DIR: path.join(home, 'cloud'), WB_NO_WHATSAPP: '1' });
  const cfg = require('../src/config');
  const cleanup = require('../src/cleanup');
  const store = require('../src/store');
  const db = require('../src/messages');
  const library = require('../src/library');
  const backup = require('../src/backup');
  const ai = require('../src/ai/store');
  const status = require('../src/status/store');
  store.ensureDirs();
  store.loadAll();
  let server, n = 0;
  t.after(async () => {
    cleanup.shutdown();
    await until(() => !cleanup.exactStatus().running);
    if (server) await new Promise(resolve => server.close(resolve));
    db.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  function add(id, traits = {}, data = 'same image') {
    const rec = { id, ts: ++n, kind: 'image', number: '123', chat: 'Shop', filename: id + '.jpg', size: Buffer.byteLength(data), ...traits };
    const file = path.join(rec.kind === 'image' ? cfg.IMAGES_DIR : cfg.FILES_DIR, rec.filename);
    fs.writeFileSync(file, data);
    store.addRecord(rec);
    return { rec, file };
  }
  function mirror({ rec, file }) {
    const cloud = backup.cloudPathsFor(rec)[0];
    fs.mkdirSync(path.dirname(cloud), { recursive: true });
    fs.copyFileSync(file, cloud);
    return cloud;
  }
  async function scan() {
    assert.equal(cleanup.scanExact().ok, true);
    await until(() => !cleanup.exactStatus().running);
    assert.equal(cleanup.exactStatus().phase, 'complete');
    return cleanup.ready();
  }
  async function endpoint() {
    server = await new Promise(resolve => {
      const s = require('../src/web')().listen(0, '127.0.0.1', () => resolve(s));
    });
    return 'http://127.0.0.1:' + server.address().port + '/api/cleanup/ready';
  }
  return { home, cleanup, cfg, store, library, ai, status, add, mirror, scan, endpoint };
}

test('deferred scans wait for idle, rescan changed files, skip unique sizes, and never move files', async t => {
  const f = fixture(t);
  const a = f.add('a'), b = f.add('b');
  f.add('different', {}, 'a unique size');
  let busy = true;
  f.cleanup.init({ delay: 5, interval: 10, busy: () => busy });
  await wait(35);
  assert.equal(f.cleanup.ready().phase, 'idle');
  busy = false;
  await until(() => f.cleanup.ready().count === 1);
  const first = f.cleanup.ready();
  assert.equal(first.total, 2);
  assert.equal(first.bytes, a.rec.size);
  assert.equal(first.groups[0].keeper.id, 'a');
  assert.equal(first.groups[0].items[0].id, 'b');
  assert.ok(fs.existsSync(a.file) && fs.existsSync(b.file));
  f.add('new');
  assert.equal(f.cleanup.ready().token, null);
  await until(() => f.cleanup.ready().count === 2);
  assert.notEqual(first.token, f.cleanup.ready().token);
  assert.equal(f.cleanup.list().count, 0);
  assert.equal(f.cleanup.exactStatus().cached, 2);
  f.cleanup.scanExact();
  f.cleanup.stopExact();
  await until(() => !f.cleanup.ready().running);
  await wait(40);
  assert.equal(f.cleanup.ready().phase, 'cancelled');
});

test('plan protects other chats, sources, captions, favorites, user placements, finals, queue and shared files', async t => {
  const f = fixture(t);
  f.add('a'); f.add('starred'); f.add('final'); f.add('placed'); f.add('queued');
  f.add('other-chat', { number: '456' }); f.add('other-source', { source: 'googlephotos' });
  f.add('other-caption', { caption: 'Keep the note' });
  f.add('alias-1', { filename: 'same.jpg' }); f.add('alias-2', { filename: 'same.jpg' });
  f.add('hidden'); f.store.hide(['hidden']);
  f.add('sample', { sample: true }); f.add('removed', { purged: 100 });
  f.library.favorite(['starred'], true);
  f.ai.markFinal('final', { localPath: 'local', cloudPath: null });
  f.ai.setMember('image', 'placed', 'my-album', 'user');
  f.status.enqueue({ type: 'image', body: 'queued.jpg', recordId: 'queued' });
  const plan = await f.scan();
  assert.equal(plan.count, 1);
  assert.equal(plan.groups[0].items[0].id, 'a');
  f.library.favorite(['a'], true);
  assert.equal((await f.cleanup.confirmReady(plan.token)).ok, false);
  assert.equal(f.cleanup.list().count, 0);
  assert.equal(f.cleanup.ready().count, 0);
});

test('one confirmation covers independent documents in each chat, including verified cloud mirrors, and restores every copy', async t => {
  const f = fixture(t);
  const props = { kind: 'document' };
  const a = f.add('a', props), b = f.add('b', props);
  const ca = f.mirror(a), cb = f.mirror(b);
  f.add('c', { ...props, number: '456' });
  f.add('d', { ...props, number: '456' });
  const plan = await f.scan();
  assert.equal(plan.groups.length, 2);
  const url = await f.endpoint();
  const inspect = await fetch(url);
  assert.equal(inspect.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await inspect.json(), plan);
  const post = (body, origin) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) });
  const body = { token: plan.token };
  assert.equal((await post(body, 'https://example.invalid')).status, 403);
  assert.equal((await post({ ...body, ids: ['a'] })).status, 400);
  assert.equal((await post({ token: 'a'.repeat(64) })).status, 409);
  assert.deepEqual(await (await post(body)).json(), { ok: true, moved: 2, skipped: 0 });
  assert.equal((await post(body)).status, 409);
  assert.ok(fs.existsSync(a.file) && fs.existsSync(ca));
  assert.ok(!fs.existsSync(b.file) && !fs.existsSync(cb));
  assert.equal(f.cleanup.list().count, 2);
  assert.equal((await f.cleanup.restore(['b', 'd'])).restored, 2);
  assert.deepEqual(fs.readFileSync(cb), fs.readFileSync(b.file));
  assert.equal(f.store.isHidden('b'), false);
});

test('a local-only favorite cannot replace a mirrored copy, and offline or changed copies stay in place', async t => {
  const f = fixture(t);
  const a = f.add('a'), b = f.add('b');
  f.mirror(b);
  f.library.favorite(['a'], true);
  assert.equal((await f.scan()).count, 0);
  const cloud = f.mirror(a);
  const plan = await f.scan();
  assert.equal(plan.count, 1);
  fs.writeFileSync(cloud, 'changed keeper');
  assert.deepEqual(await f.cleanup.confirmReady(plan.token), { ok: true, moved: 0, skipped: 1 });
  f.mirror(a);
  const next = await f.scan();
  fs.renameSync(f.cfg.CLOUD_ROOT, f.cfg.CLOUD_ROOT + '-offline');
  assert.equal((await f.cleanup.confirmReady(next.token)).moved, 0);
  assert.ok((await f.scan()).cloudOffline);
  assert.ok(fs.existsSync(b.file));
});

test('compact previews keep one original and bind one confirmation to the entire reviewed count', async t => {
  const f = fixture(t);
  for (let i = 0; i < 13; i++) f.add('image-' + i);
  const plan = await f.scan();
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].items.length, 10);
  assert.ok(plan.truncated);
  assert.equal(plan.count, 12);
  const [first, concurrent] = await Promise.all([f.cleanup.confirmReady(plan.token), f.cleanup.confirmReady(plan.token)]);
  assert.equal(concurrent.ok, false);
  assert.equal(first.moved, 12);
  assert.deepEqual(f.store.listRecords().map(rec => rec.id), ['image-0']);
  assert.equal(f.cleanup.list().count, 12);
});

test('changes, new hard links, changed candidate bytes and lost keepers cannot remove the remaining original', async t => {
  const f = fixture(t);
  const a = f.add('a'), b = f.add('b');
  const plan = await f.scan();
  f.add('later', {}, 'different');
  assert.equal((await f.cleanup.confirmReady(plan.token)).ok, false);
  const second = await f.scan();
  const link = path.join(f.home, 'alias');
  fs.linkSync(b.file, link);
  assert.equal((await f.cleanup.confirmReady(second.token)).moved, 0);
  fs.unlinkSync(link);
  const third = await f.scan();
  fs.writeFileSync(b.file, 'new bytes!');
  assert.equal((await f.cleanup.confirmReady(third.token)).moved, 0);
  fs.copyFileSync(a.file, b.file);
  const fourth = await f.scan();
  fs.unlinkSync(a.file);
  assert.equal((await f.cleanup.confirmReady(fourth.token)).moved, 0);
  assert.ok(fs.existsSync(b.file));
  assert.equal(f.cleanup.list().count, 0);
});

test('after imports the idle pass finds review items without moving files and honors Keep', async t => {
  const f = fixture(t);
  const a = f.add('a',{source:'dropbox',kind:'document',originalFilename:'~$draft.xlsx'});
  f.add('b',{source:'gmail',kind:'document',originalFilename:'invoice.pdf'},'invoice');
  f.cleanup.init({delay:5,interval:15});
  await until(() => f.cleanup.ready().importReview === 1);
  assert.ok(fs.existsSync(a.file));
  assert.equal(f.cleanup.list().count,0);
  assert.ok((await f.cleanup.keepImports(['a'])).ok);
  await until(() => f.cleanup.ready().importReview === 0);
  assert.ok(f.store.get('a').importKept);
});

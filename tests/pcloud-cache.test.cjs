'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-cache-'));
  const src = path.resolve(__dirname, '../src') + path.sep;
  for (const name of Object.keys(require.cache)) if (name.startsWith(src)) delete require.cache[name];
  Object.assign(process.env, { WB_HOME: home, WA_CLOUD_DIR: path.join(home, 'cloud'), WB_NO_WHATSAPP: '1' });
  const cfg = require('../src/config');
  const store = require('../src/store');
  const backup = require('../src/backup');
  const files = require('../src/content/files');
  const catalog = require('../src/cloud-catalog');
  store.ensureDirs();
  store.loadAll();
  const server = await new Promise(resolve => {
    const app = require('../src/web')().listen(0, '127.0.0.1', () => resolve(app));
  });
  const root = 'http://127.0.0.1:' + server.address().port;
  const json = async route => (await fetch(root + route)).json();
  const check = id => json('/api/pcloud-cache' + (id ? '/' + encodeURIComponent(id) : ''));
  const bytes = async route => {
    const response = await fetch(root + route);
    assert.equal(response.status, 200, route);
    return Buffer.from(await response.arrayBuffer());
  };
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    require('../src/messages').close();
    fs.rmSync(home, { force: true, recursive: true });
  });
  function add(filename, kind = 'voice', data = Buffer.from('sample data'), days = 10, extra = {}) {
    const area = kind === 'video' ? 'videos' : ['image', 'sticker'].includes(kind) ? 'images' : 'files';
    const ts = Date.now() - days * 86400000;
    const rec = { id: filename, filename, kind, size: data.length, ts, caption: 'watercress',
      serve: '/media/' + area + '/' + encodeURIComponent(filename), ...extra };
    const local = path.join(cfg.MEDIA_ROOT, area, filename);
    if (rec.cloudFile) catalog.remember([rec.id], rec.cloudFile);
    const cloud = backup.cloudPathsFor(rec)[0];
    fs.writeFileSync(local, data);
    fs.utimesSync(local, new Date(ts), new Date(ts));
    fs.mkdirSync(path.dirname(cloud), { recursive: true });
    fs.copyFileSync(local, cloud);
    store.addRecord(rec);
    return { rec, local, cloud, data };
  }
  return { check, bytes, json, add, cfg, files, store, catalog };
}

const jpeg = () => sharp({ create: { width: 820, height: 720, channels: 3, background: '#679a88' } }).jpeg().toBuffer();
test('PC space plan is local only. Search, cached cards, and full media survive removal of the fixture PC files', async t => {
  const f = await fixture(t);
  const image = await jpeg();
  const items = [
    f.add('photo.jpg', 'image', image, 23, { cloudFile: path.join('Pictures', 'Archived photo.jpg') }),
    f.add('sticker.jpg', 'sticker', image, 19),
    f.add('voice.ogg', 'voice', undefined, 18),
    f.add('music.mp3', 'audio', undefined, 17),
    f.add('notes.txt', 'document', Buffer.from('Local card content'), 16),
    f.add('attachment.jpg', 'document', image, 15),
    f.add('clip.mp4', 'video', undefined, 14),
  ];
  // A previously indexed clip already has a real, decodable poster.
  const poster = f.files.thumbnailPath(items.at(-1).rec);
  fs.mkdirSync(path.dirname(poster), { recursive: true });
  fs.writeFileSync(poster, image);
  const plan = await f.check();
  assert.deepEqual(plan, { ids: items.map(x => x.rec.id), bytes: items.reduce((n, x) => n + x.data.length, 0) });
  assert.equal(fs.existsSync(f.files.thumbnailPath(items[0].rec)), false);
  for (const { rec, local, cloud, data } of items) {
    assert.deepEqual(await f.check(rec.id), { ok: true, local, cloud, bytes: data.length }, rec.id);
    assert.deepEqual(fs.readFileSync(local), data);
    fs.unlinkSync(local);
    assert.deepEqual(await f.check(rec.id), { ok: false });
    assert.deepEqual(await f.bytes(rec.serve), data);
    if (['image', 'sticker', 'video'].includes(rec.kind) || rec.id === 'attachment.jpg') {
      fs.renameSync(cloud, cloud + '.offline');
      const thumb = await f.bytes('/api/thumbnail/' + rec.id);
      assert.equal((await sharp(thumb).metadata()).format, 'jpeg');
      fs.renameSync(cloud + '.offline', cloud);
    }
  }
  assert.deepEqual(await f.check(), { ids: [], bytes: 0 });
  const results = await f.json('/api/search/all?semantic=0&q=watercress');
  assert.deepEqual(results.media.map(x => x.id).sort(), plan.ids.sort());
  assert.match((await f.json('/api/media/notes.txt/document-preview?compact=1')).chunks[0].text, /Local card/);
});

test('skip recent files, hidden aliases, curated items, queued posts, custom folders and incomplete backups', async t => {
  const f = await fixture(t);
  f.add('new.ogg', 'voice', undefined, 1, { ts: 1 });
  const missing = f.add('missing.ogg');
  fs.unlinkSync(missing.cloud);
  const partial = f.add('partial.ogg');
  fs.writeFileSync(partial.cloud, 'short');
  f.add('favorite.ogg');
  require('../src/library').favorite(['favorite.ogg'], true);
  f.add('queued.jpg', 'image');
  require('../src/status/store').enqueue({ type: 'image', recordId: 'queued.jpg' });
  const alias = f.add('same.ogg');
  f.store.addRecord({ ...alias.rec, id: 'alias', filename: 'SAME.ogg' });
  f.store.hide(['alias']);
  f.add('hidden.ogg');
  f.store.hide(['hidden.ogg']);
  f.add('sample_voice.ogg');
  const expected = await f.check();
  assert.deepEqual(expected.ids.sort(), ['missing.ogg', 'partial.ogg'], 'plan must not stat the mounted copies');
  for (const rec of f.store.everyRecord()) assert.deepEqual(await f.check(rec.id), { ok: false }, rec.id);
  const ready = f.add('ready.ogg');
  assert.equal((await f.check('ready.ogg')).ok, true);
  f.cfg.CLOUD_AVAILABLE = false;
  assert.deepEqual((await f.check()).ids, []);
  assert.equal((await f.check('ready.ogg')).ok, false);
  f.cfg.CLOUD_AVAILABLE = true;
  f.cfg.MEDIA_ROOT = path.join(f.cfg.APP_HOME, 'custom');
  assert.deepEqual((await f.check()).ids, []);
  assert.equal((await f.check('ready.ogg')).ok, false);
  assert.ok(fs.existsSync(ready.local));
});

test('a damaged cached thumbnail or change during generation disqualifies a candidate', async t => {
  const f = await fixture(t);
  const image = await jpeg();
  const item = f.add('broken.jpg', 'image', image);
  const bad = f.files.thumbnailPath(item.rec);
  fs.mkdirSync(path.dirname(bad), { recursive: true });
  fs.writeFileSync(bad, image.subarray(0, 200));
  assert.deepEqual(await f.check(item.rec.id), { ok: false });
  const generate = f.files.thumbnail;
  const changed = f.add('changed.jpg', 'image', image);
  f.files.thumbnail = async rec => {
    const file = await generate(rec);
    fs.utimesSync(changed.local, new Date(), new Date());
    return file;
  };
  assert.deepEqual(await f.check(changed.rec.id), { ok: false });
  assert.ok(fs.existsSync(changed.local));
  assert.ok(fs.existsSync(changed.cloud));
});

test('pending cloud moves, curated albums, finals, hard links and shadowing video paths are protected', async t => {
  const f = await fixture(t);
  const db = require('../src/ai/store').db();
  const pending = f.add('renaming.ogg');
  f.catalog.remember([pending.rec.id], path.relative(f.cfg.CLOUD_ROOT, pending.cloud), true);
  f.catalog.mark(pending.rec);
  f.add('sorted.ogg');
  f.add('marked.ogg');
  f.add('busy.ogg');
  db.prepare("INSERT INTO ai_group_members(group_id,kind,ref_id,source) VALUES ('friends','media','sorted.ogg','user')").run();
  db.prepare("INSERT INTO finals_marks(ref_id,marked_at) VALUES ('marked.ogg',1)").run();
  db.prepare("INSERT INTO ai_jobs(type,ref_id,state,updated_at) VALUES ('transcribe_audio','busy.ogg','running',1)").run();
  const link = f.add('alias.ogg');
  fs.linkSync(link.local, link.local + '.link');
  assert.deepEqual(await f.check(), { ids: [], bytes: 0 });
  const clip = f.add('clip.mp4', 'video', undefined, 15, { cloudFile: path.join('Clips', 'Original.mp4') });
  fs.mkdirSync(f.cfg.VIDEO_DIR, { recursive: true });
  fs.writeFileSync(path.join(f.cfg.VIDEO_DIR, clip.rec.filename), 'other bytes');
  const poster = f.files.thumbnailPath(clip.rec);
  fs.mkdirSync(path.dirname(poster), { recursive: true });
  fs.writeFileSync(poster, await jpeg());
  for (const rec of f.store.everyRecord()) assert.deepEqual(await f.check(rec.id), { ok: false }, rec.id);
  assert.deepEqual(fs.readFileSync(clip.local), clip.data);
});

test('an item queued or hidden while caching a preview cannot be released', async t => {
  const f = await fixture(t);
  const image = await jpeg();
  const generate = f.files.thumbnail;
  for (const id of ['queued.jpg', 'hidden.jpg', 'favorite.jpg']) {
    const item = f.add(id, 'image', image);
    f.files.thumbnail = async rec => {
      const file = await generate(rec);
      if (id === 'queued.jpg') require('../src/status/store').enqueue({ type: 'image', recordId: id });
      if (id === 'hidden.jpg') f.store.hide([id]);
      if (id === 'favorite.jpg') require('../src/library').favorite([id], true);
      return file;
    };
    assert.deepEqual(await f.check(id), { ok: false });
    assert.deepEqual(fs.readFileSync(item.local), image);
  }
});

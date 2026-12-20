'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cloudRelative } = require('../src/storage-layout');

const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const digest = createHash('sha256').update(bytes).digest('hex');
const photo = {
  id: 'kp_' + digest, source: 'keyphone',
  kind: 'image', chat: 'Keyphone', ts: Date.UTC(2026, 6, 15), size: bytes.length,
  filename: '20260715000000__keyphone__' + digest.slice(0, 32) + '.png', originalFilename: 'Garden flowers.png',
};

test('Keyphone photos use the chosen cloud layout and keep other sources separate', () => {
  const folder = path.join('Keyphone', '2026-07', 'Images');
  assert.equal(cloudRelative(photo, 'source-date'), path.join(folder, photo.filename));
  assert.equal(cloudRelative(photo, 'flat'), path.join('Images', photo.filename));
  const named = cloudRelative(photo, 'content', { album: 'Botanical garden' });
  assert.equal(path.dirname(named), 'Botanical garden');
  assert.match(path.basename(named), /^Garden flowers - [a-f0-9]{16}\.png$/);
  for (const [source, label] of [['whatsapp', 'WhatsApp'], ['googlephotos', 'Google Photos'], ['gmail', 'Gmail']]) {
    assert.equal(cloudRelative({ ...photo, source }, 'source-date'), path.join(label, '2026-07', 'Images', photo.filename));
  }
});

test('a Keyphone record participates in library views, cloud backup, search and ZIP export', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-keyphone-layout-'));
  const cloudRoot = path.join(root, 'cloud');
  process.env.WB_HOME = root;
  process.env.WA_CLOUD_DIR = '';
  process.env.WA_MIRROR_IMAGES = '';
  fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(root, 'data', 'settings.json'), JSON.stringify({
    cloudRoot, cloudLayout: 'source-date', cloudLayoutChosen: true, keyphoneImport: true,
  }));
  const cfg = require('../src/config');
  const store = require('../src/store');
  const library = require('../src/library');
  const backup = require('../src/backup');
  const messages = require('../src/messages');
  t.after(() => {
    messages.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('whatsbackup-keyphone-layout-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.equal(cfg.CLOUD_ROOT, cloudRoot);
  assert.equal(cfg.APP_HOME, root);
  store.ensureDirs();
  store.loadAll();
  const device = path.join(root, 'phone');
  const original = path.join(device, 'USB', 'DCIM', photo.originalFilename);
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, bytes);
  fs.utimesSync(original, new Date(photo.ts), new Date(photo.ts));
  const arrivals = [];
  const importer = require('../src/keyphone-import').createImporter({
    root: device, notifyBackup: rec => arrivals.push(rec.id), notifyAI() {},
  });
  await importer.check();
  await importer.check();
  await importer.shutdown();
  assert.deepEqual(arrivals, [photo.id]);
  const record = store.get(photo.id);
  assert.equal(record.source, 'keyphone');
  const local = path.join(cfg.IMAGES_DIR, record.filename);
  assert.equal(store.counts().images, 1);
  library.favorite([photo.id], true);
  library.saveView('Camera', { source: 'keyphone', kind: 'photos' });
  assert.deepEqual(library.read().favorites, [photo.id]);
  assert.equal(library.read().views[0].filters.source, 'keyphone');
  const search = require('../src/content/search');
  const hits = search.rank([{ id: photo.id, passages: search.passages(record) }], search.localPlan('Keyphone flowers'));
  assert.equal(hits[0].id, photo.id);

  assert.deepEqual((await backup.status()).onlyHereIds, [photo.id]);
  assert.equal((await backup.sweep({ ids: [photo.id] })).copied, 1);
  assert.equal((await backup.sweep()).copied, 0);
  assert.equal((await backup.status()).byKind.image.onCloud, 1);
  const cloud = path.join(cloudRoot, 'Keyphone', '2026-07', 'Images', record.filename);
  assert.deepEqual(fs.readFileSync(cloud), bytes);
  assert.deepEqual(fs.readFileSync(local), bytes);
  const preview = await require('../src/cloud-organizer').preview('content');
  assert.equal(preview.count, 1);
  assert.equal(preview.examples[0].from, cloud);
  assert.equal(preview.examples[0].to, path.join(cloudRoot, cloudRelative(record, 'content')));
  const exportPhotos = () => require('../src/media-export').planSelection([photo.id], {
    getRecord: store.get, hiddenIds: store.hiddenIds, pathsFor: backup.pathsFor,
  });
  assert.deepEqual(await exportPhotos(), [{ file: local, name: photo.originalFilename }]);
  fs.unlinkSync(local);
  assert.deepEqual(await exportPhotos(), [{ file: cloud, name: photo.originalFilename }]);
  assert.deepEqual(fs.readFileSync(original), bytes);
});

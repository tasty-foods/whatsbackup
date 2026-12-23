'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { createImporter } = require('../src/keyphone-import');

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-phone-fix-import-'));
  const root = path.join(home, 'KeyphoneDesk'), images = path.join(home, 'Library', 'images');
  const records = new Map();
  const store = { health: () => ({ loadFailed: '' }), has: id => records.has(id), catalogRevision: () => records.size,
    everyRecord: () => [...records.values()], isHidden: () => false, addRecord: r => !records.has(r.id) && !!records.set(r.id, r) };
  const service = createImporter({ root, images, store, settings: { read: () => ({ keyphoneImport: true }), write() {} },
    notifyBackup() {}, notifyAI() {} });
  t.after(async () => {
    await service.shutdown();
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const bytes = await sharp({ create: { width: 5, height: 4, channels: 3, background: 'teal' } }).png().toBuffer();
  fs.mkdirSync(path.join(root, 'Received'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Received', 'photo.png'), bytes);
  const names = () => fs.readdirSync(images);
  const saved = async () => {
    await service.check();
    assert.deepEqual([service.status().saved, service.status().failed], [1, 0]);
    assert.equal(names().length, 1);
    const file = path.join(images, names()[0]);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(fs.lstatSync(file).nlink, 1);
  };
  return { images, records, service, bytes, names, saved };
}

test('a Library photo appears complete or not at all', async t => {
  const f = await fixture(t);
  // Power fails while the last copy is being written.
  t.mock.method(fs.promises, 'copyFile', async (from, to) => {
    fs.writeFileSync(to, f.bytes.subarray(0, 20));
    throw Object.assign(new Error('interrupted'), { code: 'EIO' });
  });
  await f.saved();
});

test('a drive without hard links still gets a normal copy, and never replaces a file', async t => {
  const f = await fixture(t);
  t.mock.method(fs.promises, 'link', async () => { throw Object.assign(new Error('not supported'), { code: 'EPERM' }); });
  await f.saved();
  const file = path.join(f.images, f.names()[0]);
  fs.writeFileSync(file, 'another file');
  f.records.clear();
  await f.service.check();
  assert.equal(f.service.status().failed, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), 'another file');
});

test('a temporary name left by a crash or a virus scanner does not block the photo', async t => {
  const f = await fixture(t);
  await f.saved();
  const file = path.join(f.images, f.names()[0]);
  const left = path.join(f.images, '.kp-' + randomUUID() + '.part'), other = path.join(f.images, '.kp-' + randomUUID() + '.part');
  fs.linkSync(file, left);
  fs.writeFileSync(other, 'unrelated');
  f.records.clear();
  await f.service.check();
  assert.deepEqual([f.service.status().saved, f.service.status().failed], [1, 0]);
  assert.equal(fs.existsSync(left), false);
  assert.equal(fs.readFileSync(other, 'utf8'), 'unrelated');
  // A second name that is not ours is left alone, and the photo is not trusted.
  const foreign = path.join(f.images, 'second-name.png');
  fs.linkSync(file, foreign);
  f.records.clear();
  await f.service.check();
  assert.equal(f.service.status().failed, 1);
  assert.equal(fs.existsSync(foreign), true);
});

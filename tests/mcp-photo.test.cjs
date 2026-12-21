'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

// Use the real MCP registry and its approval checks. Both Library roots and
// the catalogue live under this test directory. No dashboard or phone runs.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-mcp-photo-'));
process.env.WB_HOME = home;
process.env.WB_NO_WHATSAPP = '1';
process.env.WA_CLOUD_DIR = path.join(home, 'cloud');
const cfg = require('../src/config');
const store = require('../src/store');
const { registry } = require('../src/mcp/server');
const session = options => registry({ port: 1, active: () => true, write: true, ...options });
const inspect = (api, args) => api.call({ name: 'inspect_photo', arguments: args });
const local = name => path.join(cfg.IMAGES_DIR, name);
const record = (id, extra = {}) => {
  const rec = { id, kind: 'image', filename: id + '.jpg', size: jpeg.length, ts: 1700000000000, ...extra };
  assert.ok(store.addRecord(rec));
  return rec;
};
const privateId = 'keyphone-' + 'a'.repeat(64);
let jpeg, approved;

before(async () => {
  store.ensureDirs();
  // EXIF 6 rotates the red upper-left quarter to the upright upper right.
  jpeg = await sharp({ create: { width: 1200, height: 800, channels: 3, background: 'blue' } })
    .composite([{ input: { create: { width: 600, height: 400, channels: 3, background: 'red' } }, left: 0, top: 0 }])
    .withMetadata({ orientation: 6 }).jpeg().toBuffer();
  for (const [id, flags] of [
    ['photo'], ['stale'], ['hidden'], ['gone', { purged: true }],
    ['kp_imported', { source: 'keyphone' }], [privateId, { source: 'keyphone' }],
    ['local', { source: 'keyphone', localPreview: true }],
  ]) fs.writeFileSync(local(record(id, flags).filename), jpeg);
  store.hide(['hidden']);
  approved = session({ approve: async () => true });
});

after(() => {
  require('../src/messages').close();
  assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
  assert.ok(path.basename(home).startsWith('wb-mcp-photo-'));
  fs.rmSync(home, { recursive: true, force: true });
});

function refused(result) {
  assert.equal(result.isError, true);
  assert.deepEqual(result.content.map(b => b.type), ['text']);
  assert.ok(!result.content[0].text.includes(path.basename(home)));
}

async function picture(result, width, height, originalWidth = 800, originalHeight = 1200) {
  assert.ok(!result.isError, result.isError && result.content[0].text);
  assert.deepEqual(result.content.map(b => b.type), ['text', 'image']);
  const [details, image] = result.content;
  const info = JSON.parse(details.text);
  assert.deepEqual([info.originalWidth, info.originalHeight, info.width, info.height], [originalWidth, originalHeight, width, height]);
  assert.equal(info.fullResolution, true);
  assert.equal(info.metadataRemoved, true);
  assert.ok(!details.text.includes(path.basename(home)));
  const decoded = sharp(Buffer.from(image.data, 'base64'));
  const meta = await decoded.metadata();
  assert.equal(image.mimeType, 'image/' + meta.format);
  assert.deepEqual([meta.width, meta.height], [width, height]);
  assert.equal(meta.exif, undefined);
  return decoded;
}

test('approved inspection uses the full upright picture, strips EXIF and preserves the saved bytes', async () => {
  assert.equal((await sharp(jpeg).metadata()).orientation, 6);
  await picture(await inspect(approved, { id: 'media:photo' }), 800, 1200);
  assert.deepEqual(fs.readFileSync(local('photo.jpg')), jpeg);
});

test('a crop on an imported Keyphone image uses percentages of the upright original', async () => {
  const crop = { left: 50, top: 0, width: 50, height: 50 };
  const result = await inspect(approved, { id: 'kp_imported', crop });
  const image = await picture(result, 400, 600);
  assert.deepEqual(JSON.parse(result.content[0].text).region, { left: 400, top: 0, width: 400, height: 600 });
  const [red, green, blue] = await image.extract({ left: 200, top: 300, width: 1, height: 1 }).raw().toBuffer();
  assert.ok(red > 220 && green < 35 && blue < 35, 'expected the red quarter after rotation');
});

test('a PNG sent as a document keeps edge pixels in an odd-sized crop', async () => {
  const png = await sharp({ create: { width: 801, height: 601, channels: 4, background: '#33557788' } }).png().toBuffer();
  const rec = record('attached', { kind: 'document', filename: 'attached.png', size: png.length });
  fs.writeFileSync(path.join(cfg.FILES_DIR, rec.filename), png);
  const crop = { left: 50, top: 50, width: 50, height: 50 };
  const result = await inspect(approved, { id: rec.id, crop });
  await picture(result, 401, 301, 801, 601);
  assert.equal(result.content[1].mimeType, 'image/png');
});

test('an unavailable local image can use the Library cloud copy', async () => {
  const rec = record('cloud');
  const file = path.join(cfg.CLOUD_ROOT, require('../src/storage-layout').cloudRelative(rec, 'source-date'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, jpeg);
  await picture(await inspect(approved, { id: rec.id }), 800, 1200);
});

test('inspection is unavailable in read-only mode and fails closed without a fresh approval', async () => {
  const args = { id: 'photo' };
  const prompts = [];
  const approve = async request => { prompts.push(request); return false; };
  const readOnly = session({ write: false, approve });
  assert.ok(!readOnly.tools.some(t => t.name === 'inspect_photo'));
  refused(await inspect(readOnly, args));
  assert.equal(prompts.length, 0);
  refused(await inspect(session({}), args));
  refused(await inspect(session({ approve }), args));
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].name, 'inspect_photo');
  assert.equal(prompts[0].args.id, args.id);
});

test('a photo set aside during approval cannot be returned', async () => {
  const api = session({ approve: async () => { store.hide(['stale']); return true; } });
  refused(await inspect(api, { id: 'stale' }));
  assert.ok(store.isHidden('stale'));
});

test('approval cannot follow a different file swapped in under the same ID and name', async () => {
  const file = local(record('swapped').filename);
  fs.writeFileSync(file, jpeg);
  const api = session({ approve: async () => {
    fs.renameSync(file, file + '.previous');
    fs.writeFileSync(file, jpeg);
    return true;
  } });
  const result = await inspect(api, { id: 'swapped' });
  refused(result);
  assert.match(result.content[0].text, /changed/);
});

test('hidden, purged, unimported and missing items never yield pixels', async () => {
  for (const id of ['hidden', 'media:gone', privateId, 'media:local', 'unknown']) {
    refused(await inspect(approved, { id }));
  }
});

test('unsupported records and malformed image bytes fail without exposing file paths', async () => {
  const data = Buffer.from('not image data');
  fs.writeFileSync(local(record('invalid', { size: data.length }).filename), data);
  const voice = record('voice', { kind: 'voice', filename: 'note.ogg' });
  fs.writeFileSync(path.join(cfg.FILES_DIR, voice.filename), jpeg);
  for (const id of ['invalid', 'voice']) refused(await inspect(approved, { id }));
});

test('crop bounds, types and extra arguments cannot redirect a photo request', async () => {
  const crop = { left: 10, top: 20, width: 40, height: 50 };
  for (const bad of [
    { left: 1, top: 1, width: 30 }, { ...crop, top: -1 }, { ...crop, width: 0 },
    { ...crop, left: 0.1 }, { ...crop, top: 51 }, { ...crop, width: 91 },
    { ...crop, height: '50' }, { ...crop, path: local('photo.jpg') },
  ]) refused(await inspect(approved, { id: 'photo', crop: bad }));
  for (const args of [{ id: local('photo.jpg') }, { id: 'photo', path: local('photo.jpg') }, { id: 'photo', url: 'file:///photo.jpg' }]) {
    refused(await inspect(approved, args));
  }
});

test('a record cannot serve a traversing filename, hard link or redirected cloud directory', async () => {
  const outside = path.join(home, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'photo.jpg'), jpeg);
  record('escape', { filename: path.relative(cfg.IMAGES_DIR, path.join(outside, 'photo.jpg')) });
  fs.linkSync(path.join(outside, 'photo.jpg'), local(record('hardlink').filename));
  // Directory junctions exercise redirected ancestors without elevated Windows privileges.
  fs.writeFileSync(path.join(outside, record('redirected').filename), jpeg);
  fs.symlinkSync(outside, path.join(cfg.CLOUD_ROOT, 'Images'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const id of ['escape', 'hardlink', 'redirected']) refused(await inspect(approved, { id }));
});

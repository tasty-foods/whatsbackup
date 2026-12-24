'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-find-assets-'));
process.env.WB_HOME = home;
process.env.WA_CLOUD_DIR = path.join(home, 'cloud');
const cfg = require('../src/config');
const store = require('../src/store');
const files = require('../src/content/files');
const messages = require('../src/messages');
const assets = require('../src/find/assets');
store.ensureDirs();
after(() => {
  messages.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function put(id, bytes, fields = {}) {
  const rec = { id, filename: id + '.png', kind: 'image', size: bytes?.length || 0, ts: Date.now(), ...fields };
  const folder = rec.kind === 'document' ? cfg.FILES_DIR : cfg.IMAGES_DIR;
  if (bytes) fs.writeFileSync(path.join(folder, rec.filename), bytes);
  store.addRecord(rec);
  return rec;
}
const draw = (width, height, fn) => {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(fn(i % width, Math.floor(i / width)), i * 4);
  return sharp(data, { raw: { width, height, channels: 4 } });
};
const paper = [255, 255, 255, 255], ink = [12, 142, 88, 255], red = [226, 25, 31, 255], clear = [0, 0, 0, 0];
const mark = (background = paper) => draw(80, 60, (x, y) =>
  x >= 10 && x < 70 && y >= 10 && y < 20 ? ink : x >= 30 && x < 40 && y >= 20 && y < 50 ? red : background);
const pixel = (image, x, y) => {
  const i = (y * image.info.width + x) * 4;
  return [...image.data.subarray(i, i + 4)];
};
const raw = data => sharp(data).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

test('a local cutout removes a plain backdrop, trims outer margins, preserves the saved file and strips metadata', async () => {
  const input = await mark().withMetadata().png().toBuffer();
  put('mark', input);
  const out = await assets.extract('mark');
  assert.equal(out.mimeType, 'image/png');
  assert.deepEqual([out.width, out.height, out.cropped, out.backgroundRemoved, out.transparent], [62, 42, true, true, true]);
  const pixels = await raw(out.data);
  assert.equal(pixel(pixels, 0, 0)[3], 0);
  assert.deepEqual(pixel(pixels, 4, 6), ink);
  assert.deepEqual(pixel(pixels, 24, 28), red);
  assert.equal((await sharp(out.data).metadata()).exif, undefined);
  assert.deepEqual(fs.readFileSync(path.join(cfg.IMAGES_DIR, 'mark.png')), input);
  const original = await assets.extract('mark', { original: true });
  assert.deepEqual([original.width, original.height, original.transparent, original.cropped], [80, 60, false, false]);
  assert.deepEqual(pixel(await raw(original.data), 0, 0), paper);
});

test('normalised crop follows orientation and image attachments preserve intentional transparency', async () => {
  put('attachment', await mark(clear).png().toBuffer(), { kind: 'document', docName: 'Sign.png' });
  const extracted = await assets.extract('attachment');
  assert.equal(extracted.backgroundRemoved, false);
  assert.equal(extracted.transparent, true);
  assert.equal(extracted.width, 62);
  const crop = { left: 0.25, top: 0, width: 0.5, height: 0.5 };
  put('rotated', await mark().withMetadata({ orientation: 6 }).png().toBuffer());
  const out = await assets.extract('rotated', { crop, original: true });
  assert.deepEqual([out.width, out.height], [30, 40]);
  assert.deepEqual(pixel(await raw(out.data), 1, 33), red);
  for (const bad of [{}, false, { ...crop, top: 1 }, { ...crop, width: -1 }, { ...crop, height: '0.3' }, { ...crop, left: NaN }]) {
    await assert.rejects(assets.extract('rotated', { crop: bad }), { status: 400 });
  }
});

test('SVG contains real vector contours with holes, flat colours and no raster data', async () => {
  put('vector', await mark().png().toBuffer());
  const out = await assets.extract('vector', { format: 'svg' });
  const svg = out.data.toString();
  assert.equal(out.mimeType, 'image/svg+xml');
  assert.match(svg, /<path fill="#0c8e58"/);
  assert.match(svg, /<path fill="#e2191f"/);
  assert.doesNotMatch(svg, /image|href|script|base64/i);
  const raster = await raw(out.data);
  assert.deepEqual(pixel(raster, 24, 28), red);
  assert.deepEqual(pixel(raster, 4, 6), ink);
  assert.equal(pixel(raster, 0, 0)[3], 0);
  put('ring', await draw(40, 40, (x, y) => Math.abs(x - 20) <= 6 && Math.abs(y - 20) <= 6 ? clear : ink).png().toBuffer());
  const ring = await raw((await assets.extract('ring', { format: 'svg' })).data);
  assert.equal(pixel(ring, 20, 20)[3], 0);
  assert.deepEqual(pixel(ring, 10, 10), ink);
});

test('busy backgrounds remain intact and a colour gradient is refused for SVG', async () => {
  const image = await draw(128, 128, (x, y) => [2 * x, y * 2, 170, 255]).png().toBuffer();
  put('gradient', image);
  const out = await assets.extract('gradient');
  assert.deepEqual([out.backgroundRemoved, out.transparent, out.width, out.height], [false, false, 128, 128]);
  await assert.rejects(assets.extract('gradient', { format: 'svg' }), /flat colours/);
});

test('ineligible records, markup, linked files, oversize uploads and cancelled work fail safely', async () => {
  const bytes = await mark().png().toBuffer();
  const bad = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  put('unsafe', bad);
  put('hidden', bytes); store.hide(['hidden']);
  put('held', bytes, { importScreen: { action: 'review' } });
  put('sample', bytes, { sample: true });
  put('gone', bytes, { purged: true });
  put('other', bytes, { kind: 'document', docName: 'file.pdf' });
  put('traversal', null, { filename: '../outside.png' });
  put('linked', null);
  const outside = path.join(home, 'outside.png');
  fs.writeFileSync(outside, bytes);
  fs.linkSync(outside, path.join(cfg.IMAGES_DIR, 'linked.png'));
  for (const id of ['missing', 'unsafe', 'hidden', 'held', 'sample', 'gone', 'other', 'traversal', 'linked']) {
    await assert.rejects(assets.extract(id), e => !!e.status && !e.message.includes(home));
    await assert.rejects(assets.preview(id), e => !!e.status && !e.message.includes(home));
  }
  await assert.rejects(assets.similar(bad), { status: 422 });
  await assert.rejects(assets.similar(Buffer.concat([bytes, Buffer.alloc(assets.MAX_UPLOAD_BYTES)])), { status: 413 });
  await assert.rejects(assets.similar(bytes, { signal: AbortSignal.abort() }), { status: 499 });
  await assert.rejects(assets.extract('mark', { format: 'html' }), { status: 400 });
});

test('similarity compares local unindexed pictures and cached thumbnails, excludes hidden items and avoids cloud reads', async () => {
  const bytes = await mark().png().toBuffer();
  put('unindexed', bytes);
  const rec = put('cached', null, { kind: 'document', docName: 'mark.png' });
  const thumb = files.thumbnailPath(rec, ':image');
  fs.mkdirSync(path.dirname(thumb), { recursive: true });
  fs.writeFileSync(thumb, await mark().jpeg().toBuffer());
  put('blank', await draw(80, 60, () => paper).png().toBuffer());
  put('cloudOnly', null);
  fs.mkdirSync(path.join(cfg.CLOUD_ROOT, 'Images'), { recursive: true });
  fs.writeFileSync(path.join(cfg.CLOUD_ROOT, 'Images', 'cloudOnly.png'), bytes);
  await assert.rejects(assets.preview('cloudOnly'), { status: 404 });
  assert.equal((await assets.extract('cloudOnly')).width, 62);
  assert.equal((await sharp(await assets.preview('cached')).metadata()).format, 'jpeg');
  const before = fs.readdirSync(path.dirname(thumb));
  const result = await assets.similar(bytes);
  const ids = result.items.map(item => item.record.id);
  assert.ok(ids.includes('unindexed') && ids.includes('cached'));
  assert.equal(result.items[0].similarity, 1);
  for (const id of ['blank', 'hidden', 'sample', 'gone', 'cloudOnly', 'gradient', 'linked']) assert.ok(!ids.includes(id), id);
  assert.equal(result.checked + result.skipped, result.total);
  assert.equal(result.nextOffset, null);
  assert.deepEqual(fs.readdirSync(path.dirname(thumb)), before);
  store.hide(['cached']);
  assert.ok(!(await assets.similar(bytes)).items.some(item => item.id === 'cached'));
});

test('desktop routes return protected picture downloads, local matches and safe request errors', async t => {
  const app = require('../src/web')();
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (route, body, origin = base) => fetch(base + '/api/find/' + route, {
    method: 'POST',
    headers: { 'Content-Type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json', Origin: origin },
    body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  const bytes = await mark().png().toBuffer(), id = 'route';
  put(id, bytes);
  for (const [route, body] of [['extract', { id }], ['similar', bytes]]) {
    assert.equal((await post(route, body, 'https://example.org')).status, 403);
    assert.equal((await post(route, body, 'http://localhost:8901')).status, 403);
  }
  for (const format of ['png', 'svg']) {
    const response = await post('extract', { id, format });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), format === 'png' ? /^image\/png/ : /^image\/svg\+xml/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-security-policy'), /sandbox/);
    assert.match(response.headers.get('content-disposition'), format === 'svg' ? /^attachment/ : /^inline/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('x-asset-size'), '62 × 42');
    assert.match(decodeURIComponent(response.headers.get('x-asset-note')), /background removed/);
    const actual = await raw(Buffer.from(await response.arrayBuffer()));
    assert.deepEqual(pixel(actual, 24, 28), red);
  }
  const matches = await post('similar', bytes);
  assert.equal(matches.status, 200);
  assert.equal(matches.headers.get('cache-control'), 'no-store');
  assert.ok((await matches.json()).items.some(item => item.id === id));
  for (const [route, input, status] of [
    ['extract', {}, 400], ['extract', { id, crop: { width: 10 } }, 400],
    ['extract', { id: 'missing-record' }, 404], ['similar', {}, 400],
    ['similar', Buffer.from('<svg></svg>'), 422], ['similar', Buffer.alloc(assets.MAX_UPLOAD_BYTES + 1), 413],
  ]) {
    const response = await post(route, input);
    assert.equal(response.status, status);
    const { error } = await response.json();
    assert.ok(error && !error.includes(home));
  }
  store.hide([id]);
  assert.equal((await post('extract', { id })).status, 404);
});

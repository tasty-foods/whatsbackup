// Video posters: a clip that cannot be decoded is not asked for again on
// every view, while a clip that simply got no answer is tried again soon.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

function load(t, answer) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-imaging-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const asked = [];
  let now = Date.now();
  const shell = { available: () => true, request: async (type, payload) => { asked.push(type); return answer(type, payload); } };
  const sandbox = {
    module: { exports: {} }, console, Buffer, setTimeout, clearTimeout,
    Date: class extends Date { static now() { return now; } },
    require: (name) => name === './shell' ? shell : name === './paths' ? { APP_HOME: root } : name === 'sharp' ? (() => { throw new Error('none'); })() : require(name),
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/imaging.js'), 'utf8'), sandbox);
  const video = path.join(root, 'clip.mp4');
  fs.writeFileSync(video, 'not really a video');
  return { api: sandbox.module.exports, asked, video, advance: (ms) => { now += ms; } };
}

test('a clip the shell refuses is asked for once, until six hours pass or the file changes', async (t) => {
  const h = load(t, async () => null);
  const rec = { id: 'v1', kind: 'video', filename: 'clip.mp4' };
  assert.equal(await h.api.thumbnail(rec, h.video), null);
  assert.equal(await h.api.thumbnail(rec, h.video), null);
  assert.equal(h.asked.length, 1);
  assert.equal(h.api.thumbnailFailed('v1'), true);
  fs.appendFileSync(h.video, ' and more');                  // a re-download: another size
  assert.equal(await h.api.thumbnail(rec, h.video), null);
  assert.equal(h.asked.length, 2);
  h.advance(6 * 3600 * 1000 + 1);
  assert.equal(await h.api.thumbnail(rec, h.video), null);
  assert.equal(h.asked.length, 3);
});

test('a poster that could be made is written and then served from the cache without the original', async (t) => {
  const h = load(t, async (type) => (type === 'frames' ? { ok: true, frames: [new Uint8Array([0xff, 0xd8, 0xff])] } : null));
  const rec = { id: 'v2', kind: 'video', filename: 'clip.mp4' };
  assert.equal(h.api.cachedThumbnail('v2'), null);
  const out = await h.api.thumbnail(rec, h.video);
  assert.ok(out && fs.existsSync(out));
  assert.equal(h.api.cachedThumbnail('v2'), out);
  assert.equal(await h.api.thumbnail(rec, null), out);      // the original unreachable: the cache still answers
  assert.equal(h.asked.length, 1);
  h.api.dropThumbnail('v2');
  assert.equal(h.api.cachedThumbnail('v2'), null);
});

test('frame requests take turns, so each one gets its full time once it is asked', async (t) => {
  let active = 0, most = 0;
  const h = load(t, async () => { active++; most = Math.max(most, active); await new Promise((r) => setTimeout(r, 5)); active--; return { ok: true, frames: [new Uint8Array([1])] }; });
  await Promise.all([1, 2, 3].map(() => h.api.videoFrames(h.video)));
  assert.equal(most, 1);
  assert.equal(h.asked.length, 3);
});

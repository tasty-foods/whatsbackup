'use strict';
// The status card renderer with fake browsers (no Chrome is started), and the
// video probe against the ffmpeg that ships with the app.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { builtinModules } = require('node:module');

function load(file, deps, globals) {
  const context = { module: { exports: {} }, ...globals, require: (name) => {
    if (name in deps) return deps[name];
    if (builtinModules.includes(name.replace(/^node:/, ''))) return require(name);
    assert.fail(`Unexpected dependency: ${name}`);
  } };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8'), context, { filename: file });
  return context.module.exports;
}
const temps = [];
const tempDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-status-')); temps.push(d); return d; };
test.after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });

function fakeBrowser(o = {}) {
  const b = {
    connected: o.connected !== false, opened: 0, pagesClosed: 0, closed: 0, killed: 0,
    newPage: async () => {
      if (o.newPageFails) throw new Error('Protocol error (Target.createTarget): Target closed');
      b.opened++;
      return {
        setViewport: async () => {},
        setContent: async () => { if (o.dropsMidRender) { b.connected = false; throw new Error('Session closed'); } if (o.renderFails) throw new Error(o.renderFails); },
        screenshot: async (shot) => { fs.writeFileSync(shot.path, 'jpeg'); },
        close: async () => { b.pagesClosed++; },
      };
    },
    once: () => {},
    close: async () => { b.closed++; if (o.closeFails) throw new Error('Connection closed'); b.connected = false; },
    process: () => ({ kill: () => { b.killed++; } }),
  };
  return b;
}
function studio(borrowed, own = {}) {
  const tmp = tempDir();
  const launched = [];
  const renderer = load('src/status/renderer.js', {
    '../config': { DATA_DIR: tmp, CHROME_PATH: null },
    '../whatsapp': { getBrowser: () => borrowed || null },
    puppeteer: { launch: async () => { const b = fakeBrowser(own); launched.push(b); return b; } },
    './probe': { probeVideo: async () => ({ ok: true, duration: 1 }) },
  }, { console: { log() {}, error() {} }, setTimeout, clearTimeout });
  return { tmp, renderer, launched };
}

test('a card is rendered in the WhatsApp browser when it is up, with no second browser started', async () => {
  const wa = fakeBrowser();
  const h = studio(wa);
  const file = await h.renderer.renderCard('Open on Sunday', 'gradient', '');
  assert.ok(fs.existsSync(file)); assert.match(path.basename(file), /^card-[A-Za-z0-9._-]+\.jpg$/);
  assert.equal(wa.opened, 1); assert.equal(wa.pagesClosed, 1); assert.equal(h.launched.length, 0);
});

test('a card is still rendered when the WhatsApp browser is away, will not open a page, or drops mid-way', async () => {
  for (const state of [{ newPageFails: true }, { connected: false }, { dropsMidRender: true }]) {
    const wa = fakeBrowser(state);
    const h = studio(wa);
    const file = await h.renderer.renderCard('Still here', 'night', 'footer');
    assert.ok(fs.existsSync(file), JSON.stringify(state));
    assert.equal(h.launched.length, 1); assert.equal(h.launched[0].opened, 1); assert.equal(h.launched[0].pagesClosed, 1);
    if (state.connected === false) assert.equal(wa.opened, 0, 'a browser that says it is disconnected is left alone');
    await h.renderer.shutdown();
  }
  const broken = fakeBrowser({ renderFails: 'Out of memory' });
  const h = studio(broken);
  await assert.rejects(h.renderer.renderCard('x', 'gradient', ''), /Out of memory/);
  assert.equal(h.launched.length, 0, 'a real rendering error is reported, not retried elsewhere');
});

test('shutdown closes the preview browser, can be called twice, never throws, and stops new renders', async () => {
  const idle = studio(null);
  await idle.renderer.shutdown(); await idle.renderer.shutdown();           // nothing was ever started

  const h = studio(null);
  await h.renderer.renderCard('One', 'paper', '');
  const own = h.launched[0];
  await h.renderer.shutdown(); await h.renderer.shutdown();
  assert.equal(own.closed, 1); assert.equal(own.killed, 0);
  await assert.rejects(h.renderer.renderCard('Two', 'paper', ''), /The app is closing/);
  assert.equal(h.launched.length, 1);

  const stuck = studio(null, { closeFails: true });
  await stuck.renderer.renderCard('One', 'bold', '');
  await stuck.renderer.shutdown();
  assert.equal(stuck.launched[0].killed, 1, 'a browser that will not close is ended');
});

test('only pictures and videos are copied for the history, under a name the dashboard may serve', () => {
  const h = studio(null);
  const SERVED = /^(card|hist)-[A-Za-z0-9._-]+\.(jpe?g|png|webp|gif|mp4|mov|3gp)$/;
  const make = (name) => { const f = path.join(h.tmp, name); fs.writeFileSync(f, 'bytes'); return f; };
  for (const name of ['private.pdf', 'notes.txt', 'settings.json', 'page.html', 'noext', 'run.exe']) {
    assert.equal(h.renderer.keepForHistory(make(name)), null, name);
  }
  fs.mkdirSync(path.join(h.tmp, 'folder.jpg'));
  assert.equal(h.renderer.keepForHistory(path.join(h.tmp, 'folder.jpg')), null);
  assert.equal(h.renderer.keepForHistory(path.join(h.tmp, 'missing.jpg')), null);
  assert.equal(fs.existsSync(h.renderer.STATUS_DIR) ? fs.readdirSync(h.renderer.STATUS_DIR).length : 0, 0);
  for (const name of ['HOLIDAY.JPG', 'my photo #1 (final) 100%.png', 'clip.mp4']) {
    const kept = h.renderer.keepForHistory(make(name));
    assert.match(kept, SERVED, name);
    assert.equal(fs.readFileSync(path.join(h.renderer.STATUS_DIR, kept), 'utf8'), 'bytes');
  }
});

test('the probe reads what ffmpeg prints about a file', () => {
  const { parseProbe } = require('../src/status/probe');
  const out = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'a #1 %.mp4':
  Duration: 00:01:02.50, start: 0.000000, bitrate: 1205 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 1080x1920 [SAR 1:1 DAR 9:16], 1100 kb/s, 30 fps, 30 tbr, 15360 tbn (default)
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 96 kb/s (default)
At least one output file must be specified`;
  assert.deepEqual(parseProbe(out), { ok: true, duration: 62.5, width: 1080, height: 1920 });
  assert.deepEqual(parseProbe('a.txt: Invalid data found when processing input'), { ok: false });
  assert.deepEqual(parseProbe('  Duration: 00:00:03.00\n  Stream #0:0: Audio: mp3, 44100 Hz'), { ok: false }, 'sound only is not a video');
  assert.deepEqual(parseProbe(undefined), { ok: false });
});

test('a real video with #, % and spaces in its name is measured, and a file that is no video is refused', async (t) => {
  let ffmpeg = null;
  try { ffmpeg = require('ffmpeg-static'); } catch (_) {}
  if (!ffmpeg || !fs.existsSync(ffmpeg)) return t.skip('ffmpeg is not installed here');
  const { probeVideo } = require('../src/status/probe');
  const dir = tempDir();
  const clip = path.join(dir, 'a #1 %.mp4');
  execFileSync(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10', '-pix_fmt', 'yuv420p', '-y', clip], { windowsHide: true, timeout: 60000 });
  const meta = await probeVideo(clip);
  assert.equal(meta.ok, true);
  assert.ok(Math.abs(meta.duration - 2) < 0.3, `duration ${meta.duration}`);
  assert.equal(meta.width, 320); assert.equal(meta.height, 240);

  const text = path.join(dir, 'not a video.mp4'); fs.writeFileSync(text, 'hello');
  assert.deepEqual(await probeVideo(text), { ok: false });
  assert.deepEqual(await probeVideo(path.join(dir, 'missing.mp4')), { ok: false });
});

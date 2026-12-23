// The file readers run ffmpeg from a thread that is ended when a file takes
// too long. ffmpeg's own time limit ends with that thread, so it has to be the
// shorter of the two, or a decoder stuck on a cloud drive is left running.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const src = path.join(__dirname, '..', 'src');
function load(file, imports, globals = {}) {
  const local = createRequire(file), current = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { module: current, exports: current.exports, __dirname: path.dirname(file), Buffer, console, setTimeout, clearTimeout, process,
    require: (name) => imports[name] || local(name), ...globals }, { filename: file });
  return current.exports;
}

test('every job says when its reader will be ended, a little early', async () => {
  const sent = [], timers = [];
  class Reader extends EventEmitter {
    ref() {} unref() {} terminate() { return Promise.resolve(); }
    postMessage(job) { sent.push(job); setImmediate(() => this.emit('message', { id: job.id, result: null })); }
  }
  const files = load(path.join(src, 'content', 'files.js'), {
    'node:worker_threads': { Worker: Reader }, '../backup': { pathsFor: () => ['x'] }, '../config': { DATA_DIR: os.tmpdir() }, '../settings': { read: () => ({}) },
  }, { setTimeout: (fn, ms) => { timers.push(ms); return { unref() {} }; }, clearTimeout() {} });
  for (const [run, limit] of [[() => files.thumbnail({ id: 'none-' + process.pid, kind: 'video', filename: 'v.mp4', size: 1 }), 30000], [() => files.extract({ id: 'v', kind: 'video', filename: 'v.mp4' }), 120000]]) {
    const at = Date.now();
    await run();
    const left = sent.pop().endsAt - at;
    assert.ok(timers.includes(limit));
    assert.ok(left < limit && left > limit - 5000, `${left} of ${limit}`);
  }
});

// worker.js with a stand-in for ffmpeg that records the time it was given.
function reader(t, { stuck = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-fix-readers-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const video = path.join(root, 'v.mp4'); fs.writeFileSync(video, 'video');
  const port = new EventEmitter(), given = [], written = [], renamed = [];
  const jpeg = require('sharp')({ create: { width: 640, height: 480, channels: 3, background: '#357' } }).jpeg().toBuffer();
  const execFile = (_bin, args, options, done) => {
    given.push(options.timeout);
    if (args.length === 4) return void done(new Error('exit 1'), '', 'Duration: 00:00:03.00, start: 0');
    if (stuck) return void done(Object.assign(new Error('killed'), { killed: true }), Buffer.alloc(0), '');
    jpeg.then((bytes) => done(null, bytes, ''));
  };
  const promises = { ...fs.promises,
    writeFile: async (file, ...rest) => { written.push(String(file)); return fs.promises.writeFile(file, ...rest); },
    rename: async (from, to) => { renamed.push([from, to]); return fs.promises.rename(from, to); } };
  load(path.join(src, 'content', 'worker.js'), { 'node:worker_threads': { parentPort: port }, 'node:child_process': { execFile }, 'node:fs/promises': promises });
  const ask = (job) => new Promise((resolve) => { port.postMessage = resolve; port.emit('message', { id: 1, kind: 'video', filename: 'v.mp4', paths: [video], ...job }); });
  return { root, ask, given, written, renamed };
}

test('ffmpeg is given no longer than the reader has left', async (t) => {
  const r = reader(t);
  await r.ask({ frames: 2, endsAt: Date.now() + 118000 });
  assert.ok(r.given.length >= 3);
  assert.deepEqual(r.given.slice(0, 2), [20000, 30000]);                 // plenty of time: the usual limits
  r.given.length = 0;
  await r.ask({ frames: 2, endsAt: Date.now() + 9000 });
  assert.ok(r.given.every((ms) => ms > 0 && ms <= 9000), String(r.given));
  r.given.length = 0;
  await r.ask({ frames: 1, endsAt: Date.now() - 1 });
  assert.ok(r.given.every((ms) => ms > 0 && ms <= 1000), String(r.given));   // 0 would mean no limit at all
});

test('a decoder that ran out of time is answered as a file out of reach, to be tried again', async (t) => {
  const r = reader(t, { stuck: true });
  const answer = await r.ask({ action: 'thumbnail', format: 'video', destination: path.join(r.root, 'poster.jpg'), endsAt: Date.now() + 500 });
  assert.equal(answer.code, 'FILE_UNAVAILABLE');
  assert.equal(fs.existsSync(path.join(r.root, 'poster.jpg')), false);
});

test('a poster made while a video is read gets its name only when it is whole', async (t) => {
  const r = reader(t), poster = path.join(r.root, 'thumbnails', 'poster.jpg');
  const answer = await r.ask({ frames: 1, poster, endsAt: Date.now() + 118000 });
  assert.equal(answer.error, undefined);
  assert.equal((await require('sharp')(poster).metadata()).width, 440);
  assert.equal(r.written.includes(poster), false);
  assert.deepEqual(r.renamed.map(([, to]) => to), [poster]);
  assert.deepEqual(fs.readdirSync(path.dirname(poster)), ['poster.jpg']);
});

test('a poster that cannot be replaced while it is being shown does not fail the reading of the video', async (t) => {
  const r = reader(t), poster = path.join(r.root, 'poster.jpg');
  fs.writeFileSync(poster, 'the poster of before');
  const shown = fs.openSync(poster, 'r');
  let answer;
  try { answer = await r.ask({ frames: 2, poster, endsAt: Date.now() + 118000 }); } finally { fs.closeSync(shown); }
  assert.equal(answer.error, undefined);
  assert.equal(answer.result.frames.length, 2);
  assert.equal(fs.readFileSync(poster, 'utf8'), 'the poster of before');
  assert.deepEqual(fs.readdirSync(r.root).sort(), ['poster.jpg', 'v.mp4']);
});

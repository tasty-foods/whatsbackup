'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const filename = path.join(__dirname, '../src/content/files.js');

function harness() {
  const workers = [], timers = new Set();
  class TestWorker extends EventEmitter {
    constructor() { super(); workers.push(this); }
    ref() { this.referenced = true; }
    unref() { this.referenced = false; }
    terminate() { this.stopped = true; return Promise.resolve(0); }
    postMessage(job) { this.job = job; }
    reply(data) { this.emit('message', { id: this.job.id, ...data }); }
  }
  const imports = {
    'node:worker_threads': { Worker: TestWorker },
    '../backup': { pathsFor: () => ['test/document.txt'] },
    '../config': {},
    '../settings': {},
  };
  const localRequire = createRequire(filename);
  const current = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: current,
    __dirname: path.dirname(filename),
    require: name => imports[name] || localRequire(name),
    setTimeout(fn, ms) {
      const timer = { fn, ms, unref() { this.referenced = false; } };
      timers.add(timer);
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); },
  }, { filename });
  const read = (id, compact = false) => current.exports.documentPreview({ id, filename: id + '.txt' }, compact);
  const onlyTimer = () => {
    assert.equal(timers.size, 1);
    return [...timers][0];
  };
  return { read, workers, onlyTimer };
}

test('a reader stays warm across queued work, retires when idle, and starts on demand', async () => {
  const { read, workers, onlyTimer } = harness();
  const first = read('first');
  const reader = workers[0];
  const second = read('second');
  assert.equal(workers.length, 1);
  assert.equal(onlyTimer().ms, 60000);
  assert.equal(reader.referenced, true);
  reader.reply({ result: 'first text' });
  assert.equal(await first, 'first text');
  assert.equal(reader.job.filename, 'second.txt');
  reader.reply({ result: 'second text' });
  assert.equal(await second, 'second text');
  const idle = onlyTimer();
  assert.equal(idle.ms, 15000);
  assert.equal(reader.referenced, false);
  assert.equal(idle.referenced, false);
  idle.fn();
  assert.equal(reader.stopped, true);
  const reopened = read('reopened');
  assert.equal(workers.length, 2);
  workers[1].reply({ result: 'still works' });
  assert.equal(await reopened, 'still works');
});

test('worker failures and late responses do not interrupt the next reader', async () => {
  const { read, workers, onlyTimer } = harness();
  const first = read('first');
  const pendingRejection = assert.rejects(first, /reading timed out/);
  const second = read('second');
  const abandoned = workers[0];
  onlyTimer().fn();
  await pendingRejection;
  assert.equal(abandoned.stopped, true);
  assert.equal(workers.length, 2);
  abandoned.reply({ result: 'outdated' });
  abandoned.emit('exit', 1);
  const reader = workers[1];
  reader.reply({ result: 'second text' });
  assert.equal(await second, 'second text');
  reader.emit('error', new Error('Unexpected idle decoder failure'));
  assert.equal(reader.stopped, true);
  const third = read('third');
  workers[2].reply({ result: 'third text' });
  assert.equal(await third, 'third text');
});

test('compact text stays cached without retaining embedded Office covers in the engine', async () => {
  const { read, workers } = harness();
  const text = read('plain', true);
  const reader = workers[0];
  const textResult = { chunks: [{ text: 'plain' }] };
  reader.reply({ result: textResult });
  assert.equal(await text, textResult);
  assert.equal(await read('plain', true), textResult);

  const cover = read('cover', true);
  const coverResult = { chunks: [], cover: { data: 'embedded image' } };
  reader.reply({ result: coverResult });
  assert.equal(await cover, coverResult);
  const repeated = read('cover', true);
  assert.equal(reader.job.filename, 'cover.txt');
  reader.reply({ result: { cover: { data: 'fresh response' } } });
  assert.equal((await repeated).cover.data, 'fresh response');
});

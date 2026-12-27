'use strict';
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const store = require('../store');
const assets = require('../find/assets');

const eligible = rec => rec?.kind === 'image' && assets.canPreview(rec) && store.get(rec.id) === rec;
const stamp = rec => JSON.stringify([rec.contentHash || rec.sha256 || rec.filename, rec.size, rec.ts]);
const current = (id, saved) => {
  const rec = store.get(id);
  return eligible(rec) && stamp(rec) === saved ? rec : null;
};

// Keep one job in flight. A pause, reset or shutdown invalidates both a
// pending file read and any answer already on its way from the worker.
function scanner(db, save) {
  let job, worker, timer, revision, priority, failed = false;
  let progress = { total: 0, scanned: 0, skipped: 0 };
  let pending = new Map();

  function stop() {
    clearInterval(timer);
    job?.abort();
    job = null;
    worker?.terminate();
    worker = null;
    pending.clear();
  }

  function infer(bytes, signal) {
    worker ||= new Worker(path.join(__dirname, 'worker.js'));
    const thread = worker;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(fail, 90000);
      function done(data) {
        clearTimeout(timeout);
        for (const event of ['error', 'exit']) thread.off(event, fail);
        thread.off('message', done);
        signal.removeEventListener('abort', fail);
        if (!data || data.failed) reject(new Error('Face detection unavailable'));
        else resolve(data);
      }
      function fail() { done(null); }
      thread.once('error', fail).once('exit', fail).once('message', done);
      signal.addEventListener('abort', fail, { once: true });
      thread.postMessage(bytes, [bytes.buffer]);
    });
  }

  async function run(first) {
    if (job || failed) return;
    const controller = job = new AbortController();
    const { signal } = controller;
    try {
      const queue = pending.keys();
      while (pending.size && !signal.aborted) {
        const id = pending.has(priority) ? priority : pending.has(first) ? first : queue.next().value;
        const saved = pending.get(id);
        pending.delete(id);
        const rec = current(id, saved);
        if (!rec) continue;
        const bytes = await assets.localPhoto(rec, signal).catch(() => null);
        if (signal.aborted) break;
        const result = bytes ? await infer(bytes, signal) : null;
        if (signal.aborted || !current(id, saved)) continue;
        save(id, saved, result?.faces);
        if (result?.faces) progress.scanned++;
        else progress.skipped++;
      }
    } catch {
      if (!signal.aborted) failed = true;
    } finally {
      if (controller === job) {
        job = null;
        worker?.terminate();
        worker = null;
        if (revision !== store.catalogRevision() && !failed) refresh();
      }
    }
  }

  function refresh(retry = false, first) {
    if (job || failed) return;
    revision = store.catalogRevision();
    progress = { total: 0, scanned: 0, skipped: 0 };
    const indexed = new Map(db.prepare('SELECT * FROM photo').all().map(row => [row.id, row]));
    pending = new Map();
    for (const rec of store.listRecords({ kind: 'image' })) {
      if (!eligible(rec)) continue;
      const key = stamp(rec), prior = indexed.get(rec.id);
      progress.total++;
      if (prior?.stamp === key && prior.state === 'done') progress.scanned++;
      else if (prior?.stamp === key && prior.state === 'skipped' && !retry) progress.skipped++;
      else pending.set(rec.id, key);
    }
    if (pending.size) run(first);
  }

  function start(retry, first) {
    stop();
    failed = false;
    refresh(retry, first);
    timer = setInterval(() => {
      if (revision !== store.catalogRevision()) {
        try { refresh(); } catch { failed = true; }
      }
    }, 30000);
    timer.unref();
  }
  return { start, stop, prioritize: id => { priority = id; }, status: () => ({ ...progress, running: !!job, failed }) };
}
module.exports = { scanner, eligible, stamp, current };

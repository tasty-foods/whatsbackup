'use strict';
// The engine runs as an Electron utilityProcess, where require('electron')
// hands back only { net, systemPreferences }: no image decoder, no video
// decoder. The shell has Chromium's, so anything that needs one is asked of
// the shell over the channel that already exists, request/reply with an id.
//
// Every request has a deadline and never throws: a missing shell (the engine
// run on its own with `npm run server`) answers null, and callers fall back.
const pending = new Map();
let nextId = 1;

const available = () => !!(process.parentPort && typeof process.parentPort.postMessage === 'function');

// Replies arrive on the engine's single 'message' listener (src/index.js),
// which hands anything with an id and a type ending in -done here.
function accept(msg) {
  if (!msg || typeof msg !== 'object' || msg.id == null) return false;
  if (msg.type !== 'shrunk' && !/-done$/.test(String(msg.type || ''))) return false;
  const slot = pending.get(msg.id);
  if (!slot) return true;                 // a late reply after we gave up
  pending.delete(msg.id);
  clearTimeout(slot.timer);
  slot.resolve(msg.ok ? msg : null);
  return true;
}

function request(type, payload, timeoutMs = 20000) {
  if (!available()) return Promise.resolve(null);
  const id = nextId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { pending.delete(id); resolve(null); }, timeoutMs);
    pending.set(id, { resolve, timer });
    try { process.parentPort.postMessage({ type, id, ...payload }); }
    catch (_) { pending.delete(id); clearTimeout(timer); resolve(null); }
  });
}

// Getting ready to be stopped. Every part that holds a browser, a page or a
// download closes itself in parallel; a part that hangs is not waited for
// past the deadline, because the shell ends the process soon after anyway.
// Then `finish` runs (the message database is closed last, once nothing
// writes to it any more). Asked twice - before-quit after a Windows shutdown
// notice, for one - the work is done once and both callers get the same answer.
let stopping = null;
function prepareStop(parts, { timeoutMs = 10000, finish = () => {}, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (stopping) return stopping;
  stopping = (async () => {
    const calls = [];
    for (const part of parts || []) {
      if (typeof part !== 'function') continue;
      try { calls.push(Promise.resolve(part())); } catch (e) { calls.push(Promise.reject(e)); }
    }
    let timer;
    const deadline = new Promise(resolve => { timer = setTimer(() => resolve('timeout'), timeoutMs); timer?.unref?.(); });
    const outcome = await Promise.race([Promise.allSettled(calls).then(() => 'done'), deadline]);
    clearTimer(timer);
    try { await finish(); } catch (_) {}
    return outcome;
  })();
  return stopping;
}

module.exports = { request, accept, available, prepareStop };

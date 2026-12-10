'use strict';
// A deadline that counts silence, not total time. A large file on a slow line
// is fine for as long as data keeps arriving; it is given up only when nothing
// has arrived for `ms`. Call touch() whenever data arrives and clear() when
// the transfer is over.
function idleDeadline(ms, message) {
  const controller = new AbortController();
  let timer = null, done = false;
  const fire = () => controller.abort(new DOMException(message || 'No data arrived for ' + Math.round(ms / 1000) + ' seconds - check the connection.', 'TimeoutError'));
  const touch = () => {
    if (done || controller.signal.aborted) return;
    clearTimeout(timer); timer = setTimeout(fire, ms); timer.unref?.();
  };
  const clear = () => { done = true; clearTimeout(timer); timer = null; };
  touch();
  return { signal: controller.signal, touch, clear };
}
module.exports = { idleDeadline };

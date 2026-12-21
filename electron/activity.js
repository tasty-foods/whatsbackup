'use strict';
// The only text Windows receives comes from this list and numeric counts.
// Suppress repeat failures and roll bursts into a single notification.
const { types, addCount } = require('../src/desktop-events');
function createActivity({ read, background, show, now = Date.now, schedule = setTimeout, cancel = clearTimeout }) {
  const pending = new Map(), warned = new Map();
  let scheduled = false, urgent = false, timer;
  function flush() {
    scheduled = urgent = false;
    const counts = [...pending];
    pending.clear();
    if (!background()) return;
    const settings = read();
    const lines = [];
    let target, attention = false;
    for (const [key,n] of counts) {
      const [setting, to, single, many] = types[key];
      if (!settings[setting]) continue;
      if (!many) {
        if (warned.has(key) && now() - warned.get(key) < 600000) continue;
        warned.set(key, now());
        attention = true;
        target = to;
        lines.unshift(single);
      } else {
        target ||= to;
        lines.push(n.toLocaleString() + ' ' + (n === 1 ? single : many));
      }
    }
    if (lines.length) show(attention ? 'WhatsBackUp needs attention' : 'WhatsBackUp', lines.join(' · '), target);
  }
  return counts => {
    if (!background()) return;
    const settings = read();
    for (const [key,n] of Object.entries(counts || {})) {
      if (!Object.hasOwn(types,key) || !settings[types[key][0]]) continue;
      if (warned.has(key) && now() - warned.get(key) < 600000) continue;
      addCount(pending, key, n);
    }
    const issue = [...pending.keys()].some(k => k.startsWith('issue'));
    if (pending.size && (!scheduled || (issue && !urgent))) {
      if (scheduled) cancel(timer);
      scheduled = true;
      urgent = issue;
      timer = schedule(flush, issue ? 500 : 8500);
    }
  };
}
module.exports = { createActivity };

'use strict';
// The only text Windows receives comes from this list and numeric counts.
// Suppress repeat failures and roll bursts into a single notification.
const { types, addCount } = require('../src/desktop-events');
function createActivity({ read, background, show, now = Date.now, schedule = setTimeout, cancel = clearTimeout }) {
  const pending = new Map(), warned = new Map();
  let scheduled = false, urgent = false, timer, lastSummary = -Infinity;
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
      }
      const text = many ? n.toLocaleString() + ' ' + (n === 1 ? single : many) : single;
      if (!many || key === 'statusSkipped') {
        if (!attention || !many) target = to;
        attention = true;
        lines.unshift(text);
      } else {
        target ||= to;
        lines.push(text);
      }
    }
    if (lines.length) {
      if (!attention) lastSummary = now();
      show(attention ? 'WhatsBackUp needs attention' : 'WhatsBackUp', lines.join(' · '), target, { silent: !attention });
    }
  }
  return counts => {
    if (!background()) return;
    const settings = read();
    for (const [key,n] of Object.entries(counts || {})) {
      if (!Object.hasOwn(types,key) || !settings[types[key][0]]) continue;
      if (warned.has(key) && now() - warned.get(key) < 600000) continue;
      addCount(pending, key, n);
    }
    const issue = [...pending.keys()].some(k => k.startsWith('issue') || k === 'statusSkipped');
    if (pending.size && (!scheduled || (issue && !urgent))) {
      if (scheduled) cancel(timer);
      scheduled = true;
      urgent = issue;
      // Keep the first summary prompt. Large imports should not generate
      // another Windows notification every few seconds in Quiet mode.
      const remaining = settings.performanceMode === 'quiet' ? Math.min(60000, lastSummary + 60000 - now()) : 0;
      timer = schedule(flush, issue ? 500 : Math.max(8500, remaining));
    }
  };
}
module.exports = { createActivity };

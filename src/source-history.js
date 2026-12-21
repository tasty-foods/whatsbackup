'use strict';
// Keep import summaries across engine restarts; never store account tokens here.
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./paths');
const file = (source) => path.join(DATA_DIR, source + '-import.json');
function read(source) {
  try { return JSON.parse(fs.readFileSync(file(source), 'utf8')); } catch (_) { return null; }
}
function write(source, run) {
  if (typeof process !== 'undefined' && process.parentPort && ['googlephotos','googlephotos-picker'].includes(source) && run?.saved) require('./find/activity').record('photos',run.saved);
  // ChatGPT saves a checkpoint after the recent pictures, even when the
  // optional conversation search will be skipped. Only the final run counts.
  if (typeof process !== 'undefined' && process.parentPort && run && !run.cancelled && !Object.hasOwn(run, 'searching')) {
    const issue = run.failed || run.firstError || run.fatal || run.truncated || run.ended === 'no answer';
    require('./desktop-events').report(issue ? 'issueImport' : 'import');
  }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const target = file(source);
    fs.writeFileSync(target + '.tmp', JSON.stringify(run));
    fs.renameSync(target + '.tmp', target);
  } catch (e) { console.warn('[' + source + '] Could not save import summary:', e.message); }
}
module.exports = { read, write };

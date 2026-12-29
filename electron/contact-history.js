'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Keep the last 500 contact decisions on this Windows profile only. Never
// repeat a write if the local history cannot be saved after a successful send.
function createHistory({home, safeStorage, now = Date.now}) {
  const file = path.join(home, 'contact-activity.bin');
  let failed = false;
  function read() {
    if (!fs.existsSync(file)) return [];
    const rows = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
    if (!Array.isArray(rows)) throw new Error();
    return rows;
  }
  function record({name, action, from, to, method, numbers = [], emails = []}) {
    try {
      if (!safeStorage.isEncryptionAvailable()) throw new Error();
      const rows = read();
      rows.unshift({at:now(), name, action, from, to, method, numbers, emails});
      fs.writeFileSync(file + '.tmp', safeStorage.encryptString(JSON.stringify(rows.slice(0,500))), {mode:0o600, flush:true});
      fs.renameSync(file + '.tmp', file);
    } catch { failed = true; }
  }
  function list() {
    try { return { rows:read(), incomplete:failed }; }
    catch { return {rows:[], incomplete:true}; }
  }
  return {record, list};
}
module.exports = {createHistory};

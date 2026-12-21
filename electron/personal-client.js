'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Only accept the installed client shape. Never use endpoints supplied by a
// downloaded file and never pass the file, its path, or its secret to the UI.
function readClient(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 65536 || path.extname(file).toLowerCase() !== '.json') throw new Error();
    const { installed } = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const { client_id:clientId, client_secret:clientSecret } = installed;
    if (typeof clientId !== 'string' || clientId.length > 256 ||
        !/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId) ||
        typeof clientSecret !== 'string' || !/^[!-~]{1,512}$/.test(clientSecret)) throw new Error();
    return { clientId, clientSecret };
  } catch {
    throw Object.assign(new Error(), { display:'Select the Desktop app JSON downloaded from Google Cloud.' });
  }
}
async function pickClient(dialog, win) {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title:'Choose the Google Desktop app JSON', filters:[{ name:'Google Desktop client', extensions:['json'] }],
    properties:['openFile','dontAddToRecent'],
  });
  if (canceled || filePaths.length !== 1) throw Object.assign(new Error(), { display:'No file selected.' });
  return readClient(filePaths[0]);
}
module.exports = { readClient, pickClient };

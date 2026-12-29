'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const mime = require('mime-types');
const { spawn } = require('node:child_process');

// The native helper owns the Windows chooser. A successful launch only
// indicates that Windows took over, never that a recipient received anything.
function windowsShare(files, start = spawn) {
  return new Promise(resolve => {
    const failed = { error: 'Windows Share could not open. Try Copy for attachment instead.' };
    const child = start(path.join(__dirname, '..', 'native', 'KeyphoneHost.exe'), ['--windows-share'], {
      windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
      env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
        LOCALAPPDATA: process.env.LOCALAPPDATA, USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA },
    });
    const timeout = setTimeout(() => { child.kill(); resolve(failed); }, 60000);
    child.on('error', () => { clearTimeout(timeout); resolve(failed); });
    child.stdin.on('error', () => resolve(failed));
    child.stdout.on('error', () => resolve(failed));
    child.once('close', () => { clearTimeout(timeout); resolve(failed); });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.trim() !== 'opened') return;
      clearTimeout(timeout);
      // Older Windows builds lack the ShareCanceled event.
      const expiry = setTimeout(() => child.kill(), 300000);
      expiry.unref?.();
      child.once('close', () => clearTimeout(expiry));
      resolve({ ok: true, opened: true });
    });
    child.stdin.end(JSON.stringify(files));
  });
}

function createSharing({ get, validate, keyphone, copyFiles, openExternal, picker = windowsShare }) {
  let busy = false;
  return async function share(action, ids, { confirm, progress, focused }) {
    if (busy) return { error: 'Finish sharing the current files first.' };
    if (!['bluetooth', 'windows', 'whatsapp', 'email'].includes(action) || !Array.isArray(ids) ||
        !ids.length || ids.length > 1000 || !Array.from(ids).every(id =>
          typeof id === 'string' && id.trim() && id.length <= 1024 && !/[\x00-\x1f]/.test(id)))
      return { error: 'Select between 1 and 1,000 files.' };
    busy = true;
    try {
      const targets = [];
      for (let i = 0; i < ids.length; i += 8) {
        targets.push(...await Promise.all(ids.slice(i, i + 8).map(async id => {
          const where = await get('/api/media/' + encodeURIComponent(id) + '/where?preferred=1');
          return where?.preferred || where?.local || where?.cloud;
        })));
      }
      const paths = await validate(targets);
      if (!focused()) return { cancelled: true };
      if (action === 'windows') return await picker(paths);
      if (action === 'whatsapp' || action === 'email') {
        const result = await copyFiles(paths);
        if (!result.ok) return result;
        try {
          await openExternal(action === 'email' ? 'mailto:' : 'https://web.whatsapp.com/');
          return { ...result, copied: true };
        } catch {
          return { error: 'Files copied. Open your chat or email app and paste with Ctrl+V.' };
        }
      }
      const files = [];
      for (const file of paths) {
        const bytes = (await fs.stat(file)).size;
        if (!bytes || bytes > 0xffffffff) return { error: 'Bluetooth needs a non-empty file smaller than 4 GB.' };
        const type = mime.lookup(file);
        files.push({ file, bytes, mime: type && type.length <= 64 ? type : 'application/octet-stream' });
      }
      return await keyphone.sendFiles(files, device => focused() && confirm(device, paths.map(file => path.basename(file))), progress);
    } catch {
      return { error: 'Could not share the originals. Check that the files are available on this PC.' };
    } finally { busy = false; }
  };
}
module.exports = { createSharing, windowsShare };

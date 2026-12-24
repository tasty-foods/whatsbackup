'use strict';
const fs = require('node:fs/promises');
const { createReadStream, createWriteStream } = require('node:fs');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const path = require('node:path');
const mime = require('mime-types');

function inside(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}
const skip = name => /^(?:\.|\$RECYCLE\.BIN$|System Volume Information$|desktop\.ini$|thumbs\.db$|~\$)|\.(?:crdownload|part|partial|tmp|download|lnk|url|gdoc|gsheet|gslides)$/i.test(name);
async function validate(folder, excluded) {
  if (!folder || !path.isAbsolute(folder) || /^[\\/]{2}/.test(folder)) throw Error('Choose a folder on a mounted drive.');
  if (process.platform === 'win32' && path.parse(folder).root.toLowerCase() === (process.env.SystemDrive + '\\').toLowerCase()
      && path.resolve(folder) === path.parse(folder).root) throw Error('Choose a synced folder, not the Windows drive.');
  const root = await fs.realpath(folder);
  if (!(await fs.stat(root)).isDirectory()) throw Error('The source folder is unavailable.');
  const blocked = new Set();
  for (const dir of excluded.filter(Boolean)) {
    blocked.add(path.resolve(dir));
    try { blocked.add(await fs.realpath(dir)); } catch (e) { if (!['ENOENT','ENOTDIR'].includes(e.code)) throw e; }
  }
  const allowed = value => inside(root, value) && ![...blocked].some(d => inside(d, value));
  if (!allowed(root)) throw Error('The source is inside WhatsBackUp storage. Choose its parent or a different folder.');
  return { root, allowed };
}

async function* list(folder, excluded, { signal, issue }) {
  const { root, allowed } = await validate(folder, excluded);
  const queue = [root];
  while (queue.length) {
    signal.throwIfAborted();
    const dir = queue.pop();
    let entries;
    try {
      if (!allowed(await fs.realpath(dir))) continue;
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (e) { if (dir === root) throw e; issue(e); continue; }
    for (const entry of entries) {
      signal.throwIfAborted();
      const file = path.join(dir, entry.name);
      if (skip(entry.name) || entry.isSymbolicLink() || !allowed(file)) continue;
      if (entry.isDirectory()) { queue.push(file); continue; }
      if (!entry.isFile()) continue;
      let info;
      try { info = await fs.lstat(file); } catch (e) { issue(e); continue; }
      if (!info.isFile()) continue;
      yield { id: file, path: path.relative(root, file), file, name: entry.name, allowed,
        date: info.mtimeMs, revision: info.size + ':' + info.mtimeMs + ':' + info.ctimeMs,
        size: info.size, mime: mime.lookup(entry.name) || 'application/octet-stream' };
    }
  }
}
async function download(item, temporary, { signal, maxBytes }) {
  const file = await fs.realpath(item.file);
  if (!item.allowed(file)) throw Error('Source moved outside the selected folder.');
  let bytes = 0;
  const limit = new Transform({ transform(chunk, _, done) {
    bytes += chunk.length;
    if (bytes > item.size || bytes > maxBytes) return done(Error('File grew during import. It will be checked again.'));
    done(null, chunk);
  } });
  await pipeline(createReadStream(file), limit, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal });
  const after = await fs.stat(file);
  if (after.size !== item.size || after.mtimeMs !== item.date) throw Error('File changed during import. It will be checked again.');
}
module.exports = { inside, validate, list, download };

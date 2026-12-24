'use strict';

const { lookup } = require('mime-types');

const NATIVE = 'application/vnd.google-apps.';
const formats = new Map([
  ['document', 'docx'], ['spreadsheet', 'xlsx'], ['presentation', 'pptx'],
  ['drawing', 'png'], ['script', 'json'],
]);
const basename = value => String(value || '').replace(/[\\/\x00-\x1f]/g, '_');
const timestamp = value => Date.parse(value) || null;
const sizeOf = size => size != null && Number.isSafeInteger(+size) && +size >= 0 ? +size : null;
const withExt = (name, ext) => name.toLowerCase().endsWith('.' + ext) ? name : name + '.' + ext;

// These paths are display metadata. File IDs are the only provider locators
// used to download, and the importer picks its own local path.
function googleFile(file, folders) {
  if (!file?.id || !file.name || file.capabilities?.canDownload === false) return;
  const native = file.mimeType?.startsWith(NATIVE);
  const type = native && file.mimeType.slice(NATIVE.length);
  const ext = formats.get(type);
  if (native && !ext) return; // Shortcuts, Forms and other non-exportable items.
  const name = ext ? withExt(basename(file.name), ext) : basename(file.name);
  const mime = type === 'script' ? 'application/vnd.google-apps.script+json'
    : (ext ? lookup(name) : file.mimeType || lookup(name)) || 'application/octet-stream';
  const parts = [name], seen = new Set();
  let parent = file.parents?.[0];
  while (folders.has(parent) && !seen.has(parent)) {
    seen.add(parent);
    const folder = folders.get(parent);
    parts.push(basename(folder.name));
    parent = folder.parents?.[0];
  }
  const sha256 = !native && /^[a-f0-9]{64}$/i.test(file.sha256Checksum) ? file.sha256Checksum.toLowerCase() : null;
  return {
    id: file.id, name, path: '/' + parts.reverse().join('/'), mime, export: !!ext, sha256,
    revision: String(sha256 || file.version || file.modifiedTime || ''),
    date: timestamp(file.modifiedTime || file.createdTime), size: native ? null : sizeOf(file.size),
  };
}

function dropboxFile(file) {
  if (file?.['.tag'] !== 'file' || !file.id || !file.name) return;
  const native = file.is_downloadable === false;
  const ext = native && file.export_info?.export_as?.toLowerCase();
  if (native && (!ext || !/^[a-z0-9]{1,12}$/.test(ext))) return;
  const name = ext ? withExt(basename(file.name), ext) : basename(file.name);
  return {
    id: file.id, name, path: file.path_display || file.path_lower || '/' + name,
    mime: lookup(name) || 'application/octet-stream', export: native,
    revision: String(file.rev || ''), date: timestamp(file.client_modified || file.server_modified),
    size: native ? null : sizeOf(file.size),
  };
}

async function* listFiles(client, google, signal) {
  const folders = new Map();
  for (const folderPass of google ? [true, false] : [false]) {
    const seen = new Set();
    let cursor;
    do {
      signal.throwIfAborted();
      const batch = await client.page({ folders: folderPass, cursor, signal });
      const entries = google ? batch.files : batch.entries;
      if (!Array.isArray(entries) || batch.incompleteSearch) throw new Error('Incomplete drive listing. Retry the scan.');
      for (const file of entries) {
        signal.throwIfAborted();
        if (folderPass) { if (file?.id) folders.set(file.id, file); continue; }
        const item = google ? googleFile(file, folders) : dropboxFile(file);
        if (item) yield item;
      }
      cursor = google ? batch.nextPageToken : batch.has_more && batch.cursor;
      if ((cursor && seen.has(cursor)) || (!google && batch.has_more && !cursor)) {
        throw new Error('The drive could not continue listing files. Retry the scan.');
      }
      if (cursor) seen.add(cursor);
    } while (cursor);
  }
}

module.exports = { listFiles };

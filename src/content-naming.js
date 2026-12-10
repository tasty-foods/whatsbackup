'use strict';
const { createHash } = require('node:crypto');
const { titleFor, folderFor, downloadName } = require('../public/content-names');

function contentName(rec, label = {}, album = '') {
  const title = titleFor(rec, label, album);
  // The old archive stores the same bytes once for aliases in the same
  // media directory. Different physical files with the same title must
  // still have distinct paths, even when captured in the same second.
  const area = rec.kind === 'video' ? 'Videos' : ['image', 'sticker'].includes(rec.kind) ? 'Images' : 'Files';
  const key = createHash('sha256').update(area + '\0' + rec.filename).digest('hex').slice(0, 16);
  return { folder: folderFor(rec, label, album), filename: downloadName(rec, title, ' - ' + key), title };
}

module.exports = { contentName };

'use strict';
// Which documents the reader can take text out of, decided from what the
// archive already knows about a file (its name, type and size) without
// opening it. The reader (worker.js) and the AI census use the same rules, so
// a file that can never be read is not queued, priced or retried.
const PreviewFormat = require('../../public/preview-format');

const OFFICE = new Set(['docx', 'docm', 'xlsx', 'pptx', 'pptm', 'odt', 'ods', 'odp']);
// Older and binary Excel workbooks, read cell by cell.
const WORKBOOKS = new Set(['xls', 'xlsm', 'xlsb', 'xltx']);
const PICTURES = new Set(['jpg', 'jpeg', 'png', 'webp', 'tif', 'tiff', 'bmp', 'gif']);
const MB = 1024 * 1024;

// 'picture' | 'pdf' | 'office' | 'workbook' | 'text' | null (cannot be read)
function documentFormat(rec) {
  const ext = PreviewFormat.extension(rec) || '';
  const mime = String(rec.mimetype || '').toLowerCase();
  if (/^image\//.test(mime) || PICTURES.has(ext)) return 'picture';
  if (ext === 'pdf' || mime.startsWith('application/pdf')) return 'pdf';
  if (OFFICE.has(ext)) return 'office';
  if (WORKBOOKS.has(ext)) return 'workbook';
  if (PreviewFormat.of(rec) === 'text' || ext === 'csv' || ext === 'tsv') return 'text';
  return null;
}

// The reading limit for a format, in bytes.
const limitFor = (format) => (format === 'pdf' ? 200 : 50) * MB;

// null when the file can be read, otherwise the reason it is skipped.
function readableDocument(rec) {
  const format = documentFormat(rec);
  if (!format) return 'format cannot be read';
  if ((rec.size || 0) > limitFor(format)) return 'too large to read';
  return null;
}

module.exports = { documentFormat, readableDocument, limitFor, WORKBOOKS };

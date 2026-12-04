'use strict';

const XLSX = require('xlsx');
const { unzipSync } = require('fflate');

// Both the source workbook and the number of cells returned to the UI are
// bounded. A worksheet can declare a used range extending to Excel's last cell.
function sheetPreview(bytes, extension, compact) {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    let expanded = 0;
    unzipSync(bytes, { filter(entry) {
      expanded += entry.originalSize;
      if (expanded > 80 * 1024 * 1024) throw new Error('Workbook is too large to preview.');
      return false;
    } });
  }
  const delimited = extension === 'csv' || extension === 'tsv';
  const input = delimited ? bytes.toString(bytes[0] === 255 && bytes[1] === 254 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '') : bytes;
  const rowLimit = compact ? 7 : 1500, columnLimit = compact ? 4 : 100;
  const workbook = XLSX.read(input, {
    type: delimited ? 'string' : 'buffer', raw: true, dense: true, cellHTML: false,
    sheetRows: compact ? 128 : rowLimit + 1, ...(extension === 'tsv' ? { FS: '\t' } : {}),
  });
  const chunks = [];
  let cellsLeft = compact ? 28 : 24000, charsLeft = compact ? 1600 : 200000, truncated = false;
  const visibleSheets = workbook.SheetNames.filter((_, index) => !workbook.Workbook?.Sheets?.[index]?.Hidden);
  for (const name of visibleSheets) {
    const sheet = workbook.Sheets[name];
    if (!sheet?.['!ref']) continue;
    if (chunks.length >= 64 || charsLeft <= 0 || cellsLeft <= 0) { truncated = true; break; }
    const range = XLSX.utils.decode_range(sheet['!ref']);
    const original = XLSX.utils.decode_range(sheet['!fullref'] || sheet['!ref']);
    const width = Math.min(columnLimit, range.e.c - range.s.c + 1);
    const rows = [];
    const end = Math.min(range.e.r, range.s.r + rowLimit - 1);
    for (let row = range.s.r; row <= end; row++) {
      if (cellsLeft < width || charsLeft <= 0) { truncated = true; break; }
      const values = [];
      for (let col = range.s.c; col < range.s.c + width; col++) {
        const cell = sheet['!data']?.[row]?.[col];
        const value = String(cell?.w ?? cell?.v ?? (cell?.f ? '=' + cell.f : ''));
        const visible = value.slice(0, Math.min(charsLeft, compact ? 100 : 8000));
        if (visible.length < value.length) truncated = true;
        charsLeft -= visible.length;
        values.push(visible);
      }
      rows.push(values);
      cellsLeft -= width;
    }
    if (end < original.e.r || range.s.c + width - 1 < original.e.c) truncated = true;
    chunks.push({ section: name, firstRow: range.s.r + 1, firstColumn: range.s.c, rows });
    if (compact) break;
  }
  return { chunks, truncated };
}

module.exports = { sheetPreview };

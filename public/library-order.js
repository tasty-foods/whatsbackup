'use strict';

const LibraryOrder = (() => {
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  // Archive dates are milliseconds; older imports can carry an ISO date or only the import time.
  function time(record) {
    if (Number.isFinite(record.ts) && Math.abs(record.ts) <= 8640000000000000) return record.ts;
    for (const field of [record.ts, record.originalTimestamp, record.importedAt]) {
      if (field == null || field === '') continue;
      const numeric = Number(field);
      const ms = Number.isFinite(numeric) ? numeric : Date.parse(field);
      if (Number.isFinite(ms) && Math.abs(ms) <= 8640000000000000) return ms;
    }
    return null;
  }

  function filename(record) { return record.docName || record.originalFilename || record.filename || ''; }
  function numberOrder(a, b, ascending) {
    if (a == null) return b == null ? 0 : 1;
    if (b == null) return -1;
    return ascending ? a - b : b - a;
  }
  function textOrder(a, b) {
    if (!a) return b ? 1 : 0;
    return b ? collator.compare(a, b) : -1;
  }
  function compare(mode, score, nameOf = filename) {
    return (a, b) => {
      let order = 0;
      switch (mode) {
        case 'name': order = textOrder(nameOf(a), nameOf(b)); break;
        case 'chat': order = textOrder(a.chat, b.chat); break;
        case 'big':
        case 'small': order = numberOrder(a.size, b.size, mode === 'small'); break;
        case 'match': order = score(b.id) - score(a.id); break;
      }
      if (order) return order;
      const byDate = numberOrder(time(a), time(b), mode === 'old');
      return byDate || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    };
  }
  // Catalog arrays are replaced when their records change. Never reorder the
  // server's array: incremental refresh compares it in its original order.
  const ordered = new WeakMap();
  function newest(rows) {
    let result = ordered.get(rows);
    if (!result) {
      result = rows.slice().sort(compare('new'));
      ordered.set(rows, result);
    }
    return result;
  }
  return { compare, filename, time, newest };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = LibraryOrder;

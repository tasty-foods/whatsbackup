'use strict';

// Compare complete numbers. A shared label never establishes identity. Do
// not turn a short code, a WhatsApp hidden ID or an extension into a contact.
const PhoneDirectory = (() => {
  const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
  const inBelgium = timeZone === 'Europe/Brussels' || /-BE(?:-|$)/i.test(locale);
  const safeName = name => typeof name === 'string' && name.trim() && name.length <= 100 &&
    !/[\p{Cc}\p{Cs}\p{Cf}]/u.test(name) ? name.trim() : '';
  const fold = name => name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
  function normalize(raw, belgian = inBelgium) {
    const input = String(raw || '').trim();
    if (!/^\+?[\d .()-]+$/.test(input)) return '';
    const n = input.replace(/^(\+32|0032)\s*\(0\)/, '$1').replace(/[\s.()-]/g, '').replace(/^00/, '+');
    if (/^\+[1-9]\d{7,14}$/.test(n)) return n;
    return belgian && /^0(?:4\d{8}|[1-9]\d{7})$/.test(n) ? '+32' + n.slice(1) : '';
  }
  function group(phone = [], google = [], whatsapp = [], belgian = inBelgium) {
    const map = new Map(), byName = new Map();
    for (const [source, rows] of [['Phone', phone], ['Google', google], ['WhatsApp', whatsapp]]) {
      for (const item of rows) {
        const raw = String(item.Address ?? item.number ?? '').trim();
        const name = safeName(item.Name ?? item.name) || (source === 'Google' ? normalize(raw, belgian) : '');
        if (!raw || !name || raw.length > 80) continue;
        const number = normalize(raw, belgian);
        const key = number || 'local:' + raw.replace(/[ .()-]/g, '');
        if (!map.has(key)) map.set(key, { number, display: number || raw, name, names: [], sources: [], counts: {}, count: 0 });
        const row = map.get(key);
        // The phonebook can collapse identical cards before the desktop sees
        // them. One copy in each address book is an ordinary synced contact.
        const copies = source === 'Phone' && Number.isSafeInteger(item.Copies) && item.Copies > 0 ? item.Copies : 1;
        row.count += copies;
        row.counts[source] = (row.counts[source] || 0) + copies;
        if (!row.sources.includes(source)) row.sources.push(source);
        if (!row.names.some(n => fold(n) === fold(name))) row.names.push(name);
        if (!byName.has(fold(name))) byName.set(fold(name), new Set());
        byName.get(fold(name)).add(key);
      }
    }
    const output = [...map.values()];
    for (const row of output) {
      row.conflict = row.names.length > 1 || row.names.some(n => byName.get(fold(n)).size > 1);
      row.duplicate = row.count > row.sources.length;
    }
    return output.sort((a,b) => a.name.localeCompare(b.name) || a.display.localeCompare(b.display));
  }
  function reviewCounts(rows) {
    const result = { repeated: 0, other: 0, Phone: 0, Google: 0, WhatsApp: 0 };
    for (const row of rows) {
      if (row.duplicate) {
        result.repeated++;
        for (const source of row.sources) if (row.counts[source] > 1) result[source]++;
      } else if (row.conflict) result.other++;
    }
    return result;
  }
  async function phonebook(call, state) {
    const items = [];
    for (let offset = 0; offset < state.contacts; offset += 50) {
      const page = await call('contacts', { offset, query: '' });
      if (!Array.isArray(page) || !page.length) throw new Error('Phone contacts unavailable.');
      items.push(...page.slice(0,50));
      if (page.length <= 50) break;
    }
    if (items.length !== (state.contacts || 0)) throw new Error('Phone contacts changed. Refresh and try again.');
    return items;
  }
  return { normalize, group, reviewCounts, safeName, phonebook };
})();
if (typeof module !== 'undefined') module.exports = PhoneDirectory;

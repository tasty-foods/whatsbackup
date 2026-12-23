'use strict';

// Join only in the desktop dashboard. SMS never enter the WhatsApp database,
// the archive search index, or a URL. Name and number aliases are for finding
// a row in this view, never for identifying a person by a partial match.
const PhoneThreads = (() => {
  const aliases = new WeakMap();
  const text = value => String(value ?? '').trim();
  const fold = value => text(value).toLowerCase();
  const direct = id => /^([1-9]\d{7,14})@(?:c\.us|s\.whatsapp\.net)$/.exec(id)?.[1];
  const lid = id => /^\d+@lid$/.test(id);
  const formatted = /^\+?[\d\s().-]+$/;
  const belgian = /^\+32(?:4\d{8}|[1-9]\d{7})$/;

  function number(address) {
    const value = text(address);
    if (!formatted.test(value)) return '';
    // The same rule as PhoneDirectory for a 0 that is only dialled inside the country.
    const digits = value.replace(/^((?:\+|00)(?!39|378|379|225|242)[1-9]\d{0,2})[\s.-]*\(0\)/, '$1').replace(/[\s().-]/g, '').replace(/^00/, '+')
      .replace(/^\+?320(?=(?:4\d{8}|[1-9]\d{7})$)/, '+32');
    return /^\+?[1-9]\d{7,14}$/.test(digits) ? '+' + digits.replace(/^\+/, '') : '';
  }

  function label(value) {
    const name = text(value);
    return /^(?:unknown|unknown number|null)$/i.test(name) || formatted.test(name) ||
      direct(name) || lid(name) ? '' : name;
  }

  // More than one destination is ambiguous even when the two names agree.
  function unique(map, key, value) {
    if (map.has(key) && map.get(key) !== value) map.set(key, null);
    else map.set(key, value);
  }

  function directory(chats, contacts) {
    const lids = new Map(), names = new Map(), byNumber = new Map(), saved = new Map();
    const blocked = new Set();
    for (const c of contacts) {
      if (c.is_group || (!direct(c.id) && !lid(c.id))) continue;
      const fromId = number(direct(c.id));
      // contacts.number is already digits-only in the WhatsApp database.
      // Reject extensions, local prefixes and composite addresses on a LID.
      const fromBook = /^\+?[1-9]\d{7,14}$/.test(text(c.number)) ? number(c.number) : '';
      if (c.is_me) {
        blocked.add(c.id);
        if (c.lid) blocked.add(c.lid);
        if (fromId) blocked.add(fromId);
        if (fromBook) blocked.add(fromBook);
        continue;
      }
      if (fromId && fromBook && fromId !== fromBook) {
        blocked.add(fromId);
        blocked.add(fromBook);
        continue;
      }
      // Some library versions fill 'number' with the hidden ID's own digits.
      // Those digits are never a phone number.
      const phone = fromId || fromBook;
      if (!phone || (lid(c.id) && text(c.number).replace('+', '') === c.id.split('@')[0])) continue;
      for (const alias of [c.id, c.lid]) {
        if (!lid(alias)) continue;
        if (lids.has(alias) && lids.get(alias) !== phone) {
          blocked.add(lids.get(alias));
          blocked.add(phone);
        }
        unique(lids, alias, phone);
      }
      if (!names.has(phone)) names.set(phone, new Set());
      for (const name of [c.name, c.short_name, c.pushname].map(label)) {
        if (name) names.get(phone).add(name);
      }
      const savedName = label(c.name) || label(c.short_name);
      if (c.is_my_contact || (c.is_my_contact == null && savedName)) {
        unique(saved, phone, savedName || label(c.pushname) || phone);
      }
    }
    for (const [alias, phone] of lids) if (blocked.has(alias)) blocked.add(phone);
    for (const c of chats) {
      if (c.isGroup || c.is_group) continue;
      const phone = number(direct(c.chatId)) || lids.get(c.chatId);
      if (c.isMe || c.is_me) blocked.add(phone);
      if (phone) unique(byNumber, phone, c);
    }
    for (const phone of blocked) {
      names.delete(phone);
      byNumber.delete(phone);
      saved.delete(phone);
    }
    return { names, byNumber, saved };
  }

  // Only the full WhatsApp number is eligible for the recipient picker.
  // A chat title or someone's name is never parsed as a destination.
  function recipients(chats = [], contacts = []) {
    const { byNumber, saved } = directory(chats, contacts);
    const rows = [];
    for (const phone of new Set([...byNumber.keys(), ...saved.keys()])) {
      const chat = byNumber.get(phone);
      if (chat === null || saved.get(phone) === null) continue;
      const name = label(saved.get(phone)) || label(chat?.chatName) || phone;
      rows.push({ chatId: chat?.chatId || null, name, number: phone });
    }
    return rows.sort((a, b) => a.name.localeCompare(b.name) || a.number.localeCompare(b.number));
  }

  function combine(chats = [], contacts = [], messages = [], channel = 'all', bookRows = []) {
    if (channel === 'whatsapp' || !messages.length) return channel === 'sms' ? [] : chats;
    const { names, byNumber, saved } = directory(chats, contacts);
    const directoryNames = new Map(bookRows.map(r => [r.number, r.name]));
    const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
    const inBelgium = timeZone === 'Europe/Brussels' || /-BE(?:-|$)/i.test(locale);
    const international = new Set(), written = new Map();
    for (const m of messages) {
      const address = text(m.Address);
      if (!/^(?:\+|00)/.test(address)) continue;
      const phone = number(address), dialled = number(address.replace(/[()]/g, ''));
      international.add(phone);
      // A phone can list "+44 (0)20" without the brackets elsewhere. Only the same
      // digits in this archive show that. A plain 0 by itself is never dropped.
      if (phone && dialled !== phone) unique(written, dialled, phone);
    }
    const known = phone => international.has(phone) || names.has(phone) || byNumber.has(phone);
    const groups = new Map(), seen = new Set();
    for (const m of messages) {
      const id = text(m.Id);
      const ts = Date.parse(m.Time);
      if (!id || seen.has(id) || !Number.isFinite(ts)) continue;
      seen.add(id);
      const address = text(m.Address);
      let phone = number(address);
      phone = written.get(phone) || phone;
      const digits = formatted.test(address) ? address.replace(/[\s().-]/g, '') : '';
      // A bare local number could belong to another country entirely. Do not
      // manufacture a '+' destination without a matching international record.
      if (phone && /^[1-9]/.test(digits) && !known(phone) && !(inBelgium && belgian.test(phone))) phone = '';
      // A Belgian local number needs a Belgian locale or the exact international
      // counterpart in this archive. No suffix matching or guesses for short codes.
      if (/^0(?:4\d{8}|[1-9]\d{7})$/.test(digits)) {
        const be = '+32' + digits.slice(1);
        if (inBelgium || known(be)) phone = be;
      }
      const key = phone || (address ? 'sender:' + (digits || address) : 'missing:' + id);
      if (!groups.has(key)) groups.set(key, { phone, rows: [] });
      groups.get(key).rows.push({ m, ts, id });
    }

    const joined = new Set(), result = [];
    for (const { phone, rows } of groups.values()) {
      rows.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
      const wa = byNumber.get(phone);
      if (wa) joined.add(wa);
      const chatId = wa?.chatId || 'sms:' + rows[0].id;
      const phoneNumber = phone || text(rows.at(-1).m.Address);
      const book = names.get(phone);
      const fromPhone = rows.findLast(r => label(r.m.Name));
      const chatName = label(directoryNames.get(phone)) || label(fromPhone?.m.Name) || label(saved.get(phone)) || label(wa?.chatName) ||
        book?.values().next().value || phoneNumber || 'Unknown number';
      const sms = rows.map(({ m, ts, id }) => ({
        id: 'sms:' + id, chatId, chatName, ts, body: String(m.Body ?? ''),
        fromMe: m.Direction === 'sent', type: 'chat', sms: true,
        ...(['sent', 'delivered'].includes(m.Delivery) ? { delivery: m.Delivery } : {}),
        ...(m.Submitted ? { submitted: true } : {}),
      }));
      const last = sms.at(-1);
      const smsOnly = !wa || channel === 'sms';
      const lastSms = smsOnly || !!wa.empty || last.ts >= (wa.lastTs || 0);
      const chat = {
        ...(smsOnly ? { isGroup: false } : wa),
        chatId, chatName, sms, smsOnly, phoneNumber, lastSms, empty: false,
        cnt: sms.length + (smsOnly ? 0 : Number(wa.cnt || 0)),
        ...(lastSms ? { lastTs: last.ts, lastBody: last.body, lastType: 'chat', lastFromMe: last.fromMe } : {}),
      };
      const terms = new Set([chatName, phoneNumber, wa?.chatName, ...(book || [])]);
      if (phone) terms.add('00' + phone.slice(1));
      if (belgian.test(phone)) terms.add('0' + phone.slice(3));
      for (const { m } of rows) { terms.add(m.Address); terms.add(label(m.Name)); }
      aliases.set(chat, [...terms].filter(Boolean).map(fold));
      result.push(chat);
    }
    if (channel !== 'sms') {
      for (const chat of chats) if (!joined.has(chat)) result.push(chat);
    }
    return result.sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
  }

  function matches(chat, query) {
    const q = fold(query);
    const digits = formatted.test(q) ? q.replace(/\D/g, '') : '';
    return !!q && !!aliases.get(chat)?.some(term => term.includes(q) ||
      (digits && formatted.test(term) && term.replace(/\D/g, '').includes(digits)));
  }

  function search(chats, query) {
    const q = fold(query);
    if (!q) return [];
    return chats.flatMap(chat => chat.sms || []).filter(m => fold(m.body).includes(q))
      .sort((a, b) => b.ts - a.ts).slice(0, 200);
  }

  return { combine, matches, search, recipients };
})();
if (typeof window !== 'undefined') window.PhoneThreads = PhoneThreads;
if (typeof module !== 'undefined' && module.exports) module.exports = PhoneThreads;

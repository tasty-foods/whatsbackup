'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { safeName } = require('../public/phone-directory');

// These decisions affect the Contacts view only. The caller keeps the original
// people for SMS, copying to Google and all other address book operations.
const fail = display => Object.assign(new Error(display), { display });
const stale = () => fail('These contacts changed. Refresh and compare them again.');
const unique = values => [...new Set(values)];
const fold = value => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const groupSize = ids => Array.isArray(ids) && ids.length >= 2 && ids.length <= 10 && new Set(ids).size === ids.length;

// A Keyphone ID is its current row number. The full phonebook entry, including
// copy count, is stable across reordering. Google's card IDs are persistent.
// No names, addresses, Google IDs or UI keys go into the saved file.
function fingerprint(person) {
  const cards = person.cards.filter(c => !c.other);
  if (person.other || person.linked || !cards.length || cards.some(c =>
    typeof c.accountId !== 'string' || !c.accountId.trim() ||
    !Array.isArray(c.numbers ?? []) || !Array.isArray(c.emails ?? []))) return null;
  return digest(cards.map(c => JSON.stringify([
    c.accountId, c.accountId === 'phone' ? null : c.id, c.name,
    [...(c.numbers || [])].sort(), [...(c.emails || [])].sort(), c.copies || 1,
  ])).sort());
}

// Compare a single field across the entire selection. A match between A and B
// and a different match between B and C do not justify linking all three.
function shared(rows) {
  return ['numbers', 'emails', 'names'].some(field => {
    const fields = rows.map(p => field === 'names' ? p.names.map(fold) : p[field]);
    return fields[0].some(value => value && fields.every(values => values.includes(value)));
  });
}

function join(rows, primary, group) {
  const cards = rows.flatMap(p => p.cards);
  const names = unique(rows.flatMap(p => p.names));
  const labels = new Set(names.map(fold));
  const main = cards.find(c => !c.other && c.accountId === primary && labels.has(fold(safeName(c.name))));
  const name = main ? safeName(main.name) : names[0] || rows[0].name;
  return {
    key:'link-' + digest(group), linked:true, linkKeys:rows.map(p => p.key),
    name, names:main ? unique([name, ...names]) : names,
    numbers:unique(rows.flatMap(p => p.numbers)), emails:unique(rows.flatMap(p => p.emails)),
    accounts:unique(rows.flatMap(p => p.accounts)), cards, conflict:false, duplicate:false, other:false,
  };
}

function createLinks({home, safeStorage}) {
  const file = path.join(home, 'contact-links.bin');
  function available() {
    try { return !!safeStorage?.isEncryptionAvailable(); } catch { return false; }
  }
  function read() {
    try {
      if (!fs.existsSync(file)) return [];
      if (!available()) throw new Error();
      const saved = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
      if (saved.version !== 1 || !Array.isArray(saved.groups)) throw new Error();
      const seen = new Set();
      for (const group of saved.groups) {
        if (!groupSize(group)) throw new Error();
        for (const id of group) {
          if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || seen.has(id)) throw new Error();
          seen.add(id);
        }
      }
      return saved.groups;
    } catch { throw fail('Windows could not open your saved contact links. Your original contacts are unchanged.'); }
  }
  function save(groups) {
    const tmp = file + '.tmp';
    try {
      const encrypted = safeStorage.encryptString(JSON.stringify({ version:1, groups }));
      fs.writeFileSync(tmp, encrypted, { mode:0o600, flush:true });
      fs.renameSync(tmp, file);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
      throw fail('Could not save the contact links on this PC. Try again.');
    }
  }

  // Leave a group split if any member is missing, changed or ambiguous.
  function index(people) {
    const byId = new Map(), owner = new Map();
    for (const person of people) {
      const id = fingerprint(person);
      if (!id) continue;
      byId.set(id, byId.has(id) ? null : person);
      // A repeated source ID with conflicting fields indicates an
      // inconsistent snapshot. Neither version may represent the person.
      for (const card of person.cards) {
        if (card.other || !card.id) continue;
        const key = JSON.stringify([card.accountId, card.id]);
        if (owner.has(key)) {
          byId.set(owner.get(key), null);
          byId.set(id, null);
        } else owner.set(key, id);
      }
    }
    return byId;
  }
  function view(people, primary) {
    let groups;
    try { groups = read(); } catch { return people; }
    if (!groups.length) return people;
    const byId = index(people), used = new Set(), linked = [];
    for (const group of groups) {
      const rows = group.map(id => byId.get(id));
      if (!rows.every(Boolean) || !shared(rows)) continue;
      linked.push(join(rows, primary, group));
      for (const row of rows) used.add(row);
    }
    return linked.concat(people.filter(p => !used.has(p)))
      .sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
  }

  function review(people, primary, keys, unlink = false) {
    if (!groupSize(keys) || typeof unlink !== 'boolean' ||
        !Array.from(keys).every(key => typeof key === 'string' && key.length && key.length <= 128)) throw stale();
    if (!available()) throw fail('Windows secure storage is unavailable.');
    const groups = read();
    const selected = people.filter(p => keys.includes(p.key));
    if (selected.length !== keys.length) throw stale();
    const rows = keys.map(key => selected.find(p => p.key === key));
    if (rows.some(p => !p || p.other || p.linked)) throw stale();
    const byId = index(people), ids = rows.map(fingerprint);
    if (!ids.every((id, i) => byId.get(id) === rows[i])) throw stale();
    if (!shared(rows)) throw fail('Choose contacts sharing one phone number, email address or name.');
    const overlaps = group => group.some(id => ids.includes(id));
    if (unlink) {
      const group = groups.find(g => g.length === ids.length && g.every(id => ids.includes(id)));
      if (!group) throw stale();
      return { person:join(group.map(id => byId.get(id)), primary, group), groups:groups.filter(g => g !== group) };
    }
    if (groups.some(g => overlaps(g) && g.every(id => byId.get(id))))
      throw fail('Separate the linked contacts first.');
    // A new decision supersedes stale links for exactly these people. Retain
    // unrelated groups even when an entire address book is offline.
    return { person:join(rows, primary, ids), groups:[...groups.filter(g => !overlaps(g)), ids] };
  }
  function preview(...args) { return review(...args).person; }
  function apply(...args) {
    const { person, groups } = review(...args);
    save(groups);
    return person;
  }
  return { view, preview, apply };
}

module.exports = { createLinks };

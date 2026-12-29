'use strict';

// Shared by the desktop process and the address book view. No account access
// here. Keep the original cards so a reviewer can see every source field.
const ContactList = (() => {
  const directory = typeof module !== 'undefined' && module.exports ? require('./phone-directory') : PhoneDirectory;
  const unique = values => [...new Set(values)];
  const fold = text => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

  function email(raw) {
    if (typeof raw !== 'string') return '';
    const value = raw.trim().toLowerCase();
    if (value.length > 254 || /[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) return '';
    const [local, domain, extra] = value.split('@');
    if (!domain || extra !== undefined || local.length > 64 ||
        !/^[\p{L}\p{M}\p{N}!#$%&'*+/=?^_\x60{}|~.-]+$/u.test(local) ||
        local.startsWith('.') || local.endsWith('.') || local.includes('..')) return '';
    if (!domain.includes('.') || ['c.us', 's.whatsapp.net', 'g.us'].includes(domain)) return '';
    return domain.split('.').every(label => /^[\p{L}\p{N}-]{1,63}$/u.test(label) &&
      !label.startsWith('-') && !label.endsWith('-')) ? value : '';
  }

  function prepare(card, belgian) {
    let invalid = typeof card.accountId !== 'string' || !card.accountId.trim();
    function fields(values, normalize) {
      const result = new Set();
      if (values != null && !Array.isArray(values)) invalid = true;
      for (const raw of Array.isArray(values) ? values : []) {
        if (typeof raw !== 'string') { invalid = true; continue; }
        if (!raw.trim()) continue;
        const value = normalize(raw);
        if (value) result.add(value);
        else invalid = true;
      }
      return [...result];
    }
    const numbers = fields(card.numbers, value => directory.normalize(value, belgian));
    const emails = fields(card.emails, email);
    let name = directory.safeName(card.name);
    if (card.name && !name) invalid = true;
    if (!/\p{L}/u.test(name) || name.includes('@') || /^(?:unknown|unnamed|no name|unnamed contact)$/i.test(name)) name = '';
    const ids = numbers.concat(emails);
    if (numbers.length > 50 || emails.length > 50) invalid = true;
    const label = fold(name);
    const signature = JSON.stringify([label, [...ids].sort()]);
    const identity = JSON.stringify([card.accountId, !!card.other, card.id]);
    const order = JSON.stringify([identity, signature, name, numbers, emails]);
    return { card, name, numbers, emails, label, ids, signature, identity, order, invalid: invalid || !ids.length };
  }

  function index(map, key, value) {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
  }

  // Walk the graph once per address, even for large shared switchboards.
  // Components are candidates for review, never proof of a match by themselves.
  function components(rows) {
    const byAddress = new Map();
    for (const row of rows) for (const id of row.ids) index(byAddress, id, row);
    const seen = new Set(), groups = [];
    for (const row of rows) {
      if (seen.has(row)) continue;
      const group = [row];
      seen.add(row);
      for (const current of group) for (const id of current.ids) {
        for (const next of byAddress.get(id) || []) {
          if (!seen.has(next)) { seen.add(next); group.push(next); }
        }
        byAddress.delete(id);
      }
      groups.push(group);
    }
    return groups;
  }

  function compatible(group) {
    if (group.some(row => row.invalid)) return false;
    const labels = unique(group.map(row => row.label).filter(Boolean));
    if (labels.length > 1) return false;
    // Require a single card covering the entire set of details. A shared
    // email on one card and a shared phone on another must not bridge people.
    // Suggestions cannot contribute any new details to a saved contact.
    const count = new Set(group.flatMap(row => row.ids)).size;
    const other = group.every(row => row.card.other);
    return group.some(row => (other || !row.card.other) && row.ids.length === count &&
      (row.label || !labels.length || count === 1));
  }

  // Opaque UI key only. Deterministic across reordering and primary changes.
  function personKey(rows) {
    const text = JSON.stringify(rows.map(row => row.order).sort());
    let a = 2166136261, b = 5381;
    for (let i = 0; i < text.length; i++) {
      a = Math.imul(a ^ text.charCodeAt(i), 16777619);
      b = Math.imul(b, 33) ^ text.charCodeAt(i);
    }
    return 'p' + (a >>> 0).toString(36) + '.' + (b >>> 0).toString(36);
  }

  function canonical(rows, conflict, primary) {
    rows.sort((a, b) => Number(!!a.card.other) - Number(!!b.card.other) ||
      Number(b.card.accountId === primary) - Number(a.card.accountId === primary) || compare(a.order, b.order));
    const cards = rows.map(row => row.card);
    const other = cards.every(card => card.other);
    const name = rows.find(row => row.name && (other || !row.card.other))?.name;
    const numbers = unique(rows.flatMap(row => row.numbers));
    const emails = unique(rows.flatMap(row => row.emails));
    const accounts = unique(cards.map(card => card.accountId));
    const saved = new Map();
    let duplicate = false;
    for (const { card, ids } of rows) {
      if (card.other) continue;
      if (!saved.has(card.accountId)) saved.set(card.accountId, new Set());
      const known = saved.get(card.accountId);
      if (card.copies > 1 || ids.some(id => known.has(id))) duplicate = true;
      for (const id of ids) known.add(id);
    }
    return {
      key: personKey(rows), name: name || emails[0] || numbers[0] || 'Unnamed contact',
      names: name ? [name] : [], numbers, emails, accounts, cards, conflict: conflict || (!other && !name), duplicate, other,
    };
  }

  function combine(cards = [], { primary, belgian } = {}) {
    const rows = [], originals = new Map();
    for (const card of cards) {
      if (!card || typeof card !== 'object') continue;
      const row = prepare(card, belgian);
      if (card.id != null && card.id !== '') {
        const original = originals.get(row.identity);
        if (original) {
          // Overlapping pages can repeat a card. A changed card on a later
          // page means the snapshot is inconsistent and needs review.
          if (original.signature === row.signature && !original.invalid && !row.invalid) continue;
          original.invalid = row.invalid = true;
        } else originals.set(row.identity, row);
      }
      rows.push(row);
    }
    const people = [];
    for (const group of components(rows)) {
      if (compatible(group)) people.push(canonical(group, false, primary));
      else {
        // Keep matching mirrors together, but show competing identities separately.
        const exact = new Map();
        for (const row of group) index(exact, row.invalid ? row : row.signature, row);
        for (const matches of exact.values()) people.push(canonical(matches, true, primary));
      }
    }
    people.sort((a, b) => a.name.localeCompare(b.name) || compare(a.key, b.key));
    const labels = new Map(), keys = new Map();
    for (const person of people) {
      const count = keys.get(person.key) || 0;
      keys.set(person.key, count + 1);
      if (count) person.key += '-' + count;
      if (!person.names.length || person.other) continue;
      const label = fold(person.name);
      const previous = labels.get(label);
      if (previous) previous.conflict = person.conflict = true;
      else labels.set(label, person);
    }
    return people;
  }

  function plan(people, accountId) {
    const ready = [], review = [], present = [];
    for (const person of people) {
      if (person.other) continue;
      if (typeof accountId !== 'string' || !accountId.trim()) review.push(person);
      else if (person.cards.some(card => !card.other && card.accountId === accountId)) present.push(person);
      else if (accountId === 'whatsapp' || person.conflict || person.duplicate ||
          !person.names.length || (!person.numbers.length && (accountId === 'phone' || !person.emails.length))) {
        review.push(person);
      } else ready.push(person);
    }
    return { ready, review, present };
  }

  // A manual comparison can append details to ONE existing Google card.
  // An exact name, a chain of overlaps, or a subset of a shared household
  // cannot establish a safe destination. Local links never authorize writes.
  function mergeDetails(people, accountId, keys) {
    if (typeof accountId !== 'string' || !accountId || ['phone', 'whatsapp', 'legacy'].includes(accountId) ||
        !Array.isArray(keys) || keys.length < 2 || keys.length > 10 || new Set(keys).size !== keys.length) return;
    const selected = new Set(keys), rows = people.filter(p => selected.has(p.key));
    if (rows.length !== keys.length || rows.some(p => p.other || p.duplicate || !p.names.length || p.linked)) return;
    const cards = rows.flatMap(p => p.cards.filter(c => !c.other));
    const prepared = cards.map(c => prepare(c));
    if (!prepared.length || prepared.some(r => r.invalid || !r.label)) return;
    const targets = cards.filter(c => c.accountId === accountId);
    if (targets.length !== 1 || !targets[0].id) return;
    const [target] = targets;
    const ids = new Set(prepared.flatMap(r => r.ids));
    if (!prepared[0].ids.some(id => prepared.every(r => r.ids.includes(id))) ||
        people.some(p => !selected.has(p.key) && !p.other &&
          (p.numbers.some(n => ids.has(n)) || p.emails.some(e => ids.has(e))))) return;
    const person = canonical(prepared, false, accountId);
    return addition(person, target);
  }

  function addition(person, target) {
    const old = prepare(target);
    if (old.invalid || !old.name || person.numbers.length > 50 || person.emails.length > 50) return;
    const numbers = person.numbers.filter(n => !old.numbers.includes(n));
    const emails = person.emails.filter(e => !old.emails.includes(e));
    if (numbers.length || emails.length) return { ...person, name:old.name, operation:'update',
      expected:target, extra:{ numbers, emails } };
  }

  // Keep the unattended Keyphone path on plan(), which is create-only.
  // Interactive previews show the precise additions alongside the old card.
  function changes(people, accountId) {
    const { ready, review, present } = plan(people, accountId);
    const unchanged = [], updates = [];
    for (const person of present) {
      const saved = person.cards.filter(c => !c.other && c.accountId === accountId);
      if (person.linked || person.conflict || person.duplicate || saved.length !== 1 || !saved[0].id ||
          !person.names.length || !prepare(saved[0]).name) {
        review.push(person);
        continue;
      }
      const row = addition(person, saved[0]);
      if (row) updates.push(row);
      else unchanged.push(person);
    }
    return { ready:updates.concat(ready.map(p => ({ ...p, operation:'add' }))), review, present:unchanged };
  }

  // Only complete an existing card. Each contributing source must actually
  // agree on the full name and share a saved number or email with the target.
  function safeFix(row) {
    if (row.operation !== 'update' || !row.expected || !row.extra || row.conflict ||
        row.linked || row.duplicate || row.other) return false;
    const target = prepare(row.expected);
    const sources = row.cards.filter(c => !c.other && c.accountId !== row.expected.accountId);
    return !target.invalid && !!target.label && sources.length > 0 && sources.every(c => {
      const source = prepare(c);
      return !source.invalid && source.label === target.label && source.ids.some(id => target.ids.includes(id));
    });
  }
  return { combine, plan, changes, mergeDetails, email, safeFix };
})();
if (typeof window !== 'undefined') window.ContactList = ContactList;
if (typeof module !== 'undefined') module.exports = ContactList;

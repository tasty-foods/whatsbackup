'use strict';
const fs = require('node:fs');
const path = require('node:path');
const directory = require('../public/phone-directory');
const contacts = require('../public/contact-list');

const phoneError = 'Read the full phonebook over Bluetooth and try again.';
const deviceError = 'Check the paired phone. Turn automatic copying off and on to choose a new phone.';
const accountError = 'Check the main Google account and refresh your contact lists.';
const storageError = 'Could not open automatic copy settings in Windows secure storage.';
class CopyError extends Error {}
// How numbers were read for the stored list: by this app and by the phone
// service, which can be replaced separately. Version 2.12.0 ignores and keeps
// the marker, so the stored version number stays the same.
const baselineOf = info => '2.' + (info.contactFormat || 1);

// Remember numbers independently of their names, including unnamed, repeated
// and local entries. A change of locale must not make old numbers look new.
// Outbound numbers still require the normal region-aware validation.
const numberKey = value => directory.normalize(value, true) || value.replace(/[ .()-]/g, '');
const validAccount = id => typeof id === 'string' && !!id.trim() && !['legacy', 'phone', 'whatsapp'].includes(id);
const validDevice = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);

function verifyAccount(result, id) {
  if (!validAccount(id) || result?.error || !Array.isArray(result?.accounts) ||
      !Array.isArray(result.errors) || result.errors.length) throw new CopyError(accountError);
  const matches = result.accounts.filter(a => a.id === id);
  const email = contacts.email(matches[0]?.email);
  if (matches.length !== 1 || matches[0].legacy || !email) throw new CopyError(accountError);
  return email;
}

function createAutoCopy({ home, safeStorage, keyphone, books, history }) {
  const file = path.join(home, 'phone-auto-copy.bin');
  let busy = false, syncError = '';

  function read() {
    if (!fs.existsSync(file)) return null;
    if (!safeStorage.isEncryptionAvailable()) throw new CopyError(storageError);
    const saved = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
    if (saved?.version !== 1 || !validAccount(saved.accountId) || !contacts.email(saved.email) ||
        !validDevice(saved.device) || !Array.isArray(saved.seen) || !saved.seen.length ||
        !Array.isArray(saved.review)) throw new CopyError(storageError);
    return saved;
  }

  function store(saved) {
    if (!safeStorage.isEncryptionAvailable()) throw new CopyError(storageError);
    const encrypted = safeStorage.encryptString(JSON.stringify(saved));
    fs.writeFileSync(file + '.tmp', encrypted, { mode: 0o600, flush: true });
    fs.renameSync(file + '.tmp', file);
  }

  function state() {
    let saved, error = syncError;
    try { saved = read(); } catch { error = storageError; }
    return { auto: !!saved, autoAccount: saved?.accountId || '',
      needsReview: !!(saved?.review.length || saved?.deferred), syncError: error };
  }

  async function phonebook(expectedDevice) {
    const started = Date.now();
    const info = await keyphone.request('syncContacts');
    const at = Date.parse(info?.contactsAt);
    if (info?.error || info?.paired !== true || info.phonebook === false || info.contactBusy ||
        !Number.isSafeInteger(info.contacts) || info.contacts < 1 || info.contacts > 100000 ||
        !Number.isFinite(at) || at < started - 1000 || at > Date.now() + 1000) throw new CopyError(phoneError);

    // The native service returns a Windows paired-device token in 'devices',
    // but only the enrolled name in state. Never pick a device by list order.
    const devices = await keyphone.request('devices');
    const matches = Array.isArray(devices) && info.deviceName && devices.filter(d => d.name === info.deviceName);
    if (matches?.length !== 1 || !validDevice(matches[0].id) ||
        (expectedDevice && matches[0].id !== expectedDevice)) throw new CopyError(deviceError);
    const rows = await directory.phonebook(async (action, input) => {
      const page = await keyphone.request(action, input);
      if (!Array.isArray(page) || page.length !== Math.min(51, info.contacts - input.offset)) throw new CopyError(phoneError);
      return page;
    }, info);
    const end = await keyphone.request('state');
    if (end?.error || end?.paired !== true || end.contactBusy || end.deviceName !== info.deviceName ||
        end.contactsAt !== info.contactsAt || end.contacts !== info.contacts || rows.some(row =>
          typeof row?.Name !== 'string' || typeof row.Address !== 'string' || !numberKey(row.Address) ||
          (row.Copies != null && (!Number.isSafeInteger(row.Copies) || row.Copies < 1)))) throw new CopyError(phoneError);
    return { rows, device: matches[0].id, baseline: baselineOf(info) };
  }

  async function enable(accountId) {
    if (!safeStorage.isEncryptionAvailable()) throw new CopyError(storageError);
    const email = verifyAccount(await books.request('state'), accountId);
    const { rows, device, baseline } = await phonebook();
    const seen = [...new Set(rows.map(row => numberKey(row.Address)))];
    store({ version: 1, baseline, accountId, email, device, seen, review: [], deferred: false });
  }

  async function copyNew(accountId) {
    let saved = read();
    if (!saved) return;
    if (saved.accountId !== accountId) throw new CopyError(accountError);
    const { rows, baseline } = await phonebook(saved.device);
    const seen = new Set(saved.seen);
    let review = new Set(saved.review);
    const current = new Set(), blocked = new Set();
    for (const row of rows) {
      const key = numberKey(row.Address);
      if (current.has(key) || row.Copies > 1) blocked.add(key);
      current.add(key);
    }
    if (saved.baseline !== baseline) {
      // A number that looks new here may only have been read wrongly before.
      // Leave all of them for the owner's review, once, before anything can be
      // copied. The old keys stay, so that 2.12.0 would not see them as new.
      for (const key of saved.seen) seen.add(numberKey(key));
      review = new Set(saved.review.map(numberKey));
      for (const key of current) if (!seen.has(key)) { seen.add(key); review.add(key); }
      saved = { ...saved, baseline, seen: [...seen], review: [...review], deferred: false };
      store(saved);
    }
    const additions = [...current].filter(key => !seen.has(key));
    if (!additions.length && !review.size && !saved.deferred) return;

    // A failed refresh of ANY book makes cross-account duplicate checks incomplete.
    const result = await books.request('list', { refresh: true });
    if (verifyAccount(result, accountId) !== saved.email || !Array.isArray(result.cards)) throw new CopyError(accountError);
    const accounts = new Set(result.accounts.map(a => a.id));
    const present = new Set();
    for (const card of result.cards) {
      if (!accounts.has(card?.accountId) || !Array.isArray(card.numbers) || !Array.isArray(card.emails) ||
          card.accountId === 'phone' || card.accountId === 'whatsapp') throw new CopyError(accountError);
      // Also block possible domestic aliases that are not valid sendable
      // numbers in the current locale. Never use an alias for a write.
      const bucket = card.accountId === accountId && !card.other ? present : blocked;
      for (const n of card.numbers) bucket.add(numberKey(n));
    }
    for (const key of review) if (present.has(key) || !current.has(key)) review.delete(key);

    const phone = rows.map((row, id) => ({ accountId: 'phone', id, name: row.Name,
      numbers: [row.Address], emails: [], copies: row.Copies }));
    const people = contacts.combine(phone.concat(result.cards), { primary: accountId });
    const allowed = new Map();
    for (const person of contacts.plan(people, accountId).ready) {
      // Even a clean mirror in another Google account is for manual review.
      // Project only a single original phone card, never the combined fields.
      const [card] = person.cards;
      if (person.cards.length !== 1 || card.accountId !== 'phone') continue;
      const number = directory.normalize(card.numbers[0]);
      const name = directory.safeName(card.name);
      if (number && name) allowed.set(number, { accountId, name, numbers: [number], emails: [] });
    }
    const queue = [];
    for (const key of additions) {
      if (present.has(key)) seen.add(key);
      else if (blocked.has(key) || !allowed.has(key)) { seen.add(key); review.add(key); }
      else queue.push(key);
    }
    function save() {
      store({ ...saved, seen: [...seen], review: [...review], deferred: queue.length > 25 });
    }
    for (const key of queue.slice(0, 25)) {
      // An interrupted request is never retried automatically, even after
      // a restart or a changed name. The account service journals its POST too.
      seen.add(key);
      review.add(key);
      save();
      const reply = await books.request('add', allowed.get(key));
      if (reply?.error || !(reply?.added || reply?.existing)) {
        throw new CopyError('Check the new contact in Google Contacts. Automatic copying paused for this pass.');
      }
      if (reply.added) history?.record({...allowed.get(key), action:'Contact added', from:'Keyphone',
        to:saved.email, method:'Automatic copy'});
      review.delete(key);
    }
    save();
  }

  async function exclusive(action) {
    if (busy) return { error: 'Contact copying is busy. Try again shortly.' };
    busy = true;
    try {
      await action();
      syncError = '';
      return {};
    } catch (e) {
      syncError = e instanceof CopyError ? e.message : 'Check Bluetooth, Google Contacts and Windows secure storage.';
      return { error: syncError };
    } finally { busy = false; }
  }

  function set(accountId, enabled) {
    return exclusive(() => {
      if (enabled === true) return enable(accountId);
      if (enabled !== false) throw new CopyError('Choose whether to enable automatic copying.');
      // Opting out must work with a missing account, offline phone or locked vault.
      fs.rmSync(file, { force: true });
      fs.rmSync(file + '.tmp', { force: true });
    });
  }

  return { state, set, run: accountId => exclusive(() => copyNew(accountId)) };
}

module.exports = { createAutoCopy };

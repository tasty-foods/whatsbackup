'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const directory = require('../public/phone-directory');
const threads = require('../public/phone-threads');
const contacts = require('../public/contact-list');
const { setAside } = require('./contact-books');
const { createLinks } = require('./contact-links');
const { compareOffice } = require('./controlgrid-contacts');

// Keep account identities and copy previews inside the desktop app. A renderer
// can select existing preview rows, never submit arbitrary values for upload.
function createCenter({ home, safeStorage, shell, legacy, keyphone, post, books, automatic, office, history, now = Date.now }) {
  const preference = path.join(home, 'contact-primary.bin');
  const links = createLinks({home, safeStorage});
  const fail = display => Object.assign(new Error(display), { display });
  let pending, busy = false, timer, scanning;
  // null when the saved choice cannot be opened. That counts as no choice.
  function readPreference() {
    try { return fs.existsSync(preference) ? safeStorage.decryptString(fs.readFileSync(preference)) : ''; }
    catch { return null; }
  }
  function savePreference(id) {
    if (!safeStorage.isEncryptionAvailable()) throw fail('Windows secure storage is unavailable.');
    const temp = preference + '.tmp';
    fs.writeFileSync(temp, safeStorage.encryptString(id), { mode: 0o600, flush: true });
    if (readPreference() === null) setAside(preference);
    fs.renameSync(temp, preference);
  }
  async function state(google) {
    const source = google || await books.request('state');
    if (source.error) throw fail(source.error);
    const previous = await legacy.request('state');
    const stored = readPreference();
    const primary = source.accounts.find(a => a.email && !a.legacy && a.id === stored)?.id || '';
    const auto = previous.auto ? { auto: true, autoAccount: 'legacy', needsReview: previous.needsReview, syncError: previous.syncError }
      : automatic.state();
    return { accounts: source.accounts, configured: source.configured ?? (await books.request('state')).configured, primary,
      errors: source.errors || [], ...auto };
  }
  // An older link that cannot be opened cannot be renewed or disconnected
  // either. Its error also keeps contacts from being copied, so automatic
  // copying is turned off first: only the owner starts it again.
  async function replaceOldLink() {
    try {
      if (!legacy.unreadable?.() || (await automatic.set('', false)).error) return;
      legacy.setAside();
    } catch {} // Still listed as an error. Connecting again repeats this.
  }
  async function readPhone() {
    const s = await keyphone.request('state');
    if (!s || s.error) throw new Error();
    const { paired, contactsAt, phonebook, contactPush } = s;
    const entries = contactsAt ? await directory.phonebook((cmd, input) => keyphone.request(cmd, input), s) : [];
    return { phone: { paired, contactsAt, phonebook, contactPush }, cards: entries.map(({Name, Address, Copies}, i) =>
      ({ id: String(i), accountId: 'phone', name: Name, numbers: [Address], emails: [], copies: Copies || 1 })) };
  }
  async function readWhatsApp() {
    const records = await post('/api/contacts/directory', {});
    if (!Array.isArray(records)) throw new Error();
    // Keep the same hidden-ID, alias and self-contact exclusions as SMS.
    const rows = records.map(c => ({ ...c, is_my_contact: c.is_my_contact === true || c.is_my_contact === 1, pushname: '' }));
    return threads.recipients([], rows).map(({name, number}) =>
      ({ id: number, accountId: 'whatsapp', name, numbers: [number], emails: [] }));
  }
  async function scan(refresh) {
    const [google, device, whatsapp] = await Promise.all([
      books.request('list', {refresh}), readPhone().catch(() => null), readWhatsApp().catch(() => null),
    ]);
    const result = await state(google);
    if (!device) result.errors.push({ accountId:'phone', error:'Could not read the phonebook. Refresh to try again.' });
    if (!whatsapp) result.errors.push({ accountId:'whatsapp', error:'Saved contacts are temporarily unavailable.' });
    const cards = [...google.cards, ...(device?.cards || []), ...(whatsapp || [])];
    return { ...result, phone: device?.phone || {}, people: contacts.combine(cards, { primary:result.primary }) };
  }
  const signature = p => JSON.stringify([p.operation, p.name, p.numbers, p.emails, p.cards, p.extra, p.expected]);
  const verified = (list, id) => list.accounts.find(a => a.id === id && a.email && !a.legacy);
  const sourceNames = (cards, accounts) => [...new Set(cards.filter(c => !c.other).map(c =>
    c.accountId === 'phone' ? 'Keyphone' : c.accountId === 'whatsapp' ? 'WhatsApp' :
      accounts.find(a => a.id === c.accountId)?.email || 'Google Contacts'))].join(' · ');
  const localAction = id => id === 'local-link' || id === 'local-unlink';
  async function candidates(accountId, keys) {
    const list = await scan(true);
    const { people, primary } = list;
    if (localAction(accountId)) {
      const row = links.preview(people, primary, keys, accountId === 'local-unlink');
      return { ready:[{ ...row, operation:accountId }], review:[], present:[], primary };
    }
    const destination = verified(list, accountId);
    if (!primary || !destination) throw fail('Choose a verified main Google account first.');
    if (list.errors.length) throw fail('Refresh all sources before reviewing contacts for Google.');
    const identity = { primary, accountId, email:destination.email, sources:list.accounts };
    if (keys !== undefined) {
      const row = contacts.mergeDetails(people, accountId, keys);
      if (!row) throw fail('No safe additions to one Google contact. Check the shared number or email and the destination.');
      return { ...identity, ready:[row], review:[], present:[] };
    }
    return { ...identity, ...contacts.changes(people, accountId) };
  }
  async function plan({accountId, keys}, fixes = false) {
    pending = null;
    if (fixes) accountId = (await state()).primary;
    const preview = await candidates(accountId, keys);
    if (fixes) {
      if (preview.primary !== accountId) throw fail('Main account changed. Check Accounts.');
      preview.ready = preview.ready.filter(contacts.safeFix);
    }
    const token = randomUUID();
    pending = { token, accountId, fixes, keys:keys?.slice(), email:preview.email, primary:preview.primary,
      until:now() + 5 * 60000, rows:new Map(preview.ready.map(p => [p.key, signature(p)])) };
    return { ...preview, token };
  }
  async function apply({token, keys}) {
    const batch = pending;
    pending = null;
    if (!batch || token !== batch.token || batch.until <= now() || !Array.isArray(keys) || !keys.length ||
        keys.length > 50 || new Set(keys).size !== keys.length || keys.some(k => !batch.rows.has(k)))
      throw fail('Review the selected contacts again before saving.');
    if (localAction(batch.accountId)) {
      const { people, primary, accounts } = await scan(false);
      const unlink = batch.accountId === 'local-unlink';
      const row = links.preview(people, primary, batch.keys, unlink);
      if (primary !== batch.primary || row.key !== keys[0] ||
          signature({ ...row, operation:batch.accountId }) !== batch.rows.get(row.key))
        throw fail('These contacts changed. Compare them again.');
      links.apply(people, primary, batch.keys, unlink);
      history?.record({name:row.names.join(' · '),action:unlink ? 'Separated' : 'Merged',from:sourceNames(row.cards,accounts),
        to:'This PC',method:'Manual review'});
      return unlink ? { unlinked:true } : { linked:true };
    }
    const current = await candidates(batch.accountId, batch.keys);
    if (current.primary !== batch.primary || current.email !== batch.email) throw fail('The Google account changed. Compare again.');
    const ready = new Map(current.ready.map(p => [p.key, p]));
    let added = 0, updated = 0, error = '';
    for (const key of keys) {
      const p = ready.get(key);
      if (!p || signature(p) !== batch.rows.get(key) || (batch.fixes && !contacts.safeFix(p))) continue;
      const result = p.operation === 'update'
        ? await books.request('enrich', {accountId:batch.accountId, expected:p.expected, ...p.extra})
        : await books.request('add', { accountId:batch.accountId, name:p.name, numbers:p.numbers, emails:p.emails });
      if (result.error) { error = result.error; break; }
      if (result.added) added++;
      if (result.updated) updated++;
      if (result.added || result.updated) {
        const from = p.cards.filter(c => c.accountId !== batch.accountId && (!p.extra ||
          c.numbers?.some(n => p.extra.numbers.includes(directory.normalize(n))) ||
          c.emails?.some(e => p.extra.emails.includes(contacts.email(e)))));
        history?.record({ name:p.name, action:result.added ? 'Contact added' : 'Details added',
          from:sourceNames(from,current.sources), to:batch.email, method:batch.fixes ? 'Auto-fix · approved' : 'Manual review',
          numbers:(p.extra || p).numbers, emails:(p.extra || p).emails });
      }
    }
    return { added, ...(updated && {updated}), skipped:keys.length - added - updated, ...(error && {error}) };
  }
  async function request(action, input = {}) {
    if (action === 'cancel') { office?.cancel(); return books.request('cancel'); }
    if (action === 'history') return history?.list() || {rows:[]};
    if (action === 'list' || action === 'sms') {
      if (busy) return { error:'Contacts are busy. Try again shortly.' };
      try {
        // Opening Contacts during an SMS refresh shares the in-flight read.
        if (scanning && input.refresh === true) await scanning;
        scanning ||= scan(input.refresh === true).finally(() => { scanning = null; });
        const list = await scanning;
        // Local presentation choices must not affect SMS routing or Google writes.
        if (action === 'list') {
          const { cards = [], ...info } = office ? await office.read(input.refresh === true) : {};
          const view = links.view(list.people, list.primary);
          return { ...list, office:{...info, count:cards.length}, people:cards.length ? compareOffice(view,cards) : view };
        }
        return { items: list.people.filter(p => !p.conflict && !p.other && p.names.length)
          .flatMap(p => p.numbers.map(number => ({ name:p.name, number }))) };
      } catch (e) { return { error:e.display || 'Could not read your contacts. Try Refresh.' }; }
    }
    if (busy) return { error:'Contacts are busy. Try again shortly.' };
    busy = true;
    try {
      if (scanning) await scanning;
      if (action === 'state') return await state();
      if (action === 'officeConnect') return await office.connect();
      if (action === 'officeDisconnect') return await office.disconnect();
      if (action === 'officeOpen') {
        const {cards} = await office.read();
        const card = cards?.find(c => c.id === input.id);
        if (!card) throw fail('Refresh the ControlGrid OS directory first.');
        await shell.openExternal('https://app.controlgridos.com/master-data/contacts/' + encodeURIComponent(card.id));
        return {opened:true};
      }
      if (action === 'fixes') return await plan({}, true);
      if (action === 'plan') return await plan(input);
      if (action === 'apply') return await apply(input);
      if (action === 'merge') {
        const url = new URL('https://contacts.google.com/merge');
        if (input.accountId !== undefined) {
          const account = verified(await state(), input.accountId);
          if (!account) throw fail('Choose a verified Google account first.');
          url.searchParams.set('authuser', account.email);
        }
        await shell.openExternal(url.href);
        return { opened:true };
      }
      const s = await state();
      const { accountId } = input;
      if (action === 'scheduled') {
        if (s.auto && s.primary && s.primary === s.autoAccount) return await automatic.run(s.primary);
        return {};
      }
      pending = null;
      if (action === 'auto') {
        if (typeof input.enabled !== 'boolean') throw fail('Choose a copy setting.');
        if (input.enabled && (s.auto || !s.primary || accountId !== s.primary)) throw fail('Check the main Google account first.');
        const result = !input.enabled && s.autoAccount === 'legacy' ? await legacy.request('auto', {enabled:false})
          : await automatic.set(s.primary, input.enabled);
        if (result?.error) return result;
      } else if (action === 'primary') {
        if (!s.accounts.some(a => a.id === accountId && a.email && !a.legacy)) throw fail('Choose a verified Google account.');
        if (s.auto && accountId !== s.autoAccount) throw fail('Turn off automatic copies before changing the main account.');
        savePreference(accountId);
      } else if (action === 'connect' || action === 'disconnect') {
        if (action === 'disconnect' && accountId === s.autoAccount && s.auto) throw fail('Turn off automatic copies before disconnecting this account.');
        const result = await books.request(action, input);
        if (result.error) return result;
        if (action === 'connect') await replaceOldLink();
        if (action === 'disconnect' && s.primary === accountId) savePreference('');
      } else throw fail('Unknown contacts action.');
      return await state();
    } catch (e) { return {error:e.display || 'Could not update contacts. Refresh and try again.'}; }
    finally { busy = false; }
  }
  function start() {
    if (timer) return;
    timer = setInterval(() => request('scheduled'), 15 * 60000);
    timer.unref?.();
  }
  return { request, start };
}
module.exports = { createCenter };

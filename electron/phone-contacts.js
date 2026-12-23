'use strict';
const path = require('node:path'), fs = require('node:fs');
const auth = require('../src/google-photos/picker-auth');
const directory = require('../public/phone-directory');
const { randomUUID } = require('node:crypto');
const { readPeople, postCard, refused, setAside } = require('./contact-books');

// How numbers and names were read for the stored list: by this app and by the
// phone service, which can be replaced separately.
const baselineOf = info => '2.' + (info.contactFormat || 1);

// Only the Windows main process has this vault. No Google tokens or phone
// contacts pass through the archive server, the AI index or the MCP.
function createContacts({ home, settings, safeStorage, shell, keyphone, fetchImpl = fetch, signIn = auth.startLoopback }) {
  const file = path.join(home, 'phone-contacts.bin');
  let vault, cache = [], cachedAt = 0, working = false, session, timer, syncError = '';
  let snapshot;
  const textError = message => Object.assign(new Error(message), { display: message });
  const clientId = () => settings.read().gmailClientId;
  function secret() {
    const enc = settings.read().gmailClientSecretEnc;
    return enc ? safeStorage.decryptString(Buffer.from(enc, 'base64')) : '';
  }
  function read() {
    if (vault === undefined) vault = fs.existsSync(file) ?
      JSON.parse(safeStorage.decryptString(fs.readFileSync(file))) : null;
    return vault?.clientId && vault.clientId === clientId() ? vault : null;
  }
  function store(next) {
    if (!safeStorage.isEncryptionAvailable()) throw textError('Windows secure storage is unavailable.');
    const encrypted = safeStorage.encryptString(JSON.stringify(next));
    const temp = file + '.tmp';
    fs.writeFileSync(temp, encrypted, { mode: 0o600, flush: true });
    fs.renameSync(temp, file);
    vault = next;
  }
  // True only when the saved link can never be opened again. A busy file or
  // locked Windows storage can still recover.
  function unreadable() {
    if (vault !== undefined || !fs.existsSync(file) || !safeStorage.isEncryptionAvailable()) return false;
    const sealed = fs.readFileSync(file);
    try { JSON.parse(safeStorage.decryptString(sealed)); return false; } catch (_) { return true; }
  }
  function state() {
    let saved = read();
    // A random local connection id lets updated clients recognize the same
    // grant after an upgrade without ever using a token as an identifier.
    if (saved && !saved.linkId) {
      saved = { ...saved, linkId: randomUUID() };
      store(saved);
    }
    return { configured: !!clientId(), connected: !!saved, auto: !!saved?.auto, working, linkId: saved?.linkId,
      syncError: saved?.auto ? syncError : '', lastAuto: saved?.lastAuto || null, needsReview: !!saved?.needsReview };
  }
  async function connect() {
    if (!clientId()) throw textError('Set up your Google desktop connection in Sources & imports first.');
    if (!safeStorage.isEncryptionAvailable()) throw textError('Windows secure storage is unavailable.');
    session = await signIn({ clientId: clientId(), clientSecret: secret(), contacts: true, fetchImpl,
      onTokens: async tokens => {
        if (tokens.clientId !== clientId()) throw textError('Google setup changed. Connect again.');
        store({ ...tokens, linkId: randomUUID(), auto: false, seen: [], attempted: [] });
        snapshot = null;
        cache = []; cachedAt = 0;
      } });
    try {
      const url = new URL(session.authUrl);
      if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth') throw new Error();
      await shell.openExternal(url.href);
      await session.result;
      return state();
    } catch (_) { throw textError('Google Contacts sign-in did not finish. Check setup and try again.'); }
    finally { session.cancel(); session = null; }
  }
  async function access() {
    const prev = read();
    if (!prev) throw textError('Connect Google Contacts first.');
    if (prev.expiresAt > Date.now() + 60000) return prev.accessToken;
    if (!prev.refreshToken) throw textError('Reconnect Google Contacts.');
    const clientSecret = secret();
    const refreshed = await auth.tokenRequest({ client_id: prev.clientId, grant_type: 'refresh_token',
      refresh_token: prev.refreshToken, ...(clientSecret ? { client_secret: clientSecret } : {}) },
      { contacts: true, fetchImpl }).catch(() => { throw textError('Reconnect Google Contacts to continue.'); });
    if (read() !== prev) throw new Error();
    store({ ...prev, ...refreshed, refreshToken: refreshed.refreshToken || prev.refreshToken });
    return refreshed.accessToken;
  }
  async function api(resource, data) {
    const token = await access();
    const response = await fetchImpl('https://people.googleapis.com/v1/' + resource, {
      method: data ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
    if (!response.ok) {
      throw Object.assign(textError(response.status === 403 ? 'Enable the People API for your Google desktop client and grant Contacts access.' :
        data ? 'Check the contact in Google before trying again.' : 'Google Contacts could not refresh. Reconnect and try again.'), { status: response.status });
    }
    return auth.readJson(response, 12 * 1024 * 1024);
  }
  async function list(force = false) {
    if (!read()) return [];
    if (!force && Date.now() - cachedAt < 15 * 60000) return cache;
    const rows = [], seen = new Set(), cards = new Map();
    let page = '';
    do {
      if (seen.has(page) || seen.size >= 150) throw new Error();
      seen.add(page);
      const params = new URLSearchParams({ personFields: 'names,phoneNumbers', pageSize: '1000', sources: 'READ_SOURCE_TYPE_CONTACT' });
      if (page) params.set('pageToken', page);
      const out = await api('people/me/connections?' + params);
      for (const contact of out.connections || []) {
        const name = contact.names?.[0]?.displayName;
        // Repeated fields in one Google card are not separate contacts. Use
        // resource names only within this read and never expose them in IPC.
        const key = contact.resourceName || contact;
        if (!cards.has(key)) cards.set(key, new Set());
        const numbers = cards.get(key);
        for (const phone of contact.phoneNumbers || []) {
          const number = phone.canonicalForm || phone.value;
          if (!number) continue;
          const normalized = directory.normalize(number) || String(number).replace(/[ .()-]/g, '');
          if (numbers.has(normalized)) continue;
          numbers.add(normalized);
          rows.push({ name: name || number, number });
        }
      }
      page = out.nextPageToken;
    } while (page);
    cache = rows;
    cachedAt = Date.now();
    return rows;
  }
  function forget(ids) {
    store({ ...read(), attempted: read().attempted.filter(k => !ids.includes(k)) });
  }
  async function add(name, number, google) {
    name = directory.safeName(name);
    if (!name || !number || number !== directory.normalize(number, false)) throw textError('Check the name and full international number.');
    if (directory.group([], google).some(r => r.number === number)) return { existing: true };
    const current = read();
    if (current.attempted?.includes(number)) throw textError('Already submitted. Check Google Contacts before trying to add it again.');
    // Journal *before* POST. A lost reply or slow Google propagation must
    // never cause a second automatic create.
    store({ ...current, attempted: [...(current.attempted || []), number] });
    const saved = await api('people:createContact', { names: [{ givenName: name }], phoneNumbers: [{ value: number }] })
      .catch(e => { if (refused(e.status)) forget([number]); throw e; });
    if (!saved.resourceName) throw textError('Check Google Contacts to verify the result.');
    snapshot = null;
    cache.push({ name, number });
    return { added: true };
  }
  async function cards(refresh) {
    const saved = read();
    if (!saved) throw textError('Connect Google Contacts first.');
    if (!refresh && snapshot?.linkId === saved.linkId && snapshot.until > Date.now()) return snapshot.cards;
    const items = await readPeople(await access(), false, fetchImpl);
    if (read()?.linkId !== saved.linkId) throw textError('Google setup changed. Refresh your contacts.');
    snapshot = { linkId: saved.linkId, until: Date.now() + 15 * 60000, cards: items };
    return items;
  }
  async function addCard({ name, numbers, emails }) {
    const rows = await cards(true);
    const ids = [...numbers, ...emails];
    const fold = s => s.trim().normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
    if (!ids.length || rows.some(r => [...r.numbers,...r.emails].some(k => ids.includes(k)))) return { existing:true };
    if (rows.some(r => r.name && fold(r.name) === fold(name))) throw textError('Review the matching name in Google Contacts first.');
    const accessToken = await access();
    const current = read();
    if (ids.some(k => current.attempted?.includes(k))) throw textError('Already submitted. Check Google Contacts before adding again.');
    store({ ...current, attempted: [...(current.attempted || []), ...ids] });
    snapshot = null;
    cachedAt = 0;
    return postCard({ accessToken, fetchImpl, name, numbers, emails, onRefused: () => forget(ids) });
  }
  async function loadPhone(refresh) {
    const s = await keyphone.request(refresh ? 'syncContacts' : 'state');
    if (s?.error || !s?.contactsAt) throw textError('Read your phone contacts over Bluetooth first.');
    return { phone: await directory.phonebook((action, data) => keyphone.request(action, data), s), baseline: baselineOf(s) };
  }
  async function update() {
    if (!read()?.auto) return;
    const { phone, baseline } = await loadPhone(true);
    const google = await list(true);
    const known = new Set(read().seen);
    const rows = directory.group(phone, google).filter(r => r.sources.includes('Phone') && r.number);
    if (read().baseline !== baseline) {
      // A contact that looks new here may only have been read wrongly before.
      // Leave them all for the owner's review, once, before anything is copied.
      for (const number of read().seen) known.add(directory.normalize(number, true) || number);
      store({ ...read(), baseline, seen: [...known], review: rows.map(r => r.number).filter(n => !known.has(n)) });
    }
    const review = new Set(read().review);
    let needsReview = false, writes = 0;
    for (const r of rows) {
      if (known.has(r.number) || r.sources.includes('Google')) continue;
      if (review.has(r.number) || r.conflict || r.duplicate || read().attempted.includes(r.number) || writes >= 25) { needsReview = true; continue; }
      writes++;
      try { await add(r.name, r.number, google); }
      catch (e) {
        // Even a refused contact is not submitted again without the owner.
        store({ ...read(), review: [...review, r.number] });
        throw e;
      }
      known.add(r.number);
    }
    for (const row of rows) if (row.sources.includes('Google')) known.add(row.number);
    store({ ...read(), seen: [...known], lastAuto: Date.now(), needsReview });
  }
  async function request(action, input = {}) {
    if (action === 'cancel') { session?.cancel(); return { cancelled: true }; }
    if (action === 'state') {
      try { return state(); } catch (_) { return { error: 'Connect Google Contacts again.' }; }
    }
    if (working) return { error: 'Contact sync in progress. Try again shortly.' };
    working = true;
    try {
      if (action === 'disconnect') {
        if (input.linkId && (read()?.linkId !== input.linkId || read().auto)) throw textError('Google setup changed. Check your accounts first.');
        fs.rmSync(file, { force: true });
        vault = null; cache = []; cachedAt = 0; snapshot = null;
        return state();
      }
      if (action === 'connect') return await connect();
      if (action === 'list') return { items: await list(input.refresh === true) };
      if (action === 'cards') return { cards: await cards(input.refresh === true) };
      if (action === 'addCard') return await addCard(input);
      if (action === 'scheduled') { await update(); syncError = ''; return state(); }
      if (!read()) throw textError('Connect Google Contacts first.');
      if (action === 'merge') {
        // Names and numbers cannot establish that a card has no unique notes,
        // other accounts or additional fields. Let Google review full cards.
        try { await shell.openExternal('https://contacts.google.com/merge'); }
        catch (_) { throw textError('Open Google Contacts in your browser and choose Merge & fix.'); }
        return { opened: true };
      }
      if (action === 'add') return await add(input.name, input.number, await list(true));
      if (action === 'auto' && typeof input.enabled === 'boolean') {
        const { phone, baseline } = input.enabled ? await loadPhone(true) : { phone: [] };
        const seen = directory.group(phone).map(r => r.number).filter(Boolean);
        store({ ...read(), auto: input.enabled, baseline, seen, review: [], needsReview: false, lastAuto: null });
        syncError = '';
        return state();
      }
      throw new Error();
    } catch (e) {
      const error = e.display || (action === 'add' ? 'Check Google Contacts before trying again.' : 'Contacts unavailable. Check Bluetooth and your Google connection.');
      if (action === 'scheduled') syncError = error;
      return { error };
    } finally { working = false; }
  }
  function start() {
    if (timer) return;
    timer = setInterval(() => request('scheduled'), 15 * 60000);
    timer.unref?.();
  }
  return { request, start, unreadable, setAside: () => setAside(file) };
}
module.exports = { createContacts };

'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const auth = require('../src/google-photos/picker-auth');
const directory = require('../public/phone-directory');
const { email } = require('../public/contact-list');

const PEOPLE = 'https://people.googleapis.com/v1/';
const IDENTITY = 'https://openidconnect.googleapis.com/v1/userinfo';
const CONTACT_FIELDS = 'names,phoneNumbers,emailAddresses';
const fail = display => Object.assign(new Error(display), { display });
const vaultError = 'Could not open your saved Google accounts. Connect Google again.';
const distinct = values => [...new Set(values.filter(Boolean))];
const folded = value => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
const headers = token => ({ Authorization: 'Bearer ' + token });
const timeout = signal => signal ? AbortSignal.any([signal, AbortSignal.timeout(25000)]) : AbortSignal.timeout(25000);
const cardId = (accountId, card) =>
  crypto.createHash('sha256').update(JSON.stringify([accountId, !!card.other, card.id])).digest('hex');
const phoneValue = n => directory.normalize(n.canonicalForm, false) || directory.normalize(n.value) || directory.safeName(n.value);
function googleCard(person, other = false) {
  return { id: person.resourceName, name: directory.safeName(person.names?.[0]?.displayName),
    numbers: distinct((person.phoneNumbers ?? []).map(phoneValue)),
    emails: distinct((person.emailAddresses ?? []).map(e => email(e.value))), other };
}
function sameDetails(a, b) {
  // The People API can reorder numbers and emails between reads.
  const same = (x, y) => x.length === y.length && x.every(value => y.includes(value));
  return a.name === b.name && same(a.numbers, b.numbers) && same(a.emails, b.emails);
}

function checkedCard({ name, numbers = [], emails = [] }) {
  const valid = (values, check) => Array.isArray(values) && values.length <= 50 &&
    values.every(v => typeof v === 'string' && v.length <= 254 && check(v));
  if (!directory.safeName(name) || !valid(numbers, n => directory.normalize(n, false)) ||
    !valid(emails, email) || !(numbers.length + emails.length)) throw fail('Check the name, international numbers and email addresses.');
  return { name: directory.safeName(name), numbers: distinct(numbers.map(n => directory.normalize(n, false))), emails: distinct(emails.map(email)) };
}

// Google gives these answers before it creates anything. After any other failure
// the contact may exist.
const refused = status => [400, 401, 403, 429].includes(status);

// The caller must journal the operation before POST. Never retry an ambiguous create.
async function postCard({ accessToken, fetchImpl = fetch, signal, onRefused, ...input }) {
  try {
    const { name, numbers, emails } = checkedCard(input);
    if (!accessToken) throw fail('Reconnect Google Contacts.');
    const response = await fetchImpl(PEOPLE + 'people:createContact', {
      method: 'POST', redirect: 'error', signal: timeout(signal),
      headers: { ...headers(accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ names: [{ givenName: name }],
        ...(numbers.length && { phoneNumbers: numbers.map(value => ({ value })) }),
        ...(emails.length && { emailAddresses: emails.map(value => ({ value })) }) }),
    });
    if (refused(response.status)) onRefused?.();
    if (response.status === 401 || response.status === 403) throw fail('Allow contact editing by reconnecting Google Contacts.');
    if (!response.ok || !(await auth.readJson(response))?.resourceName) throw new Error();
    return { added: true };
  } catch (e) { return { error: e.display || 'Check Google Contacts to verify whether the contact was saved.' }; }
}

async function readPeople(token, other = false, fetchImpl = fetch, { forUpdate = false } = {}) {
  const endpoint = new URL(PEOPLE + (other ? 'otherContacts' : 'people/me/connections'));
  endpoint.searchParams.set(other ? 'readMask' : 'personFields', CONTACT_FIELDS);
  endpoint.searchParams.set('sources', 'READ_SOURCE_TYPE_CONTACT');
  endpoint.searchParams.set('pageSize', '1000');
  const pages = new Set(), cards = new Map();
  let expected;
  const incomplete = () => fail('Google returned an incomplete contact list. Refresh to retry.');
  for (;;) {
    const response = await fetchImpl(endpoint.href, { method: 'GET', redirect: 'error', headers: headers(token), signal: timeout() });
    if (response.status === 401) throw fail('Your Google session expired. Reconnect this account.');
    if (response.status === 403) throw fail(other ? 'Google denied Other contacts access. Reconnect with Other contacts enabled.'
      : 'Google denied Contacts access. Check that the People API is enabled and reconnect this account.');
    if (!response.ok) throw fail(other ? 'Could not read Other contacts. Refresh to retry.' : 'Could not read Google Contacts. Refresh to retry.');
    const page = await auth.readJson(response, 12 * 1024 * 1024);
    if (!page || typeof page !== 'object' || Array.isArray(page) || page.error) throw incomplete();
    const property = other ? 'otherContacts' : 'connections';
    const rows = Object.hasOwn(page, property) ? page[property] : [];
    if (!Array.isArray(rows) || (other ? page.connections : page.otherContacts)) throw incomplete();
    const total = other ? page.totalSize : page.totalItems ?? page.totalPeople;
    if (total !== undefined) {
      if (!Number.isInteger(total) || (expected !== undefined && expected !== total)) throw incomplete();
      expected = total;
    }
    for (const row of rows) {
      if (typeof row.resourceName !== 'string' || !row.resourceName) throw new Error();
      // connections.list caps each array at 100. A truncated card could hide
      // a collision during the final duplicate check.
      if (forUpdate && (row.phoneNumbers?.length >= 100 || row.emailAddresses?.length >= 100))
        throw fail('A large Google contact prevents a full comparison. Review the change in Google Contacts.');
      const card = googleCard(row, other);
      if (cards.has(card.id) && JSON.stringify(cards.get(card.id)) !== JSON.stringify(card)) throw incomplete();
      cards.set(card.id, card);
    }
    const next = page.nextPageToken;
    if (!next) {
      if (expected !== undefined && cards.size !== expected) throw incomplete();
      return [...cards.values()];
    }
    if (typeof next !== 'string' || pages.has(next) || pages.size >= 150) throw incomplete();
    pages.add(next);
    endpoint.searchParams.set('pageToken', next);
  }
}

// An older grant has no email scope. Compare the entire saved address book
// (including the Google resource identifiers) before hiding an equivalent copy.
// Neither display names nor the number of contacts can establish ownership.
function sameBook(old, saved) {
  if (old.length < 3 || old.length !== saved.length) return false;
  const byId = new Map(saved.map(c => [c.id, c]));
  const values = c => JSON.stringify([c.name, [...c.numbers].sort(), [...c.emails].sort()]);
  for (const card of old) {
    const match = byId.get(card.id);
    if (!match || !/^people\/[^/]+$/.test(card.id) || card.other ||
        !Array.isArray(card.numbers) || !Array.isArray(card.emails) ||
        values(card) !== values(match)) return false;
    byId.delete(card.id);
  }
  return !byId.size;
}

// Windows can lose the key of a protected file. Keep the file for support and
// make room for a new one, only when the owner chooses to replace it.
function setAside(file) {
  let stamp = Date.now();
  while (fs.existsSync(file + '.unreadable-' + stamp)) stamp++;
  fs.renameSync(file, file + '.unreadable-' + stamp);
}

// Keep credentials, identity checks and the write journal in the main process.
// Store no address book snapshots on disk. The original phone vault stays independent.
function createBooks({ home, settings, safeStorage, shell, fetchImpl = fetch, legacy, pickClient, signIn = auth.startLoopback }) {
  const file = path.join(home, 'contact-books.bin');
  const cache = new Map();
  let working = false, session, cancelled = false;
  const client = () => settings.read().gmailClientId || '';
  const secret = () => {
    const enc = settings.read().gmailClientSecretEnc;
    return enc ? safeStorage.decryptString(Buffer.from(enc, 'base64')) : '';
  };
  const active = b => b.separate === true || b.clientId === client();
  function checkClient(book) {
    if (!book.clientId || !active(book)) throw fail('Google setup changed. Connect again.');
    if (!safeStorage.isEncryptionAvailable()) throw fail('Windows secure storage is unavailable.');
  }
  function read() {
    if (!fs.existsSync(file)) return [];
    const sealed = fs.readFileSync(file);
    let vault;
    try { vault = JSON.parse(safeStorage.decryptString(sealed)); }
    catch { throw Object.assign(fail(vaultError), { damaged: safeStorage.isEncryptionAvailable() }); }
    if (vault.version !== 1 || !Array.isArray(vault.books)) throw new Error();
    return vault.books;
  }
  function save(books, book, damaged = false) {
    checkClient(book);
    const value = safeStorage.encryptString(JSON.stringify({ version: 1, books }));
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, value, { mode: 0o600, flush: true });
    if (damaged) setAside(file);
    fs.renameSync(tmp, file);
  }
  function update(book, fields) {
    const books = read();
    const index = books.findIndex(b => b.id === book.id && b.clientId === book.clientId && b.sub === book.sub);
    if (index < 0) throw fail('Reconnect this account first.');
    books[index] = { ...books[index], ...fields };
    save(books, book);
    Object.assign(book, books[index]);
  }
  async function identity(accessToken, signal) {
    const response = await fetchImpl(IDENTITY, { method: 'GET', redirect: 'error', headers: headers(accessToken), signal: timeout(signal) });
    const user = response.ok && await auth.readJson(response);
    if (typeof user.sub !== 'string' || !user.sub || user.sub.length > 255 || user.email_verified !== true || !email(user.email)) {
      throw fail('Google could not verify this account. Allow email address access and reconnect.');
    }
    return { sub: user.sub, email: email(user.email) };
  }
  async function access(book) {
    checkClient(book);
    if (book.expiresAt > Date.now() + 60000) return book.accessToken;
    if (!book.refreshToken) throw fail('Reconnect this Google account.');
    const clientSecret = book.separate ? book.clientSecret : secret();
    const tokens = await auth.tokenRequest({ client_id: book.clientId, grant_type: 'refresh_token',
      refresh_token: book.refreshToken, ...(clientSecret && { client_secret: clientSecret }) },
      { contacts: true, fetchImpl }).catch(() => { throw fail('Google access expired. Reconnect this account.'); });
    const who = await identity(tokens.accessToken);
    if (who.sub !== book.sub || who.email !== book.email) throw fail('The Google account changed. Reconnect to verify it.');
    update(book, { ...tokens, refreshToken: tokens.refreshToken || book.refreshToken });
    return tokens.accessToken;
  }
  async function connect({ other = false, loginHint = '', separate = false }, reconnect = false) {
    cancelled = false;
    if (loginHint && !email(loginHint)) throw fail('Check your Google account email address.');
    if (!safeStorage.isEncryptionAvailable()) throw fail('Windows secure storage is unavailable.');
    // A list that can never be opened again does not block a deliberate new link.
    let damaged;
    const linked = () => {
      damaged = false;
      try { return read(); } catch (e) {
        if (reconnect || !e.damaged) throw e;
        damaged = true;
        return [];
      }
    };
    const previous = loginHint && linked().find(b => b.email === email(loginHint) && active(b));
    if (reconnect && !previous) throw fail('Choose a connected Google account first.');
    // Only the main process may supply the Desktop client. Do not accept
    // credentials, filenames or endpoints in the renderer's request.
    let connection;
    if (separate === true && !reconnect) {
      if (!pickClient) throw fail('Open WhatsBackUp on your PC to choose a Google Desktop client.');
      const selected = await pickClient();
      if (cancelled || !selected) throw fail('Google sign-in was cancelled.');
      const { clientId, clientSecret = '' } = selected;
      if (typeof clientId !== 'string' || !/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId) ||
          typeof clientSecret !== 'string' || clientSecret.length > 4096) throw fail('Choose a valid Google Desktop client file.');
      connection = { separate: true, clientId, clientSecret };
    } else if (previous?.separate) {
      connection = { separate: true, clientId: previous.clientId, clientSecret: previous.clientSecret };
    } else {
      connection = { clientId: client() };
    }
    const { clientId } = connection;
    if (!clientId) throw fail('Set up your Google desktop connection in Sources & imports first.');
    checkClient(connection);
    session = await signIn({ clientId, clientSecret: connection.separate ? connection.clientSecret : secret(),
      contacts: true, account: true, other: other === true,
      loginHint: email(loginHint), fetchImpl, onTokens: async (tokens, signal) => {
        checkClient(connection);
        if (tokens.clientId !== clientId || !tokens.accessToken || !tokens.scope?.split(/\s+/).includes(auth.CONTACTS_SCOPE)) {
          throw fail('Allow Google Contacts access to connect this account.');
        }
        const who = await identity(tokens.accessToken, signal);
        if (loginHint && who.email !== email(loginHint)) throw fail('You selected a different account. Choose the requested Google address.');
        if (other === true && !tokens.scope.split(/\s+/).includes(auth.OTHER_CONTACTS_SCOPE)) {
          throw fail('Google did not allow Other contacts. Grant access or connect with Other contacts off.');
        }
        const books = linked();
        // A link from an earlier Google setup is hidden and cannot be removed by
        // hand. The same verified account takes it over, with its write journal.
        const match = books.find(b => b.clientId === clientId && !!b.separate === !!connection.separate && b.sub === who.sub) ||
          books.find(b => !active(b) && b.sub === who.sub);
        if (books.some(b => b !== match && active(b) && (b.email === who.email || b.sub === who.sub)) ||
            (previous && previous.id !== match?.id)) {
          throw fail('This email belongs to a different linked Google account. Check your accounts first.');
        }
        const refreshToken = tokens.refreshToken || match?.refreshToken;
        if (!refreshToken) throw fail('Google did not grant offline access. Reconnect and allow access.');
        const book = { ...tokens, ...who, ...connection, refreshToken, id: match?.id || crypto.randomUUID(), linkId: match?.linkId,
          attempted: match?.attempted || [], other: other === true };
        signal?.throwIfAborted();
        if (cancelled) throw fail('Google sign-in was cancelled.');
        save([...books.filter(b => b !== match), book], book, damaged);
        cache.delete(book.id);
      } });
    try {
      if (cancelled) throw fail('Google sign-in was cancelled.');
      const url = new URL(session.authUrl);
      if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth') throw new Error();
      await shell.openExternal(url.href);
      await session.result;
    } catch (e) { throw fail(e.display || 'Google sign-in did not finish. Check Contacts permissions and try again.'); }
    finally { session.cancel(); session = null; }
  }

  async function sources(legacyEmail) {
    const primary = await legacy?.request('state');
    const oldEmail = email(primary?.email) || email(legacyEmail);
    let books = [];
    const errors = primary?.error ? [{ accountId: 'legacy', error: primary.error }] : [];
    // The phone, WhatsApp and older sources stay available. Any error in this
    // list keeps contacts from being copied.
    try { books = read().filter(active); } catch { errors.push({ accountId: 'google', error: vaultError }); }
    // A matched grant upgrades the read path. Preserve the 'legacy' destination
    // and its existing write journal. Never infer an identity from account order.
    const match = primary?.connected && oldEmail && books.find(b => b.email === oldEmail);
    const linkId = primary?.connected && primary.auto === false && !oldEmail &&
      typeof primary.linkId === 'string' && primary.linkId;
    const parked = linkId && books.find(b => b.linkId === linkId);
    const rows = books.filter(b => b !== match).map(book => ({ book, parked: book === parked, account: {
      id: book.id, email: book.email, legacy: false, other: book.other, ...(book.separate && { separate: true }) } }));
    if (primary?.connected && !parked) rows.unshift({ book: match, account: {
      id: 'legacy', email: oldEmail, legacy: true, other: !!match?.other } });
    const compareId = linkId && !parked && books.length && !books.some(b => b.linkId) && linkId;
    return { rows, errors, accounts: rows.map(r => r.account), compareId };
  }
  async function state() {
    const { accounts, errors } = await sources();
    return { configured: !!client() || accounts.some(a => a.separate), accounts, errors, working };
  }
  async function list(refresh) {
    const cards = [], matches = [];
    let current = await sources();
    let old;
    if (current.rows.some(r => r.account.legacy && !r.book)) {
      if (current.compareId) refresh = true; // Compare fresh, complete lists from both grants.
      old = await legacy.request('cards', { refresh });
      if (old.email) current = await sources(old.email);
    }
    const { rows, errors, accounts, compareId } = current;
    for (const { account, book } of rows) {
      const accountId = account.id;
      const append = items => {
        for (const c of items) {
          const id = cardId(accountId, c);
          cards.push({ id, accountId, name: c.name, numbers: c.numbers, emails: c.emails, other: !!c.other });
        }
      };
      try {
        if (!book) {
          if (old?.error || !old?.cards) throw fail(old?.error || 'Reconnect Google Contacts.');
          append(old.cards);
          continue;
        }
        const cached = cache.get(book.id);
        if (!refresh && cached?.until > Date.now()) { append(cached.items); continue; }
        cache.delete(book.id);
        const token = await access(book);
        const saved = await readPeople(token, false, fetchImpl);
        if (compareId && old?.cards && sameBook(old.cards, saved)) matches.push(book);
        append(saved);
        const other = book.other ? await readPeople(token, true, fetchImpl) : [];
        append(other);
        cache.set(book.id, { items: saved.concat(other), until: Date.now() + 15 * 60000 });
      } catch (e) { errors.push({ accountId, error: e.display || 'Could not read the address book. Refresh to retry.' }); }
    }
    if (compareId && matches.length === 1 && !errors.length) {
      const latest = await sources();
      if (latest.compareId === compareId) {
        update(matches[0], { linkId: compareId });
        return { accounts: accounts.filter(a => !a.legacy), cards: cards.filter(c => c.accountId !== 'legacy'), errors };
      }
    }
    return { accounts, cards, errors };
  }
  // A lost reply must also prevent the automatic copy job from creating a
  // second contact with a number that was just added to an existing card.
  function reserve(book, keys) {
    if (keys.some(k => book.attempted.includes(k))) throw fail('Already submitted. Check Google Contacts before adding again.');
    update(book, { attempted: [...book.attempted, ...keys] });
    return () => update(book, { attempted: book.attempted.filter(k => !keys.includes(k)) });
  }
  async function add({ book, account }, input) {
    const card = checkedCard(input);
    if (book) cache.delete(book.id);
    if (account.legacy) return legacy.request('addCard', card);
    const token = await access(book);
    // Fetch live saved contacts, including all pages. Other contacts are
    // suggestions only and may be explicitly promoted into the saved book.
    const saved = await readPeople(token, false, fetchImpl);
    const keys = [...card.numbers, ...card.emails];
    const overlap = saved.filter(c => c.numbers.some(n => keys.includes(directory.normalize(n))) ||
      c.emails.some(e => keys.includes(e)));
    if (overlap.length) {
      const [one] = overlap;
      if (overlap.length === 1 && keys.every(k => one.numbers.includes(k) || one.emails.includes(k)) &&
          (!one.name || folded(one.name) === folded(card.name))) return { existing: true };
      throw fail('A saved contact already uses these details. Review it in Google Contacts.');
    }
    if (saved.some(c => c.name && folded(c.name) === folded(card.name))) throw fail('A contact with this name exists. Review it in Google Contacts.');
    return postCard({ accessToken: token, fetchImpl, ...card, onRefused: reserve(book, keys) });
  }
  async function enrich({ book, account }, { expected, numbers = [], emails = [] }) {
    if (!book || account.legacy || !email(account.email) || !book.sub) throw fail('Choose a verified Google account first.');
    const changed = () => fail('The Google contact changed or needs review. Refresh and compare again.');
    if (!expected?.id || expected.other || (expected.accountId != null && expected.accountId !== account.id) ||
        !Array.isArray(expected.numbers) || !Array.isArray(expected.emails)) throw changed();
    const before = checkedCard(expected);
    const extra = checkedCard({ name: expected.name, numbers, emails });
    const after = { name: before.name, numbers: before.numbers.concat(extra.numbers), emails: before.emails.concat(extra.emails) };
    const keys = [...extra.numbers, ...extra.emails];
    if (!sameDetails(before, expected) || after.numbers.length > 50 || after.emails.length > 50 ||
        keys.some(k => before.numbers.includes(k) || before.emails.includes(k))) throw changed();

    // Resolve only an opaque ID in this account's fresh saved book. Never use
    // a caller-provided Google resource name or update an Other contact.
    cache.delete(book.id);
    const token = await access(book);
    const saved = await readPeople(token, false, fetchImpl, { forUpdate: true });
    const target = saved.find(c => cardId(account.id, c) === expected.id);
    if (!target || !/^people\/[A-Za-z0-9_-]+$/.test(target.id) || target.id === 'people/me' ||
        !sameDetails(target, before)) throw changed();
    if (saved.some(c => c !== target && (folded(c.name) === folded(before.name) ||
        c.numbers.some(n => after.numbers.includes(n)) || c.emails.some(e => after.emails.includes(e))))) {
      throw fail('Another saved contact matches these details. Review it in Google Contacts.');
    }
    const endpoint = new URL(PEOPLE + target.id);
    endpoint.searchParams.set('personFields', 'metadata,' + CONTACT_FIELDS);
    endpoint.searchParams.set('sources', 'READ_SOURCE_TYPE_CONTACT');
    const read = await fetchImpl(endpoint.href, { method: 'GET', headers: headers(token), signal: timeout(), redirect: 'error' });
    const person = read.ok && await auth.readJson(read);
    const sources = person?.metadata?.sources;
    const source = sources?.[0];
    if (person?.resourceName !== target.id || person.metadata?.deleted || person.error ||
        !Array.isArray(sources) || sources.length !== 1 || source?.type !== 'CONTACT' ||
        typeof source.id !== 'string' || !source.id.trim() || typeof source.etag !== 'string' || !source.etag.trim() ||
        !Array.isArray(person.names) || person.names.length !== 1 || !sameDetails(googleCard(person), before)) throw changed();

    // Google replaces each masked array. Start with the complete fresh fields
    // (including custom labels and primary flags) and guard the PATCH with the
    // CONTACT source etag. No names, notes or unrelated fields in the mask.
    const fields = {};
    for (const [field, values] of [['phoneNumbers', extra.numbers], ['emailAddresses', extra.emails]]) {
      if (!values.length) continue;
      const existing = person[field] ?? [];
      if (person[field] === null) throw changed();
      if (existing.length + values.length > 50 || existing.some(item => {
        const origin = item.metadata?.source;
        return typeof item.value !== 'string' || !item.value.trim() ||
          !(field === 'phoneNumbers' ? phoneValue(item) : email(item.value)) ||
          (origin && (origin.type !== 'CONTACT' || origin.id !== source.id));
      })) throw changed();
      fields[field] = existing.concat(values.map(value => ({ value })));
    }
    endpoint.pathname += ':updateContact';
    endpoint.searchParams.set('updatePersonFields', Object.keys(fields).join(','));
    const release = reserve(book, keys);
    try {
      const response = await fetchImpl(endpoint.href, {
        method: 'PATCH', redirect: 'error', signal: timeout(),
        headers: { ...headers(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ resourceName: target.id, metadata: { sources }, ...fields }),
      });
      if (refused(response.status)) {
        release();
        if (response.status === 401 || response.status === 403) throw fail('Allow contact editing by reconnecting Google Contacts.');
        if (response.status === 429) throw fail('Google is busy. Review the changes again later.');
        throw changed();
      }
      const result = response.ok && await auth.readJson(response);
      if (result?.resourceName !== target.id || result.error || result.metadata?.deleted ||
          !sameDetails(googleCard(result), after)) throw new Error();
      for (const field of Object.keys(fields)) {
        // Normalized values alone cannot confirm that a labelled copy survived.
        if (result[field]?.length !== fields[field].length || (person[field] || []).some(old =>
          !result[field].some(item => item.value === old.value && (!old.type || old.type === item.type) &&
            (!old.metadata?.sourcePrimary || item.metadata?.sourcePrimary)))) throw new Error();
      }
      return { updated: true };
    } catch (e) { return { error: e.display || 'Check Google Contacts to verify which details were saved.' }; }
  }
  async function request(action, input = {}) {
    if (action === 'cancel') { cancelled = true; session?.cancel(); return { cancelled: true }; }
    if (action === 'state') {
      try { return await state(); } catch { return { error: vaultError }; }
    }
    if (working) return { error: 'Contacts are busy. Try again shortly.' };
    working = true;
    try {
      if (action === 'list') return await list(input.refresh === true);
      if (action === 'connect' || action === 'reconnect') await connect(input, action === 'reconnect');
      else {
        const { rows, errors } = await sources();
        if (action === 'enrich' && errors.length) throw fail('Refresh your Google accounts before updating contacts.');
        const row = rows.find(r => r.account.id === input.accountId);
        if (!row) throw fail('Choose a connected Google account first.');
        if (action === 'add') return await add(row, input);
        if (action === 'enrich') return await enrich(row, input);
        if (action !== 'disconnect') throw fail('Unknown contacts action.');
        if (row.account.legacy || row.parked) {
          const disconnected = await legacy.request('disconnect', row.parked ? { linkId: row.book.linkId } : {});
          if (disconnected.error) return disconnected;
        }
        if (row.book) {
          save(read().filter(b => b.id !== row.book.id), row.book);
          cache.delete(row.book.id);
        }
      }
      return { ...await state(), working: false };
    } catch (e) { return { error: e.display || 'Google Contacts unavailable. Check your connection and try again.' }; }
    finally { working = false; }
  }
  return { request };
}
module.exports = { createBooks, postCard, readPeople, refused, setAside };

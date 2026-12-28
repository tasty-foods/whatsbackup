'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const auth = require('../src/google-photos/picker-auth');
const { createBooks, postCard, readPeople } = require('../electron/contact-books');

const CLIENT = 'desktop.apps.googleusercontent.com';
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const contact = (id, name, phone, addr) => ({ resourceName: 'people/' + id, names: [{ displayName: name }],
  phoneNumbers: phone ? [{ value: phone }] : [], emailAddresses: addr ? [{ value: addr }] : [] });

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-books-'));
  t.after(() => {
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    assert.ok(path.basename(home).startsWith('wb-books-'));
    fs.rmSync(home, { force: true, recursive: true });
  });
  const f = { home, client: CLIENT, user: 'one', verified: true, auths: [], grants: [], reads: [], writes: [], oldCalls: [], old: null, pages: {} };
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(Buffer.from(value).toString('base64')),
    decryptString: bytes => Buffer.from(bytes.toString(), 'base64').toString(),
  };
  const shell = { openExternal: async href => {
    const params = new URL(href).searchParams;
    f.auths.push(params);
    const callback = new URL(params.get('redirect_uri'));
    assert.equal(callback.hostname, '127.0.0.1');
    callback.searchParams.set('state', params.get('state'));
    callback.searchParams.set('code', f.user);
    const response = await fetch(callback);
    await response.text();
  } };
  const legacy = { request: async (action, input) => {
    f.oldCalls.push({ action, input });
    if (action === 'state') return { connected: !!f.old, email: f.old || '', linkId: f.linkId, auto: !!f.auto };
    if (action === 'cards') return { cards: f.legacyCards || [{ id: 'old-1', name: 'Old', numbers: ['+3225551234'], emails: [] }], email: f.old };
    if (action === 'disconnect') { f.old = null; return { connected: false }; }
    if (action === 'addCard') return { added: true };
    throw new Error(action);
  } };
  const fetchImpl = async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url === auth.TOKEN_URL) {
      const posted = new URLSearchParams(options.body);
      f.grants.push(posted);
      const who = posted.get('code') || posted.get('refresh_token').slice(8);
      return json({ access_token: 'access-' + who, token_type: 'Bearer', expires_in: f.expires ?? 3600,
        scope: f.scope || f.auths.at(-1).get('scope'), refresh_token: 'refresh-' + who });
    }
    const who = options.headers.Authorization.slice('Bearer access-'.length);
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return json({ sub: f.sub || who, email_verified: f.verified, email: f.identity || who + '@example.org' });
    }
    const endpoint = new URL(url);
    assert.equal(endpoint.hostname, 'people.googleapis.com');
    if (options.method === 'POST') {
      assert.equal(endpoint.pathname, '/v1/people:createContact');
      f.writes.push({ who, body: JSON.parse(options.body) });
      if (f.lost) throw new Error('secret network message');
      return json({ resourceName: 'people/new' });
    }
    if (f.person && endpoint.pathname.startsWith('/v1/people/') && endpoint.pathname !== '/v1/people/me/connections') {
      if (options.method === 'PATCH') {
        const body = JSON.parse(options.body);
        f.writes.push({ who, endpoint, body });
        if (f.lost) throw new Error('secret network message');
        return json(f.response ?? { ...f.person, ...body }, f.status);
      }
      f.lookups.push({ who, endpoint, method: options.method });
      return json(f.person);
    }
    const other = endpoint.pathname === '/v1/otherContacts';
    if (!other) assert.equal(endpoint.pathname, '/v1/people/me/connections');
    assert.equal(endpoint.searchParams.get(other ? 'readMask' : 'personFields'), 'names,phoneNumbers,emailAddresses');
    const page = Number(endpoint.searchParams.get('pageToken') || 0);
    f.reads.push({ who, page, other });
    if ((other && f.denyOther) || f.deny === who) return json({ error: 'secret' }, 403);
    const pages = f.pages[who + (other ? '-other' : '')] || [[]];
    return json({ [other ? 'otherContacts' : 'connections']: pages[page],
      nextPageToken: f.loop ? '1' : pages[page + 1] && String(page + 1) });
  };
  const options = { home, settings: { read: () => ({ gmailClientId: f.client }) }, fetchImpl, safeStorage, shell, legacy };
  f.restart = (overrides = {}) => { f.request = createBooks({ ...options, ...overrides }).request; };
  f.restart();
  return f;
}

test('two accounts share no credentials, page independently and opt in to Other contacts per account', async t => {
  const f = fixture(t);
  f.pages.one = [[contact(1, 'A', '+32 2 555 1234')], [contact(2, 'B', null, 'B@example.org')]];
  f.pages.two = [[contact(1, 'C', '+32 3 555 5678', 'c@example.org')]];
  f.pages['two-other'] = [[contact(2, '', null, 'd@example.org')]];
  const first = await f.request('connect', { loginHint: 'One@example.org' });
  assert.equal(first.accounts.length, 1);
  assert.equal(f.auths[0].get('prompt'), 'select_account consent');
  assert.equal(f.auths[0].get('login_hint'), 'one@example.org');
  assert.deepEqual(f.auths[0].get('scope').split(' '), ['openid', 'email', auth.CONTACTS_SCOPE]);
  f.user = 'two';
  const both = await f.request('connect', { other: true });
  assert.deepEqual(both.accounts.map(a => [a.email, a.other]), [['one@example.org', false], ['two@example.org', true]]);
  assert.ok(f.auths[1].get('scope').includes(auth.OTHER_CONTACTS_SCOPE));
  f.restart();
  const result = await f.request('list');
  assert.deepEqual(result.errors, []);
  assert.equal(result.cards.length, 4);
  assert.equal(new Set(result.cards.map(c => c.id)).size, 4);
  assert.equal(result.cards[0].numbers[0], '+3225551234');
  assert.equal(result.cards[1].emails[0], 'b@example.org');
  assert.equal(result.cards[3].other, true);
  assert.equal(result.cards[3].accountId, both.accounts[1].id);
  assert.equal(f.reads.some(r => r.who === 'one' && r.other), false);
  assert.doesNotMatch(JSON.stringify(result), /access-|refresh-|sub"/);
  assert.doesNotMatch(fs.readFileSync(path.join(f.home, 'contact-books.bin'), 'utf8'), /access-|refresh-|@example/);
  await f.request('list');
  assert.equal(f.reads.length, 4);
  f.denyOther = true;
  const partial = await f.request('list', { refresh: true });
  assert.equal(partial.cards.length, 3);
  assert.match(partial.errors[0].error, /Other contacts/);
  assert.equal(partial.errors[0].accountId, both.accounts[1].id);
  f.deny = 'one';
  const denied = await f.request('list', { refresh: true });
  assert.match(denied.errors[0].error, /People API/);
  assert.equal(denied.cards.length, 1);
  assert.deepEqual((await f.request('disconnect', { accountId: both.accounts[1].id })).accounts, first.accounts);
  assert.equal(f.writes.length, 0);
});

test('upgrading a verified legacy address preserves its stable destination and write journal', async t => {
  const f = fixture(t);
  f.old = 'one@example.org';
  const prior = await f.request('list');
  assert.equal(prior.cards[0].accountId, 'legacy');
  assert.equal(prior.accounts[0].email, f.old);
  const upgraded = await f.request('connect', { other: true });
  assert.deepEqual(upgraded.accounts, [{ id: 'legacy', email: f.old, other: true, legacy: true }]);
  f.pages.one = [[contact(1, 'Updated', null, 'saved@example.org')]];
  assert.equal((await f.request('list')).cards[0].name, 'Updated');
  assert.deepEqual(await f.request('add', { accountId: 'legacy', name: 'New', emails: ['New@Example.org'] }), { added: true });
  assert.equal(f.oldCalls.at(-1).action, 'addCard');
  assert.deepEqual(f.oldCalls.at(-1).input.emails, ['new@example.org']);
  assert.equal(f.writes.length, 0);
  assert.deepEqual((await f.request('disconnect', { accountId: 'legacy' })).accounts, []);
  assert.equal(f.old, null);
});

test('wrong, unverified or conflicting identities and partial permissions cannot overwrite a grant', async t => {
  const f = fixture(t);
  assert.match((await f.request('connect', { loginHint: 'elsewhere@example.org' })).error, /different account/);
  f.verified = false;
  assert.match((await f.request('connect')).error, /verify/);
  f.verified = true;
  f.scope = auth.CONTACTS_SCOPE;
  assert.match((await f.request('connect', { other: true })).error, /Other contacts/);
  assert.deepEqual((await f.request('state')).accounts, []);
  const initial = await f.request('connect');
  f.sub = 'other-sub';
  assert.match((await f.request('connect')).error, /different linked/);
  assert.deepEqual((await f.request('state')).accounts, initial.accounts);
  f.client = 'another.apps.googleusercontent.com';
  assert.deepEqual((await f.request('state')).accounts, []);
  f.client = CLIENT;
  assert.deepEqual((await f.request('state')).accounts, initial.accounts);
});

function unidentified(f) {
  f.old = 'unknown';
  f.linkId = 'initial-vault';
  f.legacyCards = [1, 2, 3].map(id => ({ id: 'people/' + id, name: 'Person ' + id, numbers: [], emails: ['p' + id + '@example.org'] }));
  f.pages.one = [[1, 2, 3].map(id => contact(id, 'Person ' + id, null, 'p' + id + '@example.org')).reverse()];
}

test('an exact whole-book match parks only the matching old vault without moving writes', async t => {
  const f = fixture(t);
  unidentified(f);
  f.pages['one-other'] = [[contact(42, 'Suggestion', null, 'email@example.org')]];
  const initial = await f.request('connect', { other: true });
  const verified = initial.accounts.find(a => !a.legacy);
  assert.equal(initial.accounts.length, 2);
  const now = await f.request('list');
  assert.deepEqual(now.accounts, [verified]);
  assert.equal(now.cards.length, 4);
  assert.ok(now.cards.every(c => c.accountId === verified.id));
  assert.equal(f.writes.length, 0);
  f.restart();
  assert.deepEqual((await f.request('state')).accounts, [verified]);
  assert.deepEqual((await f.request('connect')).accounts, [{ ...verified, other: false }]);
  const newCard = { name: 'New', emails: ['new@example.org'] };
  assert.match((await f.request('add', { ...newCard, accountId: 'legacy' })).error, /Choose/);
  assert.deepEqual(await f.request('add', { ...newCard, accountId: verified.id }), { added: true });
  assert.equal(f.writes.length, 1);
  assert.equal(f.oldCalls.filter(o => o.action === 'addCard').length, 0);
  f.linkId = 'replacement-vault';
  assert.equal((await f.request('list')).accounts.length, 2);
  f.linkId = 'initial-vault';
  assert.deepEqual((await f.request('disconnect', { accountId: verified.id })).accounts, []);
  assert.deepEqual(f.oldCalls.find(o => o.action === 'disconnect').input, { linkId: 'initial-vault' });
});

test('names, counts, partial lists or ambiguous matches cannot hide an unidentified connection', async t => {
  const f = fixture(t);
  const accountId = (await f.request('connect')).accounts[0].id;
  for (const change of [
    () => { f.legacyCards[0].id = 'people/999'; },
    () => { f.legacyCards[0].emails = ['different@example.org']; },
    () => { f.legacyCards[0].name = 'changed'; },
    () => { f.legacyCards.push(f.legacyCards[0]); },
    () => { f.legacyCards.pop(); f.pages.one[0].shift(); },
    () => { f.linkId = undefined; },
    () => { f.auto = true; },
  ]) {
    unidentified(f);
    change();
    assert.equal((await f.request('list', { refresh: true })).accounts.length, 2);
  }
  f.auto = false;
  f.user = 'two';
  f.pages.two = f.pages.one;
  await f.request('connect');
  assert.equal((await f.request('list')).accounts.length, 3);
  f.deny = 'two';
  assert.equal((await f.request('list')).accounts.length, 3);
  assert.equal((await f.request('disconnect', { accountId })).accounts.length, 2);
  assert.equal(f.oldCalls.filter(o => o.action === 'disconnect').length, 0);
});

test('live duplicate checks cover later pages, conflicting fields, stale reads and lost POST responses', async t => {
  const f = fixture(t);
  f.pages.one = [[], [contact(1, 'Existing', '+32 2 555 1234', 'user@example.org')]];
  const accountId = (await f.request('connect')).accounts[0].id;
  const add = (name, numbers = [], emails = []) => f.request('add', { accountId, name, numbers, emails });
  assert.deepEqual(await add('Existing', ['003225551234']), { existing: true });
  assert.deepEqual(await add('Existing', [], ['User@example.org']), { existing: true });
  assert.match((await add('Different', ['+3225551234'])).error, /already/);
  assert.match((await add('Existing', ['+3225551235'])).error, /name/);
  assert.match((await add('Existing', ['+3225551234'], ['other@example.org'])).error, /already/);
  assert.match((await add('New', ['123'])).error, /Check/);
  assert.match((await add('New', [], ['bad address'])).error, /Check/);
  assert.equal(f.writes.length, 0);
  f.lost = true;
  assert.match((await add('New', ['+3225551235'], ['TEST@example.org'])).error, /verify/);
  assert.deepEqual(f.writes[0], { who: 'one', body: { names: [{ givenName: 'New' }],
    phoneNumbers: [{ value: '+3225551235' }], emailAddresses: [{ value: 'test@example.org' }] } });
  f.restart();
  assert.equal((await f.request('connect')).accounts[0].id, accountId);
  assert.match((await add('New', ['+3225551235'])).error, /submitted/);
  assert.match((await add('New', [], ['test@example.org'])).error, /submitted/);
  assert.equal(f.writes.length, 1);
  f.lost = false;
  assert.deepEqual(await add('Email only', [], ['new@example.org']), { added: true });
  assert.deepEqual(f.writes[1].body, { names: [{ givenName: 'Email only' }], emailAddresses: [{ value: 'new@example.org' }] });
  assert.match((await add('New', [], ['new@example.org'])).error, /submitted/);
  f.loop = true;
  assert.match((await add('Another', ['+3225551236'])).error, /incomplete/);
  assert.equal(f.writes.length, 2);
});

test('token refresh rejects a mismatched identity and never attempts to create in that account', async t => {
  const f = fixture(t);
  f.expires = 60;
  const accountId = (await f.request('connect')).accounts[0].id;
  f.sub = 'different';
  assert.match((await f.request('list')).errors[0].error, /changed/);
  assert.match((await f.request('add', { accountId, name: 'New', emails: ['test@example.org'] })).error, /changed/);
  assert.equal(f.writes.length, 0);
  f.sub = 'one';
  assert.deepEqual((await f.request('list')).errors, []);
});

async function existingContact(t, { create = false } = {}) {
  const f = fixture(t);
  const accountId = (await f.request('connect')).accounts[0].id;
  if (create) {
    assert.deepEqual(await f.request('add', { accountId, name: 'Mia', numbers: ['+3225551234'], emails: ['mia@example.org'] }),
      { added: true });
    f.writes.length = 0;
  }
  const source = { type: 'CONTACT', id: '42', etag: 'current-version' };
  const saved = contact('c42', 'Mia', '+32 2 555 1234', 'Mia@Example.org');
  f.pages.one = [[], [saved]];
  f.person = { ...structuredClone(saved), metadata: { sources: [source] }, etag: 'person-version' };
  Object.assign(f.person.phoneNumbers[0], { type: 'Reception', metadata: { source, sourcePrimary: true } });
  Object.assign(f.person.emailAddresses[0], { type: 'work', metadata: { source, sourcePrimary: true } });
  const expected = (await f.request('list')).cards[0];
  f.lookups = [];
  f.enrich = (input = {}) => f.request('enrich', { accountId, expected, numbers: ['+3225551235'], ...input });
  return { f, expected, saved };
}

test('enrichment appends to raw Google fields with the latest contact etag and leaves all other fields out of the mask', async t => {
  const { f, expected, saved } = await existingContact(t, { create: true });
  assert.doesNotMatch(expected.id, /people/);
  assert.deepEqual(await f.enrich({ emails: ['MORE@EXAMPLE.ORG'] }), { updated: true });
  assert.equal(f.lookups.length, 1);
  assert.equal(f.lookups[0].method, 'GET');
  assert.equal(f.lookups[0].endpoint.pathname, '/v1/people/c42');
  assert.equal(f.writes.length, 1);
  const { who, endpoint, body } = f.writes[0];
  assert.equal(who, 'one');
  for (const url of [f.lookups[0].endpoint, endpoint]) {
    assert.equal(url.searchParams.get('sources'), 'READ_SOURCE_TYPE_CONTACT');
    assert.equal(url.searchParams.get('personFields'), 'metadata,names,phoneNumbers,emailAddresses');
  }
  assert.equal(endpoint.pathname, '/v1/people/c42:updateContact');
  assert.equal(endpoint.searchParams.get('updatePersonFields'), 'phoneNumbers,emailAddresses');
  assert.deepEqual(body, { resourceName: 'people/c42', metadata: f.person.metadata,
    phoneNumbers: [...f.person.phoneNumbers, { value: '+3225551235' }],
    emailAddresses: [...f.person.emailAddresses, { value: 'more@example.org' }] });
  saved.phoneNumbers = body.phoneNumbers;
  saved.emailAddresses = body.emailAddresses;
  const refreshed = (await f.request('list')).cards[0];
  assert.deepEqual(refreshed.numbers, ['+3225551234', '+3225551235']);
  assert.deepEqual(refreshed.emails, ['mia@example.org', 'more@example.org']);
  assert.deepEqual(await f.enrich({ expected: refreshed, numbers: [], emails: ['new@example.org'] }), { error:
    'The Google contact changed or needs review. Refresh and compare again.' });
  f.person = { ...f.person, ...body };
  assert.deepEqual(await f.enrich({ expected: refreshed, numbers: [], emails: ['new@example.org'] }), { updated: true });
  assert.equal(f.writes[1].endpoint.searchParams.get('updatePersonFields'), 'emailAddresses');
  assert.ok(!('phoneNumbers' in f.writes[1].body));
});

test('enrichment refuses stale, unsafe, cross-account or ambiguous targets before writing anything', async t => {
  const { f, expected, saved } = await existingContact(t);
  for (const invalid of [
    { expected: undefined }, { expected: { ...expected, id: 'people/c42' } }, { expected: { ...expected, other: true } },
    { expected: { ...expected, accountId: 'different' } }, { expected: { ...expected, name: 'Other' } },
    { expected: { ...expected, emails: [] } }, { numbers: ['not a number'] }, { numbers: ['+3225551234'] },
    { numbers: [], emails: ['bad'] }, { numbers: [] },
  ]) assert.ok((await f.enrich(invalid)).error);
  f.old = 'old@example.org';
  assert.match((await f.enrich({ accountId: 'legacy' })).error, /verified/);
  f.old = null;
  f.user = 'two';
  const second = (await f.request('connect')).accounts[1].id;
  f.pages.two = f.pages.one;
  assert.ok((await f.enrich({ accountId: second, expected: { ...expected, accountId: second } })).error);
  for (const next of [
    contact('c43', 'Other', '+32 2 555 1235'), contact('c44', 'Other', null, 'More@example.org'),
    contact('c45', 'MIA', '+3225551236'), contact('c46', 'Other', null, 'mia@example.org'),
  ]) {
    f.pages.one.push([next]);
    assert.match((await f.enrich({ emails: ['more@example.org'] })).error, /Another saved/);
    f.pages.one.pop();
  }
  f.pages.one = [[], [{ ...saved, emailAddresses: [] }]];
  assert.match((await f.enrich()).error, /changed/);
  f.pages.one = [[saved, { ...contact('c44', 'Large contact'), emailAddresses: Array(100).fill({ value: 'long@example.org' }) }]];
  assert.match((await f.enrich()).error, /full comparison/);
  f.pages.one = [[], [saved]];
  assert.equal(f.lookups.length, 0);
  const original = f.person;
  const [source] = original.metadata.sources;
  for (const invalid of [
    { resourceName: 'people/c43' }, { names: [{ displayName: 'Other' }] }, { phoneNumbers: [] },
    { metadata: { deleted: true, sources: [source] } }, { metadata: {} },
    { metadata: { sources: [source, source] } }, { metadata: { sources: [{ ...source, type: 'PROFILE' }] } },
    { metadata: { sources: [{ ...source, etag: '' }] } },
    { phoneNumbers: [{ ...original.phoneNumbers[0], metadata: { source: { type: 'PROFILE', id: '42' } } }] },
    { emailAddresses: [...original.emailAddresses, { value: 'bad' }] },
  ]) {
    f.person = { ...original, ...invalid };
    assert.ok((await f.enrich({ emails: ['more@example.org'] })).error);
  }
  assert.equal(f.writes.length, 0);
});

test('Google etag refusal allows a new review, uncertain PATCH replies keep a durable duplicate guard', async t => {
  const { f, expected } = await existingContact(t);
  f.status = 400;
  assert.match((await f.enrich()).error, /changed/);
  f.status = 200;
  f.lost = true;
  assert.match((await f.enrich()).error, /verify/);
  f.lost = false;
  f.restart();
  assert.match((await f.enrich()).error, /submitted/);
  assert.match((await f.request('add', { accountId: expected.accountId, name: 'Another', numbers: ['+3225551235'] })).error, /submitted/);
  f.response = f.person; // HTTP success but no promised new number.
  assert.match((await f.enrich({ numbers: ['+3225551236'] })).error, /verify/);
  assert.match((await f.enrich({ numbers: ['+3225551236'] })).error, /submitted/);
  f.response = { ...f.person, phoneNumbers: [{ value: '+32 2 555 1234' }, { value: '+3225551237' }] };
  assert.match((await f.enrich({ numbers: ['+3225551237'] })).error, /verify/); // Missing the original custom label.
  assert.equal(f.writes.length, 4);
});

test('unavailable storage, malformed input and cancelled authorizations cannot start a write', async t => {
  const f = fixture(t);
  f.restart({ safeStorage: { isEncryptionAvailable: () => false } });
  assert.match((await f.request('connect')).error, /secure storage/);
  assert.equal(f.auths.length, 0);
  let opened;
  const ready = new Promise(resolve => { opened = resolve; });
  f.restart({ shell: { openExternal: async () => opened() } });
  const pending = f.request('connect');
  await ready;
  assert.match((await f.request('connect')).error, /busy/);
  assert.deepEqual(await f.request('cancel'), { cancelled: true });
  assert.match((await pending).error, /did not finish/);
  assert.deepEqual((await f.request('state')).accounts, []);
  let called = false;
  const bad = await postCard({ name: 'bad\nname', numbers: ['+3225551234'], accessToken: 'fake', fetchImpl: () => { called = true; } });
  assert.match(bad.error, /Check/);
  assert.equal(called, false);
});

test('cancellation before the loopback is ready never opens a browser or saves credentials', async t => {
  const f = fixture(t);
  let finish;
  const starting = new Promise(resolve => { finish = resolve; });
  let stopped = false;
  f.restart({ signIn: () => starting });
  const pending = f.request('connect');
  await f.request('cancel');
  finish({ authUrl: auth.AUTH_URL, cancel: () => { stopped = true; } });
  assert.match((await pending).error, /cancelled/);
  assert.equal(stopped, true);
  assert.equal(f.auths.length, 0);
  assert.deepEqual((await f.request('state')).accounts, []);
});

test('partial or inconsistent responses are not accepted as complete address books', async () => {
  const card = contact(1, 'Contact', '+3225551234');
  for (const body of [
    { connections: [card], totalItems: 2 },
    { connections: [card, { ...card, names: [] }] },
    { connections: null }, { otherContacts: [] }, []
  ]) {
    await assert.rejects(readPeople('demo', false, async () => json(body)), /incomplete/);
  }
  assert.deepEqual(await readPeople('demo', false, async () => json({})), []);
  await assert.rejects(readPeople('demo', true, async () => json({ otherContacts: [], totalSize: 6 })), /incomplete/);
});

test('a personal Desktop client stays isolated across restart, refresh, reconnect and shared setup changes', async t => {
  const f = fixture(t);
  const workspace = await f.request('connect');
  const clientId = 'personal.apps.googleusercontent.com', clientSecret = 'personal-secret';
  let picks = 0;
  f.restart({ pickClient: async () => { picks++; return { clientId, clientSecret }; } });
  f.user = 'two';
  f.expires = 60;
  const loginHint = 'two@example.org';
  const both = await f.request('connect', { separate: true, loginHint, other: true, clientId: CLIENT, clientSecret: 'injected' });
  assert.equal(picks, 1);
  assert.equal(both.accounts.length, 2);
  const personal = both.accounts.find(a => a.separate);
  assert.equal(personal.email, loginHint);
  assert.equal(f.auths.at(-1).get('client_id'), clientId);
  assert.equal(f.auths.at(-1).has('client_secret'), false);
  assert.equal(f.grants.at(-1).get('client_secret'), clientSecret);
  assert.doesNotMatch(JSON.stringify(both), /client|personal-secret|injected|googleusercontent/);
  assert.doesNotMatch(fs.readFileSync(path.join(f.home, 'contact-books.bin'), 'utf8'), /personal-secret|googleusercontent/);
  f.restart();
  f.client = '';
  assert.deepEqual((await f.request('state')).accounts, [personal]);
  assert.equal((await f.request('state')).configured, true);
  assert.deepEqual((await f.request('list')).errors, []);
  assert.equal(f.grants.at(-1).get('client_id'), clientId);
  assert.equal(f.grants.at(-1).get('client_secret'), clientSecret);
  assert.equal(f.grants.at(-1).get('refresh_token'), 'refresh-two');
  f.client = 'changed.apps.googleusercontent.com';
  for (const action of ['connect', 'reconnect']) {
    const renewed = await f.request(action, { loginHint, other: true });
    assert.deepEqual(renewed.accounts, [personal]);
    assert.equal(f.grants.at(-1).get('client_id'), clientId);
    assert.equal(f.grants.at(-1).get('client_secret'), clientSecret);
  }
  assert.deepEqual((await f.request('disconnect', { accountId: personal.id })).accounts, []);
  f.client = CLIENT;
  assert.deepEqual((await f.request('state')).accounts, workspace.accounts);
});

test('renderer credentials, wrong client types and cross-client replacements are rejected', async t => {
  const f = fixture(t);
  const credentials = { clientId: 'untrusted.apps.googleusercontent.com', clientSecret: 'injected' };
  assert.match((await f.request('connect', { ...credentials, separate: true })).error, /choose/i);
  f.restart({ pickClient: async () => null });
  assert.match((await f.request('connect', { separate: true })).error, /cancelled/);
  f.restart({ pickClient: async () => ({ clientId: 'https://example.org' }) });
  assert.match((await f.request('connect', { separate: true })).error, /valid/);
  assert.equal(f.auths.length, 0);
  const existing = await f.request('connect', credentials);
  assert.equal(f.grants.at(-1).get('client_id'), CLIENT);
  assert.equal(f.grants.at(-1).has('client_secret'), false);
  f.restart({ pickClient: async () => ({ clientId: 'alternate.apps.googleusercontent.com', clientSecret: 'only-from-main' }) });
  assert.match((await f.request('connect', { separate: true })).error, /different linked/);
  assert.deepEqual((await f.request('state')).accounts, existing.accounts);
  f.user = 'two';
  const both = await f.request('connect', { separate: true });
  assert.equal(both.accounts.length, 2);
  assert.match((await f.request('connect')).error, /different linked/);
  assert.deepEqual((await f.request('state')).accounts, both.accounts);
  assert.match((await f.request('reconnect', { loginHint: 'unknown@example.org' })).error, /connected/);
});

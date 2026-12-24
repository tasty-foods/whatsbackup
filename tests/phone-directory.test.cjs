'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const auth = require('../src/google-photos/picker-auth');
const directory = require('../public/phone-directory');
const { createContacts } = require('../electron/phone-contacts');

const CLIENT = 'test-desktop.apps.googleusercontent.com';
const CONTACTS = 'https://www.googleapis.com/auth/contacts';
const PICKER = 'https://www.googleapis.com/auth/photospicker.mediaitems.readonly';
const person = (name, number) => ({ names: [{ displayName: name }], phoneNumbers: [{ canonicalForm: number }] });
const card = (Name, Address) => ({ Name, Address });
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const flush = () => new Promise(resolve => setImmediate(resolve));

test('only complete numbers are eligible for copying, with regional Belgian aliases and safe display names', () => {
  for (const value of ['+32 (0)479 12 34 56', '003-247-9123456', '+32479123456']) {
    assert.equal(directory.normalize(value, false), '+32479123456');
  }
  assert.equal(directory.normalize('0479 12 34 56', true), '+32479123456');
  assert.equal(directory.normalize('03 555 12 34', true), '+3235551234');
  assert.equal(directory.normalize('0479 12 34 56', false), '');
  for (const bad of ['8850', 'Bank', '32479123456@lid', '+12025550123 x2', '+0123456789', '+1234567890123456']) {
    assert.equal(directory.normalize(bad, true), '');
  }
  assert.equal(directory.safeName('  שלום   '), 'שלום');
  for (const bad of [null, 99, '   ', 'x'.repeat(101), 'A\nB', 'A\u202EB', 'A\ud800']) {
    assert.equal(directory.safeName(bad), '');
  }
});

test('one number across sources is a match but duplicate entries, competing names or shared names need review', () => {
  const rows = directory.group([
    card('Test One', '0479 12 34 56'), card('Two', '+12025550122'), card('Two', '001 202 555 0122'),
    card('Three', '+12025550123'), card('Shared', '+12025550124'), card('Service', '8850'),
  ], [
    { name: 'test   One', number: '+32479123456' }, { name: 'Another name', number: '+12025550123' },
    { name: 'Shared', number: '+12025550125' },
  ], [{ name: 'TEST ONE', number: '0032 479 12 34 56' }], true);
  const byNumber = n => rows.find(r => r.number === n);
  const combined = byNumber('+32479123456');
  assert.deepEqual(combined.sources, ['Phone', 'Google', 'WhatsApp']);
  assert.deepEqual(combined.names, ['Test One']);
  assert.equal(combined.conflict, false);
  assert.equal(combined.duplicate, false);
  assert.equal(byNumber('+12025550122').duplicate, true);
  for (const n of ['+12025550123', '+12025550124', '+12025550125']) assert.equal(byNumber(n).conflict, true);
  assert.equal(byNumber('').display, '8850');
});

test('review counts repeated numbers once, separates shared names and preserves legitimate mirrors', () => {
  const rows = directory.group([
    { ...card('Multiple', '0479 12 34 56'), Copies: 3 },
    card('Mirrored', '+12025550121'), card('Shared', '+12025550122'), card('Shared', '+12025550123'),
  ], [
    { name: 'Multiple', number: '+32479123456' }, { name: 'Other', number: '0032 479 12 34 56' },
    { name: 'Mirrored', number: '0012025550121' },
  ], [
    { name: 'Mirrored', number: '+12025550121' },
    { name: 'Repeated', number: '+12025550124' }, { name: 'Repeated', number: '+12025550124' },
  ], true);
  assert.deepEqual(directory.reviewCounts(rows), { repeated: 2, other: 2, Phone: 1, Google: 1, WhatsApp: 1 });
  const both = rows.find(r => r.number === '+32479123456');
  assert.deepEqual(both.counts, { Phone: 3, Google: 2 });
  assert.equal(both.conflict, true);
  const mirrored = rows.find(r => r.name === 'Mirrored');
  assert.deepEqual(mirrored.counts, { Phone: 1, Google: 1, WhatsApp: 1 });
  assert.equal(mirrored.duplicate, false);
  assert.equal(mirrored.conflict, false);
});

test('phonebook consumes paged results once and fails closed for broken or partial snapshots', async () => {
  const cards = Array.from({ length: 102 }, (_, i) => card('Name ' + i, '+1202555' + (1000 + i)));
  const offsets = [];
  const rows = await directory.phonebook(async (action, { query, offset }) => {
    assert.equal(action, 'contacts');
    assert.equal(query, '');
    offsets.push(offset);
    return cards.slice(offset, offset + 51);
  }, { contacts: cards.length });
  assert.deepEqual(offsets, [0, 50, 100]);
  assert.deepEqual(rows, cards);
  for (const page of [[], { error: 'Unavailable' }, cards.slice(0, 2)]) {
    await assert.rejects(directory.phonebook(async () => page, { contacts: 3 }));
  }
});

// The real OAuth callback logic runs with a simulated loopback listener. No
// sockets, browser windows, Electron storage or paired devices are involved.
function fakeLoopback(t) {
  let callback;
  t.mock.method(http, 'createServer', handle => {
    callback = handle;
    return Object.assign(new EventEmitter(), {
      listen(_port, _address, ready) { ready(); },
      address() { return { port: 18901 }; },
      close() {},
    });
  });
  return async authUrl => {
    const query = new URL(authUrl).searchParams;
    const url = new URL(query.get('redirect_uri'));
    url.searchParams.set('state', query.get('state'));
    url.searchParams.set('code', 'synthetic-code');
    let html;
    await callback({ method: 'GET', headers: { host: url.host }, url: url.pathname + url.search },
      { setHeader() {}, writeHead() {}, end(text) { html = text; } });
    return html;
  };
}

test('Contacts and Photos request separate OAuth scopes and reject a token granting only the other scope', async t => {
  const reply = fakeLoopback(t);
  for (const [contacts, scope, other] of [[undefined, PICKER, CONTACTS], [true, CONTACTS, PICKER]]) {
    let saved;
    const session = await auth.startLoopback({
      clientId: CLIENT, contacts, onTokens: tokens => { saved = tokens; },
      fetchImpl: async () => json({ access_token: 'sample-access', refresh_token: 'sample-offline', scope }),
    });
    const url = new URL(session.authUrl);
    assert.equal(url.searchParams.get('scope'), scope);
    assert.equal(url.searchParams.get('access_type'), 'offline');
    const page = await reply(url);
    await session.result;
    assert.equal(saved.scope, scope);
    assert.match(page, contacts ? /Google Contacts connected/ : /Google Photos is connected/);
    assert.doesNotMatch(page, /sample-access|sample-offline|synthetic-code/);
    if (!contacts) {
      await assert.rejects(auth.tokenRequest({ grant_type: 'authorization_code' }, {
        fetchImpl: async () => json({ access_token: 'sample-access', scope }),
      }), /offline Picker access/);
    }
    await assert.rejects(auth.tokenRequest({}, {
      contacts, fetchImpl: async () => json({ access_token: 'wrong-token', scope: other }),
    }), /not granted/i);
  }
});

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-contact-test-'));
  t.after(() => {
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    assert.ok(path.basename(home).startsWith('wb-contact-test-'));
    fs.rmSync(home, { recursive: true, force: true });
  });
  const callback = fakeLoopback(t);
  const f = {
    home, calls: [], phoneCalls: [], opened: [], phone: [], google: [],
    settings: { gmailClientId: CLIENT }, protected: true, ready: true,
    token: { access_token: 'private-access', refresh_token: 'private-refresh', scope: CONTACTS },
  };
  // An opaque handle is enough to detect accidental plain text on disk.
  const secrets = new Map();
  const safeStorage = {
    isEncryptionAvailable: () => f.protected,
    encryptString(value) {
      const id = 'opaque-' + secrets.size;
      secrets.set(id, value);
      return Buffer.from(id);
    },
    decryptString: data => secrets.get(data.toString()),
  };
  f.settings.gmailClientSecretEnc = safeStorage.encryptString('private-secret').toString('base64');
  const keyphone = { request: async (action, input) => {
    f.phoneCalls.push(action);
    if (action === 'state' || action === 'syncContacts') {
      return f.ready ? { contactsAt: 1, contacts: f.phone.length } : { error: 'Private Bluetooth details' };
    }
    if (action === 'contacts') return f.phone.slice(input.offset, input.offset + 51);
    throw new Error('Unexpected phone command');
  } };
  const fetchImpl = async (url, options) => {
    f.calls.push({ url: new URL(url), ...options });
    if (url === auth.TOKEN_URL) return json(f.token);
    if (options.method === 'POST') return f.post ? f.post() : json({ resourceName: 'people/new' });
    return f.get ? f.get(new URL(url)) : json({ connections: f.google });
  };
  f.posts = () => f.calls.filter(c => c.method === 'POST' && c.url.href !== auth.TOKEN_URL);
  f.create = () => createContacts({
    home, settings: { read: () => f.settings }, safeStorage, keyphone, fetchImpl,
    shell: { openExternal: async url => {
      f.opened.push(url);
      if (f.openError) throw new Error('Private details');
      if (!f.waitForSignIn && url.startsWith(auth.AUTH_URL)) await callback(url);
    } },
  });
  f.service = f.create();
  f.request = (action, fields) => f.service.request(action, fields);
  f.connect = async () => {
    const result = await f.request('connect');
    assert.equal(result.connected, true);
    assert.equal(result.auto, false);
    return result;
  };
  return f;
}

test('credentials stay out of state, Google URLs, and plain files, and disconnect removes access', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.request('list'), { items: [] });
  f.protected = false;
  assert.ok((await f.request('connect')).error);
  assert.equal(f.opened.length, 0);
  f.protected = true;
  await f.connect();
  assert.doesNotMatch(f.opened[0], /private-/);
  assert.doesNotMatch(JSON.stringify(await f.request('state')), /private-|token|secret/i);
  assert.deepEqual(fs.readdirSync(f.home), ['phone-contacts.bin']);
  assert.match(fs.readFileSync(path.join(f.home, 'phone-contacts.bin'), 'utf8'), /^opaque-/);
  assert.equal((await f.create().request('state')).connected, true);
  f.settings.gmailClientId = 'different.apps.googleusercontent.com';
  assert.deepEqual(await f.request('list'), { items: [] });
  assert.equal(f.calls.length, 1);
  assert.equal((await f.request('disconnect')).connected, false);
  assert.deepEqual(fs.readdirSync(f.home), []);
  assert.equal((await f.create().request('state')).connected, false);
});

test('cancelling sign-in leaves no tokens and does not contact the phone', async t => {
  const f = fixture(t);
  f.waitForSignIn = true;
  const pending = f.request('connect');
  await flush();
  assert.equal(f.opened.length, 1);
  assert.equal((await f.request('cancel')).cancelled, true);
  assert.ok((await pending).error);
  assert.equal((await f.request('state')).connected, false);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.phoneCalls, []);
});

test('Contacts reads only names and numbers, follows page tokens and caches only complete results', async t => {
  const f = fixture(t);
  await f.connect();
  f.get = url => url.searchParams.has('pageToken') ? json({
    connections: [{ phoneNumbers: [{ value: '+12025550122' }] }],
  }) : json({
    connections: [{ ...person('Example', '+12025550121'), emailAddresses: [{ value: 'unused@example.org' }] }],
    nextPageToken: 'next/page?token+one',
  });
  const list = await f.request('list');
  assert.deepEqual(list.items, [
    { name: 'Example', number: '+12025550121' }, { name: '+12025550122', number: '+12025550122' },
  ]);
  assert.deepEqual(await f.request('list'), list);
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].url.searchParams.get('pageToken'), 'next/page?token+one');
  for (const { method, url, headers, redirect } of f.calls.slice(1)) {
    assert.equal(method, 'GET');
    assert.equal(url.origin + url.pathname, 'https://people.googleapis.com/v1/people/me/connections');
    assert.equal(url.searchParams.get('personFields'), 'names,phoneNumbers');
    assert.equal(url.searchParams.get('sources'), 'READ_SOURCE_TYPE_CONTACT');
    assert.equal(redirect, 'error');
    assert.equal(headers.Authorization, 'Bearer private-access');
    assert.doesNotMatch(url.href, /private-/);
  }
  f.get = () => json({ nextPageToken: 'loop', connections: [person('Partial', '+12025550129')] });
  assert.ok((await f.request('list', { refresh: true })).error);
  assert.equal(f.calls.length, 5);
  assert.deepEqual(await f.request('list'), list);
});

test('repeated phone fields or page overlaps in one Google card are not separate cards', async t => {
  const f = fixture(t);
  await f.connect();
  const entry = {
    resourceName: 'people/original',
    names: [{ displayName: 'Original' }],
    phoneNumbers: [{ canonicalForm: '+12025550121' }, { value: '001 202 555 0121' }, { value: '+12025550122' }],
    biographies: [{ value: 'Private note' }],
  };
  f.get = url => json(url.searchParams.has('pageToken') ? {
    connections: [entry, { ...person('Alias', '+12025550121'), resourceName: 'people/another' }],
  } : { connections: [entry], nextPageToken: 'page-two' });
  const { items } = await f.request('list');
  assert.equal(items.length, 3);
  assert.doesNotMatch(JSON.stringify(items), /people\/|Private note/);
  const rows = directory.group([], items);
  assert.equal(rows.find(r => r.number === '+12025550121').counts.Google, 2);
  assert.equal(rows.find(r => r.number === '+12025550122').duplicate, false);
  assert.equal(directory.reviewCounts(rows).repeated, 1);
  assert.equal(f.posts().length, 0);
});

test('duplicate review opens only Google Merge & fix, with no contact details, writes or automatic follow-up', async t => {
  const f = fixture(t);
  assert.ok((await f.request('merge')).error);
  assert.deepEqual(f.opened, []);
  await f.connect();
  const before = f.calls.length;
  assert.deepEqual(await f.request('merge', { url: 'https://example.invalid/', delete: true }), { opened: true });
  assert.equal(f.opened.length, 2);
  assert.equal(f.opened.at(-1), 'https://contacts.google.com/merge');
  f.openError = true;
  const failed = await f.request('merge');
  assert.match(failed.error, /Merge & fix/);
  assert.doesNotMatch(failed.error, /Private details/);
  assert.equal(f.calls.length, before);
  assert.deepEqual(f.phoneCalls, []);
});

test('contact panel prepares the review without writing and opens Google only on request', async () => {
  const nodes = new Map();
  const element = tag => ({
    tag, children: [], value: '', textContent: '',
    append(...items) { this.children.push(...items); },
    after(...items) { this.following = items; },
    setAttribute(k,v) { this[k] = v; },
    replaceChildren(...items) { this.children = items; },
    querySelectorAll() { return []; },
  });
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, element('div'));
    return nodes.get(id);
  };
  const phone = [{ ...card('Example', '+12025550121'), Copies: 2 }, card('Mirror', '+12025550122')];
  const google = [
    { name: 'Example', number: '+12025550121' }, { name: 'Example', number: '+12025550121' },
    { name: 'Mirror', number: '+12025550122' },
  ];
  const events = [];
  const desktop = { phoneContacts: async (action, data) => {
    events.push([action, data]);
    if (action === 'state') return { connected: true };
    if (action === 'list') return { items: google };
    if (action === 'merge') return { opened: true };
    throw new Error('Unexpected Google action');
  } };
  const context = {
    document: { getElementById: get, createElement: element, createDocumentFragment: () => element('fragment') },
    window: { desktop }, PhoneDirectory: directory, PhoneThreads: { recipients: () => [google[2]] },
    requestJson: async () => [],
  };
  const panel = vm.runInNewContext(fs.readFileSync(require.resolve('../public/phone-contacts'), 'utf8') +
    '\ncreateContactPanel', context)(async action => {
    if (action === 'state') return { contacts: phone.length, contactsAt: 1, paired: true };
    if (action === 'contacts') return phone;
    throw new Error('Unexpected phone action');
  });
  await panel.open();
  const [bar, help] = get('kp-contact-status').following;
  const [summary, review, merge] = bar.children;
  assert.equal(summary.textContent, '1 repeated number');
  assert.equal(merge.hidden, false);
  review.onclick();
  assert.equal(get('kp-scope').value, 'review');
  const list = get('kp-directory').children[0].children;
  assert.equal(list.length, 1);
  assert.equal(list[0].children[1].textContent, 'Phone (2) · Google (2)');
  assert.match(help.textContent, /Merge all/);
  assert.match(help.textContent, /Read phonebook/);
  assert.deepEqual(events.map(e => e[0]), ['state', 'list']);
  await merge.onclick();
  assert.deepEqual(events.at(-1), ['merge', undefined]);
  panel.close();
  assert.equal(bar.hidden, true);
  assert.equal(summary.textContent, '');
  assert.equal(get('kp-directory').children.length, 0);
});

test('expired tokens are refreshed only with the Contacts grant and failures expose no secrets', async t => {
  const f = fixture(t);
  f.token.expires_in = 60;
  await f.connect();
  f.token = { access_token: 'private-wrong-scope', scope: PICKER };
  const denied = await f.request('list');
  assert.match(denied.error, /reconnect/i);
  assert.doesNotMatch(denied.error, /private-/);
  assert.equal(f.calls.length, 2);
  const refresh = f.calls.at(-1);
  assert.equal(refresh.url.href, auth.TOKEN_URL);
  const fields = new URLSearchParams(refresh.body);
  assert.equal(fields.get('grant_type'), 'refresh_token');
  assert.equal(fields.get('refresh_token'), 'private-refresh');
  assert.equal(fields.get('client_secret'), 'private-secret');
  f.token = { access_token: 'private-renewed', scope: CONTACTS };
  assert.deepEqual(await f.request('list'), { items: [] });
  assert.equal(f.calls.at(-1).headers.Authorization, 'Bearer private-renewed');
  f.get = () => json({ error: 'private-access' }, 403);
  const blocked = await f.request('list', { refresh: true });
  assert.match(blocked.error, /People API/);
  assert.doesNotMatch(blocked.error, /private-/);
});

test('explicit contact creation checks current Google numbers even with unsafe labels and only submits the chosen fields', async t => {
  const f = fixture(t);
  const number = '+12025550123';
  const input = { name: 'Example', number, Body: 'Private text', email: 'unused@example.org' };
  assert.ok((await f.request('add', input)).error);
  await f.connect();
  assert.deepEqual(await f.request('list'), { items: [] });
  f.google = [person('bad\u202ename', number)];
  assert.deepEqual(await f.request('add', input), { existing: true });
  const [existing] = directory.group([], (await f.request('list')).items);
  assert.equal(existing.name, number);
  for (const fields of [{ number: '8850' }, { number: '0032479123456' }, { name: 'A\nB' }]) {
    assert.ok((await f.request('add', { ...input, ...fields })).error);
  }
  assert.equal(f.posts().length, 0);
  f.google = [];
  assert.deepEqual(await f.request('add', input), { added: true });
  const [write] = f.posts();
  assert.equal(write.url.href, 'https://people.googleapis.com/v1/people:createContact');
  assert.equal(write.redirect, 'error');
  assert.deepEqual(JSON.parse(write.body), { names: [{ givenName: 'Example' }], phoneNumbers: [{ value: number }] });
  assert.equal(f.posts().length, 1);
  assert.deepEqual(f.phoneCalls, []);
});

test('a lost create reply cannot be retried during transfer or after reopening the vault', async t => {
  const f = fixture(t);
  await f.connect();
  const gate = Promise.withResolvers();
  const input = { name: 'Example', number: '+12025550126' };
  f.post = () => gate.promise;
  const pending = f.request('add', input);
  await flush();
  assert.equal(f.posts().length, 1);
  assert.equal((await f.request('state')).working, true);
  assert.ok((await f.request('add', input)).error);
  gate.reject(new Error('private-access Private details'));
  const uncertain = await pending;
  assert.ok(uncertain.error);
  assert.doesNotMatch(uncertain.error, /private/i);
  f.service = f.create();
  assert.match((await f.request('add', input)).error, /already submitted/i);
  assert.equal(f.posts().length, 1);
});

test('the timer requires opt-in and a fresh baseline, skips existing contacts and stops after opt-out', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = fixture(t);
  await f.connect();
  f.service.start();
  f.service.start();
  const tick = async () => { t.mock.timers.tick(15 * 60000); await flush(); };
  await tick();
  assert.deepEqual(f.phoneCalls, []);
  assert.equal(f.calls.length, 1);
  f.ready = false;
  assert.ok((await f.request('auto', { enabled: true })).error);
  assert.equal((await f.request('state')).auto, false);
  f.ready = true;
  f.phone = [card('Old phone entry', '+12025550120')];
  assert.equal((await f.request('auto', { enabled: true })).auto, true);
  assert.deepEqual(f.phoneCalls, ['syncContacts', 'syncContacts', 'contacts']);
  assert.equal(f.posts().length, 0);
  f.phone.push(card('New', '+12025550121'), card('Already on Google', '+12025550122'),
    card('Duplicate', '+12025550123'), card('Duplicate', '+12025550123'),
    card('Shared', '+12025550124'), card('Shared', '+12025550125'), card('Short', '8850'));
  f.google = [person('Already on Google', '+12025550122')];
  await tick();
  assert.equal(f.phoneCalls.filter(a => a === 'syncContacts').length, 3);
  assert.deepEqual(f.posts().map(c => JSON.parse(c.body).phoneNumbers[0].value), ['+12025550121']);
  const state = await f.request('state');
  assert.ok(state.lastAuto);
  assert.equal(state.needsReview, true);
  await tick();
  assert.equal((await f.request('state')).needsReview, true);
  assert.equal(f.posts().length, 1);
  assert.equal((await f.request('auto', { enabled: false })).auto, false);
  const counts = [f.calls.length, f.phoneCalls.length];
  await tick();
  assert.deepEqual([f.calls.length, f.phoneCalls.length], counts);
});

test('scheduled copying never writes after a failed read, and keeps unresolved numbers for review', async t => {
  const f = fixture(t);
  await f.connect();
  await f.request('auto', { enabled: true });
  f.phone.push(card('New', '+12025550127'));
  f.ready = false;
  assert.ok((await f.request('scheduled')).error);
  assert.ok((await f.request('state')).syncError);
  f.ready = true;
  f.get = () => new Response('malformed private response');
  assert.ok((await f.request('scheduled')).error);
  assert.equal(f.posts().length, 0);
  f.get = null;
  f.post = () => json({ error: 'uncertain' }, 500);
  assert.ok((await f.request('scheduled')).error);
  f.service = f.create();
  assert.equal((await f.request('scheduled')).needsReview, true);
  assert.equal((await f.request('state')).syncError, '');
  assert.equal((await f.request('scheduled')).needsReview, true);
  assert.equal(f.posts().length, 1);
});

test('one scheduled pass is bounded and a later pass only copies the remaining new entries', async t => {
  const f = fixture(t);
  await f.connect();
  await f.request('auto', { enabled: true });
  f.phone = Array.from({ length: 26 }, (_, i) => card('Example ' + i, '+1202555' + (1000 + i)));
  assert.equal((await f.request('scheduled')).needsReview, true);
  assert.equal(f.posts().length, 25);
  await f.request('scheduled');
  const numbers = f.posts().map(c => JSON.parse(c.body).phoneNumbers[0].value);
  assert.equal(numbers.length, 26);
  assert.equal(new Set(numbers).size, 26);
});

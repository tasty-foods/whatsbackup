'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { createConnector } = require('../src/gmail');
const { startLoopback, tokenRequest, SCOPE, TOKEN_URL } = require('../src/gmail/auth');
const { attachments, safeName, mediaKind, recordId, provenance } = require('../src/gmail/mime');
const { createApi } = require('../src/gmail/client');
test('Gmail backs off on 403 rate limits, preserves other denials and keeps response details private', async () => {
  let reason = 'userRateLimitExceeded', calls = 0;
  const delays = [];
  const client = createApi({ getAccessToken: async () => 'fixture', delay: async ms => delays.push(ms),
    fetchImpl: async () => { calls++; return json({ error: { message: 'private', errors: [{ reason }] } }, 403); } });
  await assert.rejects(client.profile(), err => err.status === 429 && /rate limit/.test(err.message) && !err.message.includes('private'));
  assert.deepEqual(delays, [5000, 10000, 20000]);
  reason = 'domainPolicy';
  await assert.rejects(client.profile(), err => err.status === 403 && /policy/.test(err.message));
  assert.equal(calls, 5);
});
const { saveAttachment } = require('../src/gmail/files');
const CLIENT = 'fixture-client.apps.googleusercontent.com';
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const bytes = value => Buffer.from(value).toString('base64url');
const part = (id, name, value, mime = 'application/pdf', external = false) => ({ partId: id, filename: name, mimeType: mime, body: { size: Buffer.byteLength(value), ...(external ? { attachmentId: 'att-' + id } : { data: bytes(value) }) } });
const message = (id, parts, subject = 'Project attachment') => ({ id, threadId: 'thread-' + id, internalDate: '1700000000000', payload: { mimeType: 'multipart/mixed', headers: [{ name: 'From', value: 'Supplier <supplier@example.test>' }, { name: 'Subject', value: subject }], parts } });

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-gmail-'));
  const data = path.join(root, 'data'), cfg = { IMAGES_DIR: path.join(root, 'images'), LOCAL_VIDEO_DIR: path.join(root, 'videos'), VIDEO_DIR: path.join(root, 'cloud-videos'), FILES_DIR: path.join(root, 'files') };
  fs.mkdirSync(data);
  const records = [], requests = [], summaries = [], secureWrites = [], hidden = new Set();
  let prefs = { gmailClientId: CLIENT, gmailEnabled: false, gmailQuery: 'has:attachment', gmailSyncMinutes: 0, gmailMaxAttachmentMB: 25, gmailMaxMessagesPerSync: 500, ...options.settings };
  let credentials = { clientId: CLIENT, account: 'owner@example.test', accessToken: 'unit-test-access-token', refreshToken: 'unit-test-refresh-token', expiresAt: Date.now() + 3600000, scope: SCOPE };
  const messages = options.messages || { m1: message('m1', [part('1', 'invoice.pdf', 'invoice')]) }, pages = options.pages || { first: { messages: Object.keys(messages).map(id => ({ id })) } }, bodies = options.bodies || {};
  const fetchImpl = async (input, init) => {
    const url = new URL(input); requests.push({ url, init });
    if (options.intercept) { const response = await options.intercept(url, init, requests); if (response) return response; }
    if (url.href === TOKEN_URL) return json({ access_token: 'unit-refreshed-access', expires_in: 3600, token_type: 'Bearer', scope: SCOPE });
    assert.equal(url.origin, 'https://gmail.googleapis.com'); assert.equal(init.method, 'GET');
    const resource = url.pathname.replace('/gmail/v1/users/me/', '');
    if (resource === 'profile') return json({ emailAddress: 'owner@example.test' });
    if (resource === 'messages') return json(pages[url.searchParams.get('pageToken') || 'first']);
    if (/^messages\/[^/]+$/.test(resource)) return json(messages[decodeURIComponent(resource.split('/')[1])]);
    const attachmentId = decodeURIComponent(resource.split('/').at(-1));
    if (attachmentId in bodies) return json(bodies[attachmentId]);
    throw new Error('Unexpected fixture request: ' + resource);
  };
  let api;
  const dependencies = { settings: { read: () => prefs }, cfg, paths: { DATA_DIR: data },
    store: { listRecords: () => records.filter(record => !hidden.has(record.id)), get: id => records.find(record => record.id === id), has: id => records.some(record => record.id === id), hiddenIds: () => hidden, addRecord: record => { if (records.some(existing => existing.id === record.id)) return false; records.push(record); return true; } },
    history: { read: () => summaries.at(-1) || null, write: (_source, run) => summaries.push(JSON.parse(JSON.stringify(run))) }, fetchImpl,
    screen: options.screen, noteNewMedia: record => options.onSave?.(record, api), nudgeBackup: record => options.onBackup?.(record) };
  api = createConnector(dependencies);
  const vault = { load: async () => credentials, save: async value => { if (options.vaultFailure) throw Error('Secure storage failed'); credentials = JSON.parse(JSON.stringify(value)); secureWrites.push(credentials); }, clear: async () => { credentials = null; } };
  api.setVault(vault);
  t.after(async () => {
    await api.shutdown();
    options.screen?.close?.();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith('whatsbackup-gmail-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { api, root, data, cfg, records, requests, messages, pages, bodies, summaries, secureWrites, hidden, dependencies, vault, credentials: () => credentials, setCredentials: value => { credentials = value; }, setPrefs: patch => { prefs = { ...prefs, ...patch }; }, journal: () => fs.readFileSync(path.join(data, 'gmail-attachments.ndjson'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
}

test('Gmail MIME traversal preserves nested and inline attachments while excluding message text bodies', () => {
  const found = attachments({ mimeType: 'multipart/mixed', parts: [
    { mimeType: 'text/plain', body: { data: bytes('email body'), size: 10 } },
    { mimeType: 'multipart/related', parts: [part('image', '', 'png', 'image/png'), part('document', '../../order.pdf', 'pdf')] },
  ] });
  assert.equal(found.length, 2); assert.equal(found[0].mime, 'image/png'); assert.equal(found[1].filename, '../../order.pdf');
  assert.equal(safeName('..\\..\\NUL.exe', 'application/octet-stream'), '_NUL.exe.download');
  assert.equal(safeName('a:b?.pdf', 'application/pdf'), 'a_b_.pdf');
  assert.equal(mediaKind('application/octet-stream', 'movie.MOV'), 'video');
  assert.equal(mediaKind('image/svg+xml', 'diagram.svg'), 'document');
  assert.notEqual(recordId('one@example.test', 'm', '1'), recordId('two@example.test', 'm', '1'));
  assert.equal(provenance(message('m', []), 'one@example.test', found[0]).originalTimestamp, 1700000000000);
});

test('Gmail OAuth uses a loopback callback, PKCE S256 and only read-only scope; invalid state cannot complete sign-in', async t => {
  let fields, granted;
  const connection = await startLoopback({ clientId: CLIENT, clientSecret: 'fixture-optional-secret', fetchImpl: async (url, init) => { assert.equal(url, TOKEN_URL); fields = new URLSearchParams(init.body); return json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', scope: SCOPE, expires_in: 3600 }); }, onTokens: value => { granted = value; return { account: 'owner@example.test' }; } });
  t.after(() => connection.cancel());
  const url = new URL(connection.authUrl), redirect = new URL(url.searchParams.get('redirect_uri'));
  assert.equal(url.origin, 'https://accounts.google.com'); assert.equal(url.searchParams.get('scope'), SCOPE); assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(redirect.hostname, '127.0.0.1'); assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const bad = new URL(redirect); bad.search = new URLSearchParams({ state: 'é'.repeat(url.searchParams.get('state').length), code: 'not-authorized' });
  assert.equal((await fetch(bad)).status, 400); assert.equal(granted, undefined);
  const good = new URL(redirect); good.search = new URLSearchParams({ state: url.searchParams.get('state'), code: 'local-test-code' });
  const response = await fetch(good); assert.equal(response.status, 200); assert.match(await response.text(), /return to WhatsBackUp/);
  assert.deepEqual(await connection.result, { account: 'owner@example.test' });
  assert.equal(crypto.createHash('sha256').update(fields.get('code_verifier')).digest('base64url'), url.searchParams.get('code_challenge'));
  assert.equal(fields.get('client_secret'), 'fixture-optional-secret'); assert.equal(granted.refreshToken, 'fixture-refresh');
});

test('Gmail OAuth denial, missing client setup and missing read-only scope fail visibly', async t => {
  await assert.rejects(startLoopback({ clientId: '', onTokens() {} }), /Desktop app client ID/);
  const connection = await startLoopback({ clientId: CLIENT, onTokens: () => assert.fail('Denied authorization must not produce tokens') }); t.after(() => connection.cancel());
  const auth = new URL(connection.authUrl), callback = new URL(auth.searchParams.get('redirect_uri')); callback.search = new URLSearchParams({ state: auth.searchParams.get('state'), error: 'access_denied' });
  assert.equal((await fetch(callback)).status, 400); await assert.rejects(connection.result, /cancelled or denied/);
  await assert.rejects(tokenRequest({ client_id: CLIENT }, { fetchImpl: async () => json({ access_token: 'fixture', scope: 'https://www.googleapis.com/auth/drive.readonly' }) }), /read-only access was not granted/);
});

test('Gmail imports attachment IDs, inline data and paginated photos/videos/documents/audio; SHA256 duplicates retain both email origins', async t => {
  const f = fixture(t, {
    messages: {
      m1: message('m1', [part('photo', '../../photo.png', 'photo-bytes', 'image/png', true), part('pdf', 'order.pdf', 'pdf-bytes')], 'First order'),
      m2: message('m2', [part('duplicate', 'same-photo.png', 'photo-bytes', 'image/png')], 'Second email with same photo'),
      m3: message('m3', [part('video', 'clip.mp4', 'video-bytes', 'video/mp4'), part('audio', 'note.mp3', 'audio-bytes', 'audio/mpeg'), part('archive', 'parts.zip', 'zip-bytes', 'application/zip')]),
    },
    pages: { first: { messages: [{ id: 'm1' }, { id: 'm2' }], nextPageToken: 'page-two' }, 'page-two': { messages: [{ id: 'm3' }] } },
    bodies: { 'att-photo': { size: 11, data: bytes('photo-bytes') } },
  });
  await f.api.init(); const run = await f.api.sync();
  assert.equal(run.complete, true); assert.equal(run.saved, 5); assert.equal(run.duplicates, 1); assert.equal(run.messages, 3);
  assert.deepEqual(f.records.map(record => record.kind).sort(), ['audio', 'document', 'document', 'image', 'video']);
  const aliases = f.journal(); assert.equal(aliases.length, 6);
  const photos = aliases.filter(alias => alias.provenance.originalFilename.includes('photo.png'));
  assert.equal(photos[0].recordId, photos[1].recordId); assert.notEqual(photos[0].provenance.subject, photos[1].provenance.subject);
  for (const record of f.records) {
    const directory = record.kind === 'image' ? f.cfg.IMAGES_DIR : record.kind === 'video' ? f.cfg.LOCAL_VIDEO_DIR : f.cfg.FILES_DIR;
    assert.equal(path.basename(record.filename), record.filename);
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(directory, record.filename))).digest('hex'), record.hash);
  }
  const downloaded = f.requests.filter(request => request.url.pathname.includes('/attachments/')).length;
  const second = await f.api.sync(); assert.equal(second.saved, 0); assert.equal(second.skipped, 6);
  assert.equal(f.requests.filter(request => request.url.pathname.includes('/attachments/')).length, downloaded);
  assert.ok(!fs.existsSync(path.join(f.data, 'gmail-checkpoint.json')));
  assert.ok(f.requests.filter(request => request.url.origin === 'https://gmail.googleapis.com').every(request => request.init.method === 'GET'));
  assert.doesNotMatch(fs.readFileSync(path.join(f.data, 'gmail-attachments.ndjson'), 'utf8'), /unit-test-access-token|unit-test-refresh-token/);
});

test('Gmail pre-download skips use the real ledger and targeted restore preserves siblings, pending mail and schedule', async t => {
  const account = 'owner@example.test', id = recordId(account, 'm1', 'a'), screen = {};
  const pixel = { ...part('a', 'pixel.png', 'tracker', 'image/png', true), headers: [{ name: 'Content-Disposition', value: 'inline' }] };
  const email = message('m1', [pixel, part('b', 'invoice.pdf', 'invoice'), { mimeType: 'text/plain', body: { data: bytes('private message body') } }]);
  email.payload.headers.push({ name: 'List-Unsubscribe', value: '<https://example.test/private-unsubscribe>' });
  const saved = [], backed = [], scanned = [], inspected = [], completed = [];
  const f = fixture(t, { screen, settings: { importScreening: true }, messages: { m1: email },
    bodies: { 'att-a': { size: 7, data: bytes('tracker') } }, onSave: r => saved.push(r.id), onBackup: r => backed.push(r.id) });
  const { store, settings } = f.dependencies;
  Object.assign(store, { everyRecord: () => f.records, heldImports: () => [], isHidden: key => f.hidden.has(key) });
  const real = require('../src/import-screen').createScreen({ settings, store, dataDir: f.data, labels: () => () => null });
  Object.assign(screen, real, {
    before(c) { scanned.push(c); return real.before(c); },
    inspect(c) { inspected.push(c.id); return real.inspect(c); },
    restored(key) { completed.push(f.journal().some(r => r.id === key)); real.restored(key); },
  });
  const first = await f.api.sync();
  assert.equal(first.failed, 0); assert.equal(first.saved, 1); assert.equal(first.autoSkipped, 1);
  assert.equal(first.held, 0); assert.equal(first.review, 0);
  assert.equal(f.requests.some(r => r.url.pathname.includes('/attachments/')), false);
  assert.deepEqual(f.journal().map(r => r.id), [recordId(account, 'm1', 'b')]);
  assert.deepEqual(inspected, [f.records[0].id]); assert.equal(f.records.length, 1);
  assert.equal(scanned[0].id, id); assert.equal(scanned[0].source, 'gmail'); assert.equal(scanned[0].partId, 'a');
  assert.equal(scanned[0].bulk, true); assert.equal(scanned[0].inline, true); assert.ok(scanned[0].signal instanceof AbortSignal);
  assert.equal(scanned[0].subject, 'Project attachment'); assert.match(scanned[0].sender, /supplier@example\.test/);
  assert.doesNotMatch(JSON.stringify(scanned), /private|attachmentId|body|payload|data|file"/);
  assert.equal(real.history().beforeDownload, 1); assert.equal(real.history().items[0].id, id);
  await f.api.sync();
  assert.deepEqual(reads(f), ['m1']);
  const checkpoint = path.join(f.data, 'gmail-checkpoint.json');
  const pending = JSON.stringify({ account, query:'has:attachment', pending: [], pageToken: 'older', atEnd: true });
  fs.writeFileSync(checkpoint, pending);
  const lastScan = f.api.status().lastScanAt, start = f.requests.length;
  assert.equal(real.recover(id).queued, true);
  assert.deepEqual(real.retries('gmail', 'another@example.test'), []);
  const retry = await f.api.sync({ reason: 'restore' });
  assert.equal(retry.failed, 0); assert.equal(retry.complete, true); assert.equal(retry.restored, 1);
  assert.equal(f.api.status().lastScanAt, lastScan); assert.equal(fs.readFileSync(checkpoint, 'utf8'), pending);
  assert.deepEqual(f.requests.slice(start).map(r => r.url.pathname.split('/').at(-1)), ['profile', 'm1', 'att-a']);
  assert.equal(f.records[1].id, id); assert.equal(f.records[1].importKept, true);
  assert.equal(real.history().total, 0); assert.deepEqual(completed, [true]);
  assert.deepEqual(saved, [f.records[0].id, id]); assert.deepEqual(backed, saved);
  assert.deepEqual(inspected, [f.records[0].id]);
  const entries = fs.readFileSync(path.join(f.data,'gmail-read.ndjson'),'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(entries.at(-1).records, saved);
  fs.unlinkSync(checkpoint);
  await f.api.sync(); assert.deepEqual(reads(f), ['m1', 'm1']);
});

test('Gmail honors a cancelled restore during the message or attachment fetch and rejects cancellation once saving', async t => {
  const account = 'owner@example.test', id = recordId(account, 'm1', 'p'), screen = {};
  const pixel = { ...part('p', 'pixel.png', 'tracker', 'image/png', true), headers: [{ name: 'Content-Disposition', value: 'inline' }] };
  const indexed = [], backed = [], cancellations = [];
  let cancelAt;
  const f = fixture(t, {
    screen, settings: { importScreening: true }, messages: { m1: message('m1', [pixel]) },
    bodies: { 'att-p': { size: 7, data: bytes('tracker') } },
    onSave: r => indexed.push(r.id), onBackup: r => backed.push(r.id),
    intercept(url) {
      if (cancelAt && url.pathname.endsWith(cancelAt)) cancellations.push(screen.cancelRetry(id).ok);
    },
  });
  const { store, settings } = f.dependencies;
  Object.assign(store, { everyRecord: () => f.records, heldImports: () => [], isHidden: key => f.hidden.has(key) });
  const real = require('../src/import-screen').createScreen({ settings, store, dataDir: f.data, labels: () => () => null });
  Object.assign(screen, real, {
    apply(rec, decision) {
      cancellations.push(real.cancelRetry(id).ok);
      return real.apply(rec, decision);
    },
  });
  assert.equal((await f.api.sync()).autoSkipped, 1);
  for (cancelAt of ['/messages/m1', '/attachments/att-p']) {
    assert.equal(screen.recover(id).queued, true);
    const run = await f.api.sync({ reason: 'restore' });
    assert.equal(run.failed, 0); assert.equal(run.restored, 0); assert.equal(run.saved, 0);
    assert.equal(f.records.length, 0);
    assert.deepEqual(indexed, []); assert.deepEqual(backed, []);
    assert.deepEqual(screen.retries('gmail', account), []);
    assert.equal(screen.history().beforeDownload, 1);
    assert.ok(!fs.existsSync(path.join(f.data, 'gmail-attachments.ndjson')));
    assert.deepEqual(fs.existsSync(f.cfg.IMAGES_DIR) ? fs.readdirSync(f.cfg.IMAGES_DIR) : [], []);
  }
  assert.deepEqual(cancellations, [true, true]);
  assert.equal(f.requests.filter(r => r.url.pathname.includes('/attachments/')).length, 1);
  cancelAt = null;
  assert.equal(screen.recover(id).queued, true);
  const final = await f.api.sync({ reason: 'restore' });
  assert.equal(final.restored, 1); assert.equal(final.saved, 1);
  assert.deepEqual(cancellations, [true, true, false]);
  assert.equal(screen.history().total, 0);
  assert.deepEqual(indexed, [id]); assert.deepEqual(backed, [id]);
  assert.equal(f.records[0].importKept, true);
});

test('Gmail inspects only distinct staged files before commit and keeps held imports out of AI and backup', async t => {
  const pixel = await require('sharp')({ create: { width: 1, height: 1, channels: 3, background: '#123456' } }).png().toBuffer();
  const examined = [], applied = [], indexed = [], backed = [];
  const email = message('m1', [
    { ...part('p', 'tiny.png', pixel, 'image/png'), headers: [{ name:'Content-Disposition', value:'inline' }] },
    part('r','flyer.pdf','flyer'), part('k','contract.pdf','contract'), part('dup','extra.pdf','flyer'),
  ]);
  email.payload.headers.push({ name: 'Precedence', value: 'Bulk' });
  const f = fixture(t, { messages: { m1: email }, onSave: r => indexed.push(r.id), onBackup: r => backed.push(r.id),
    screen: {
      async inspect(c) {
        const content = fs.readFileSync(c.file);
        examined.push({ id: c.partId, signal: c.signal instanceof AbortSignal, bulk: c.bulk, length: content.length === c.size,
          verified: c.hash === crypto.createHash('sha256').update(content).digest('hex'),
          staged: c.file.endsWith('.gmail-part') && !fs.existsSync(c.file.replace(/\.[\da-f]+\.gmail-part$/, '')), reason: c.asset?.reason });
        return { action: ({ p: 'skip', r: 'review', k: 'keep' })[c.partId] };
      },
      async apply(rec, decision) {
        applied.push([rec.gmailPartId, f.records.includes(rec)]);
        rec.importScreen = decision;
        return decision.action !== 'keep';
      },
    } });
  const run = await f.api.sync();
  assert.equal(run.failed, 0); assert.equal(run.saved, 3); assert.equal(run.duplicates, 1);
  assert.equal(run.held, 2); assert.equal(run.review, 1); assert.equal(run.autoSkipped, 1);
  assert.deepEqual(examined.map(r => r.id), ['p', 'r', 'k']); assert.equal(examined[0].reason, 'pixel');
  assert.ok(examined.every(r => r.staged && r.verified && r.length && r.bulk && r.signal));
  assert.deepEqual(applied, [['p',false],['r',false],['k',false]]);
  assert.deepEqual(indexed, [f.records[2].id]); assert.deepEqual(backed, indexed);
  assert.deepEqual(f.records.map(r => r.importScreen.action), ['skip', 'review', 'keep']);
  assert.equal(f.records[0].gmailAsset.held, false);
  assert.equal(f.journal().length, 4);
  assert.deepEqual(fs.readFileSync(path.join(f.cfg.IMAGES_DIR, f.records[0].filename)), pixel);
});

test('Gmail normal sync retries missing restores, releases an existing held match once and honors hidden files', async t => {
  const id = recordId('owner@example.test', 'm2', 'restore'), req = { id, messageId:'m2' };
  let retries = [], missing = false, cancel = false, released = 0, completed = 0;
  const f = fixture(t, {
    messages: {
      m1: message('m1', [part('first','original.png','logo','image/png')]),
      m2: message('m2', [part('restore','logo.png','logo','image/png',true)]),
    },
    bodies: { 'att-restore': { size: 4, data: bytes('logo') } },
    intercept(url) {
      if (!url.pathname.endsWith('/messages/m2')) return;
      if (missing) return json({},404);
      if (cancel) retries = [];
    },
    screen: {
      before: c => c.id !== id ? null : { action: retries.length ? 'keep' : 'skip' },
      inspect: () => ({ action:'review' }), apply(rec,d) { rec.importScreen=d; return true; },
      retries: () => retries, claimRetry: key => retries.some(r => r.id === key) ? () => {} : null,
      restored(key) { if (key === id) completed++; retries=[]; },
      release(rec) { released++; rec.importKept=true; return true; },
    },
  });
  f.dependencies.store.isImportHeld = rec => !rec.importKept && !!rec.importScreen;
  const first = await f.api.sync(); assert.equal(first.autoSkipped,1); assert.equal(first.held,1);
  retries = [req]; missing = true;
  const failed = await f.api.sync({ reason:'restore' });
  assert.equal(failed.failed,1); assert.equal(failed.restored,0); assert.equal(completed,0);
  missing = false;
  const restored = await f.api.sync();
  assert.equal(restored.duplicates,1); assert.equal(restored.restored,1); assert.equal(restored.saved,0);
  assert.equal(completed,1); assert.equal(released,1); assert.equal(f.records.length,1); assert.ok(f.records[0].importKept);
  // A crash between writing the journal and acknowledging the ledger must
  // not trigger another download or alter an existing keep decision.
  retries = [req]; cancel = true;
  const cancelled = await f.api.sync({ reason: 'restore' });
  assert.equal(cancelled.failed,0); assert.equal(cancelled.restored,0);
  assert.equal(completed,1); assert.equal(released,1);
  cancel = false;
  retries = [req]; await f.api.sync({ reason: 'restore' });
  assert.equal(completed,2); assert.equal(released,1);
  retries = [req]; f.hidden.add(f.records[0].id);
  assert.equal((await f.api.sync({ reason:'restore' })).restored,0);
  assert.equal(completed,2); assert.equal(released,1);
  assert.equal(f.requests.filter(r => r.url.pathname.includes('/attachments/')).length,1);
});

test('Gmail cancellation during screening removes staging bytes and leaves the message pending', async t => {
  const f = fixture(t, { screen: { inspect: async () => { f.api.stop(); return { action:'keep' }; } } });
  const stopped = await f.api.sync();
  assert.equal(stopped.cancelled, true); assert.equal(stopped.saved, 0);
  assert.deepEqual(fs.readdirSync(f.cfg.FILES_DIR), []); assert.equal(f.records.length,0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.data, 'gmail-checkpoint.json'), 'utf8')).pending, ['m1']);
});

test('bounded Gmail runs persist pending messages and page tokens across connector restarts', async t => {
  const f = fixture(t, { settings: { gmailMaxMessagesPerSync: 1 }, messages: { m1: message('m1', [part('a', 'a.pdf', 'a')]), m2: message('m2', [part('b', 'b.pdf', 'b')]), m3: message('m3', [part('c', 'c.pdf', 'c')]) }, pages: { first: { messages: [{ id: 'm1' }, { id: 'm2' }], nextPageToken: 'second' }, second: { messages: [{ id: 'm3' }] } } });
  let run = await f.api.sync(); assert.equal(run.saved, 1); assert.equal(run.complete, false); assert.equal(f.api.status().resumable, true);
  const restarted = createConnector(f.dependencies); restarted.setVault(f.vault); t.after(() => restarted.shutdown()); await restarted.init();
  run = await restarted.sync(); assert.equal(run.saved, 1); assert.equal(run.complete, false);
  run = await restarted.sync(); assert.equal(run.saved, 1); assert.equal(run.complete, true); assert.equal(f.records.length, 3);
  // Every run looks at the top of the list for new mail, and carries on where the last one stopped.
  assert.deepEqual(reads(f), ['m1', 'm2', 'm3']);
  assert.deepEqual(f.requests.filter(request => request.url.pathname.endsWith('/messages')).map(request => request.url.searchParams.get('pageToken')), [null, null, null, 'second']);
});

test('stopping Gmail preserves a completed file and resumes unfinished MIME parts without duplicate originals', async t => {
  let stopped = false;
  const f = fixture(t, { messages: { m1: message('m1', [part('first', 'a.pdf', 'first'), part('second', 'b.pdf', 'second')]) }, onSave: (_record, api) => { if (!stopped) { stopped = true; api.stop(); } } });
  const interrupted = await f.api.sync(); assert.equal(interrupted.cancelled, true); assert.equal(f.records.length, 1); assert.equal(f.api.status().resumable, true);
  const resumed = await f.api.sync(); assert.equal(resumed.complete, true); assert.equal(resumed.saved, 1); assert.equal(f.records.length, 2);
  assert.equal(fs.readdirSync(f.cfg.FILES_DIR).filter(name => name.endsWith('.gmail-part')).length, 0);
});

test('Gmail size limits avoid oversized downloads; malformed bytes remain retryable and leave no partial files', async t => {
  const f = fixture(t, { settings: { gmailMaxAttachmentMB: 1 }, messages: { m1: message('m1', [{ partId: 'oversized', filename: 'huge.pdf', mimeType: 'application/pdf', body: { attachmentId: 'too-large', size: 2 * 1024 * 1024 } }, { partId: 'bad', filename: 'bad.pdf', mimeType: 'application/pdf', body: { size: 3, data: '%%%%' } }]) } });
  const result = await f.api.sync(); assert.equal(result.failed, 1); assert.equal(result.skipped, 1); assert.equal(f.records.length, 0);
  assert.equal(f.requests.filter(request => request.url.pathname.includes('/attachments/')).length, 0);
  assert.equal(fs.readdirSync(f.cfg.FILES_DIR).length, 0);
  f.messages.m1.payload.parts.pop();
  assert.equal((await f.api.sync()).complete, true);
  await assert.rejects(saveAttachment({ data: bytes('valid'), directory: f.cfg.FILES_DIR, filename: '../escape', limitBytes: 1024, declaredSize: 5 }), /Invalid attachment filename/);
});

test('Gmail refreshes expired access via secure vault and never writes OAuth tokens into its journal/checkpoint', async t => {
  const f = fixture(t); f.setCredentials({ ...f.credentials(), expiresAt: 1 }); f.api.setClientSecret('fixture-optional-secret');
  assert.equal((await f.api.sync()).saved, 1);
  const refreshed = f.requests.find(request => request.url.href === TOKEN_URL); assert.ok(refreshed);
  const fields = new URLSearchParams(refreshed.init.body); assert.equal(fields.get('grant_type'), 'refresh_token'); assert.equal(fields.get('client_secret'), 'fixture-optional-secret');
  assert.equal(f.secureWrites.length, 1); assert.equal(f.credentials().refreshToken, 'unit-test-refresh-token'); assert.equal(f.credentials().accessToken, 'unit-refreshed-access');
  assert.equal(JSON.stringify(f.api.status()).includes('unit-refreshed-access'), false);
  await f.api.disconnect(); assert.equal(f.credentials(), null); assert.equal(f.records.length, 1); assert.equal(f.api.status().linked, false);
});

test('Gmail retries one rejected access token, and revoked refresh grants require reconnection', async t => {
  let rejected = false;
  const f = fixture(t, { intercept: (url, init) => { if (url.pathname.endsWith('/profile') && !rejected) { rejected = true; return json({}, 401); } } });
  assert.equal((await f.api.sync()).saved, 1); assert.equal(f.requests.filter(request => request.url.href === TOKEN_URL).length, 1);
  const revoked = fixture(t, { intercept: url => url.href === TOKEN_URL ? json({ error: 'invalid_grant', error_description: 'Never leak raw errors' }, 400) : null });
  revoked.setCredentials({ ...revoked.credentials(), expiresAt: 1 });
  const result = await revoked.api.sync(); assert.equal(result.ok, false); assert.match(result.error, /revoked/); assert.equal(revoked.api.status().linked, false);
  assert.equal(revoked.api.status().needsReconnect, true);
  assert.equal(revoked.api.status().connectionVerified, false);
  assert.equal(revoked.summaries.at(-1).needsReconnect, true);
});

test('Gmail restores a revoked grant from older import history, then reconnects and resumes without losing the checkpoint', async t => {
  const f = fixture(t, {
    settings: { gmailEnabled: true, gmailSyncMinutes: 360 },
    intercept: url => url.href === TOKEN_URL ? json({ access_token: 'approved', refresh_token: 'new-refresh', scope: SCOPE, expires_in: 3600 }) : null,
  });
  const yesterday = Date.now() - 86400000;
  f.summaries.push({ failed: 1, complete: false, firstError: 'Google authorization expired or was revoked. Connect Gmail again.', finishedAt: yesterday });
  fs.writeFileSync(path.join(f.data, 'gmail-checkpoint.json'), JSON.stringify({ account: 'owner@example.test', query: 'has:attachment', pending: ['m1'], atEnd: true }));
  await f.api.init();
  const expired = f.api.status();
  assert.equal(expired.hasSavedConnection, true); assert.equal(expired.linked, false);
  assert.equal(expired.connectionVerified, false); assert.equal(expired.needsReconnect, true);
  assert.equal(expired.resumable, true); assert.equal(expired.nextScanAt, null);
  assert.match(expired.lastError, /revoked/); assert.equal(f.requests.length, 0);
  const auth = new URL((await f.api.beginConnect()).authUrl);
  const callback = new URL(auth.searchParams.get('redirect_uri'));
  callback.search = new URLSearchParams({ state: auth.searchParams.get('state'), code: 'local-test-code' });
  assert.equal((await fetch(callback)).status, 200);
  const ready = f.api.status();
  assert.equal(ready.linked, true); assert.equal(ready.connectionVerified, true);
  assert.equal(ready.needsReconnect, false); assert.equal(ready.lastError, null);
  assert.ok(ready.nextScanAt && ready.nextScanAt - Date.now() <= 5000);
  await f.api.shutdown();
  const restarted = createConnector(f.dependencies); restarted.setVault(f.vault); t.after(() => restarted.shutdown());
  await restarted.init();
  assert.equal(restarted.status().needsReconnect, false); assert.equal(restarted.status().connectionVerified, false);
  assert.equal(restarted.status().status, 'saved'); assert.equal(restarted.status().resumable, true);
  assert.equal((await restarted.sync()).saved, 1);
  assert.equal(restarted.status().connectionVerified, true);
  assert.equal(restarted.status().resumable, false);
});

test('Gmail schedules overdue work, short catch-up batches and retries, respecting manual mode', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  let offline = false;
  const f = fixture(t, {
    settings: { gmailEnabled: true, gmailSyncMinutes: 360, gmailMaxMessagesPerSync: 1 },
    messages: { m1: message('m1', [part('a', 'a.pdf', 'a')]), m2: message('m2', [part('b', 'b.pdf', 'b')]) },
    intercept: url => { if (offline && url.pathname.endsWith('/profile')) throw new TypeError('offline'); },
  });
  f.summaries.push({ complete: true, finishedAt: now - 86400000 });
  await f.api.init();
  const delay = () => f.api.status().nextScanAt - Date.now();
  const advance = async ms => {
    t.mock.timers.tick(ms);
    while (f.api.status().busy) await new Promise(resolve => setImmediate(resolve));
  };
  assert.equal(delay(), 5000);
  await advance(5000);
  assert.equal(f.records.length, 1); assert.equal(f.api.status().lastRun.reason, 'scheduled');
  assert.equal(delay(), 60000);
  await advance(60000);
  assert.equal(f.records.length, 2); assert.equal(delay(), 360 * 60000);
  t.mock.timers.tick(2 * 60000); f.api.schedule();
  assert.equal(delay(), 358 * 60000, 'saving settings preserves the due time');
  offline = true;
  await advance(358 * 60000);
  assert.equal(delay(), 5 * 60000); assert.equal(f.api.status().needsReconnect, false);
  f.setPrefs({ gmailSyncMinutes: 0 }); f.api.schedule(); assert.equal(f.api.status().nextScanAt, null);
  f.setPrefs({ gmailSyncMinutes: 360, gmailEnabled: false }); f.api.schedule(); assert.equal(f.api.status().nextScanAt, null);
});

test('Gmail full-mail mode revisits old scans for unnamed and inline documents and keeps email bodies private', async t => {
  const f = fixture(t, {
    settings: { gmailQuery: '*' }, messages: { m1: message('m1', [
      part('body', '', 'private body', 'text/plain'),
      part('web', '', '<img src="https://example.com/tracker">', 'text/html'),
      part('img', '', 'image', 'image/png'),
      part('pdf', '', 'pdf', 'application/pdf'),
      { ...part('notes', '', 'todo', 'text/plain'), headers: [{ name: 'Content-Disposition', value: "inline; filename*=UTF-8''Class%20notes.txt" }] },
      { ...part('text', '', 'memo', 'text/plain'), headers: [{ name: 'Content-Type', value: 'text/plain; name="memo.txt"' }] },
      part('sheet', '', 'data', 'text/csv'),
    ]) },
  });
  fs.writeFileSync(path.join(f.data, 'gmail-read.ndjson'), JSON.stringify({ account: 'owner@example.test', message: 'm1', records: [] }) + '\n');
  const run = await f.api.sync();
  assert.equal(run.saved, 5); assert.equal(run.images, 1); assert.equal(run.documents, 4);
  assert.equal(f.requests.find(r => r.url.pathname.endsWith('/messages')).url.searchParams.has('q'), false);
  assert.ok(f.records.some(r => r.docName === 'Class notes.txt'));
  assert.ok(f.records.some(r => r.docName === 'memo.txt'));
  assert.ok(f.records.some(r => r.docName.endsWith('.pdf')));
  for (const name of fs.readdirSync(f.data)) assert.doesNotMatch(fs.readFileSync(path.join(f.data, name), 'utf8'), /private body|tracker/);
  await f.api.sync();
  assert.deepEqual(reads(f), ['m1'], 'the upgraded parser does not rescan finished messages repeatedly');
});

test('Gmail links matching bytes from another source and restores a missing copy on the next pass', async t => {
  const f = fixture(t);
  const original = {
    source: 'pcloud', id: 'cloud-id', kind: 'document', filename: 'file.pdf', size: 7,
    contentHash: crypto.createHash('sha256').update('invoice').digest('hex'),
  };
  fs.mkdirSync(f.cfg.FILES_DIR);
  const local = path.join(f.cfg.FILES_DIR, original.filename);
  fs.writeFileSync(local, 'invoice');
  f.records.push(original);
  f.dependencies.store.setField = (id, key, value) => { assert.equal(id, original.id); original[key] = value; };
  const first = await f.api.sync();
  assert.equal(first.duplicates, 1); assert.equal(first.saved, 0); assert.equal(f.records.length, 1);
  assert.equal(original.alsoFrom.gmail, 'invoice.pdf');
  assert.equal(f.journal()[0].recordId, original.id);
  assert.deepEqual(fs.readdirSync(f.cfg.FILES_DIR), ['file.pdf']);
  await f.api.sync();
  assert.deepEqual(reads(f), ['m1']);
  fs.unlinkSync(local);
  assert.equal((await f.api.sync()).saved, 1);
  assert.equal(f.records.at(-1).source, 'gmail');
});

test('Gmail API bounds response bytes and retries temporary read failures with a bounded delay', async () => {
  let calls = 0; const delays = [];
  const api = createApi({ getAccessToken: async () => 'fixture', refreshToken: async () => 'fixture', delay: async ms => delays.push(ms), fetchImpl: async () => ++calls === 1 ? json({}, 429) : json({ emailAddress: 'owner@example.test' }) });
  assert.equal((await api.profile()).emailAddress, 'owner@example.test'); assert.deepEqual(delays, [1000]);
  const large = createApi({ getAccessToken: async () => 'fixture', refreshToken: async () => 'fixture', fetchImpl: async () => new Response('"data"', { headers: { 'content-length': '2000000' } }) });
  await assert.rejects(large.profile(), /more data/);
});

test('Gmail connector requires secure desktop storage and exposes explicit OAuth setup failures', async t => {
  const f = fixture(t); f.api.setVault(null);
  assert.match((await f.api.beginConnect()).error, /installed desktop app/);
  f.api.setVault(f.vault); f.setPrefs({ gmailClientId: '' });
  assert.match((await f.api.beginConnect()).error, /Desktop app client ID/);
  assert.equal(f.api.status().busy, false);
  f.setPrefs({ gmailClientId: CLIENT });
  const pending = await f.api.beginConnect(); assert.equal(pending.ok, true); assert.equal(f.api.status().status, 'connecting');
  assert.equal((await f.api.beginConnect()).ok, false);
  assert.equal(f.api.stop().ok, true); await f.api.shutdown();
});

test('a part sent as a picture but named like a web page is stored under a picture name, never as .html or .svg', async t => {
  assert.equal(mediaKind('image/png', 'x.html'), 'document');
  assert.equal(safeName('offer.html', 'image/png'), 'offer.html.png');
  assert.equal(safeName('clip.xhtml', 'video/mp4'), 'clip.xhtml.mp4');
  assert.equal(safeName('holiday.jfif', 'image/jpeg'), 'holiday.jfif.jpg');
  assert.equal(safeName('photo', 'image/png'), 'photo.png');
  assert.equal(safeName('IMG_1.JPG', 'image/jpeg'), 'IMG_1.JPG');
  assert.equal(safeName('diagram.svg', 'image/svg+xml'), 'diagram.svg');
  assert.equal(safeName('report.pdf', 'constructor'), 'report.pdf');
  // A name cut in the middle of an emoji could not be turned into a web address.
  assert.doesNotThrow(() => encodeURIComponent(safeName('a'.repeat(89) + '😀😀.pdf', 'application/pdf')));
  const script = '<script>fetch("/api/chats")</script>';
  const f = fixture(t, { messages: { m1: message('m1', [part('x', 'invoice.html', script, 'image/png'), part('y', 'logo.svg', '<svg onload="1"/>', 'image/svg+xml'), part('z', 'page.htm', script + '<p>two</p>', 'video/mp4')]) } });
  const run = await f.api.sync(); assert.equal(run.saved, 3); assert.equal(run.failed, 0);
  for (const record of f.records.filter(record => record.kind !== 'document')) assert.doesNotMatch(record.filename, /\.(html?|xhtml|svg)$/i, record.filename);
  const byPart = Object.fromEntries(f.records.map(record => [record.gmailPartId, record]));
  assert.equal(byPart.x.kind, 'image'); assert.match(byPart.x.filename, /invoice\.html\.png$/); assert.match(byPart.x.serve, /^\/media\/images\//);
  assert.equal(byPart.z.kind, 'video'); assert.match(byPart.z.filename, /page\.htm\.mp4$/);
  assert.equal(byPart.y.kind, 'document'); assert.match(byPart.y.serve, /^\/media\/files\//);
  // Nothing with a web-page extension may sit in the folders that are shown as media.
  for (const directory of [f.cfg.IMAGES_DIR, f.cfg.LOCAL_VIDEO_DIR]) for (const name of fs.readdirSync(directory)) assert.doesNotMatch(name, /\.(html?|xhtml|svg)$/i);
  assert.equal(byPart.x.docName, 'invoice.html');
});

test('an email that fails on three runs is set aside so the rest of the mailbox is read, and can be retried', async t => {
  const f = fixture(t, {
    messages: { m1: message('m1', [{ partId: 'bad', filename: 'bad.pdf', mimeType: 'application/pdf', body: { size: 3, data: '%%%%' } }], 'Broken one'), m2: message('m2', [part('b', 'b.pdf', 'b')]), m3: message('m3', [part('c', 'c.pdf', 'c')]) },
    pages: { first: { messages: [{ id: 'm1' }, { id: 'm2' }], nextPageToken: 'page-two' }, 'page-two': { messages: [{ id: 'm3' }] } },
  });
  const skippedFile = path.join(f.data, 'gmail-skipped.json');
  let run = await f.api.sync(); assert.equal(run.failed, 1); assert.equal(run.saved, 1); assert.equal(run.complete, false); assert.ok(!fs.existsSync(skippedFile));
  run = await f.api.sync(); assert.equal(run.failed, 1); assert.equal(run.messages, 1); assert.equal(run.complete, false);
  run = await f.api.sync();
  assert.equal(run.complete, true); assert.equal(run.failed, 0); assert.equal(run.skippedEmails, 1); assert.equal(run.ok, true);
  assert.ok(f.records.some(record => record.gmailMessageId === 'm3'), 'the page behind the bad email was reached');
  const rows = JSON.parse(fs.readFileSync(skippedFile, 'utf8'));
  assert.equal(rows.length, 1); assert.equal(rows[0].id, 'm1'); assert.equal(rows[0].account, 'owner@example.test'); assert.equal(rows[0].subject, 'Broken one'); assert.match(rows[0].error, /base64/);
  assert.equal(f.api.status().skippedEmails, 1); assert.equal(f.api.status().lastError, null);
  // A later pass leaves the skipped email alone instead of getting stuck on it again.
  const before = f.requests.filter(request => request.url.pathname.endsWith('/messages/m1')).length;
  run = await f.api.sync(); assert.equal(run.complete, true); assert.equal(run.failed, 0);
  assert.equal(f.requests.filter(request => request.url.pathname.endsWith('/messages/m1')).length, before);
  // Once the cause is gone, "Retry skipped emails" brings it in.
  f.messages.m1.payload.parts = [part('fixed', 'fixed.pdf', 'fixed')];
  const retried = await f.api.retrySkipped(); assert.equal(retried.ok, true); assert.equal(retried.count, 1);
  while (f.api.status().busy) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(f.records.some(record => record.gmailMessageId === 'm1')); assert.equal(f.api.status().skippedEmails, 0); assert.ok(!fs.existsSync(skippedFile));
  assert.equal((await f.api.retrySkipped()).ok, false);
});

test('a dead line stops the Gmail run after three emails in a row and costs none of them a try', async t => {
  let down = true;
  const ids = ['m1', 'm2', 'm3', 'm4', 'm5'];
  const f = fixture(t, { messages: Object.fromEntries(ids.map(id => [id, message(id, [part(id, id + '.pdf', id)])])), intercept: url => { if (down && /\/messages\/m\d$/.test(url.pathname)) throw new TypeError('fetch failed'); } });
  const run = await f.api.sync();
  assert.equal(run.messages, 3); assert.equal(run.failed, 3); assert.equal(run.complete, false);
  assert.match(f.api.status().lastError, /kept failing/); assert.doesNotMatch(f.api.status().lastError, /fetch failed/);
  const checkpoint = JSON.parse(fs.readFileSync(path.join(f.data, 'gmail-checkpoint.json'), 'utf8'));
  assert.deepEqual(checkpoint.attempts, {}); assert.equal(checkpoint.pending.length, 5);
  assert.ok(!fs.existsSync(path.join(f.data, 'gmail-skipped.json')));
  down = false;
  const again = await f.api.sync(); assert.equal(again.saved, 5); assert.equal(again.complete, true);
});

test('a saved place in the list that Gmail refuses restarts the list from the top instead of failing for good', async t => {
  const f = fixture(t, { settings: { gmailMaxMessagesPerSync: 1 }, messages: { m1: message('m1', [part('a', 'a.pdf', 'a')]), m2: message('m2', [part('b', 'b.pdf', 'b')]) },
    pages: { first: { messages: [{ id: 'm1' }], nextPageToken: 'page-two' }, 'fresh-two': { messages: [{ id: 'm2' }] } },
    intercept: url => url.pathname.endsWith('/messages') && url.searchParams.get('pageToken') === 'page-two' ? json({ error: { code: 400 } }, 400) : null });
  let run = await f.api.sync(); assert.equal(run.saved, 1); assert.equal(run.complete, false);
  // Gmail hands out a new token on a fresh listing; the stored one stays refused.
  f.pages.first.nextPageToken = 'fresh-two'; f.setPrefs({ gmailMaxMessagesPerSync: 500 });
  run = await f.api.sync(); assert.equal(run.complete, true); assert.equal(run.saved, 1); assert.equal(run.failed, 0); assert.equal(f.records.length, 2);
  // A refused search on the first page is still reported, not retried in a loop.
  const bad = fixture(t, { intercept: url => url.pathname.endsWith('/messages') ? json({ error: { code: 400 } }, 400) : null });
  const failed = await bad.api.sync(); assert.equal(failed.ok, false); assert.match(failed.error, /could not continue this search/);
});

test('an empty Gmail attachment is skipped, not failed', async t => {
  const f = fixture(t, { messages: { m1: message('m1', [{ partId: 'empty', filename: 'empty.txt', mimeType: 'text/plain', body: { attachmentId: 'att-empty', size: 0 } }, part('ok', 'ok.pdf', 'ok')]) }, bodies: { 'att-empty': { size: 0, data: '' } } });
  const run = await f.api.sync(); assert.equal(run.failed, 0); assert.equal(run.saved, 1); assert.equal(run.skipped, 1); assert.equal(run.complete, true);
});

test('the Gmail deadline counts silence, so a slow answer finishes and a stalled one is given up', async t => {
  const keepAlive = setTimeout(() => {}, 10000); t.after(() => clearTimeout(keepAlive));
  const body = (pieces, gapMs, stallAfter) => (_url, init) => new Response(new ReadableStream({
    start(controller) {
      init.signal.addEventListener('abort', () => { try { controller.error(init.signal.reason); } catch (_) {} });
      let sent = 0;
      const next = () => {
        if (init.signal.aborted) return;
        if (sent === pieces.length) return controller.close();
        if (sent === stallAfter) return;
        controller.enqueue(new TextEncoder().encode(pieces[sent++])); setTimeout(next, gapMs);
      };
      next();
    },
  }));
  const pieces = ['{"emailAddress":', '"owner', '@example', '.test"', ',"n":', '1', '}'];
  const slow = createApi({ getAccessToken: async () => 'fixture', refreshToken: async () => 'fixture', idleMs: 80, fetchImpl: body(pieces, 30) });
  assert.equal((await slow.profile()).emailAddress, 'owner@example.test');
  const stalled = createApi({ getAccessToken: async () => 'fixture', refreshToken: async () => 'fixture', idleMs: 80, fetchImpl: body(pieces, 5, 3) });
  await assert.rejects(stalled.profile(), error => error.name === 'TimeoutError' && /No data arrived/.test(error.message));
});

const thirty = () => {
  const ids = Array.from({ length: 30 }, (_, i) => 'm' + i), items = list => list.map(id => ({ id }));
  return { messages: Object.fromEntries(ids.map(id => [id, message(id, [part('1', id + '.pdf', 'body of ' + id)])])),
    pages: { first: { messages: items(ids.slice(0, 10)), nextPageToken: 'p2' }, p2: { messages: items(ids.slice(10, 20)), nextPageToken: 'p3' }, p3: { messages: items(ids.slice(20)) } } };
};
const reads = f => f.requests.filter(request => /\/messages\/[^/]+$/.test(request.url.pathname)).map(request => request.url.pathname.split('/').at(-1));
const checkpointOf = f => JSON.parse(fs.readFileSync(path.join(f.data, 'gmail-checkpoint.json'), 'utf8'));

test('mail that arrives during a long Gmail import is saved at the next run, not after the whole mailbox', async t => {
  const f = fixture(t, { ...thirty(), settings: { gmailMaxMessagesPerSync: 10 } });
  await f.api.sync();
  f.messages.NEW = message('NEW', [part('1', 'new.pdf', 'brand new')]); f.pages.first.messages.unshift({ id: 'NEW' });
  const run = await f.api.sync();
  assert.ok(f.records.some(record => record.gmailMessageId === 'NEW')); assert.equal(run.saved, 10, 'the new one and nine older ones');
  // The place in the older mail is kept, in the form earlier versions read.
  const checkpoint = checkpointOf(f);
  assert.equal(checkpoint.account, 'owner@example.test'); assert.deepEqual(checkpoint.pending, ['m19']); assert.equal(checkpoint.pageToken, 'p2'); assert.equal(checkpoint.nextPageToken, 'p3'); assert.equal(checkpoint.atEnd, false);
  while (!(await f.api.sync()).complete) {}
  assert.equal(f.records.length, 31); assert.equal(reads(f).length, 31); assert.equal(new Set(reads(f)).size, 31, 'no email was read twice');
});

test('a Gmail place saved by an earlier version is carried on from, and an email that keeps failing keeps its tries', async t => {
  const f = fixture(t, { ...thirty(), settings: { gmailMaxMessagesPerSync: 15 } });
  f.messages.m12.payload.parts = [{ partId: 'bad', filename: 'bad.pdf', mimeType: 'application/pdf', body: { size: 3, data: '%%%%' } }];
  fs.writeFileSync(path.join(f.data, 'gmail-checkpoint.json'), JSON.stringify({ account: 'owner@example.test', query: 'has:attachment', pageToken: 'p2', nextPageToken: 'p3', pending: ['m12', 'm13'], atEnd: false, attempts: { m12: 2 } }));
  let run = await f.api.sync();
  assert.deepEqual(reads(f), ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm12', 'm13']);
  assert.equal(run.saved, 11); assert.deepEqual(checkpointOf(f).attempts, { m12: 4 });
  run = await f.api.sync();
  assert.equal(run.skippedEmails, 1, 'the third failure sets it aside, as before'); assert.equal(run.complete, true);
  assert.equal(f.records.length, 21);
});

test('a Gmail run with nothing new asks for the lists only, and still notices a missing file, a deleted record and a raised limit', async t => {
  const f = fixture(t, { ...thirty(), settings: { gmailMaxAttachmentMB: 1 } });
  f.messages.big = message('big', [part('s', 'small.pdf', 'small'), part('b', 'big.pdf', 'x'.repeat(1100 * 1024))]); f.pages.p3.messages.push({ id: 'big' });
  f.messages.two = message('two', [part('a', 'again.pdf', 'body of m0'), part('e', 'empty.pdf', '')]); f.pages.p3.messages.push({ id: 'two' });
  assert.equal((await f.api.sync()).complete, true);
  const count = () => f.requests.length;
  let before = count(), run = await f.api.sync();
  assert.equal(run.complete, true); assert.equal(run.messages, 32); assert.equal(run.saved, 0); assert.equal(run.failed, 0);
  assert.equal(count() - before, 5, 'the account, three pages, and the email with a file that is too large');
  assert.ok(run.issues.some(issue => issue.name === 'big.pdf'), 'which is still mentioned');
  assert.equal(run.skipped, 33);

  const fileOf = record => path.join(f.cfg.FILES_DIR, record.filename), of = id => f.records.find(record => record.gmailMessageId === id);
  fs.rmSync(fileOf(of('m4'))); f.records.splice(f.records.indexOf(of('m6')), 1); f.hidden.add(of('m7').id); fs.rmSync(fileOf(of('m7')));
  before = reads(f).length; await f.api.sync();
  assert.deepEqual(reads(f).slice(before), ['m4', 'm6', 'big'], 'a file put aside in Clean up stays put aside');
  assert.ok(fs.existsSync(fileOf(of('m4')))); assert.ok(of('m6'));

  f.setPrefs({ gmailMaxAttachmentMB: 25 }); await f.api.sync();
  assert.ok(f.records.some(record => record.docName === 'big.pdf'));
  before = count(); await f.api.sync(); assert.equal(count() - before, 4);

  // Another mailbox shares nothing with this one, and a damaged list is only a list to build again.
  fs.appendFileSync(path.join(f.data, 'gmail-read.ndjson'), '{"half');
  const restarted = createConnector(f.dependencies); restarted.setVault(f.vault); t.after(() => restarted.shutdown()); await restarted.init();
  before = count(); assert.equal((await restarted.sync()).complete, true); assert.equal(count() - before, 4);
  fs.truncateSync(fileOf(of('m5')), 3);
  before = reads(f).length; await restarted.sync(); assert.deepEqual(reads(f).slice(before), ['m5'], 'a file cut short is looked at again');
});

test('the live Gmail probe checks only the saved mailbox and sync refuses a different user', async t => {
  let changed = false;
  const f = fixture(t, { intercept: url => changed && url.pathname.endsWith('/profile') ? json({emailAddress:'someone@example.test'}) : null });
  await f.api.init();
  assert.equal(await f.api.checkLink(), true);
  assert.equal(f.api.getState().connectionVerified, true);
  changed = true;
  const run = await f.api.sync();
  assert.equal(run.ok, false);
  assert.equal(f.api.getState().needsReconnect,true);
  assert.deepEqual(f.requests.map(r => r.url.pathname.split('/').at(-1)), ['profile','profile']);
  assert.equal(f.records.length, 0);
});

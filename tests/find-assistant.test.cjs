'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { createAssistant } = require('../src/find/assistant');
const { createStatus } = require('../src/find/connections');
const { createLinks } = require('../electron/pcloud-links');
const { createConnector } = require('../src/google-photos/picker');
const auth = require('../src/google-photos/picker-auth');

function fixture() {
  const calls = [];
  const settings = { ...require('../src/settings').DEFAULTS };
  const sources = {
    cfg: { MEDIA_ROOT: 'private media', CLOUD_ROOT: 'private cloud' },
    access: async () => {},
    stat: async file => { calls.push(['stat', file]); return { isDirectory: () => true }; },
    store: {
      health: () => ({ loadFailed: false }), catalogRevision: () => 'one',
      counts: () => ({ images: 3000, videos: 20, total: 3025 }),
      everyRecord: () => [{ source: 'whatsapp' }, ...[{ id: 'one' }, { id: 'hidden' }, { id: 'held' }, { purged: true }, { sample: true }].map(row => ({ source: 'googlephotos', ...row }))],
      isHidden: id => id === 'hidden',
      isImportHeld: row => row.id === 'held',
    },
    google: { getState: () => ({ hasSavedSession: true, connectionVerified: false }), checkLink: async () => { calls.push('browser'); return true; } },
    picker: { getState: () => ({ linked: false }), checkLink: async () => { calls.push('picker'); return true; } },
    backup: { progress: () => ({ running: false, finishedAt: 100, done: 3, total: 3, copied: 2, failed: 1, lastError: 'sensitive text' }) },
    archiveBackup: { status: () => ({ lastAt: 50, lastError: 'private name' }) },
  };
  const status = createStatus(sources);
  const ai = { reply: {} };
  const ask = createAssistant({
    readSettings: () => settings, checkStatus: status,
    complete: async req => { calls.push(['ai', JSON.parse(req.user)]); return ai.reply; },
  });
  return { calls, settings, sources, status, ask, ai };
}

test('the header reports only known facts without launching sign-in or walking cloud files', async () => {
  const f = fixture();
  const data = await f.status();
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(([kind]) => kind === 'stat'));
  assert.equal(data.services[0].count, 1);
  assert.deepEqual(data.services.map(s => s.state), ['unknown', 'unknown', 'connected']);
  assert.deepEqual(data.counts, { photos: 3000, videos: 20, total: 3025, files: 5 });
  assert.equal(data.lastBackupAt, 50);
  assert.equal(data.backup.lastSweepAt, 100);
  assert.equal(data.backup.archiveFailed, true);
  assert.doesNotMatch(JSON.stringify(data), /private|sensitive/);
  f.sources.cfg.CLOUD_ROOT = '';
  f.sources.store.health = () => ({ loadFailed: true });
  const degraded = await f.status();
  assert.equal(degraded.services[1].state, 'unconfigured');
  assert.equal(degraded.services[2].state, 'unknown');
  assert.equal(degraded.counts.total, null);
});

test('a zero Gmail interval is manual and an expired Picker with no timeline needs its own sign-in', async () => {
  const { sources } = fixture();
  const status = createStatus({ ...sources,
    picker: { getState: () => ({ needsReconnect: true, linked: false }) },
    google: { getState: () => ({ enabled: false, hasSavedSession: false }) },
    readSource: () => ({ linked: true, enabled: true, syncMinutes: 0, connectionVerified: true, lastRun: {} }),
  });
  const { services } = await status({ ids: ['gmail', 'google'] });
  assert.equal(services.find(s => s.id === 'google').label, 'Reconnect Picker');
  assert.equal(services.find(s => s.id === 'gmail').label, 'Manual import');
});

test('the mixed request keeps the logo query intact and checks only the requested connections', async () => {
  const f = fixture();
  const q = 'Give me the Avello logo, which is the logo only.';
  const reply = await f.ask(q + ' Also check: am I connected to Google Photos & Picloud right now?', { ai: true, verify: true });
  assert.equal(reply.archiveQuery, q);
  assert.deepEqual(reply.services.map(s => s.id), ['google', 'pcloud']);
  assert.equal(reply.services[0].state, 'connected');
  assert.deepEqual(reply.actions.map(a => a.tab), ['connection', 'storage']);
  assert.ok(f.calls.includes('browser'));
  assert.ok(!f.calls.flat().includes('private media'));
  f.calls.length = 0;
  const chain = await f.ask('Are you currently connected right now to Google Photos, or is Picloud connected, or can you change this setting, or what are you able to do?');
  assert.equal(chain.archiveQuery, '');
  assert.match(chain.answer, /Which setting/);
  assert.match(chain.answer, /saved Library views/);
  assert.ok(!f.calls.includes('browser'));
});

test('a selected-photo authorization is distinct from saved sessions, failures and busy imports', async () => {
  const f = fixture();
  f.sources.picker.getState = () => ({ linked: true });
  for (const q of ['האם אני מחובר לגוגל פוטוס?', 'בין איך פארבונדן מיט Google Photos?', 'Ben ik verbonden met Google Photos?', 'Ist Google Fotos verbunden?', 'Google Photos est-il connecté ?']) {
    const result = await f.ask(q, { verify: true });
    assert.equal(result.services[0].state, 'connected', q);
    assert.equal(result.archiveQuery, '');
  }
  assert.ok(f.calls.every(c => c === 'picker'));
  f.sources.picker.getState = () => ({ linked: true, busy: true });
  assert.equal((await f.ask('Check Google Photos', { verify: true })).services[0].state, 'busy');
  f.sources.picker.getState = () => ({ linked: false });
  f.sources.google.checkLink = async () => { throw Error('secret'); };
  const failed = await f.ask('Check Google Photos', { verify: true });
  assert.equal(failed.services[0].state, 'unknown');
  assert.doesNotMatch(JSON.stringify(failed), /secret/);
});

test('archive searches never become connections, commands or writes, even with quoted instructions', async () => {
  const f = fixture();
  f.settings.aiEnabled = f.settings.aiConsent = true;
  for (const q of ['Avello logo', 'Find photos from Google Photos', 'Open the gate at noon', 'What did Nina say?', 'What did Nina say about the pCloud connection?', 'Search old messages about the pCloud connection', 'Find messages saying "is Google Photos connected?"', 'Find “disable notifications”', '“Check Google Photos”']) {
    const result = await f.ask(q, { ai: true, verify: true });
    assert.equal(result.archiveQuery, q);
    assert.deepEqual(result.actions, []);
    assert.deepEqual(result.services, []);
  }
  assert.deepEqual(f.calls, []);
});

test('backup questions distinguish conversation backups from media passes and perform no account check', async () => {
  const f = fixture();
  const reply = await f.ask('When was the last backup?', { verify: true });
  assert.equal(reply.archiveQuery, '');
  assert.equal(reply.actions[0].tab, 'storage');
  assert.match(reply.answer, /Last conversation and index backup/);
  assert.match(reply.answer, /latest archive backup attempt failed/);
  assert.match(reply.answer, /2 copied, 1 failed/);
  assert.deepEqual(reply.services, []);
  assert.deepEqual(f.calls, []);
});

test('capabilities, shortcuts, notifications and settings changes return review data only', async () => {
  const f = fixture();
  assert.match((await f.ask('What are you able to do?')).answer, /review/);
  assert.equal((await f.ask('Open conversations')).actions[0].view, 'convo');
  const categories = { notifyMessages: 'message', notifyArrivals: 'new photo', notifyBackups: 'backup',
    notifySources: 'import', notifyTasks: 'AI indexing', notifyUpdates: 'update', notifyOnProblem: 'error', notifyStatus: 'WhatsApp status' };
  for (const [key, name] of Object.entries(categories)) {
    const change = (await f.ask('Please turn off ' + name + ' notifications')).actions[0];
    assert.deepEqual([change?.type, change?.key, change?.current, change?.value], ['setting', key, true, false], name);
    assert.equal(f.settings[key], true);
  }
  assert.equal((await f.ask('Turn off notifications')).actions[0].tab, 'app');
  assert.equal((await f.ask('Can you set the theme to light?')).actions[0].value, 'light');
  assert.equal((await f.ask('Switch to compact mode')).actions[0].value, 'compact');
  assert.equal((await f.ask('Switch to list view')).actions[0].value, 'list');
  assert.equal((await f.ask('Turn off AI consent')).actions[0].tab, 'ai');
  const result = await f.ask('Create a saved view called Work for hardware invoices');
  assert.deepEqual(result.actions[0].filters, { q: 'hardware invoices', contentScope: 'all' });
  assert.equal(result.actions[0].name, 'Work');
  assert.equal(result.archiveQuery, '');
  assert.deepEqual((await f.ask('Create a saved view for photos')).actions[0].filters, { kind: 'photos' });
  assert.deepEqual(f.calls, []);
});

test('a palette can be requested by name without turning colour searches into settings changes', async () => {
  const f = fixture();
  assert.equal(f.settings.uiTheme, 'dark');
  for (const [query, value] of [
    ['Switch to Amethyst', 'amethyst'], ['Use the Cobalt theme', 'cobalt'],
    ['Change the palette to Copper', 'copper'], ['Light mode', 'light'], ['Match system', 'system'],
  ]) {
    const result = await f.ask(query, { ai: true });
    assert.equal(result.archiveQuery, '', query);
    assert.equal(result.actions[0]?.key, 'uiTheme', query);
    assert.equal(result.actions[0].value, value, query);
    assert.equal(f.settings.uiTheme, 'dark');
  }
  f.settings.uiTheme = 'amethyst';
  const mixed = await f.ask('Find my photos and switch to Emerald');
  assert.equal(mixed.archiveQuery, 'Find my photos');
  assert.equal(mixed.actions[0].value, 'dark');
  assert.match(mixed.answer, /Amethyst.*Emerald/);
  for (const text of ['Find messages about the copper theme', 'Cobalt', 'Use copper wire']) {
    assert.equal((await f.ask(text)).archiveQuery, text);
  }
  assert.deepEqual(f.calls, []);
});

test('multilingual command translation respects consent, local validation and cancellation', async () => {
  const f = fixture();
  const q = '通知をオフにできますか？';
  f.settings.aiEnabled = true;
  assert.equal((await f.ask(q, { ai: true })).archiveQuery, q);
  assert.deepEqual(f.calls, []);
  f.settings.aiConsent = true;
  f.ai.reply = { json: { commands: ['Disable backup notifications'], archiveQuery: '' }, cost: 0.002 };
  const action = await f.ask(q, { ai: true });
  assert.equal(action.actions[0].key, 'notifyBackups');
  assert.equal(action.cost, 0.002);
  assert.deepEqual(f.calls, [['ai', { request: q }]]);
  for (const invalid of [{ commands: ['Delete backups'] }, { commands: ['Set dark mode'], archiveQuery: 'private photos' }, { commands: [{ key: 'aiConsent' }] }]) {
    f.ai.reply = { json: { archiveQuery: '', ...invalid } };
    const reply = await f.ask(q, { ai: true });
    assert.equal(reply.archiveQuery, q);
    assert.deepEqual(reply.actions, []);
  }
  await assert.rejects(f.ask('Check Google Photos', { verify: true, signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.ok(!f.calls.includes('browser'));
});

test('pCloud checks the saved account without sharing a file or returning user information', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-ask-account-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let reply = { result: 0, userid: 234, email: 'private', quota: 12345 };
  const calls = [];
  const links = createLinks({ home, safeStorage: { decryptString: bytes => bytes.toString() },
    fetchImpl: async (url, options) => { calls.push({ url, options }); return Response.json(reply); } });
  assert.deepEqual(await links.request('check'), { connected: false, verified: false });
  assert.equal(calls.length, 0);
  fs.writeFileSync(path.join(home, 'pcloud-links.bin'), JSON.stringify({ hostname: 'eapi.pcloud.com', token: 'FAKE_TEST_BEARER_ONLY', clientId: 'demo-app-1' }));
  assert.deepEqual(await links.request('check'), { connected: true, verified: true });
  assert.equal(calls[0].url, 'https://eapi.pcloud.com/userinfo');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.body, '');
  reply = { result: 2000 };
  assert.match((await links.request('check')).error, /Sign in/);
});

test('Google Picker checks authorization without creating or clearing a selection', async () => {
  const clientId = '123-picker.apps.googleusercontent.com', urls = [];
  let revoked = false;
  const picker = createConnector({
    paths: { DATA_DIR: '.' }, settings: { read: () => ({ gmailClientId: clientId }) }, history: { read: () => null },
    fetchImpl: async url => {
      urls.push(url);
      if (url.endsWith('/sessions')) return Response.json({ id: 'one', pickerUri: 'https://photos.google.com/picker/one', mediaItemsSet: true });
      if (revoked) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ access_token: 'new-access', scope: auth.SCOPE, expires_in: 3600 });
    },
  });
  picker.setVault({ load: async () => ({ clientId, refreshToken: 'test', accessToken: 'test', expiresAt: Date.now() + 600000, scope: auth.SCOPE }), save: async () => true, clear: async () => true });
  await picker.init();
  await picker.createSession();
  const before = picker.getState().session;
  assert.ok(before.ready);
  assert.equal(await picker.checkLink(), true);
  assert.deepEqual(picker.getState().session, before);
  revoked = true;
  assert.equal(await picker.checkLink(), false);
  assert.equal(picker.getState().linked, false);
  assert.deepEqual(urls.slice(1), [auth.TOKEN_URL, auth.TOKEN_URL]);
});

test('live source status does not infer connectivity from a saved account or earlier import', async () => {
  const { sources } = fixture(), probes = [];
  const check = createStatus({ ...sources,
    readSource: key => ({ linked:true, account:'private@example.test', enabled:true, lastScanAt:Date.now(),
      lastRun:{complete:true}, busy:key==='gemini' }),
    checkSource: async (key, signal) => {
      signal.throwIfAborted(); probes.push(key);
      if (key === 'dropbox') throw Error('private error');
      return key === 'gmail';
    },
  });
  const ids = ['gmail', 'googledrive', 'dropbox', 'gemini'];
  await check({ids});
  assert.deepEqual(probes,[]);
  const result = await check({ids,verify:true});
  assert.deepEqual(probes.sort(),['dropbox','gmail','googledrive']);
  assert.deepEqual(result.services.map(s=>s.state),['connected','offline','unknown','busy']);
  assert.doesNotMatch(JSON.stringify(result),/private/);
});

test('verification reports inaccessible destinations, missing desktop and inconclusive sessions separately', async () => {
  const { sources } = fixture();
  const denied = sources.cfg.CLOUD_ROOT;
  const check = createStatus({ ...sources,
    access: async path => { if (path === denied) throw Error('denied'); },
    readSource: key => key === 'whatsapp' ? { status:'ready' } : { linked:false, vaultConfigured:false, needsReconnect:true },
    checkSource: async () => false,
    google: { getState: () => ({ enabled:true, hasSavedSession:true, connectionVerified:true }), checkLink: async () => null },
  });
  const result = await check({ ids:['google','gmail','whatsapp','local','pcloud'], verify:true });
  const byId = Object.fromEntries(result.services.map(s=>[s.id,s]));
  assert.equal(byId.google.state,'unknown');
  assert.equal(byId.gmail.label,'Desktop required');
  assert.equal(byId.whatsapp.state,'offline');
  assert.equal(byId.pcloud.state,'offline');
  assert.equal(byId.local.state,'connected');
  sources.cfg.CLOUD_ROOT = sources.cfg.MEDIA_ROOT;
  const same = await check({ ids:['local','pcloud'], verify:true });
  assert.equal(same.services.find(s=>s.id==='pcloud').label, 'Same as media folder');
});

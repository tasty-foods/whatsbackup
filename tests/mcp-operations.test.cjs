'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Ajv = require('ajv');
const { context, fail } = require('../src/mcp/context');
const operations = require('../src/mcp/operations');
const ajv = new Ajv({ strict: true });
const tools = Object.fromEntries(operations.map(tool => [tool.name, { ...tool, validate: ajv.compile(tool.inputSchema) }]));

async function call(name, args, ctx) {
  const tool = tools[name];
  assert.ok(tool.validate(args), ajv.errorsText(tool.validate.errors));
  return tool.run(args, ctx);
}

function fixture(reads, response = { ok: true }) {
  return {
    fail, posts: [],
    async api(method, route, body) {
      if (method === 'POST') { this.posts.push({ route, body }); return response; }
      assert.ok(Object.hasOwn(reads, route), route);
      return reads[route];
    },
  };
}

test('operation schemas distinguish reads, confirmed writes, local-only settings and irreversible actions', () => {
  assert.deepEqual(operations.filter(t => !t.write).map(t => t.name),
    ['app_overview', 'source_status', 'backup_status', 'cleanup_review', 'preferences', 'status_studio']);
  for (const tool of operations) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    if (tool.destructive) assert.equal(tool.write, true);
  }
  for (const patch of [{}, { statusDryRun: false }, { aiConsent: true }, { aiBaseUrl: 'https://example.invalid' },
    { keyphoneImport: true }, { captureConversations: true }, { backupConversations: true }, { port: 1111 }, { mediaRoot: 'D:\\' }]) {
    assert.equal(tools.update_preferences.validate(patch), false);
  }
  assert.equal(tools.run_import.validate({ action: 'start', source: 'gmail/disconnect' }), false);
  assert.equal(tools.cleanup_files.validate({ action: 'purge', ids: ['abc'] }), false);
  assert.equal(tools.cleanup_files.validate({ action: 'restore', ids: Array.from({ length: 51 }, (_, i) => String(i)) }), false);
  assert.equal(tools.run_backup.validate({ target: 'conversations', force: true }), false);
  assert.equal(tools.schedule_status.validate({ mode: 'live', kind: 'daily', at: '24:00' }), false);
  assert.equal(tools.queue_status.validate({ mode: 'dry_run', text: 'sample', file: '../x' }), false);
});

test('dashboard and source projections exclude pairing credentials, paths, prompts, errors and session URLs', async () => {
  const source = {
    linked: true, lastError: 'SECRET', account: 'SECRET', query: 'SECRET',
    progress: { saved: 4, currentFile: 'SECRET' }, lastRun: { failed: 1, firstError: 'SECRET' },
    session: { ready: true, pickerUri: 'SECRET' },
  };
  const ctx = fixture({
    '/api/state': { qr: 'SECRET', me: 'SECRET', cloudRoot: 'SECRET', backfill: { running: true, error: 'SECRET' } },
    '/api/health': { link: { status: 'qr', lastError: 'SECRET' }, indexHealth: { recovered: { path: 'SECRET' } } },
    '/api/storage': { total: 42, files: { dir: 'SECRET', bytes: 2 } },
    '/api/performance': { engineMemoryMB: 25, metadata: 'SECRET' },
    '/api/settings': { settings: { statusAiPrompt: 'SECRET', gmailClientId: 'SECRET', uiTheme: 'dark', cloudRoot: 'SECRET' } },
    '/api/sources/summary': { keyphone: { count: 8, bytes: 700 }, dirs: { images: 'SECRET' } },
    '/api/keyphone/import': { enabled: true, root: 'SECRET' }, '/api/chatgpt/state': source, '/api/gemini/state': source,
    '/api/google-photos/state': source, '/api/google-photos/picker/state': source, '/api/gmail/state': source,
    '/api/drives/googledrive/state': source, '/api/drives/pcloud/state': source, '/api/drives/dropbox/state': source, '/api/drives/photofolder/state': source,
  });
  const overview = await call('app_overview', { includePerformance: true, includeStorage: true }, ctx);
  const preferences = await call('preferences', {}, ctx);
  const status = await call('source_status', {}, ctx);
  assert.equal(overview.whatsapp.status, 'qr');
  assert.equal(overview.historyImport.hasError, true);
  assert.equal(overview.performance.engineMemoryMB, 25);
  assert.equal(preferences.editable.uiTheme, 'dark');
  assert.deepEqual(status.counts.keyphone, { count: 8, bytes: 700 });
  assert.equal(status.imports.gmail.progress.saved, 4);
  assert.equal(status.imports.pcloud.progress.saved, 4);
  assert.equal(status.imports.googlephotos_picker.selection.ready, true);
  assert.doesNotMatch(JSON.stringify([overview, preferences, status]), /SECRET/);
  assert.deepEqual(ctx.posts, []);
});

test('imports use fixed routes for linked sources only and never broaden a single-chat request', async () => {
  const ctx = fixture({
    '/api/chatgpt/state': { linked: false }, '/api/gmail/state': { linked: true },
    '/api/google-photos/picker/state': { linked: true, session: { ready: false } },
    '/api/gemini/state': { busy: true, status: 'connecting' },
  });
  await assert.rejects(call('run_import', { action: 'start', source: 'chatgpt' }, ctx), /Connect/);
  await assert.rejects(call('run_import', { action: 'cancel', source: 'gemini' }, ctx), /No import/);
  await assert.rejects(call('run_import', { action: 'start', source: 'googlephotos_picker' }, ctx), /choosing/);
  await assert.rejects(call('whatsapp_sync', { action: 'chat' }, ctx), /chatId/);
  await assert.rejects(call('whatsapp_sync', { action: 'catch_up', chatId: '123@lid' }, ctx), /only one/);
  await call('run_import', { action: 'retry_skipped', source: 'gmail' }, ctx);
  await call('whatsapp_sync', { action: 'chat', chatId: '123@g.us' }, ctx);
  await call('whatsapp_sync', { action: 'history', limit: 400 }, ctx);
  assert.deepEqual(ctx.posts, [
    { route: '/api/gmail/retry-skipped', body: {} },
    { route: '/api/chats/sync', body: { chatId: '123@g.us', limit: 200 } },
    { route: '/api/backfill', body: { limit: 400 } },
  ]);
});

test('offline cloud reports distinguish unknown, verified and missing files and require a preview for organization', async () => {
  const previewId = 'e37cf135-2848-4698-ab81-3ea039c7c522';
  const ctx = fixture({
    '/api/backup/progress': { lastError: 'SECRET' }, '/api/archive-backup': { dir: 'SECRET' },
    '/api/backup/organize/status': { message: 'SECRET' },
    '/api/backup/status?ids=1': { root: 'SECRET', configured: true, available: false, unknown: 1, onCloud: 5, onlyHere: 3, onlyHereIds: ['a', 'b', 'c'] },
  }, { ok: true, count: 2, previewId, root: 'SECRET', examples: [{ from: 'SECRET' }] });
  const report = await call('backup_status', { listMissing: true, offset: 1, limit: 1 }, ctx);
  assert.equal(report.coverage.unknown, 1);
  assert.match(report.coverage.warning, /unavailable/);
  assert.deepEqual(report.onlyHereIds.items, ['b']);
  assert.equal(report.onlyHereIds.nextOffset, 2);
  await assert.rejects(call('organize_cloud', { action: 'start', layout: 'flat' }, ctx), /Preview/);
  const preview = await call('organize_cloud', { action: 'preview', layout: 'flat' }, ctx);
  assert.doesNotMatch(JSON.stringify([report, preview]), /SECRET/);
  await call('organize_cloud', { action: 'start', layout: 'flat', previewId: preview.previewId }, ctx);
  assert.deepEqual(ctx.posts[1], { route: '/api/backup/organize/start', body: { layout: 'flat', previewId } });
});

test('cleanup keeps quarantine paths private and reports partial failures', async () => {
  const ctx = fixture({
    '/api/cleanup/list': { bytes: 5, items: [{ id: 'old', from: 'SECRET', files: [{ hash: 'SECRET' }] }] },
    '/api/cleanup/suggest': { groups: [{ reason: 'duplicate', items: [{ id: 'copy', keep: { id: 'original', serve: 'SECRET' } }] }] },
  }, { ok: true, moved: 1, failed: [{ id: 'last', error: 'SECRET' }] });
  const quarantine = await call('cleanup_review', { view: 'set_aside' }, ctx);
  const review = await call('cleanup_review', { view: 'suggestions', category: 'duplicate' }, ctx);
  const move = await call('cleanup_files', { action: 'set_aside', ids: ['copy', 'last'] }, ctx);
  assert.equal(review.candidates.items[0].keep.id, 'original');
  assert.equal(move.complete, false);
  assert.deepEqual(move.failedIds, ['last']);
  assert.doesNotMatch(JSON.stringify([quarantine, review, move]), /SECRET/);
  assert.equal(ctx.posts[0].route, '/api/cleanup/quarantine');
});

test('Status Studio respects local consent and mode, protects media paths, and rejects partial reorders', async () => {
  const summary = { enabled: true, consent: false, dryRun: false, folder: 'SECRET', slots: [] };
  const ctx = fixture({
    '/api/status/summary': summary,
    '/api/status/queue': [{ id: 1, type: 'image', body: 'SECRET' }, { id: 2, type: 'text', body: 'Hello', fail_reason: 'SECRET' }],
    '/api/status/history': [{ id: 1, type: 'video', body: 'SECRET', source_ref: 'SECRET', error: 'SECRET' }],
  });
  await assert.rejects(call('queue_status', { text: 'message', mode: 'live' }, ctx), /notice/);
  summary.consent = true;
  await assert.rejects(call('schedule_status', { mode: 'dry_run', kind: 'daily', at: '12:00' }, ctx), /mode/);
  await assert.rejects(call('schedule_status', { mode: 'live', kind: 'weekly', at: '12:00' }, ctx), /weekday/);
  await assert.rejects(call('manage_status', { action: 'reorder', ids: [1] }, ctx), /every/);
  const queue = await call('status_studio', { view: 'queue' }, ctx);
  const history = await call('status_studio', { view: 'history' }, ctx);
  assert.doesNotMatch(JSON.stringify([queue, history]), /SECRET/);
  assert.equal(queue.queue.items[1].body, 'Hello');
  assert.deepEqual(ctx.posts, []);
});

test('operations round-trip through the actual dashboard on an isolated profile without any clients or scheduler', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-operations-'));
  const old = { WB_HOME: process.env.WB_HOME, WB_NO_WHATSAPP: process.env.WB_NO_WHATSAPP, WA_CLOUD_DIR: process.env.WA_CLOUD_DIR };
  Object.assign(process.env, { WB_HOME: root, WB_NO_WHATSAPP: '1', WA_CLOUD_DIR: '' });
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    require('../src/messages').close();
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const store = require('../src/store');
  store.ensureDirs();
  store.loadAll();
  const settings = require('../src/settings');
  settings.write({ statusEnabled: true, statusConsent: true, statusDryRun: true, gmailClientId: 'SECRET' });
  server = await new Promise(resolve => {
    const s = require('../src/web')().listen(0, '127.0.0.1', () => resolve(s));
  });
  const ctx = context({ port: server.address().port, active: () => true });
  assert.equal((await call('app_overview', {}, ctx)).whatsapp.disabled, true);
  assert.equal((await call('source_status', {}, ctx)).imports.keyphone.available, false);
  await assert.rejects(call('run_import', { source: 'keyphone', action: 'start' }, ctx), /Phone/);
  const phone = require('../src/keyphone-import');
  t.mock.method(phone, 'status', () => ({ enabled: true, available: true }));
  t.mock.method(phone, 'configure', value => ({ enabled: value, running: true }));
  assert.equal((await call('run_import', { source: 'keyphone', action: 'start' }, ctx)).running, true);
  assert.deepEqual(phone.configure.mock.calls[0].arguments, [true]);
  await assert.rejects(call('run_backup', { target: 'conversations' }, ctx), /Enable/);
  assert.equal((await call('backup_status', { verify: true }, ctx)).coverage.configured, false);
  for (const uiTheme of ['light', 'system', 'amethyst', 'cobalt', 'copper', 'dark']) {
    const prefs = await call('update_preferences', { uiTheme }, ctx);
    assert.doesNotMatch(JSON.stringify(prefs), /SECRET/);
    assert.equal(settings.read().uiTheme, uiTheme);
  }
  assert.equal(settings.read().gmailClientId, 'SECRET');
  const repair = await call('archive_maintenance', { task: 'refile_sent', action: 'preview' }, ctx);
  assert.equal(repair.dryRun, true);
  assert.equal((await call('cleanup_review', { view: 'suggestions' }, ctx)).totalCount, 0);
  const item = await call('queue_status', { text: 'Test', template: 'paper', mode: 'dry_run' }, ctx);
  const slot = await call('schedule_status', { kind: 'weekly', at: '09:00', weekday: 0, mode: 'dry_run' }, ctx);
  assert.equal((await call('status_studio', { view: 'queue' }, ctx)).queue.items[0].id, item.id);
  assert.equal((await call('status_studio', { view: 'slots' }, ctx)).slots.items[0].weekday, 0);
  await call('manage_status', { action: 'disable_slot', id: slot.id }, ctx);
  assert.equal((await call('status_studio', { view: 'slots' }, ctx)).slots.items[0].enabled, 0);
  await call('manage_status', { action: 'remove_item', id: item.id }, ctx);
  assert.equal((await call('status_studio', { view: 'queue' }, ctx)).queue.total, 0);

  const photo = path.join(require('../src/config').IMAGES_DIR, 'sample.jpg');
  fs.writeFileSync(photo, 'synthetic contents');
  store.addRecord({ id: 'kp_trial', kind: 'image', source: 'keyphone', filename: 'sample.jpg', ts: Date.now() });
  const media = { mode: 'dry_run', recordId: 'media:kp_trial', caption: 'First caption' };
  const card = await call('queue_status', media, ctx);
  require('../src/status/store').failQueued(card.id, 'Not sent');
  await assert.rejects(call('queue_status', { ...media, caption: 'Changed caption' }, ctx), /already/);
  await call('manage_status', { action: 'remove_item', id: card.id }, ctx);
  assert.equal((await call('cleanup_files', { action: 'set_aside', ids: [media.recordId] }, ctx)).moved, 1);
  await assert.rejects(call('queue_status', media, ctx), /Library/);
  assert.equal((await call('cleanup_files', { action: 'restore', ids: ['kp_trial'] }, ctx)).restored, 1);
  assert.equal(fs.readFileSync(photo, 'utf8'), 'synthetic contents');
});

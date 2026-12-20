'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Ajv = require('ajv');
const { unzipSync } = require('fflate');
const sharp = require('sharp');

// Real loopback API and SQLite with an isolated Windows data folder. No
// provider or phone, and no startup of capture, importers or schedulers.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-mcp-library-'));
process.env.WB_HOME = home;
process.env.WB_NO_WHATSAPP = '1';
delete process.env.WA_CLOUD_DIR;
const cfg = require('../src/config');
const store = require('../src/store');
const messages = require('../src/messages');
const labels = require('../src/ai/store');
const tools = require('../src/mcp/library');
const { context, identifiers } = require('../src/mcp/context');
const ajv = new Ajv({ strict: true });
const catalog = new Map(tools.map(t => [t.name, { ...t, valid: ajv.compile(t.inputSchema) }]));
const chat = '123@c.us';
const ts = 1700000000000;
const exportsDir = path.join(cfg.DATA_DIR, 'exports');
let ctx, server, topicId;
async function run(tool, args = {}, overrides = {}) {
  const entry = catalog.get(tool);
  assert.ok(entry.valid(args), ajv.errorsText(entry.valid.errors));
  return entry.run(args, { ...ctx, ...overrides });
}
before(async () => {
  store.ensureDirs();
  const jpeg = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#bada55' } }).jpeg().toBuffer();
  for (const r of [
    { id: 'kp_1', source: 'keyphone', filename: 'phone.jpg' },
    { id: 'photo', filename: 'photo.jpg' },
    { id: 'voice', filename: 'voice.ogg', kind: 'voice' },
    { id: 'private', filename: 'hidden.jpg' },
    { id: 'local', localPreview: true, source: 'keyphone' },
    { id: 'sms', kind: 'document', source: 'keyphone' },
    { id: 'gone', purged: true },
    { id: 'unsafe', filename: '..\\outside.jpg' },
    { id: 'keyphone-' + 'a'.repeat(64) },
  ]) {
    if (['kp_1', 'photo', 'private'].includes(r.id)) fs.writeFileSync(path.join(cfg.IMAGES_DIR, r.filename), jpeg);
    store.addRecord({ kind: 'image', chat: 'Sample', ts, size: jpeg.length, caption: 'Example', ...r });
  }
  labels.putLabel({ kind: 'image', refId: 'private', contentHash: 'h', label: { caption: 'privatefixture' } });
  store.hide(['private']);
  messages.addMessage({ id: 'caption', chatId: chat, chatName: 'Example', ts, mediaId: 'private', body: 'privatefixture' });
  messages.addMessage({ id: 'msg', chatId: chat, chatName: 'Example', ts, body: 'Hello' });
  [topicId] = labels.putTopics(chat, [{ title: 'Meeting', summary: 'Agreed', decisions: ['Friday'], fromTs: ts, toTs: ts + 2, msgCount: 1 }]);
  server = await new Promise(resolve => {
    const http = require('../src/web')().listen(0, '127.0.0.1', () => resolve(http));
  });
  ctx = context({ port: server.address().port, ids: identifiers(), active: () => true });
});
after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  require('../src/content/search').invalidate();
  messages.close();
  assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
  assert.ok(path.basename(home).startsWith('wb-mcp-library-'));
  fs.rmSync(home, { recursive: true, force: true });
});

test('all schemas reject extra arguments and costs and changes need a write grant', () => {
  const reads = new Set(['preview_media', 'list_saved_views', 'list_groups', 'list_topics', 'list_finals', 'ai_status']);
  for (const t of catalog.values()) {
    assert.equal(t.valid({ path: 'elsewhere' }), false);
    assert.equal(!!t.write, !reads.has(t.name), t.name);
  }
  assert.equal(catalog.get('run_ai').valid({ job: 'full', aiConsent: true }), false);
  assert.equal(catalog.get('save_view').valid({ name: 'view', filters: { fake: true } }), false);
  assert.equal(catalog.get('export_local').valid({ ids: [], destination: 'elsewhere' }), false);
  assert.equal(catalog.get('set_favorites').valid({ ids: Array.from({ length: 51 }, (_, i) => String(i)), favorite: true }), false);
});

test('Library stars and previews work only for visible files, including imported Keyphone pictures', async () => {
  for (const id of ['private', 'gone', 'local', 'sms', 'keyphone-' + 'a'.repeat(64), 'missing']) {
    await assert.rejects(run('preview_media', { id }), /currently in the Library/);
    await assert.rejects(run('set_favorites', { ids: ['photo', id], favorite: true }), /currently in the Library/);
  }
  await assert.rejects(run('preview_media', { id: 'unsafe' }), /unavailable/);
  assert.deepEqual(require('../src/library').read().favorites, []);
  await run('set_favorites', { ids: ['media:kp_1'], favorite: true });
  assert.deepEqual(require('../src/library').read().favorites, ['kp_1']);
  const { content: [image] } = await run('preview_media', { id: 'media:kp_1' });
  assert.equal(image.type, 'image');
  assert.equal(image.mimeType, 'image/jpeg');
  assert.equal(Buffer.from(image.data, 'base64').readUInt16BE(), 0xffd8);
});

test('saved views retain desktop filter names, dates and removal semantics', async () => {
  const filters = { source: 'keyphone', favorite: true, sort: 'new', from: '2026-01-31' };
  await assert.rejects(run('save_view', { name: 'bad', filters: { ...filters, from: '2026-02-29' } }), /calendar/);
  const saved = await run('save_view', { name: 'Phone photos', filters });
  assert.deepEqual(saved.filters, filters);
  assert.deepEqual((await run('list_saved_views')).items, [saved]);
  await run('delete_view', { id: saved.id });
  assert.equal((await run('list_saved_views')).total, 0);
  assert.ok(store.get('kp_1'));
});

test('albums, projects and themes validate members, protect hidden items and persist corrections', async () => {
  for (const [kind, id] of [['media', 'voice'], ['chat', chat], ['topic', topicId]]) {
    const group = await run('manage_group', { action: 'create', kind, name: 'Group' });
    const groupId = group.id;
    await run('manage_group', { action: 'rename', kind, groupId, name: 'Renamed' });
    await run('assign_group', { action: 'move', kind, id: kind + ':' + id, groupId });
    if (kind === 'media') {
      labels.setMember('image', 'private', groupId, 'ai');
      await assert.rejects(run('assign_group', { kind, action: 'move', id: 'missing', groupId }), /Library/);
    }
    const groups = await run('list_groups', { kind });
    assert.equal(groups.items[0].members, 1);
    assert.equal(groups.items[0].name, 'Renamed');
    const members = await run('list_groups', { kind, groupId });
    assert.deepEqual(members.items.map(m => m.id), [id]);
    assert.equal(members.items[0].assignedBy, 'user');
    if (kind === 'media') assert.equal(members.items[0].kind, 'audio');
    if (kind === 'topic') {
      const list = await run('list_topics', { themeId: groupId, chatId: chat, query: 'friday' });
      assert.equal(list.items[0].id, topicId);
      assert.deepEqual(list.items[0].decisions, ['Friday']);
    }
    await run('assign_group', { action: 'unfile', kind, id });
    assert.equal((await run('list_groups', { kind, groupId })).total, 0);
    await run('manage_group', { action: 'delete', kind, groupId });
    assert.equal((await run('list_groups', { kind })).total, 0);
  }
});

test('version review excludes unavailable sets and never exposes a Finals path', async () => {
  function create(members) {
    return labels.putFinalSet({ setKey: labels.setKeyFor(members), kind: 'image', chat: 'Example', members, suggestedId: members[0] });
  }
  const setId = create(['kp_1', 'photo']);
  const hiddenId = create(['photo', 'private']);
  assert.equal((await run('list_finals')).total, 1);
  await assert.rejects(run('choose_final', { id: 'photo', setId: hiddenId }), /visible member/);
  await assert.rejects(run('choose_final', { id: 'voice', setId }), /visible member/);
  await run('review_versions', { setId, action: 'dismiss' });
  await run('review_versions', { setId, action: 'reopen' });
  const kept = await run('choose_final', { id: 'media:kp_1', setId });
  assert.deepEqual(kept, { kept: true, local: true, cloud: false });
  const marked = await run('list_finals', { status: 'marked' });
  assert.equal(marked.items[0].id, 'kp_1');
  assert.ok(!JSON.stringify(marked).includes('Finals'));
  assert.ok(fs.existsSync(labels.finalMark('kp_1').local_path));
});

test('AI permissions never change and selection cannot broaden into a full job', async () => {
  const status = await run('ai_status', { estimate: true });
  assert.equal(status.enabled, false);
  assert.ok(status.estimate.todo);
  await assert.rejects(run('ask_archive_ai', { query: 'example' }), /approve AI/);
  await assert.rejects(run('run_ai', { job: 'full' }), /approve AI/);
  assert.equal(require('../src/settings').read().aiEnabled, false);
  const calls = [];
  const state = { enabled: true, consent: true, configured: true, analyseImages: true, capabilities: { audio: true } };
  const api = async (method, route, body) => {
    if (route === '/api/ai/status') return state;
    calls.push({ method, route, body });
    return { ok: true, started: true, key: 'secret' };
  };
  await assert.rejects(run('run_ai', { job: 'full', ids: ['photo'] }, { api }), /IDs/);
  await assert.rejects(run('run_ai', { job: 'selection' }, { api }), /IDs/);
  await assert.rejects(run('run_ai', { job: 'selection', ids: ['private'] }, { api }), /Library/);
  await assert.rejects(run('run_ai', { job: 'selection', ids: ['voice'] }, { api }), /switched off/);
  await assert.rejects(run('run_ai', { job: 'arrange' }, { api: async () => ({ ...state, paused: true }) }), /paused/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await run('run_ai', { job: 'selection', ids: ['media:photo'] }, { api }), { ok: true, started: true });
  assert.equal(calls[0].route, '/api/ai/run');
  assert.deepEqual(calls[0].body.ids, ['photo']);
});

test('set-aside items cannot leak back via old vectors, queued versions or a linked message caption', async () => {
  const retrieve = require('../src/find/retrieve');
  const plan = require('../src/find/plan').localPlan('privatefixture', Date.now(), { isChat: retrieve.isChat });
  const found = await retrieve.run(plan, { vectors: [{ kind: 'image', refId: 'private', score: 0.99 }] });
  assert.ok(!found.ranked.some(h => h.id === 'private' || h.id === 'caption'));
  assert.equal(require('../src/ai/embed').textFor('image', 'private'), null);
  const judgement = await require('../src/ai/finals').judgeSet({}, { members: ['photo', 'private'] });
  assert.ok(judgement.skipped);
});

test('Ask anything only returns selected facts, fails closed on stale sources and never forwards provider metadata', async () => {
  let key = 'media:photo';
  const api = async (method, route, body) => {
    if (route === '/api/ai/status') return { enabled: true, consent: true, configured: true };
    assert.equal(route, '/api/find');
    assert.deepEqual(body, { q: 'Which photo?', ai: true, check: true });
    return {
      ai: { used: true, provider: 'secret' }, answer: 'The first photo.', sources: [key], best: [], top: [],
      stage: 'checked', cost: 0.02, total: 1, notices: [{ code: 'info', text: 'secret' }],
      groups: { image: [{ key, type: 'image', snippet: 'One', record: { path: 'secret' }, originalUrl: 'secret' }] },
    };
  };
  const ask = () => run('ask_archive_ai', { query: 'Which photo?' }, { api });
  const result = await ask();
  assert.equal(result.matches[0].id, 'media:photo');
  assert.equal(result.matches[0].source, true);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  key = 'message:caption';
  await assert.rejects(ask(), /archive changed/);
  key = 'media:private';
  await assert.rejects(ask(), /archive changed/);
});

test('a linked file cannot be previewed, kept or copied into a ZIP', async () => {
  const filename = 'link.jpg';
  store.addRecord({ id: 'linked', filename, ts, kind: 'image' });
  const source = path.join(home, 'outside.jpg');
  fs.writeFileSync(source, 'not an archived file');
  fs.linkSync(source, path.join(cfg.IMAGES_DIR, filename));
  await assert.rejects(run('preview_media', { id: 'linked' }), /unlinked/);
  await assert.rejects(run('choose_final', { id: 'linked' }), /unlinked/);
  await assert.rejects(run('export_local', { ids: ['linked'] }), /unlinked/);
  assert.equal(fs.readdirSync(exportsDir).length, 0);
});

test('exports use a fixed, local destination, keep only selected bytes and omit set-aside captions', async () => {
  const zip = await run('export_local', { ids: ['media:kp_1', 'photo'] });
  assert.equal(zip.files, 2);
  assert.equal(path.basename(zip.filename), zip.filename);
  const entries = unzipSync(fs.readFileSync(path.join(exportsDir, zip.filename)));
  assert.equal(Object.keys(entries).length, 2);
  for (const bytes of Object.values(entries)) assert.deepEqual(Buffer.from(bytes), fs.readFileSync(path.join(cfg.IMAGES_DIR, 'phone.jpg')));
  const transcript = await run('export_local', { chatId: 'chat:' + chat });
  const row = JSON.parse(fs.readFileSync(path.join(exportsDir, transcript.filename), 'utf8'));
  assert.equal(row.body, 'Hello');
  assert.equal(row.mediaServe, undefined);
  assert.equal(transcript.messages, 1);
  await assert.rejects(run('export_local', { ids: ['private'] }), /Library/);
  await assert.rejects(run('export_local', { ids: ['voice'] }), /missing/);
  await assert.rejects(run('export_local', { ids: ['unsafe'] }), /unavailable/);
  const original = cfg.CLOUD_ROOT;
  try {
    cfg.CLOUD_ROOT = home;
    await assert.rejects(run('export_local', { ids: ['photo'] }), /outside the cloud/);
  } finally { cfg.CLOUD_ROOT = original; }
  assert.equal(fs.readdirSync(exportsDir).length, 2);
});

'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Ajv = require('ajv');

// Exercise the actual archive, label, SQLite and local search implementations
// with an isolated home. No desktop instance or provider is running here.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-mcp-archive-'));
process.env.WB_HOME = home;
delete process.env.WA_CLOUD_DIR;
const store = require('../src/store');
const messages = require('../src/messages');
const labels = require('../src/ai/store');
const library = require('../src/library');
const tools = require('../src/mcp/archive');
const validator = new Ajv({ strict: true });
const catalog = new Map(tools.map(t => [t.name, { ...t, valid: validator.compile(t.inputSchema) }]));
const link = key => 'https://mock.invalid/record#' + encodeURIComponent(key);
async function call(name, args = {}) {
  const tool = catalog.get(name);
  assert.ok(tool.valid(args), validator.errorsText(tool.valid.errors));
  return tool.run(args, { link, fail: message => new Error(message) });
}
after(() => {
  require('../src/content/search').invalidate();
  messages.close();
  fs.rmSync(home, { recursive: true, force: true });
});

const ts = Date.parse('2026-12-12T15:00:00Z');
const chatId = '111@c.us';
const name = 'Café Sunrise';
store.ensureDirs();
for (const file of [
  { id: 'doc', kind: 'document', docName: 'C:\\private\\invoice.pdf', filename: 'saved.pdf', size: 12 },
  { id: 'voice', kind: 'voice', filename: 'note.ogg', size: 30 },
  { id: 'video', kind: 'video', filename: 'clip.mp4', size: 100 },
  { id: 'kp:1', kind: 'image', source: 'keyphone', chat: 'Keyphone', filename: 'kp1.jpg', size: 10 },
  { id: 'mail', kind: 'document', source: 'gmail', filename: 'order.pdf', ts: ts - 86400000 },
  { id: 'secret', kind: 'image', caption: 'restrictedfixture' },
  { id: 'removed', kind: 'image', caption: 'restrictedfixture', purged: ts },
  { id: 'preview', kind: 'image', source: 'keyphone', localPreview: true, caption: 'restrictedfixture' },
  { id: 'sms', kind: 'document', source: 'keyphone', caption: 'restrictedfixture' },
  { id: 'sample', kind: 'image', sample: true, caption: 'restrictedfixture' },
]) {
  store.addRecord({ ts, dir: 'in', chat: name, path: 'C:\\private', serve: '/media/private', ...file });
}
store.hide(['secret']);
library.favorite(['kp:1', 'secret'], true);
const label = (kind, refId, data) => labels.putLabel({ kind, refId, contentHash: refId,
  label: { ...data, yiddishJobId: 'job-secret', factsError: 'key-secret' } });
const fullText = 'total €514' + ' fish'.repeat(4010);
label('document', 'doc', { totalPages: 2, chunks: [{ page: 1, text: 'Quotation for pastries' }, { page: 2, ocr: true, text: fullText }] });
label('audio', 'voice', { transcript: 'Yiddish recordings about cranberries' });
label('video', 'video', { frames: [{ seconds: 42, description: 'Loading the cargo' }] });
label('image', 'kp:1', { text_in_image: 'Keyphone bike', caption: 'Parking outside' });
label('image', 'secret', { text_in_image: 'restrictedfixture' });
const albumId = labels.createGroup({ kind: 'media', name: 'Bicycles', description: 'Riding' });
labels.setMember('image', 'kp:1', albumId);
messages.upsertContacts([{ id: chatId, name, number: '3212345678' }]);
messages.upsertChats([{ id: chatId, name, lastTs: ts }, { id: '222@g.us', name: 'Old team', lastTs: ts, isGroup: true }]);
messages.addMany([
  { id: 'a', body: 'Returning my ticket' },
  { id: 'b', body: 'Ticket closed', fromMe: true },
  { id: 'c', body: 'Last ticket attached', mediaId: 'doc', mediaKind: 'document' },
  { id: 'd', body: 'restrictedfixture', mediaId: 'secret' },
  { id: 'e', body: 'First words', ts: ts - 86400000 },
].map(m => ({ ts, chatId, chatName: name, ...m })));
messages.updateBody('e', 'Actually the second version');
messages.markRevoked('e');
const [topicId] = labels.putTopics(chatId, [{ title: 'Deliveries', summary: 'Apples arrive soon', fromTs: ts, toTs: ts, decisions: ['Meet at noon'] }]);

test('archive descriptors only permit structured reads', () => {
  assert.equal(tools.length, 9);
  for (const t of tools) {
    assert.ok(!t.write && !t.openWorld);
    assert.equal(t.inputSchema.additionalProperties, false);
  }
  assert.equal(catalog.get('fetch').valid({ id: 'x', path: 'c:\\bad' }), false);
  assert.equal(catalog.get('search').valid({ query: ' ' }), false);
  assert.equal(catalog.get('browse_library').valid({ limit: 10000 }), false);
  assert.equal(catalog.get('search_messages').valid({ query: 'ok', cursor: { ts } }), false);
});

test('search citations resolve for all saved content types, including voice notes and imported Keyphone photos', async () => {
  for (const [query, id, wanted] of [
    ['cranberries', 'media:voice', /Yiddish recordings/],
    ['cargo', 'media:video', /42s/],
    ['pastries', 'media:doc', /Quotation/],
    ['bike', 'media:kp:1', /Keyphone bike/],
    ['ticket', 'message:c', /Last ticket/],
    ['Sunrise', 'chat:' + chatId, /Sunrise/],
    ['Sunrise', 'contact:' + chatId, /3212345678/],
    ['apples', 'topic:' + topicId, /Meet at noon/],
    ['Bicycles', 'album:' + albumId, /Riding/],
  ]) {
    const { results } = await call('search', { query });
    const hit = results.find(r => r.id === id);
    assert.ok(hit, id + ' missing for ' + query);
    assert.deepEqual(Object.keys(hit).sort(), ['id', 'title', 'url']);
    assert.equal(hit.url, link(id));
    const item = await call('fetch', { id });
    assert.equal(item.id, id);
    assert.equal(item.url, hit.url);
    assert.match(item.text, wanted);
    assert.doesNotMatch(JSON.stringify(item), /private|key-secret|job-secret/);
  }
});

test('documents expose page-local OCR and continuation without duplicate snippets', async () => {
  const doc = await call('fetch', { id: 'media:doc' });
  assert.equal(doc.metadata.filename, 'invoice.pdf');
  assert.equal(doc.metadata.nextOffset, 18000);
  const tail = await call('read_content', { id: doc.id, offset: doc.metadata.nextOffset });
  assert.equal(tail.metadata.nextOffset, null);
  assert.ok((doc.text + tail.text).endsWith(fullText));
  const page = await call('read_content', { id: doc.id, page: 2, limit: 100 });
  assert.match(page.text, /Page 2 · OCR/);
  assert.doesNotMatch(page.text, /pastries/);
  await assert.rejects(call('read_content', { id: doc.id, page: 3 }), /No indexed/);
});

test('library filters and dates are applied before paging', async () => {
  for (const filter of [{ source: 'keyphone' }, { favorite: true }, { albumId }, { query: 'parking bike' }]) {
    const out = await call('browse_library', filter);
    assert.deepEqual(out.items.map(r => r.mediaId), ['kp:1']);
    assert.equal(out.items[0].favorite, true);
  }
  const args = { from: '2026-12-12', to: '2026-12-12T16:00:01+01:00', limit: 2 };
  const a = await call('browse_library', args);
  const b = await call('browse_library', { ...args, offset: a.nextOffset });
  assert.equal(a.total, 4);
  assert.equal(b.nextOffset, null);
  assert.equal(new Set([...a.items, ...b.items].map(r => r.id)).size, 4);
  assert.doesNotMatch(JSON.stringify(a), /private/);
  await assert.rejects(call('browse_library', { from: '2026-02-30' }), /YYYY-MM-DD/);
  await assert.rejects(call('archive_activity', { from: '2026-12-15', to: '2026-12-01' }), /end/);
});

test('no quarantine, purged or preview-only records, including via message aliases or guessed IDs', async () => {
  const query = 'restrictedfixture';
  assert.deepEqual((await call('search', { query })).results, []);
  assert.deepEqual((await call('search_messages', { query })).items, []);
  assert.deepEqual((await call('browse_library', { query })).items, []);
  for (const id of ['media:secret', 'media:preview', 'media:sms', 'media:removed', 'media:sample', 'message:d', '../data/settings.json']) {
    await assert.rejects(call('fetch', { id }), /unavailable/);
  }
  store.hide(['kp:1']);
  try {
    assert.deepEqual((await call('search', { query: 'bike' })).results, []);
    await assert.rejects(call('fetch', { id: 'media:kp:1' }), /unavailable/);
  } finally { store.unhide(['kp:1']); }
});

test('thread and keyword cursors keep all same-second rows, with edit flags and raw attachment ids', async () => {
  for (const method of ['read_thread', 'search_messages']) {
    const args = { chatId, from: '2026-12-12', limit: 2, ...(method === 'search_messages' ? { query: 'ticket' } : {}) };
    const a = await call(method, args);
    assert.deepEqual(a.items.map(m => m.messageId), ['c', 'b']);
    assert.equal(a.items[0].mediaId, 'doc');
    const b = await call(method, { ...args, cursor: a.nextCursor });
    assert.deepEqual(b.items.map(m => m.messageId), ['a']);
    assert.equal(b.nextCursor, null);
    const sent = await call(method, { ...args, direction: 'out' });
    assert.deepEqual(sent.items.map(m => m.messageId), ['b']);
  }
  const earliest = await call('read_thread', { chatId, order: 'oldest', limit: 1 });
  const edited = await call('fetch', { id: earliest.items[0].id });
  assert.ok(edited.metadata.edited && edited.metadata.revoked);
  assert.match(edited.text, /second version[\s\S]+First words/);
  assert.deepEqual((await call('read_thread', { chatId: "' OR 1=1 --" })).items, []);
});

test('contacts, chats and archive statistics distinguish known chats, stored messages and visible files', async () => {
  const people = await call('search_contacts', { query: '+32 1234' });
  assert.equal(people.items[0].contactId, chatId);
  assert.equal((await call('list_chats', { query: 'Cafe' })).items[0].chatId, chatId);
  assert.equal((await call('list_chats', { behind: true })).items[0].chatId, '222@g.us');
  const out = await call('archive_activity', { from: '2026-12-12' });
  assert.equal(out.messages.sent, 1);
  assert.equal(out.messages.busiest[0].chatId, chatId);
  assert.equal(out.library.knownBytes, 152);
  assert.deepEqual(out.library.bySource, { whatsapp: 3, keyphone: 1 });
});

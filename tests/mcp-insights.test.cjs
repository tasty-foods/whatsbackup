'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Ajv = require('ajv');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-mcp-insights-'));
process.env.WB_HOME = home;
delete process.env.WA_CLOUD_DIR;
const messages = require('../src/messages');
const store = require('../src/store');
const tools = require('../src/mcp/insights');
const archive = require('../src/mcp/archive');
const { fail } = require('../src/mcp/context');
const validator = new Ajv({ strict: true });
const catalog = new Map([...tools, ...archive].map(t => [t.name, { ...t, valid: validator.compile(t.inputSchema) }]));
const link = id => 'https://example.invalid/#' + encodeURIComponent(id);
async function call(name, args = {}) {
  const tool = catalog.get(name);
  assert.ok(tool.valid(args), validator.errorsText(tool.valid.errors));
  return tool.run(args, { link, fail });
}
after(() => {
  messages.close();
  fs.rmSync(home, { recursive: true, force: true });
});

const hour = 3600000;
const ts = Math.floor((Date.now() - 3 * hour) / 1000) * 1000;
const chatId = '111@c.us';
const row = (id, extra = {}) => ({ id, ts, chatId, chatName: 'Shop', body: id, ...extra });
const ids = response => response.items.map(m => m.messageId);
store.ensureDirs();
for (const record of [
  { id: 'photo' }, { id: 'hidden' }, { id: 'removed', purged: ts },
  { id: 'synthetic', sample: true }, { id: 'preview', source: 'keyphone', localPreview: true },
]) store.addRecord({ kind: 'image', ts, ...record });
store.hide(['hidden']);
messages.upsertContacts([{ id: '555@c.us', lid: '777@lid', isMe: true }]);
messages.upsertChats([
  { id: chatId, lastTs: ts + 4 * 60000 },
  { id: '333@lid', lastTs: ts - 5 * hour, archived: true },
]);
messages.addMany([
  row('old', { ts: ts - 1000 }), row('a'), row('c', { fromMe: true }), row('e'),
  row('f', { mediaId: 'photo', mediaServe: '/media/private-path', body: 'See the picture?' }),
  row('h'), row('i'), row('new', { ts: ts + 1000 }),
  row('b', { mediaId: 'hidden' }), row('d', { mediaId: 'removed' }), row('g', { mediaId: 'preview' }),
  row('j', { mediaId: 'synthetic' }), row('k', { mediaServe: '/api/keyphone/photos/abc' }),
  row('l', { mediaId: 'missing' }), row('sample_1'), row('keyphone-123'),
  row('answered-in', { chatId: '222@c.us' }), row('answered-out', { chatId: '222@c.us', fromMe: true }),
  row('waiting', { chatId: '333@lid', ts: ts - 5 * hour }),
  row('group', { chatId: '444-222@g.us' }), row('self', { chatId: '555@c.us' }),
  row('alias', { chatId: '777@lid' }), row('broadcast', { chatId: 'status@broadcast' }),
  row('previous', { chatId: '888@c.us' }), row('z', { chatId: '888@c.us', mediaId: 'hidden' }),
  row('hidden', { chatId: '999@c.us' }), row('revoked', { chatId: '101@c.us' }),
]);
messages.markRevoked('revoked');
messages.updateBody('e', 'Updated');

test('insights use bounded read-only schemas and reject invalid time ranges', async () => {
  for (const tool of tools) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(!tool.write && !tool.openWorld);
  }
  assert.equal(catalog.get('awaiting_reply').valid({ limit: 1000 }), false);
  assert.equal(catalog.get('message_context').valid({ messageId: 'f', before: -1 }), false);
  assert.equal(catalog.get('message_context').valid({ messageId: 'f', chatId: '999@c.us' }), false);
  await assert.rejects(call('awaiting_reply', { from: '2026-02-30' }), /YYYY-MM-DD/);
});

test('awaiting_reply uses the unfiltered last row, excludes self, and reports uncertainty and later activity', async () => {
  const first = await call('awaiting_reply', { limit: 1 });
  assert.equal(first.total, 2);
  assert.equal(first.nextOffset, 1);
  assert.match(first.note, /cannot establish/);
  assert.deepEqual(ids(first), ['new']);
  assert.equal(first.items[0].possibleSyncGap, true);
  assert.equal(first.items[0].url, link('message:new'));
  const rest = await call('awaiting_reply', { offset: first.nextOffset });
  assert.deepEqual(ids(rest), ['waiting']);
  assert.equal(rest.items[0].archived, true);
  assert.equal(rest.items[0].possibleSyncGap, false);
  const groups = await call('awaiting_reply', { includeGroups: true, order: 'oldest' });
  assert.deepEqual(ids(groups), ['waiting', 'group', 'new']);
  assert.equal(groups.items[1].possibleSyncGap, null);
  assert.deepEqual(ids(await call('awaiting_reply', { minHours: 4 })), ['waiting']);
  assert.deepEqual(ids(await call('awaiting_reply', { from: new Date(ts).toISOString() })), ['new']);
});

test('message_context keeps same-second neighbours and both continuation cursors in the original chat', async () => {
  const around = await call('message_context', { messageId: 'message:f', before: 2, after: 1 });
  assert.deepEqual(ids(around), ['c', 'e', 'f', 'h']);
  assert.equal(around.anchorIndex, 2);
  assert.equal(around.items[1].edited, true);
  assert.equal(around.items[2].mediaId, 'photo');
  assert.equal(around.url, link('message:f'));
  assert.doesNotMatch(JSON.stringify(around), /private-path/);
  assert.deepEqual(ids(await call('read_thread', { chatId, cursor: around.olderCursor })), ['a', 'old']);
  assert.deepEqual(ids(await call('read_thread', { chatId, order: 'oldest', cursor: around.newerCursor })), ['i', 'new']);
  assert.deepEqual(ids(await call('message_context', { messageId: 'f', before: 0, after: 0 })), ['f']);
});

test('message_context excludes linked, hidden, synthetic, unindexed, preview-only and purged content on both sides', async () => {
  const around = await call('message_context', { messageId: 'f', before: 20, after: 20 });
  assert.deepEqual(ids(around), ['old', 'a', 'c', 'e', 'f', 'h', 'i', 'new']);
  for (const messageId of ['b', 'd', 'g', 'j', 'k', 'l', 'sample_1', 'keyphone-123', 'hidden', "' OR 1=1 --"]) {
    await assert.rejects(call('message_context', { messageId }), /unavailable/);
  }
  store.hide(['photo']);
  try { await assert.rejects(call('message_context', { messageId: 'f' }), /unavailable/); }
  finally { store.unhide(['photo']); }
});

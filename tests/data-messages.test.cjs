// The conversation database: which chats a catch-up visits, what happens to a
// batch with one bad row, edits that keep the first wording, and files that
// reach the gallery after their message row was written.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function freshMessages() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-data-messages-'));
  process.env.WB_HOME = root;
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/](messages|config|settings|paths)\.js$/.test(k)) delete require.cache[k];
  const messages = require('../src/messages');
  messages.init();
  const quiet = console.error;
  console.error = () => {};
  return { messages, done: () => { console.error = quiet; messages.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

const msg = (id, extra = {}) => ({ id, chatId: '1@c.us', chatName: 'Anna', ts: 1000, fromMe: false, type: 'chat', body: 'hello ' + id, ...extra });

test('catch-up visits archived chats too, open chats first', () => {
  const h = freshMessages();
  const { messages } = h;
  messages.upsertChats([
    { id: 'archived@g.us', name: 'Busy group', isGroup: true, lastTs: 2000, archived: true },
    { id: 'open@c.us', name: 'Anna', lastTs: 1000, archived: false },
  ]);
  assert.deepEqual(messages.chatsNeedingSync().map((c) => c.id), ['open@c.us', 'archived@g.us']);
  messages.noteSynced('archived@g.us', 2000);
  assert.deepEqual(messages.chatsNeedingSync().map((c) => c.id), ['open@c.us']);
  h.done();
});

test('one row that cannot be stored no longer costs the rest of the batch', () => {
  const h = freshMessages();
  const { messages } = h;
  const batch = [msg('a'), msg('b', { id: { not: 'a string' } }), msg('c')];
  const out = messages.addManyDetailed(batch);
  assert.equal(out.saved, 2);
  assert.equal(out.failed, 1);
  assert.equal(out.fatal, false);
  assert.ok(messages.getById('a') && messages.getById('c'));
  assert.equal(messages.health().ok, false);
  assert.match(messages.health().lastError, /./);
  // The plain form still answers with a number: how many were newly saved.
  assert.equal(messages.addMany([msg('d'), msg('a')]), 1);
  assert.equal(messages.health().ok, true);
  // Nothing at all could be stored: the caller must not treat the batch as done.
  const none = messages.addManyDetailed([msg('x', { id: {} }), msg('y', { id: [] }), msg('z', { chatId: null })]);
  assert.equal(none.saved, 0);
  assert.equal(none.fatal, true);
  h.done();
});

test('an edit keeps the first wording, and a repeated edit event changes nothing', () => {
  const h = freshMessages();
  const { messages } = h;
  messages.addMany([msg('p', { body: 'I will pay 4,500 on Friday' })]);
  assert.equal(messages.updateBody('p', 'I will pay 3,500 on Friday', 5000), 1);
  assert.equal(messages.updateBody('p', 'I will pay 3,000 on Friday', 6000), 1);
  assert.equal(messages.updateBody('p', 'I will pay 3,000 on Friday', 7000), 0);
  const row = messages.getById('p');
  assert.equal(row.body, 'I will pay 3,000 on Friday');
  assert.equal(row.originalBody, 'I will pay 4,500 on Friday');
  assert.equal(row.edited, 1);
  assert.equal(row.editedAt, 6000);
  assert.equal(messages.search('3,000', 10).length, 1);
  h.done();
});

test('a file saved after its message row exists is linked to the conversation once', () => {
  const h = freshMessages();
  const { messages } = h;
  messages.addMany([msg('v', { type: 'video', body: '' }), msg('w', { type: 'image', body: '' })]);
  assert.equal(messages.linkMedia('v', 'video', '/media/videos/v.mp4', 'v'), 1);
  assert.equal(messages.getThread('1@c.us', 0, 10).find((r) => r.id === 'v').mediaServe, '/media/videos/v.mp4');
  const records = [
    { id: 'w', kind: 'image', serve: '/media/images/w.jpg' },
    { id: 'v', kind: 'video', serve: '/media/videos/other.mp4' },          // already linked: left alone
    { id: 'g', kind: 'image', serve: '/x.jpg', source: 'gemini' },
  ];
  assert.equal(messages.relinkMedia(records), 1);
  assert.equal(messages.relinkMedia(records), 0);
  assert.equal(messages.getById('w').mediaServe, '/media/images/w.jpg');
  assert.equal(messages.getById('v').mediaServe, '/media/videos/v.mp4');
  h.done();
});

test('search applies the date range inside the query, not after the row limit', () => {
  const h = freshMessages();
  const { messages } = h;
  const rows = [];
  for (let i = 0; i < 61; i++) rows.push(msg('old' + i, { ts: 1000 + i, body: 'the oven is broken' }));
  rows.push(msg('inside', { ts: 50000, body: 'oven repaired', chatName: 'Bakery' }));
  messages.addMany(rows);
  const hits = messages.search('oven', 60, { from: 40000, to: 60000 });
  assert.deepEqual(hits.map((r) => r.id), ['inside']);
  assert.deepEqual(messages.search('oven', 60, { chatLike: 'baker' }).map((r) => r.id), ['inside']);
  h.done();
});

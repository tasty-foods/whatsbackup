'use strict';
// Folding another archive in starts with a copy of the message database. That
// copy has to hold everything, also what SQLite still keeps in its log file.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const home = process.env.WB_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "wb-api-merge-o'neil-"));
process.env.WB_NO_WHATSAPP = '1';
delete process.env.WA_CLOUD_DIR;

test('the copy made before a merge holds every message', async (t) => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-api-merge-other-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.mkdirSync(path.join(other, 'data'), { recursive: true });
  fs.writeFileSync(path.join(other, 'data', 'index.ndjson'), JSON.stringify({ id: 'theirs', ts: 1, kind: 'image', chat: 'c', filename: 'theirs.jpg' }) + '\n');
  new DatabaseSync(path.join(other, 'data', 'messages.db')).close();

  const messages = require('../src/messages');
  require('../src/store').ensureDirs();
  messages.addMany(Array.from({ length: 500 }, (_, i) => ({ id: 'm' + i, chatId: 'c@c.us', chatName: 'c', ts: i + 1, fromMe: false, type: 'chat', body: 'hello ' + i })));
  const server = await new Promise((resolve) => { const s = require('../src/web')().listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => { server.close(); server.closeAllConnections(); messages.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const merge = async (dryRun) => (await fetch(`http://127.0.0.1:${server.address().port}/api/maintenance/merge-from`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: other, dryRun }) })).json();

  assert.equal((await merge(true)).backup, null);
  const out = await merge(false);
  assert.deepEqual(out.errors, []);
  assert.equal(out.records.added, 1);
  assert.equal(path.dirname(out.backup), path.join(home, 'data'));
  const copy = new DatabaseSync(out.backup, { readOnly: true });
  try { assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 500); } finally { copy.close(); }
  assert.equal(messages.counts().messages, 500);
});

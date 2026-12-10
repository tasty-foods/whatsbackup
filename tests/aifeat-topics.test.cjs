// Topics read a whole chat over several jobs, step over stretches with
// nothing to read, and come back for history imported later with older dates.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

test('aifeat-07: a long chat is read to the end, and older history imported later is read too', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aifeat-topics-'));
  process.env.WB_HOME = root;
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/](messages|config|settings|paths|ai[\\/]store)\.js$/.test(k)) delete require.cache[k];
  const messages = require('../src/messages');
  messages.init();
  t.after(() => { try { messages.close(); } catch (_) {} fs.rmSync(root, { recursive: true, force: true }); });
  const ai = require('../src/ai/store');
  const words = ['oven repair thermostat', 'pallet delivery thursday', 'invoice payment total', 'poster design colours'];
  const msg = (i, ts) => ({ id: 'm' + String(i).padStart(6, '0'), chatId: 'c1', chatName: 'Supplier', ts, fromMe: i % 2 === 0, body: `${words[Math.floor(i / 40) % 4]} message ${i}` });
  const base = Date.UTC(2026, 5, 1);
  messages.addMany(Array.from({ length: 1000 }, (_, i) => msg(i + 1000, base + i * 60000)));
  const context = { module: { exports: {} }, console, Buffer, setTimeout,
    require: (n) => ({ '../messages': messages, './store': ai, './provider': { complete: (c, r) => demo.complete(c, r) } })[n] };
  const demo = (() => { const c = { module: { exports: {} }, require: (n) => require(n === 'crypto' ? 'node:crypto' : n), console, Buffer, setTimeout }; vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/ai/demo.js'), 'utf8'), c); return c.module.exports; })();
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/ai/topics.js'), 'utf8'), context);
  const topics = context.module.exports;
  // What the runner does: queue the chat again while a job says there is more.
  const drain = async () => { let jobs = 0, r; do { r = await topics.extractTopics({ model: 'demo' }, 'c1', { chatName: 'Supplier' }); jobs++; } while (r.more && jobs < 50); return jobs; };
  const jobs = await drain();
  assert.ok(jobs >= 3, 'more than one job: ' + jobs);
  assert.equal(ai.topicCursor('c1').last_id, 'm001999');
  assert.equal(topics.pendingWindows('c1'), 0);
  // History from before the first message arrives later.
  messages.addMany(Array.from({ length: 200 }, (_, i) => msg(i, base - (200 - i) * 60000)));
  assert.ok(topics.pendingWindows('c1') > 0);
  await drain();
  const older = ai.allTopics().filter((x) => x.chatId === 'c1' && x.fromTs < base);
  assert.ok(older.length > 0, 'topics in the older range');
  assert.equal(topics.pendingWindows('c1'), 0);
});

test('aifeat-07: a chat whose first stretch has nothing to read still notices older history imported later', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aifeat-topics-'));
  process.env.WB_HOME = root;
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/](messages|config|settings|paths|ai[\\/]store)\.js$/.test(k)) delete require.cache[k];
  const messages = require('../src/messages');
  messages.init();
  t.after(() => { try { messages.close(); } catch (_) {} fs.rmSync(root, { recursive: true, force: true }); });
  const ai = require('../src/ai/store');
  const base = Date.UTC(2026, 5, 1);
  const msg = (i, ts, body) => ({ id: 'm' + String(i).padStart(6, '0'), chatId: 'c1', chatName: 'Supplier', ts, fromMe: false, body });
  // A run of messages without any text comes first, then a conversation.
  messages.addMany(Array.from({ length: 200 }, (_, i) => msg(i + 1000, base + i * 60000, '')));
  messages.addMany(Array.from({ length: 100 }, (_, i) => msg(i + 1200, base + (200 + i) * 60000, `oven repair thermostat message ${i}`)));
  const demo = (() => { const c = { module: { exports: {} }, require: (n) => require(n === 'crypto' ? 'node:crypto' : n), console, Buffer, setTimeout }; vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/ai/demo.js'), 'utf8'), c); return c.module.exports; })();
  const context = { module: { exports: {} }, console, Buffer, setTimeout,
    require: (n) => ({ '../messages': messages, './store': ai, './provider': { complete: (c, r) => demo.complete(c, r) } })[n] };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/ai/topics.js'), 'utf8'), context);
  const topics = context.module.exports;
  const drain = async () => { let jobs = 0, r; do { r = await topics.extractTopics({ model: 'demo' }, 'c1', { chatName: 'Supplier' }); jobs++; } while (r.more && jobs < 50); };
  await drain();
  assert.equal(ai.topicCursor('c1').first_id, 'm001000', 'reading started at the very first message');
  assert.equal(topics.pendingWindows('c1'), 0);
  messages.addMany(Array.from({ length: 100 }, (_, i) => msg(i, base - (100 - i) * 60000, `pallet delivery thursday ${i}`)));
  assert.ok(topics.pendingWindows('c1') > 0, 'the older history is noticed');
  await drain();
  assert.ok(ai.allTopics().some((x) => x.chatId === 'c1' && x.fromTs < base), 'and read');
});

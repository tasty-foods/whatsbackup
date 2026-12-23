// The conversation database: what is reported after a write that was undone,
// and the quicker ways to count chats and to find messages, which must give
// the very same answers as before.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function open(t, prepare) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-fix-messages-')), file = path.join(root, 'data', 'messages.db');
  const load = () => {
    process.env.WB_HOME = root;
    for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/]/.test(k)) delete require.cache[k];
    return require('../src/messages');
  };
  let messages = load();
  messages.init();
  if (prepare) { messages.close(); const db = new DatabaseSync(file); prepare(db); db.close(); messages = load(); messages.init(); }
  const quiet = console.error, said = []; console.error = (...a) => said.push(a.join(' '));
  t.after(() => { console.error = quiet; messages.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { messages, said, sql: (text, ...args) => { const db = new DatabaseSync(file); try { return db.prepare(text).all(...args); } finally { db.close(); } } };
}
const msg = (id, extra = {}) => ({ id, chatId: '1@c.us', chatName: 'Anna', ts: 1000, fromMe: false, type: 'chat', body: 'hello ' + id, ...extra });
const refuse = (table, event = 'INSERT') => (db) => db.exec(`CREATE TRIGGER refuse BEFORE ${event} ON ${table} WHEN ${event === 'INSERT' ? "new.id = 'bad'" : "new.author_name = 'Bad'"} BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);

test('contacts and chats that were not saved are not counted, and the failure is in the health line', (t) => {
  for (const [table, save] of [['contacts', 'upsertContacts'], ['contacts', 'upsertLidMappings'], ['chats', 'upsertChats']]) {
    const h = open(t, refuse(table));
    assert.equal(h.messages[save]([{ id: 'a', name: 'Anna' }]), 1);
    assert.equal(h.messages.health().ok, true);
    assert.equal(h.messages[save]([{ id: 'b', name: 'Bert' }, { id: 'bad', name: 'x' }]), 0, save);
    assert.deepEqual(h.sql(`SELECT id FROM ${table}`).map((r) => r.id), ['a']);
    assert.equal(h.messages.health().ok, false);
    assert.match(h.messages.health().lastError, /disk I\/O error/);
    assert.equal(h.said.length, 1);
    assert.equal(h.messages[save]([{ id: 'c', name: 'Cor' }]), 1);        // and the next one works as before
  }
});

test('author names that were not saved are not counted either', async (t) => {
  const h = open(t, refuse('messages', 'UPDATE'));
  h.messages.addMany([msg('a', { author: '1@lid' }), msg('b', { author: '2@lid' })]);
  await new Promise((r) => setTimeout(r, 5));                             // the health line compares two clock readings
  assert.equal(h.messages.fillAuthorNames((a) => (a === '1@lid' ? 'Anna' : 'Bad')), 0);
  assert.equal(h.sql("SELECT COUNT(*) AS c FROM messages WHERE author_name <> ''")[0].c, 0);
  assert.equal(h.messages.health().ok, false);
  assert.equal(h.messages.fillAuthorNames((a) => (a === '1@lid' ? 'Anna' : null)), 1);
});

test('the number of chats is that of every different chat id, whatever is in the column', (t) => {
  const h = open(t, (db) => {
    // The oldest databases, and rows written by other tools, may hold these.
    const made = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'messages'").get().sql;
    db.exec('DROP TABLE messages; ' + made.replace('chat_id TEXT NOT NULL', 'chat_id TEXT'));
  });
  const { messages } = h, distinct = () => h.sql('SELECT COUNT(DISTINCT chat_id) AS c FROM messages')[0].c;
  const add = (rows) => { const db = new DatabaseSync(path.join(process.env.WB_HOME, 'data', 'messages.db')); for (const [id, chat] of rows) db.prepare('INSERT INTO messages (id, chat_id, ts, from_me) VALUES (?,?,1,0)').run(id, chat); db.close(); };
  const counted = () => { messages.markRevoked(h.sql('SELECT id FROM messages LIMIT 1')[0]?.id || ''); messages.close(); messages.init(); return messages.counts().chats; };
  assert.deepEqual(messages.counts(), { messages: 0, chats: 0 });
  for (const rows of [[['n1', null]], [['n2', null], ['e1', '']], [['e2', ''], ['a1', 'a']], [['a2', 'a'], ['b1', 'b'], ['B1', 'B'], ['u1', 'é'], ['l1', 'a '], ['x1', Buffer.from('a')]]]) {
    add(rows);
    assert.equal(counted(), distinct());
  }
  assert.equal(distinct(), 7);
  assert.equal(messages.counts().messages, 11);
});

test('finding messages gives the same rows in the same order as ranking them all, ties included', (t) => {
  const words = ['cake', 'box', 'boxes', 'delivery', 'monday', 'order', 'cakes'], rows = [];
  for (let i = 0; i < 900; i++) rows.push(msg('m' + i, { ts: 1000 + (i * 37) % 900, chatId: (i % 7) + '@c.us', fromMe: i % 3 === 0,
    body: i % 50 === 0 ? '' : Array.from({ length: 1 + (i % 4) }, (_, k) => words[(i * (k + 3) + k) % words.length]).join(' ') }));
  const h = open(t);
  h.messages.addMany(rows);
  const whole = (expr, limit) => h.sql(`SELECT m.id, bm25(messages_fts) AS rank FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
    WHERE messages_fts MATCH ? ORDER BY rank LIMIT ?`, expr, limit).map((r) => [r.id, r.rank]);
  for (const expr of ['"cake"*', '("cake"* OR "box"*) AND "monday"*', '"order"* OR "delivery"*', '"nothing"*']) {
    for (const limit of [1, 7, 80, 1000]) assert.deepEqual(h.messages.find({ expr, limit }).map((r) => [r.id, r.rank]), whole(expr, limit), expr + ' ' + limit);
  }
  // Filters look at the message itself, so there every match has to be read.
  const some = h.messages.find({ expr: '"cake"*', chatIds: ['3@c.us'], fromMe: true, from: 1100, to: 1700, limit: 5 });
  assert.equal(some.length, 5);
  assert.ok(some.every((r) => r.chatId === '3@c.us' && r.fromMe && r.ts >= 1100 && r.ts < 1700));
  assert.deepEqual(Object.keys(h.messages.find({ expr: '"cake"*', limit: 1, includeMediaId: true })[0]).sort(),
    ['author', 'authorName', 'body', 'chatId', 'chatName', 'fromMe', 'id', 'mediaId', 'mediaKind', 'mediaServe', 'rank', 'ts', 'type']);
  // An expression the index cannot read still falls back to the plain search.
  assert.ok(h.messages.find({ expr: '"cake', like: 'cake', limit: 5 }).length === 5);
});

// The chat list and the counts are kept in memory until a message is written.
// What they should be is worked out here from the rows, over a connection that
// only reads, so that asking does not itself count as a write by another one.
const truth = (file) => {
  const db = new DatabaseSync(file, { readOnly: true }), chats = new Map();
  try {
    for (const r of db.prepare('SELECT * FROM messages ORDER BY ts, id').all()) {
      chats.set(r.chat_id, { chatId: r.chat_id, chatName: r.chat_name, lastTs: r.ts, lastBody: r.body, lastType: r.type, lastFromMe: r.from_me, cnt: (chats.get(r.chat_id)?.cnt || 0) + 1 });
    }
  } finally { db.close(); }
  const list = [...chats.values()].sort((a, b) => b.lastTs - a.lastTs);
  return { list, counts: { messages: list.reduce((n, c) => n + c.cnt, 0), chats: list.length } };
};
const remembered = (messages, first) => {
  const asked = {};                                                         // whichever is asked first must notice by itself
  for (const what of first === 'counts' ? ['counts', 'list'] : ['list', 'counts']) asked[what] = what === 'counts' ? messages.counts() : messages.listChats().map((c) => ({ ...c }));
  return asked;
};
// Statements that write the messages table (not its search index), over line breaks too.
const WRITES = /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(?:main\.)?["[]?messages\b/i;
const SHOWN = ['addMessage', 'addManyDetailed', 'updateBody', 'retitleChat', 'renameChat', 'retitleChats', 'refileSentMessages'];
const NOT_SHOWN = ['markRevoked', 'linkMedia', 'relinkMedia', 'fillAuthorNames'];

for (const first of ['list', 'counts']) test('what is remembered of the chats is never behind, whoever wrote and however: ' + first + ' first', (t) => {
  const h = open(t), { messages } = h, file = path.join(process.env.WB_HOME, 'data', 'messages.db');
  const realNow = Date.now, at = realNow(); Date.now = () => at;           // no time passes: a time limit cannot help
  t.after(() => { Date.now = realNow; });
  const other = new DatabaseSync(file), tried = new Set();
  const step = (name, write, shows) => {
    const before = remembered(messages, first);
    assert.deepEqual(before, truth(file), 'before ' + name);
    assert.ok(write() !== 0, name + ' did something');
    const now = truth(file);
    if (shows) assert.notDeepEqual(now, before, name + ' changes what the list shows');
    else assert.deepEqual(now, before, name + ' changes nothing in the list');
    assert.deepEqual(remembered(messages, first), now, 'after ' + name);
    tried.add(name);
  };
  step('addMessage', () => messages.addMessage(msg('a1')), true);
  step('addMany', () => messages.addMany([msg('a2', { ts: 1001, author: '1@lid' }), msg('b1', { chatId: '2@c.us', chatName: null, ts: 1002 })]), true);
  step('addManyDetailed', () => messages.addManyDetailed([msg('true_3@c.us_x', { ts: 1003, fromMe: true }), { id: 7 }]).saved, true);
  step('updateBody', () => messages.updateBody('b1', 'corrected'), true);
  step('retitleChat', () => messages.retitleChat('2@c.us', 'Bert'), true);
  step('renameChat', () => messages.renameChat('2@c.us', 'Bert B.'), true);
  step('retitleChats', () => messages.retitleChats([['1@c.us', 'Anna A.'], ['2@c.us', 'Bert']]), true);
  step('upsertChats', () => messages.upsertChats([{ id: '3@c.us', name: 'Cor', lastTs: 5 }]), false);
  step('refileSentMessages', () => messages.refileSentMessages({ backupDir: path.dirname(file) }).moved, true);
  step('markRevoked', () => messages.markRevoked('b1'), false);
  step('linkMedia', () => messages.linkMedia('a1', 'image', '/media/a1.jpg', 'a1'), false);
  step('relinkMedia', () => messages.relinkMedia([{ id: 'a2', kind: 'image', serve: '/media/a2.jpg' }]), false);
  step('fillAuthorNames', () => messages.fillAuthorNames(() => 'Anna'), false);
  step('upsertContacts', () => messages.upsertContacts([{ id: '1@c.us', name: 'Someone' }]), false);
  step('upsertLidMappings', () => messages.upsertLidMappings([{ id: '1@c.us', lid: '1@lid' }]), false);
  step('noteSynced', () => messages.noteSynced('1@c.us', 9), false);
  step('setMeta', () => messages.setMeta('k', 'v'), false);
  // Other connections: a new row, a changed one, one that is gone.
  step('another connection adds', () => other.prepare("INSERT INTO messages (id, chat_id, ts, from_me, type, body) VALUES ('o1', '4@c.us', 1009, 0, 'chat', 'from elsewhere')").run().changes, true);
  step('another connection changes', () => other.prepare("UPDATE messages SET chat_name = 'Dirk' WHERE id = 'o1'").run().changes, true);
  step('another connection deletes', () => other.prepare("DELETE FROM messages WHERE id = 'o1'").run().changes, true);
  // And in turn, so that the one does not hide the other.
  step('another connection, then this one', () => { other.exec("UPDATE messages SET body = 'x' WHERE id = 'b1'"); return messages.retitleChat('1@c.us', 'Anna'); }, true);
  step('this one, then another connection', () => { messages.retitleChat('1@c.us', 'Annie'); return other.prepare("UPDATE messages SET body = 'y' WHERE id = 'b1'").run().changes; }, true);
  // Twice: a new connection counts from the same number as the one before it.
  for (const body of ['z1', 'z2']) step('closed, changed and opened again', () => { messages.close(); other.exec(`UPDATE messages SET body = '${body}' WHERE id = 'b1'`); }, true);
  step('another connection after opening again', () => other.prepare("UPDATE messages SET body = 'zz' WHERE id = 'b1'").run().changes, true);
  other.close();

  // Every function that writes the table is in the list above, and nothing outside this file does.
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'messages.js'), 'utf8');
  const parts = source.split(/^(?=(?:async )?function |(?:const|let) \w+ = |module\.exports)/m);
  const writers = parts.filter((p) => WRITES.test(p)).map((p) => /^(?:async )?(?:function|const|let) (\w+)/.exec(p)?.[1]);
  assert.deepEqual(writers.sort(), [...SHOWN, ...NOT_SHOWN].sort());
  for (const name of writers) assert.ok(tried.has(name), name);
  const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const elsewhere = ['src', 'electron'].flatMap((d) => files(path.join(__dirname, '..', d))).filter((f) => /\.c?js$/.test(f) && WRITES.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(elsewhere.map((f) => path.basename(f)), ['messages.js']);
});

test('while no message is written the chat list and the counts are not read again', (t) => {
  const h = open(t), { messages } = h, db = messages.handle(), ai = require('../src/ai/store');
  const realNow = Date.now; let at = realNow(); Date.now = () => at;
  t.after(() => { Date.now = realNow; });
  messages.addMany([msg('a1'), msg('b1', { chatId: '2@c.us', ts: 1001 })]);
  ai.db();
  const asked = [], prepare = db.prepare; db.prepare = (sql) => { asked.push(sql); return prepare.call(db, sql); };
  const list = messages.listChats(), counts = messages.counts();
  assert.ok(asked.length >= 2);
  asked.length = 0;
  for (let i = 0; i < 9; i++) { at += 6000; assert.equal(messages.listChats(), list); assert.deepEqual(messages.counts(), counts); }
  assert.deepEqual(asked, []);
  // Writes to other tables of the same file leave it alone.
  messages.upsertContacts([{ id: '1@c.us', name: 'Someone' }]);
  ai.putLabel({ kind: 'chat', refId: '1@c.us', contentHash: 'h', label: { summary: 's' }, model: 'm', provider: 'p' });
  assert.equal(messages.listChats(), list);
  // The safety net: after a minute it is read again whatever was noticed.
  at += 60000;
  const again = messages.listChats();
  assert.notEqual(again, list);
  assert.deepEqual(again, list);
});

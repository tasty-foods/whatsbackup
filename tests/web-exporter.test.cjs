const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Loads src/exporter.js with fake config, messages and contacts modules.
function loadExporter(root, rows, names = {}) {
  const fake = (rel, exports) => {
    const file = require.resolve(path.join('../src', rel));
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
    return file;
  };
  const stubs = [
    fake('config', { DATA_DIR: root }),
    fake('messages', { allForExport: () => rows }),
    fake('contacts', { resolve: (id) => names[id] || null }),
  ];
  const exporterFile = require.resolve('../src/exporter');
  delete require.cache[exporterFile];
  const exporter = require('../src/exporter');
  for (const file of [...stubs, exporterFile]) delete require.cache[file];
  return exporter;
}

test('a transcript signs group messages with names or numbers, never ids or the group name', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-web-export-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rows = [
    { chatId: 'g1@g.us', chatName: 'Family', ts: 1000, fromMe: 0, author: '31611111111@c.us', authorName: null, body: 'hello' },
    { chatId: 'g1@g.us', chatName: 'Family', ts: 2000, fromMe: 0, author: '31622222222@c.us', authorName: null, body: 'hi' },
    { chatId: 'g1@g.us', chatName: 'Family', ts: 3000, fromMe: 0, author: '99@lid', authorName: 'Saved Name', body: 'yo' },
    { chatId: 'g1@g.us', chatName: 'Family', ts: 4000, fromMe: 1, author: 'me', body: 'mine' },
  ];
  const exporter = loadExporter(root, rows, { '31611111111@c.us': 'Aunt Mary' });
  const result = await exporter.exportTranscript();
  const html = fs.readFileSync(path.join(result.dir, 'Family.html'), 'utf8');
  assert.match(html, /Aunt Mary ·/);
  assert.match(html, /\+31622222222 ·/);
  assert.match(html, /Saved Name ·/);
  assert.match(html, /You ·/);
  assert.doesNotMatch(html, /@c\.us|@lid/);
  assert.doesNotMatch(html, /Family ·/);
});

test('chat names never overwrite the index, each other, or hit Windows device names', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-web-export-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rows = [
    { chatId: 'a@c.us', chatName: 'index', ts: 1, fromMe: 1, body: 'one' },
    { chatId: 'b@c.us', chatName: 'Mom', ts: 2, fromMe: 1, body: 'two' },
    { chatId: 'c@c.us', chatName: 'mom', ts: 3, fromMe: 1, body: 'three' },
    { chatId: 'd@c.us', chatName: 'CON', ts: 4, fromMe: 1, body: 'four' },
    { chatId: 'e@c.us', chatName: 'Con Edison', ts: 5, fromMe: 1, body: 'five' },
  ];
  const exporter = loadExporter(root, rows);
  const result = await exporter.exportTranscript();
  const files = fs.readdirSync(result.dir).map((f) => f.toLowerCase()).sort();
  assert.equal(new Set(files).size, files.length);
  assert.ok(files.includes('index.html'));
  assert.ok(files.includes('index-2.html'), 'the chat called index gets its own file');
  assert.ok(files.includes('mom.html') && files.includes('mom-2.html'));
  assert.ok(files.includes('_con.html'));
  assert.ok(files.includes('con edison.html'));
  assert.match(fs.readFileSync(path.join(result.dir, 'index.html'), 'utf8'), /WhatsApp transcript/);
  assert.equal(result.chats, 5);
});

test('a second export asked for while one is written gets that same export', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-web-export-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rows = [{ chatId: 'a@c.us', chatName: 'Anna', ts: 1, fromMe: 1, body: 'one' }];
  const exporter = loadExporter(root, rows);
  const first = exporter.exportTranscript(), second = exporter.exportTranscript();
  assert.equal(first, second, 'the same export, not a second one writing into the same folder');
  const one = await first;
  assert.ok(fs.existsSync(one.index));
  // Only the overlapping requests must share a directory. A later export
  // can legitimately cross a second boundary and receive a different stamp.
  assert.equal(fs.readdirSync(path.join(root, 'exports')).length, 1);
  const next = exporter.exportTranscript();
  assert.notEqual(next, first);
  const later = await next;
  assert.ok(fs.existsSync(later.index));
  assert.equal(fs.readdirSync(path.join(root, 'exports')).length, new Set([one.dir, later.dir]).size);
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// src/search.js with fake messages, store, AI store and contacts.
function loadSearch(chats, rows, records = []) {
  const fake = (rel, exports) => {
    const file = require.resolve(path.join('../src', rel));
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
    return file;
  };
  const words = (q) => String(q).toLowerCase().split(/\s+/).filter((w) => w.length >= 3);
  const stubs = [
    fake('messages', {
      listChats: () => chats.map((name, i) => ({ chatId: 'c' + i, chatName: name })),
      // Like the real one in 'any' mode: a row matches on any word. A store that
      // does not take chatLike yet is fine: search.js checks the chat again.
      search: (q, limit, options = {}) => rows
        .filter((m) => words(q).some((w) => m.body.toLowerCase().includes(w)))
        .filter((m) => !options.chatLike || m.chatName.toLowerCase().includes(String(options.chatLike).toLowerCase()))
        .slice(0, limit),
      searchContacts: () => [],
    }),
    fake('store', { listRecords: () => records, hiddenIds: () => new Set(), get: () => null }),
    fake('ai/store', { searchLabels: () => [], getLabel: () => null, labelsWithGroups: () => [], getTopic: () => null, labelText: () => '' }),
    fake('contacts', { resolve: () => null }),
  ];
  const searchFile = require.resolve('../src/search');
  delete require.cache[searchFile];
  const search = require('../src/search');
  for (const file of [...stubs, searchFile]) delete require.cache[file];
  return search;
}

const CHATS = ['Jansen BV', 'Inkoop', 'Van Dam'];
const ROWS = [
  { id: 'm1', chatId: 'c0', chatName: 'Jansen BV', ts: 1000, body: 'The price for the pallets is 40 euro' },
  { id: 'm2', chatId: 'c1', chatName: 'Inkoop', ts: 2000, body: 'The supplier moved the delivery to Friday' },
  { id: 'm3', chatId: 'c1', chatName: 'Inkoop', ts: 3000, body: 'De leverancier belt over de levering' },
  { id: 'm4', chatId: 'c1', chatName: 'Inkoop', ts: 4000, body: 'Twelve dozen boxes ordered' },
];

test('"from" or "with" names a chat only when a chat has that name', () => {
  const search = loadSearch(CHATS, ROWS);
  const now = new Date(2026, 5, 15).getTime();
  const opts = { chatNames: CHATS };
  assert.equal(search.parseQuery('Which price did we get from Jansen?', now, opts).chat, 'Jansen');
  const supplier = search.parseQuery('What did we hear from the supplier about delivery', now, opts);
  assert.equal(supplier.chat, '');
  assert.match(supplier.text, /supplier/);
  assert.match(supplier.text, /delivery/);
  assert.equal(search.parseQuery('Wat zei de leverancier met de levering?', now, opts).chat, '');
  assert.equal(search.parseQuery('invoices from Van Dam last month', now, opts).chat, 'Van Dam');
  // Without the list of chats it reads as it always did.
  assert.equal(search.parseQuery('photos with dog', now).chat, 'dog');
});

test('a question that mentions a person or company still finds the messages', async () => {
  const search = loadSearch(CHATS, ROWS);
  const supplier = await search.searchAll('What did we hear from the supplier about delivery', { mode: 'any' });
  assert.equal(supplier.filters.chat, null);
  assert.ok(supplier.messages.some((m) => m.id === 'm2'));
  const dutch = await search.searchAll('Wat zei de leverancier met de levering?', { mode: 'any' });
  assert.equal(dutch.filters.chat, null);
  assert.ok(dutch.messages.some((m) => m.id === 'm3'));
  const dozen = await search.searchAll('boxes ordered with dozen', { mode: 'any' });
  assert.ok(dozen.messages.some((m) => m.id === 'm4'));
  // A real chat name still filters.
  const jansen = await search.searchAll('Which price did we get from Jansen?', { mode: 'any' });
  assert.equal(jansen.filters.chat, 'Jansen');
  assert.deepEqual(jansen.messages.map((m) => m.id), ['m1']);
});

test('in a question, other chats follow when the named chat has too little', async () => {
  const search = loadSearch(CHATS, ROWS);
  const hard = await search.searchAll('delivery price from Jansen', { mode: 'any' });
  assert.deepEqual(hard.messages.map((m) => m.id), ['m1']);
  const soft = await search.searchAll('delivery price from Jansen', { mode: 'any', softChat: true });
  assert.equal(soft.messages[0].id, 'm1');
  assert.ok(soft.messages.some((m) => m.id === 'm2'));
});

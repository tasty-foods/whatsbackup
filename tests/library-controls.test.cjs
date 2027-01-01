'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the actual dashboard functions with synthetic records. No archive,
// account, filesystem actions or settings writes are needed.
function part(file, from, to) {
  const source = fs.readFileSync(path.join(__dirname, '../public', file), 'utf8');
  const start = source.indexOf(from), end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, from);
  return source.slice(start, end);
}
const app = (from, to) => part('app.js', from, to);

test('cached source and time filters preserve order, shared sources and edits', () => {
  const bySource = vm.runInNewContext(app('const SOURCES = [', '// Filter state lives up here') + 'rowsBySource');
  const { newest } = require('../public/library-order');
  const rows = [
    { id:'old', ts:1, alsoFrom:{keyphone:'shared'} },
    { id:'new', ts:9, source:'keyphone', alsoFrom:{keyphone:'same'} },
    { id:'other', ts:4, source:'gmail' },
  ];
  const bucket = bySource(rows);
  assert.equal(bucket, bySource(rows));
  assert.deepEqual(Array.from(bucket.whatsapp, r => r.id), ['old']);
  assert.deepEqual(Array.from(newest(bucket.keyphone), r => r.id), ['new','old']);
  assert.deepEqual(Array.from(bucket.keyphone, r => r.id), ['old','new']);
  assert.equal(newest(rows), newest(rows));
  const changed = [{...rows[0], ts:15, alsoFrom:{}}, ...rows.slice(1)];
  assert.equal(bySource(changed).keyphone.length, 1);
  assert.deepEqual(newest(changed).map(r => r.id), ['old','new','other']);
});

test('cached project and tag filters follow replacement labels and keep first same-name chat', () => {
  const state = { chatGroups:new Map([[1,{chatName:'A',groupId:'first'}],[2,{chatName:'A',groupId:'second'}]]),
    labels:new Map([[1,{label:{tags:['Warm','warm','blue']}}],[2,{label:{tags:['Warm']}}]]) };
  const filters = vm.runInNewContext(app('let countedLabels,', 'const hasTag =') + app('let indexedChats,', '// The distinct projects')
    + '({tagCounts,chatGroupIdForName})', { state });
  assert.equal(filters.chatGroupIdForName('A'), 'first');
  assert.equal(filters.tagCounts(2)[0].count, 2);
  assert.equal(filters.tagCounts(1).length, 2);
  state.chatGroups = new Map([[2,{chatName:'A',groupId:'second'}]]);
  state.labels = new Map();
  assert.equal(filters.chatGroupIdForName('A'), 'second');
  assert.equal(filters.tagCounts(1).length, 0);
});

test('empty Library offers the next available action for each source, search or favourite', () => {
  const context = { F: {}, lastStateSeen: {}, allItems: [], window: { Workspace: { isFavorite: () => false } } };
  const empty = vm.runInNewContext([
    app('const SOURCES = [', 'let allItems ='),
    app('function escapeHtml(', 'function showLoadError('),
    app('function libraryEmptyState()', 'els.empty.addEventListener('),
    'libraryEmptyState',
  ].join('\n'), context);
  assert.match(empty(), /Connect a source/);
  assert.doesNotMatch(empty(), /Import WhatsApp/);
  context.lastStateSeen.status = 'ready';
  assert.match(empty(), /Import WhatsApp/);
  context.F.q = 'letter';
  assert.doesNotMatch(empty(), /search-archive/);
  context.lastStateSeen.conversations = { messages: 1 };
  assert.match(empty(), /search-archive/);
  context.F.q = '';
  context.allItems.push({ id: 'one' });
  context.F.source = 'keyphone';
  assert.match(empty(), /Open Phone/);
  context.F.source = 'gmail';
  assert.match(empty(), /data-source-name="Gmail"/);
  context.F = { favorite: true };
  assert.match(empty(), /Browse the Library/);
  context.F = { q: 'letter' };
  assert.match(empty(), /search-archive/);
  assert.match(empty(), /Clear filters/);
  context.window.ContentSearch = { state: () => 'failed' };
  assert.match(empty(), /Retry local search/);
  assert.doesNotMatch(empty(), /search-archive/);
  assert.doesNotMatch(empty(), /No matching/);
});

test('clearing a filtered favourite stays in Favourites and removes the hidden filters', () => {
  const F = { favorite: true, source: 'gmail', kind: 'files', exact: 'document', contentScope: 'names', q: '<a>"', sort: 'old' };
  const bar = {}, els = { search: {} };
  const api = vm.runInNewContext([
    app('function escapeHtml(', 'function showLoadError('),
    app('const ACTIVE_LABELS =', 'document.addEventListener('),
    '({ renderActiveBar, clearOne, clearAll })',
  ].join('\n'), { F, allItems: [], fEl: id => id === 'activebar' ? bar : {}, els, window: {}, syncKindUi() {}, render() {} });
  api.renderActiveBar();
  assert.match(bar.innerHTML, /&lt;a&gt;&quot;/);
  assert.match(bar.innerHTML, /Names &amp; captions/);
  assert.doesNotMatch(bar.innerHTML, /data-clear="(favorite|source|kind)"/);
  api.clearOne('*');
  api.renderActiveBar();
  assert.equal(F.favorite, true);
  assert.equal(F.contentScope, 'all');
  assert.equal(F.sort, 'old');
  assert.equal(F.source + F.kind + F.exact + els.search.value + bar.innerHTML, '');
  api.clearAll();
  assert.equal(F.favorite, false);
});

test('the selection count includes files hidden by a filter and drops vanished records', () => {
  const nodes = {};
  const node = id => nodes[id] ||= { classList: { toggle() {} }, firstChild: {}, setAttribute() {} };
  const selected = new Set(['photo', 'voice', 'removed']);
  const photo = { id: 'photo', kind: 'image' }, voice = { id: 'voice', kind: 'voice' };
  const context = {
    node, selected, selecting: true, allItems: [photo, voice], filteredCache: [photo, photo],
    document: { body: node('body'), querySelectorAll: () => [] }, window: {},
    currentView: 'media', favoriteIds: new Set(), F: {}, filtersActive: () => true,
    DashPure: { isKeyphonePreview: () => false }, onView() {},
  };
  const api = vm.runInNewContext(part('workspace.js', 'let selectedOutsideView', 'async function favorite(')
    + '\n({ onRender, updateSelection })', context);
  api.onRender();
  assert.equal(selected.has('removed'), false);
  assert.equal(node('selection-count').textContent, '2 selected (1 outside this view)');
  context.filteredCache = context.allItems;
  api.onRender();
  assert.equal(node('selection-count').textContent, '2 selected');
  selected.clear();
  api.updateSelection();
  assert.equal(node('selection-reset').hidden, true);
  assert.equal(node('selection-export').disabled, true);
  assert.equal(node('selection-trash').disabled, true);
});

test('Library Trash sends the full selection and preserves failed or unconfirmed files', async () => {
  const nodes = {}, posts = [];
  const node = id => nodes[id] ||= { scrollIntoView() {} };
  const ids = Array.from({ length: 5002 }, (_, i) => String(i));
  const selected = new Set(ids);
  const context = {
    node, selected, selecting: true, movingToTrash: false,
    updateSelection() {}, onRender() {}, loadItems() {},
    async requestJson(url, options) {
      const body = JSON.parse(options.body);
      posts.push([url, body.reason, body.ids.length]);
      if (posts.length === 1) throw Error('Scan in progress');
      if (posts.length === 2) return { moved: 5000, failed: [] };
      return { moved: 5001, failed: [{ id: '30', error: 'Drive offline' }] };
    },
  };
  const move = vm.runInNewContext(part('workspace.js', 'const trashDialog =', "document.querySelectorAll('[data-file-action]')")
    + '\nmoveToTrash', context);
  await move(ids);
  assert.deepEqual(posts, [['/api/cleanup/quarantine', 'chosen', 5002]]);
  assert.match(node('library-trash-result').textContent, /Scan in progress/);
  assert.deepEqual([...selected], ids);
  await move(ids);
  assert.match(node('library-trash-result').textContent, /results are missing/);
  assert.deepEqual([...selected], ids);
  await move(ids);
  assert.deepEqual([...selected], ['30']);
  assert.match(node('library-trash-result').textContent, /1 failed.*Drive offline/);
  assert.equal(context.selecting, true);
  assert.equal(context.movingToTrash, false);
});

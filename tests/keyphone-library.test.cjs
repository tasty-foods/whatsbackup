'use strict';
// Run the Library functions against synthetic archive and preview replies.
// No browser profile, phone, cloud folder or desktop service is involved.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function part(file, start, end) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start + ' not found');
  return source.slice(a, b);
}
const app = (a, b) => part('app.js', a, b);
const digest = 'a'.repeat(64);
const preview = { id: 'keyphone-' + digest, kind: 'image', source: 'keyphone', localPreview: true };
const imported = { id: 'kp_' + digest, kind: 'image', source: 'keyphone' };
const other = { id: 'chat', kind: 'image' }; // old WhatsApp rows have no source

function library() {
  const select = {}, home = {};
  const context = vm.createContext({
    window: {}, currentView: 'media', listLoaded: true, loadingItems: null, archiveRevision: '1',
    keyphonePending: null, lastHeavyRefresh: 0, lbId: null,
    document: { createElement: () => ({ click() {}, remove() {} }), body: { append() {} } },
    fEl: id => id === 'library-source' ? select : home, escapeHtml: value => value,
    Backup: { canFilter: () => true, onlyHere: () => new Set([other.id]), refresh: async () => {} },
    F: { source: 'keyphone' }, archive: [other], previews: [], sent: [], notices: [],
    toast: message => context.notices.push(message),
    requestJson: async (url, options) => {
      if (url.startsWith('/api/keyphone/photos?')) return { items: context.previews, revision: 'p' };
      if (url.startsWith('/api/list')) return context.archive;
      if (url === '/api/export/prepare') {
        context.sent.push(JSON.parse(options.body).ids);
        return { ticket: 'test' };
      }
      throw new Error('Unexpected route ' + url);
    },
    prependNew() {}, renderKeepingPlace() {}, closeLightbox() { context.lbId = null; },
  });
  const api = vm.runInContext([
    app('/* dash-pure:start', '/* dash-pure:end */'),
    app('const SOURCES = [', '// Filter state lives up here'),
    app('function applyWithPreviews(', '/* ---------- Desktop bridge'),
    app('function renderSourceBar()', "fEl('library-source').addEventListener"),
    app('function matchesAdvanced(', 'function sortRecords('),
    part('workspace.js', 'async function exportItems(', 'function openSaveView('),
    '({ rows: () => allItems, refreshKeyphone, loadItems, matchesAdvanced, exportItems })',
  ].join('\n'), context);
  return { ...api, context, select, home, refresh: context.window.refreshKeyphoneLibrary };
}

test('Phone is selectable at zero and never falls back to other sources', async () => {
  const l = library();
  await l.refresh();
  assert.match(l.select.innerHTML, /value="keyphone">Phone \(0\)/);
  assert.match(l.select.innerHTML, /WhatsApp \(1\)/);
  assert.match(l.home.innerHTML, /data-source="keyphone"/);
  assert.equal(l.select.value, 'keyphone');
  assert.equal(l.matchesAdvanced(other), false);
});

test('an incremental import replaces its local preview exactly once, including after a full reload', async () => {
  const l = library();
  l.context.previews = [preview];
  await l.refresh();
  assert.match(l.select.innerHTML, /Phone \(1\)/);
  assert.deepEqual(Array.from(l.rows(), row => row.id), [other.id, preview.id]);
  l.context.lbId = preview.id;
  l.context.archive = { token: '2', added: [imported] };
  await l.loadItems(true);
  assert.equal(l.context.lbId, null);
  assert.deepEqual(Array.from(l.rows(), row => row.id), [imported.id, other.id]);
  l.context.archive = [imported, other];
  await l.refresh();
  assert.match(l.select.innerHTML, /Phone \(1\)/);
  assert.equal(l.rows().length, 2);
  l.context.previews = [];
  await l.refreshKeyphone();
  assert.deepEqual(Array.from(l.rows(), row => row.id), [imported.id, other.id]);
});

test('Phone imports participate in cloud filters and ZIP exports, local previews stay private', async () => {
  const l = library();
  l.context.F.backup = 'cloud';
  assert.equal(l.matchesAdvanced(imported), true);
  assert.equal(l.matchesAdvanced(preview), false);
  l.context.F.backup = 'local';
  assert.equal(l.matchesAdvanced(imported), false);
  assert.equal(l.matchesAdvanced(preview), false);
  l.context.F.source = '';
  assert.equal(l.matchesAdvanced(other), true);
  const button = { textContent: 'Export view' };
  await l.exportItems([imported, other, { ...preview, id: 'keyphone-' + 'b'.repeat(64) }], button);
  assert.deepEqual(l.context.sent, [[imported.id, other.id]]);
  assert.match(l.context.notices.at(-1), /Skipped 1 local Phone preview/);
  assert.equal(button.disabled, false);
});

test('backup filters never include samples or substitute all files when storage is unchecked', () => {
  const l = library();
  l.context.F.source = '';
  l.context.F.backup = 'cloud';
  assert.equal(l.matchesAdvanced({ ...imported, sample: true }), false);
  l.context.Backup.canFilter = () => false;
  assert.equal(l.matchesAdvanced(imported), false);
  l.context.F.backup = 'local';
  assert.equal(l.matchesAdvanced(other), false);
  l.context.F.backup = '';
  assert.equal(l.matchesAdvanced(imported), true);
});

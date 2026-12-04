'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');
const format = require('../public/preview-format');
const { sheetPreview } = require('../src/content/sheet-preview');

test('archive filenames and MIME-only documents select the corresponding preview', () => {
  assert.equal(format.of({ docName: 'delivery.PDF', filename: 'saved.bin' }), 'pdf');
  assert.equal(format.of({ docName: 'Order form', filename: 'stored.bin', mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'sheet');
  assert.equal(format.of({ originalFilename: 'contract.docx', filename: 'captured' }), 'text');
  assert.equal(format.of({ mimetype: 'image/png' }), 'image');
  assert.equal(format.of({ filename: 'archive.zip' }), 'file');
});

test('worksheet previews preserve tabs, empty cells, formatted values and quoted CSV fields', () => {
  const book = XLSX.utils.book_new();
  const lines = XLSX.utils.aoa_to_sheet([['Item', null, 'Amount'], ['Tea | coffee', null, 12.5], ['Cups', 0, 0]]);
  lines.C2.z = '0.00';
  XLSX.utils.book_append_sheet(book, lines, 'Order lines');
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Monday']]), 'Pickup');
  for (const ext of ['xlsx', 'xls', 'ods']) {
    const bytes = XLSX.write(book, { type: 'buffer', bookType: ext });
    const { chunks } = sheetPreview(bytes, ext, false);
    assert.deepEqual(chunks.map(c => c.section), ['Order lines', 'Pickup']);
    assert.equal(chunks[0].rows[1][0], 'Tea | coffee'); assert.equal(chunks[0].rows[1][1], '');
    assert.equal(chunks[0].rows[2][1], '0');
    if (ext === 'xlsx') assert.equal(chunks[0].rows[1][2], '12.50');
    assert.equal(sheetPreview(bytes, ext, true).chunks.length, 1);
  }
  assert.deepEqual(sheetPreview(Buffer.from('Item,Notes\r\n"Coffee, ground","line 1\nline 2"'), 'csv', false).chunks[0].rows[1], ['Coffee, ground', 'line 1\nline 2']);
  assert.equal(sheetPreview(Buffer.from('Item\tQuantity\nTea\t12'), 'tsv', false).chunks[0].rows[1][1], '12');
});

test('previews work before indexing, recover saved text offline, and return full transcripts only on open', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-preview-api-'));
  process.env.WB_HOME = temp;
  const store = require('../src/store'), cfg = require('../src/config');
  const labels = require('../src/ai/store'), messages = require('../src/messages');
  store.ensureDirs(); store.loadAll(); messages.init();
  const server = await new Promise(resolve => {
    const listener = require('../src/web')().listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    messages.close();
    assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(temp).startsWith('wb-preview-api-'));
    await fs.rm(temp, { recursive: true, force: true });
  });
  const add = (id, kind, filename) => store.addRecord({ id, kind, filename, ts: Date.now(), chat: 'Fixture' });
  add('notes', 'document', 'notes.txt');
  add('offline', 'document', 'offline.docx');
  add('unknown', 'document', 'saved.bin');
  add('voice', 'voice', 'voice.ogg');
  const text = 'Archived notes with <markup> & a literal pipe |. '.repeat(30);
  await fs.writeFile(path.join(cfg.FILES_DIR, 'notes.txt'), text);
  labels.putLabel({ refId: 'offline', kind: 'document', contentHash: 'old', label: { text_excerpt: 'Text from an older archive' } });
  labels.putLabel({ refId: 'voice', kind: 'audio', contentHash: 'speech', label: { transcript: text } });
  const base = 'http://127.0.0.1:' + server.address().port;
  const json = async url => { const response = await fetch(base + url); assert.equal(response.status, 200); return response.json(); };
  const small = await json('/api/media/notes/document-preview?compact=1');
  assert.equal(small.chunks[0].text, text.trim().slice(0, 500));
  assert.equal((await json('/api/media/notes/document-preview')).chunks[0].text, text);
  assert.equal(labels.getLabel('document', 'notes'), null);
  const saved = await json('/api/media/offline/document-preview');
  assert.equal(saved.savedText, true); assert.equal(saved.chunks[0].text, 'Text from an older archive');
  assert.equal((await fetch(base + '/api/media/unknown/document-preview')).status, 422);
  assert.equal((await fetch(base + '/api/media/notes/pdf')).status, 404);
  const summary = (await json('/api/ai/labels?kind=media')).find(row => row.refId === 'voice');
  assert.equal(summary.label.transcriptLong, true); assert.ok(summary.label.transcript.length < text.length);
  assert.equal((await json('/api/content/item/voice')).label.transcript, text);
});

'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { contentName } = require('../src/content-naming');
const { titleFor, downloadName } = require('../public/content-names');

const rec = (kind, filename, extras = {}) => ({ id: '1', kind, filename, chat: 'Studio', ts: Date.UTC(2026, 11, 8), ...extras });

test('document facts retain useful parties, references and the actual extension', () => {
  const file = rec('document', 'archive.PDF', { docName: 'scan-512.jpg' });
  const label = { title: 'December invoice', doc_type: 'invoice', parties: ['North Mill'], reference_numbers: ['4093'] };
  const result = contentName(file, label);
  assert.equal(result.folder, 'Invoices');
  assert.equal(result.title, 'December invoice - North Mill - 4093');
  assert.equal(titleFor(file, label), result.title);
  assert.match(result.filename, /^December invoice - North Mill - 4093 - [a-f\d]{16}\.PDF$/);
});

test('a local scan heading or a meaningful old attachment name can organize a file without AI facts', () => {
  const file = rec('document', '20261208-100000__in__Studio__012345.pdf', { docName: 'scan_00001.pdf' });
  const label = { title: 'scan_00001.pdf', caption: 'Page 1 of 2\nShipping bill Antwerp\nFreight details...' };
  assert.equal(contentName(file, label).title, 'Shipping bill Antwerp');
  assert.equal(contentName(file, label).folder, 'Deliveries and shipping');
  const sheet = rec('document', 'old-name.xlsx', { docName: 'Opdrachtenblad_import_Tasty_Food_prefilled-2f0cecda.xlsx' });
  assert.equal(contentName(sheet).title, 'Opdrachtenblad import Tasty Food prefilled');
  assert.equal(contentName(sheet).folder, 'Forms');
  assert.equal(contentName(rec('document', 'scan001.pdf', {docName: 'Factuur 381.pdf'})).folder, 'Invoices');
});

test('photos, recordings, videos and stickers use their own saved evidence or album', () => {
  const cases = [
    ['image', 'IMG_6153.JPG', { kind: 'receipt', caption: 'North Mill till receipt' }, 'North Mill till receipt', 'Receipts'],
    ['video', 'VID00031.mp4', { caption: 'Repairing the mixer', subjects: ['equipment'] }, 'Repairing the mixer', 'Equipment'],
    ['voice', 'PTT_20251201.opus', { transcript: 'Please check the delivery schedule tomorrow' }, 'Please check the delivery schedule tomorrow', 'Deliveries and shipping'],
    ['sticker', 'IMG_001.webp', { subjects: ['blue balloons'] }, 'blue balloons', 'Blue balloons'],
  ];
  for (const [kind, filename, label, title, folder] of cases) {
    const file = rec(kind, filename);
    assert.equal(contentName(file, label).title, title);
    assert.equal(contentName(file, label).folder, folder);
    assert.equal(contentName(file, label, 'Antwerp opening').folder, 'Antwerp opening');
  }
});

test('fallback describes what is known and ignores generated filenames, thumbnail bytes and empty speech', () => {
  const file = rec('image', '20261208-100000__in__Studio__abc.jpg', { caption: '/9j/' + 'a'.repeat(1000) });
  assert.equal(contentName(file).folder, 'To identify');
  assert.equal(contentName(file).title, 'Photo - Studio - 2026-12-08');
  const audio = rec('voice', 'PTT-20241101-WA001.ogg');
  assert.equal(contentName(audio, { summary: 'No speech could be made out.' }).title, 'Voice note - Studio - 2026-12-08');
  assert.equal(contentName(rec('image', 'IMG_20260001.png', { caption: 'הכנות לאירוע' })).title, 'הכנות לאירוע');
  const guessed = contentName(rec('video', 'VID1234.mp4'), { visual: false, caption: 'Printing wedding flyers' });
  assert.equal(guessed.title, 'Video - Studio - 2026-12-08');
  assert.equal(guessed.folder, 'To identify');
});

test('both components are short and Windows-safe and an inert extension remains inert', () => {
  const file = rec('document', '20261208-100000__in__Studio__abc.exe.download', { docName: 'offer.exe' });
  const result = contentName(file, { title: '../Offer/..\\invoice\u202e<23>? ' + '🖨️'.repeat(70) }, 'CON');
  assert.equal(result.folder, '_CON');
  assert.equal(path.win32.basename(result.filename), result.filename);
  assert.doesNotMatch(result.filename, /[<>:"\\/|?*\u202e]/);
  assert.ok(result.title.length <= 90);
  assert.ok(result.filename.endsWith('.download'));
});

test('duplicate descriptions stay distinct while records sharing an archived file retain one name', () => {
  const file = rec('image', 'IMG_0001.JPG'), label = { caption: 'A red tractor' };
  const stable = contentName(file, label).filename;
  assert.equal(contentName({ ...file, id: 'alias' }, label).filename, stable);
  assert.notEqual(contentName({ ...file, filename: 'IMG_0002.JPG' }, label).filename, stable);
  assert.notEqual(contentName({ ...file, kind: 'document' }, label).filename, stable);
});

test('a title cannot activate an extensionless download and null index details remain usable', () => {
  const file = rec('document', 'readme', { docName: 'IMG_E1808.jpg', chat: '' });
  assert.equal(downloadName(file, 'Click here.exe'), 'Click here.exe.bin');
  assert.equal(titleFor(file, null, null), 'Document - 2026-12-08');
  assert.equal(titleFor(file, { title: file.docName, caption: 'Page 1 / 2', text_excerpt: 'Page 1 / 2\nApril supplies' }), 'April supplies');
  const bundle = rec('document', 'April records.tar.gz');
  assert.equal(downloadName(bundle, titleFor(bundle), ' (2)'), 'April records (2).tar.gz');
});

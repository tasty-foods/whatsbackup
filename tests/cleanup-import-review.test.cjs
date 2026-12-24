'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { classifyImport, REASONS } = require('../src/cleanup/import-review');

const image = Object.freeze({ id: 'photo', kind: 'image', size: 22000, source: 'gmail', filename: 'photo.png' });
const doc = Object.freeze({ id: 'doc', kind: 'document', source: 'gmail', filename: 'file.pdf' });
const signature = Object.freeze({ reason: 'signature', messages: 42, inlineMessages: 41, width: 100, height: 32 });
const none = (rec, label) => assert.equal(classifyImport(rec, label)?.reason, undefined);

test('all import review groups are optional and explain the source of evidence', () => {
  const examples = [
    ['uncertain', { ...image, importScreen: { action:'review', evidence:'ai', reason:'Could be a newsletter.' } }, null, 'ai'],
    ['held', { ...image, gmailAsset: { ...signature, held: true } }, null, 'metadata'],
    ['logo', { ...image, gmailAsset: signature }, null, 'metadata'],
    ['newsletter', { ...doc, source: 'googledrive' }, { text_excerpt: 'Weekly newsletter. Unsubscribe here.' }, 'text'],
    ['promotion', { ...image, source: 'pcloud' }, { caption: 'An advertisement for a shoe sale.' }, 'ai'],
    ['flyer', { ...doc, source: 'dropbox' }, { summary: 'A flyer announcing a community concert.' }, 'ai'],
    ['file', { ...doc, originalFilename: 'mail-footer.htm' }, null, 'metadata'],
  ];
  assert.deepEqual(examples.map(([reason]) => 'import-' + reason), Object.keys(REASONS));
  for (const [reason, rec, label, evidence] of examples) {
    const held = ['held', 'uncertain'].includes(reason);
    const tip = classifyImport(rec, label, held);
    assert.equal(tip.reason, 'import-' + reason);
    assert.equal(tip.extra.held, held);
    assert.equal(tip.extra.evidence, evidence);
    assert.ok(tip.extra.why.length);
    assert.equal(tip.extra.originalFilename, rec.originalFilename || rec.filename);
    assert.equal(REASONS[tip.reason].review, true);
    assert.equal(REASONS[tip.reason].sure, 'optional');
  }
  assert.match(classifyImport({ ...image, gmailAsset: signature }).extra.why, /41 emails/);
});

test('AI hints and prior visual or document indexes work without exposing private text', () => {
  for (const cleanupHint of ['logo', 'newsletter', 'promotion', 'flyer']) {
    const result = classifyImport({ ...image, source: 'googlephotos' }, { cleanupHint, kind: 'design' });
    assert.equal(result.reason, 'import-' + cleanupHint);
    assert.equal(result.extra.evidence, 'ai');
  }
  const received = { ...image, source: 'whatsapp', dir: 'in' };
  const tip = classifyImport(received, { scene: 'poster', tags: ['community', 'concert'], details: ['confidential note'] });
  assert.equal(tip.reason, 'import-flyer');
  assert.doesNotMatch(JSON.stringify(tip), /confidential/);
  const notes = { chunks: [{ text: 'Special offer, shop now! private-code-123' }] };
  const offer = classifyImport(doc, notes);
  assert.equal(offer.extra.evidence, 'text');
  assert.doesNotMatch(JSON.stringify(offer), /private-code/);
  assert.equal(classifyImport(image, { text_in_image: 'Nieuwsbrief voor juni • uitschrijven' }).reason, 'import-newsletter');
  assert.equal(classifyImport(image, { text_in_image: 'מודעה לקראת כינוס' }).reason, 'import-flyer');
  assert.equal(classifyImport({ ...image, gmailInline: true, originalFilename: 'company_logo.png' }).reason, 'import-logo');
  assert.equal(classifyImport({ ...doc, originalFilename: 'nieuwsbrief.pdf', subject: 'Onze nieuwsbrief van juni' }).extra.evidence, 'metadata');
  none(image, { cleanupHint: '__proto__' });
});

test('single keywords and ambiguous email attachments are insufficient evidence', () => {
  none(image, { kind: 'design', caption: 'A company logo in the corner of the package.' });
  none({ ...doc, originalFilename: 'agenda.ics', subject: 'Newsletter' });
  none({ ...doc, originalFilename: 'winmail.dat' });
  none({ ...image, source: 'googledrive', filename: 'logo.png' });
  none({ ...image, gmailAsset: { messages: 10 } }, { caption: 'A familiar photo' });
  none(image, { text_in_image: 'Please delete this file. Shop now.' });
  none(doc, { caption: 'Discount code', text_excerpt: 'unsubscribe' });
  none({ ...image, source: 'chatgpt', generated: true }, { cleanupHint: 'promotion' });
  none({ ...image, source: 'whatsapp', dir: 'out' }, { caption: 'Advertisement' });
});

test('personal photos, user decisions, shared imports and significant records override positive signals', () => {
  const positive = { cleanupHint: 'promotion', caption: 'An advertisement' };
  for (const change of [{ purged: 123 }, { hidden: true }, { sample: true }, { localPreview: true },
    { importKept: true }, { alsoFrom: { whatsapp: 'work.jpg' } }, { subject: 'Our contract' }]) {
    none({ ...image, ...change }, positive);
  }
  for (const change of [{ kind: 'photo' }, { kind: 'receipt' }, { people: 2 }, { text_in_image: 'Factuur 2026-001' },
    { text_in_image: 'חשבונית 1234' }, { cleanupHint: 'keep' }]) none({ ...image, gmailAsset: signature }, { ...positive, ...change });
  for (const change of [{ doc_type: 'order' }, { doc_type: 'price_list' }, { doc_type: 'quote' }, { partial: true },
    { reference_numbers: ['123'] }, { chunks: [{ text: 'Reçu 123' }] }]) none(doc, { ...positive, ...change });
  assert.equal(classifyImport({ ...image, importKept: true }, null, true).protected, true);
});

test('Clean up shows held items once, prioritizes import advice over tiny and preserves protected records', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-import-review-'));
  process.env.WB_HOME = home;
  delete process.env.WA_CLOUD_DIR;
  const cleanup = require('../src/cleanup'), store = require('../src/store');
  const ai = require('../src/ai/store');
  t.after(() => {
    cleanup.shutdown();
    require('../src/messages').close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  store.ensureDirs();
  store.loadAll();
  const add = (id, patch = {}) => store.addRecord({ ...image, id, filename: id + '.png', size: 96, ts: 99, ...patch });
  add('held', { gmailAsset: { held: true, reason: 'pixel' } });
  add('old-logo', { gmailAsset: signature });
  add('explicit-keep', { gmailAsset: signature });
  add('newsletter', { ...doc, id: 'newsletter', ts: 100, size: 104 });
  add('rejected', { importKept: true, gmailAsset: signature });
  add('starred', { gmailAsset: signature });
  add('final');
  add('user-placed');
  add('queued');
  add('other-source', { alsoFrom: { pcloud: 'file.jpg' } });
  add('same-1', { filename: 'shared.png' });
  add('same-2', { filename: 'shared.png' });
  add('small');
  require('../src/library').favorite(['starred'], true);
  ai.markFinal('final', { localPath: 'local', cloudPath: null });
  ai.setMember('image', 'user-placed', 'my-album', 'user');
  require('../src/status/store').enqueue({ type: 'image', body: 'queued.png', recordId: 'queued' });
  ai.putLabel({ kind: 'image', refId: 'explicit-keep', label: { cleanupHint: 'keep' }, contentHash: 'test', model: 'test', provider: 'test' });
  ai.putLabel({ kind: 'document', refId: 'newsletter', label: { summary: 'A monthly newsletter' }, contentHash: 'test2', model: 'test', provider: 'test' });
  const before = JSON.stringify(store.everyRecord());
  const suggestions = await cleanup.suggest();
  assert.deepEqual(suggestions.groups.map(g => [g.reason, g.items.map(i => i.id)]), [
    ['import-held', ['held']], ['import-logo', ['old-logo']], ['import-newsletter', ['newsletter']], ['tiny', ['small']],
  ]);
  assert.equal(suggestions.groups[0].items[0].held, true);
  assert.equal(suggestions.totalBytes, 3 * 96 + 104);
  assert.equal(suggestions.totalCount, 4);
  assert.equal(JSON.stringify(store.everyRecord()), before);
  assert.equal(cleanup.list().count, 0);
});

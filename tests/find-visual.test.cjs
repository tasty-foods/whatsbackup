'use strict';
// Real archive entries, FTS, private message links and image previews in a
// temporary home. No user files, provider keys or network calls.
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-review-'));
process.env.WB_HOME = root;
delete process.env.WA_CLOUD_DIR;
const settings = require('../src/settings');
const cfg = require('../src/config');
const store = require('../src/store');
const messages = require('../src/messages');
const labels = require('../src/ai/store');
const planner = require('../src/find/plan');
const engine = require('../src/find');
const ai = require('../src/ai');
const realCompletion = ai.findCompletion;
const ask = 'Give me the Avello logo, which is the logo only';
const time = Date.now() - 3600000;
const rows = [];
let calls, reply;

before(async () => {
  store.ensureDirs();
  messages.init();
  const pic = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#138675' } }).png().toBuffer();
  const add = (id, extra = {}) => {
    const rec = { id, kind: 'image', ts: time, chat: 'Design', filename: id + '.png', size: pic.length, ...extra };
    store.addRecord(rec);
    if (rec.kind === 'image' || rec.kind === 'document') {
      fs.writeFileSync(path.join(rec.kind === 'image' ? cfg.IMAGES_DIR : cfg.FILES_DIR, rec.filename), pic);
    }
  };
  add('clean');
  labels.putLabel({ kind: 'image', refId: 'clean', contentHash: 'a', label: { summary: 'Isolated logo on a transparent background', text_in_image: 'AVELLO' } });
  add('attachment', { kind: 'document', docName: 'image001.png' });
  add('false-positive', { caption: 'Avello logo samples' });
  add('unrelated', { chat: 'Avello', caption: 'a different company logo', filename: '01__in__Avello__pic.png' });
  add('other-brand', { caption: 'Other brand logo' });
  add('voice', { kind: 'voice', filename: 'recording.ogg' });
  labels.putLabel({ kind: 'audio', refId: 'voice', contentHash: 'b', label: { transcript: 'Could you check the Avello logo?' } });
  add('skipped', { caption: 'Avello logo' });
  store.hide(['skipped']);
  add('held', { caption: 'Avello logo', importScreen: { action: 'skip' } });
  add('purged', { purged: true, caption: 'Avello logo' });
  add('sample', { sample: true, caption: 'Avello logo' });
  add('one', { chat: 'Other', caption: 'Only text' });
  for (let i = 0; i < 9; i++) add('unknown' + i, { ts: time + i * 10000, chat: 'Elsewhere' });
  const msg = (id, body, extra = {}) => ({ id, body, chatId: 'designer@c.us', chatName: 'Design', ts: time, ...extra });
  rows.push(msg('sender', 'Here is the Avello logo', { ts: time - 1000 }),
    msg('photo-message', '', { mediaKind: 'document', mediaId: 'attachment' }),
    msg('hidden-message', 'Avello logo', { mediaId: 'skipped' }),
    msg('held-message', 'Avello logo', { mediaId: 'held' }),
    msg('other-message', '', { chatId: 'other@c.us', mediaId: 'one' }),
    msg('secret', 'Avello logo', { mediaId: 'purged' }),
    msg('named-chat', 'Hello', { chatId: 'brand@c.us', chatName: 'Avello' }));
  messages.addMany(rows);
});
beforeEach(() => {
  settings.write({ aiProvider: 'demo', aiEnabled: true, aiConsent: true, aiAnalyseImages: true, aiAnalyseDocuments: true, aiOcrPages: 4, aiEmbeddings: false });
  calls = [];
  reply = () => ({ matches: [] });
  ai.findCompletion = async (request, options) => {
    calls.push(request);
    if (request.schemaName === 'find_plan') {
      // The provider confused the brand and a same-name chat.
      return { json: { language: 'en', person: 'Avello', concepts: [['logo']], kinds: ['image'], doc_type: 'artwork', intent: 'find' } };
    }
    assert.equal(request.schemaName, 'find_visual');
    assert.equal(options.task, 'find_visual');
    assert.equal(options.canSendImages(settings.read()), true);
    assert.equal(options.canSendImages({ ...settings.read(), aiConsent: false }), false);
    return { provider: 'fixture', json: reply(request), cost: 0.001 };
  };
  engine.reset();
});
after(() => {
  ai.findCompletion = realCompletion;
  engine.reset();
  require('../src/content/search').invalidate();
  messages.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('the brand and asset are distinct, repeated words and output instructions are ignored', () => {
  for (const phrase of [ask, 'geef me alleen het Avello logo', 'תן לי רק את הלוגו של Avello', 'גיב מיר נאר די Avello לאגא', 'donne moi seulement le logo Avello']) {
    const plan = planner.localPlan(phrase);
    assert.equal(plan.visual, 'logo');
    assert.equal(plan.isolate, true);
    assert.equal(plan.groups.length, 2, phrase);
    assert.ok(plan.groups[0].includes('avello'));
  }
  assert.equal(planner.localPlan('messages about Avello logo').visual, undefined);
  assert.equal(planner.localPlan('photos without a logo').visual, undefined);
  const translated = planner.fromAi({ language: 'ja', concepts: [['光'], ['ロゴ', 'logo']], isolate: true }, '光のロゴだけ');
  assert.equal(translated.visual, 'logo');
  assert.equal(translated.isolate, true);
});

test('local lookup connects the right unlabelled attachment, with separate source and supporting message', async () => {
  const r = await engine.find(ask, { ai: false });
  assert.equal(r.top[0], 'media:clean');
  assert.equal(r.groups.image[0].indexed, true);
  const attachment = r.groups.document[0];
  assert.equal(attachment.indexed, false);
  assert.equal(attachment.picture, true);
  assert.equal(attachment.partial, true);
  assert.equal(attachment.context.id, 'sender');
  assert.equal(attachment.source.id, 'photo-message');
  assert.equal(attachment.source.chatId, 'designer@c.us');
  assert.equal(r.groups.audio[0].id, 'voice');
  assert.deepEqual(r.groups.message.map(h => h.id), ['sender']);
  assert.equal(r.coverage.indexed, 2);
  assert.equal(r.coverage.unindexed, 14);
  assert.equal(r.coverage.checked, 0);
  assert.deepEqual(r.counts, { image: 2, audio: 1, message: 1, document: 1 });
  assert.equal(calls.length, 0);
});

test('stale vectors, labels and linked messages cannot return a screened file until Keep', async () => {
  const { vectorHits } = require('../src/find/retrieve');
  const legacy = require('../src/search');
  const vectors = [{ kind: 'image', refId: 'held', score: 0.95 }];
  labels.putLabel({ kind: 'image', refId: 'held', contentHash: 'held', label: { summary: 'Prismflower' } });
  try {
    assert.deepEqual(vectorHits(vectors, { kinds: [] }, {}), []);
    assert.equal((await legacy.searchAll('Prismflower')).media.length, 0);
    assert.ok(!(await legacy.searchAll('Avello')).messages.some(row => row.id === 'held-message'));
    store.updateRecords([{ id: 'held', importKept: true }]);
    assert.deepEqual(vectorHits(vectors, { kinds: [] }, {}).map(hit => hit.id), ['held']);
    assert.deepEqual((await legacy.searchAll('Prismflower')).media.map(hit => hit.id), ['held']);
    assert.ok((await legacy.searchAll('Avello')).messages.some(row => row.id === 'held-message'));
  } finally { store.updateRecords([{ id: 'held', importKept: false }]); }
});

test('a visual check examines resized previews, promotes the verified file and bounds the crop', async () => {
  const events = [];
  reply = () => ({ matches: [
    { n: 3, why: 'The name appears in a green mark.', left: 125, top: 250, right: 875, bottom: 750 },
    { n: 3, why: 'repeat' }, { n: 4, why: 'missing' },
  ] });
  const r = await engine.find(ask, { emit: e => events.push(e) });
  assert.equal(r.plan.person, '');
  assert.deepEqual(r.plan.concepts, ['avello', 'logo']);
  assert.deepEqual(calls.map(c => c.schemaName), ['find_plan', 'find_visual']);
  const request = calls[1];
  assert.equal(request.images.length, 3);
  assert.deepEqual(JSON.parse(request.user), { request: ask, picture_count: 3, clues: [
    { n: 2, name: '', caption: 'Avello logo samples' },
  ] });
  const meta = await sharp(Buffer.from(request.images[0].data, 'base64')).metadata();
  assert.equal(meta.width, 512);
  assert.equal(meta.exif, undefined);
  assert.equal(r.coverage.checked, 3);
  assert.equal(r.coverage.unindexedChecked, 2);
  assert.equal(r.groups.document[0].verified, true);
  assert.deepEqual(r.groups.document[0].crop, { left: 0.125, top: 0.25, width: 0.75, height: 0.5 });
  assert.equal(r.top[0], 'media:attachment');
  assert.equal(r.best[0].key, r.top[0]);
  assert.equal(r.groups.image, undefined);
  assert.equal(events[0].coverage.checked, 0);
  assert.equal(events.find(e => e.step === 'visual').count, 3);
  assert.equal(events.at(-3).coverage.checked, 3);
  assert.equal(events.at(-1).type, 'done');
  assert.equal((await engine.find(ask)).cost, 0);
  assert.equal(calls.length, 2);
  const { matchesOf } = require('../src/find/visual');
  const invalid = { n: 1, why: 'Seen', left: -1, top: 0, right: 300, bottom: 1001 };
  assert.equal(matchesOf({ matches: [invalid] }, 1, true).get(1).crop, undefined);
});

test('deep search is explicit and bounded, checks unseen files even without text and keeps earlier matches', async () => {
  reply = request => ({ matches: [{ n: request.images.length === 8 ? 2 : 1, why: 'The lettering matches.' }] });
  const start = await engine.find(ask);
  assert.equal(start.coverage.remaining, 12);
  const more = await engine.find(ask, { deep: true });
  assert.equal(more.coverage.checked, 11);
  assert.equal(more.coverage.remaining, 4);
  assert.equal(more.coverage.nextOffset, 8);
  assert.ok(more.best.some(m => m.key === 'media:clean'));
  assert.ok(more.best.some(m => m.key === 'media:unknown8'));
  const sorted = await engine.find(ask, { check: false, sort: 'newest' });
  assert.ok(sorted.groups.image.some(h => h.id === 'unknown8' && h.verified));
  const last = await engine.find(ask, { deep: true, offset: more.coverage.nextOffset });
  assert.equal(last.coverage.remaining, 0);
  assert.deepEqual(calls.slice(1).map(c => c.images.length), [3, 8, 4]);
  assert.equal(last.best.length, 3);
  assert.equal(labels.getLabel('image', 'unknown8'), null);
});

test('an empty text search can still return an unindexed image, scoped to the requested chat', async () => {
  const q = 'Get the Arbour logo from Elsewhere';
  messages.addMessage({ id: 'elsewhere', chatId: 'remote', chatName: 'Elsewhere', ts: time, body: 'Good morning' });
  ai.findCompletion = async request => {
    calls.push(request);
    if (request.schemaName === 'find_plan') return { json: { concepts: [['arbour'], ['logo']], person: 'Elsewhere' } };
    return { provider: 'fixture', json: { matches: [{ n: 1, why: 'The logo is visible.' }] } };
  };
  const plain = await engine.find(q);
  assert.equal(plain.total, 0);
  assert.equal(plain.coverage.remaining, 9);
  assert.equal(calls.length, 1);
  const more = await engine.find(q, { deep: true });
  assert.equal(more.total, 1);
  assert.equal(more.groups.image[0].chat, 'Elsewhere');
  assert.equal(more.groups.image[0].indexed, false);
  assert.equal(more.groups.image[0].verified, true);
  assert.equal(more.coverage.remaining, 1);
  assert.equal(more.coverage.checked, 8);
  assert.equal(calls[1].images.length, 8);
});

test('provider errors leave local results in view without claiming a visual match', async () => {
  reply = () => { throw new Error('timed out'); };
  const failed = await engine.find(ask);
  assert.equal(failed.coverage.checked, 0);
  assert.equal(failed.top[0], 'media:clean');
  assert.equal(failed.groups.image[0].verified, undefined);
  assert.equal(failed.notices.at(-1).code, 'visual');
  assert.deepEqual(failed.best, []);
});

test('no preview is sent without consent, the applicable switches or a live request', async () => {
  settings.write({ aiConsent: false });
  await engine.find(ask, { deep: true });
  assert.equal(calls.length, 0);
  settings.write({ aiConsent: true, aiAnalyseImages: false });
  const off = await engine.find(ask, { deep: true });
  assert.equal(calls.length, 1);
  assert.equal(off.coverage.checked, 0);
  assert.equal(off.coverage.remaining, 0);
  settings.write({ aiAnalyseImages: true, aiAnalyseDocuments: false });
  const stop = new AbortController();
  await engine.find(ask, { signal: stop.signal, emit: e => { if (e.step === 'visual') stop.abort(); } });
  assert.equal(calls.length, 1);
  const check = await engine.find(ask);
  assert.equal(check.coverage.checked, 2);
  assert.equal(calls.at(-1).images.length, 2);
  await assert.rejects(realCompletion({ images: [{}] }), e => e.why === 'off');
  await assert.rejects(realCompletion({ images: [{}] }, { canSendImages: () => false }), e => e.why === 'off');
});

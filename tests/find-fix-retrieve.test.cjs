'use strict';
// What a search keeps between two requests, on the real tables: each part is
// read again when it changed, and only then. And the quick look at a passage
// gives the same score as looking for every word.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-find-tables-'));
process.env.WB_HOME = root;
const messages = require('../src/messages');
const ai = require('../src/ai/store');
const retrieve = require('../src/find/retrieve');
const { normalize } = require('../src/content/search');
messages.init();
ai.db();
after(() => { messages.close(); fs.rmSync(root, { recursive: true, force: true }); });

const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;
after(() => { Date.now = realNow; });
// Some seconds pass, and the tables are asked for.
const settle = () => { ahead += 6000; return retrieve.tables(); };

const say = (id, chatId, chatName, ts, body = 'hello') => messages.addMessage({ id, chatId, chatName, ts, fromMe: false, type: 'chat', body });
const label = (kind, refId, value) => ai.putLabel({ kind, refId, contentHash: refId + JSON.stringify(value), label: value, model: 'm', provider: 'p' });
const topic = (chatId, title) => ai.putTopics(chatId, [{ title, summary: title, keywords: [], people: [], decisions: [], fromTs: 1, toTs: 2 }], {});

say('m1', 'a@c.us', 'Bakery', 1000); say('m2', 'b@c.us', 'Printer', 2000);
label('chat', 'a@c.us', { summary: 'Orders for bread' });
label('document', 'doc1', { title: 'Paper', doc_type: 'invoice' });
topic('a@c.us', 'Oven repair');
const album = ai.createGroup({ kind: 'media', name: 'Ovens' });
ai.setMember('image', 'pic1', album);

test('while nothing is saved the tables are not read again', () => {
  const before = settle();
  for (let i = 0; i < 4; i++) assert.equal(settle(), before);
});

test('each part is read again when it changed, and the others are kept', () => {
  const parts = ['summaries', 'topics', 'groups', 'docTypes'];
  const step = (change, moved) => {
    const before = settle();
    change();
    const now = retrieve.tables();
    assert.notEqual(now, before);
    assert.deepEqual(parts.filter((p) => now[p] !== before[p]), moved);
    return now;
  };
  let t = step(() => say('m3', 'c@c.us', 'Florist', 3000), []);
  assert.deepEqual(t.chatRows.map((c) => [c.name, c.normalized, c.lastTs, c.count]), [['Florist', 'florist', 3000, 1], ['Printer', 'printer', 2000, 1], ['Bakery', 'bakery', 1000, 1]]);
  assert.equal(t.byId.get('c@c.us'), t.chatRows[0]);
  t = step(() => label('chat', 'b@c.us', { summary: 'Printed flyers' }), ['summaries']);
  assert.equal(t.summaries.get('b@c.us').summary, 'Printed flyers');
  t = step(() => label('document', 'doc2', { title: 'Offer', doc_type: 'quote' }), ['docTypes']);
  assert.deepEqual([...t.docTypes], [['doc1', 'invoice'], ['doc2', 'quote']]);
  t = step(() => topic('b@c.us', 'Flyer colours'), ['topics']);
  assert.deepEqual(t.topics.map((x) => x.topic.title).sort(), ['Flyer colours', 'Oven repair']);
  t = step(() => ai.setMember('image', 'pic2', album), ['groups']);
  assert.equal(t.groups[0].members, 2);
  t = step(() => ai.deleteTopicsOf('b@c.us'), ['topics', 'groups']);
  assert.equal(t.topics.length, 1);
  const kept = settle();
  label('image', 'pic1', { caption: 'An oven' });
  assert.equal(retrieve.tables(), kept);       // nothing these are made of has changed
});

test('a renamed chat is seen at once, whichever way it was renamed', () => {
  settle();
  messages.retitleChat('c@c.us', 'Flower shop');
  assert.equal(retrieve.tables().byId.get('c@c.us').name, 'Flower shop');
  messages.renameChat('c@c.us', 'Flowers');
  assert.equal(retrieve.tables().byId.get('c@c.us').normalized, 'flowers');
});

test('what another connection wrote is seen, in the chats and in what the AI wrote', () => {
  settle();
  const other = new DatabaseSync(messages.handle().location());
  other.exec("INSERT INTO messages (id, chat_id, chat_name, ts, from_me, type, body) VALUES ('x1', 'd@c.us', 'Plumber', 4000, 0, 'chat', 'hello')");
  other.exec(`UPDATE ai_labels SET label_json = '{"summary":"Bread and rolls"}' WHERE kind = 'chat' AND ref_id = 'a@c.us'`);
  other.exec("UPDATE ai_topics SET title = 'Oven door'");
  other.exec("UPDATE ai_groups SET name = 'Ovens and doors'");
  other.close();
  const t = retrieve.tables();
  assert.equal(t.chatRows[0].name, 'Plumber');
  assert.equal(t.summaries.get('a@c.us').summary, 'Bread and rolls');
  assert.deepEqual(t.topics.map((x) => x.topic.title), ['Oven door']);
  assert.equal(t.groups[0].name, 'Ovens and doors');
});

test('rows written past the usual functions are seen', () => {
  settle();
  // Sent messages filed under another chat take the emptied chat's topics along.
  messages.handle().prepare('DELETE FROM ai_topics').run();
  assert.equal(retrieve.tables().topics.length, 0);
  settle();
  // Another archive folded in: written with SQL, then told in one go.
  messages.handle().prepare("UPDATE ai_labels SET label_json = json_set(label_json, '$.doc_type', 'contract') WHERE ref_id = 'doc1'").run();
  ai.changedOutside();
  assert.equal(retrieve.tables().docTypes.get('doc1'), 'contract');
  ai.wipe();
  const t = retrieve.tables();
  assert.deepEqual([t.docTypes.size, t.summaries.size, t.groups.length], [0, 0, 0]);
});

test('the quick look at a passage never changes a score', () => {
  const words = ['invoice', 'inv', 'cake boxes', 'box', 'xl', 'ספק', 'חשבונית', '4021', 'inv 4021', 'été', '2026', 'c'];
  const texts = ['invoice 4021 for cake boxes', 'invoices and boxed cakes', 'the inv 4021 pdf', 'cake box xl', 'xlarge boxes', 'הספק שלח חשבוניות', 'ושהספק', 'paid 14021', 'summer été 2026', '20261 c', 'discount', ''];
  let seed = 7;
  const pick = (list) => list[(seed = (seed * 16807) % 2147483647) % list.length];
  // What it was: every passage tried for the whole word, then for its start.
  const plain = (g, text) => (g.whole.test(text) ? 1 : g.prefix && g.prefix.test(text) ? 0.6 : 0);
  let met = 0;
  for (let i = 0; i < 1500; i++) {
    const plan = { groups: Array.from({ length: i % 3 }, () => [pick(words), pick(words)]), exact: i % 2 ? [pick(words)] : [], exclude: i % 7 ? [] : [[pick(words)]] };
    const m = retrieve.compile(plan);
    if (!m.n) continue;
    const passages = Array.from({ length: 1 + (i % 4) }, (_, k) => ({ normalized: normalize(pick(texts) + ' ' + pick(texts)), ...(k === 1 ? { page: 2 } : k === 2 ? { metadata: true } : k === 3 ? { generatedName: true } : {}) }));
    const free = i % 5 ? -1 : 0;
    const got = retrieve.scorePassages(passages, m, free);
    if (passages.some((p) => m.exclude && m.exclude.test(p.normalized))) { assert.equal(got, null); continue; }
    const strength = m.groups.map((g, k) => Math.max(k === free ? 1 : 0, ...passages.map((p) => plain(g, p.normalized))));
    const covered = strength.filter(Boolean).length;
    if (!covered) { assert.equal(got, null); continue; }
    met++;
    let best = null, top = 0, hits = 0;
    for (const p of passages) {
      const s = m.groups.map((g) => plain(g, p.normalized)), field = p.generatedName ? 0.8 : p.metadata ? 0.9 : 1;
      const score = s.some(Boolean) ? (s.reduce((a, b) => a + b, 0) / m.n) * field + (p.page != null ? 0.02 : 0) : 0;
      if (score > top) { top = score; best = p; hits = s.filter(Boolean).length; }
    }
    const field = best ? (best.generatedName ? 0.8 : best.metadata ? 0.9 : 1) : 0.9;
    const together = best ? Math.max(hits, free >= 0 ? 1 : 0) / m.n : 1 / m.n;
    const lex = (covered / m.n) ** 2 * (0.5 + 0.3 * together * field + 0.2 * (strength.reduce((a, b) => a + b, 0) / covered));
    assert.equal(got.passage, best);
    assert.equal(got.coverage, covered / m.n);
    assert.ok(Math.abs(got.lex - lex) < 1e-12);
    assert.equal(got.fields, passages.filter((p) => m.groups.some((g) => plain(g, p.normalized))).length);
  }
  assert.ok(met > 500);
});

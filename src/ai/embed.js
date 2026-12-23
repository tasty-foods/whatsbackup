'use strict';
// Search by meaning.
//
// Words find what was written; a vector finds what was meant. "broken
// machine" should find the photo labelled "oven with a faulty thermostat"
// and the voice note that says the mixer stopped. Every labelled thing is
// turned into one short text and that text into a vector, stored beside the
// label. A search embeds the question the same way and ranks by cosine —
// in memory, over a few thousand vectors, in a millisecond.
//
// Vectors come from whichever provider in the chain offers an embeddings
// model (Gemini's and OpenAI's are the usual ones). They are only comparable
// within one model, so the store keeps the model name and a search uses the
// one with the most coverage.
const store = require('../store');
const messages = require('../messages');
const ai = require('./store');
const { embed } = require('./provider');

const BATCH = 32;
const QUERY_CACHE = new Map();         // query text -> vector, per model
const QUERY_CACHE_MAX = 200;

// One text per thing. The chat name and month go in front so that "the
// supplier photos from March" works without a filter. A caller going through
// the whole library passes what it already holds (`known.label`,
// `known.topic`, `known.chatNames`) so nothing is looked up twice.
function textFor(kind, refId, known = {}) {
  const chatName = (chatId) => (known.chatNames ? known.chatNames.get(chatId) : (messages.listChats().find((c) => c.chatId === chatId) || {}).chatName) || '';
  const labelOf = (k) => ('label' in known ? known.label : (ai.getLabel(k, refId) || {}).label);
  if (kind === 'chat') {
    const label = labelOf('chat');
    if (!label) return null;
    return [`chat with ${chatName(refId)}`, ai.labelText(label)].filter(Boolean).join('\n');
  }
  if (kind === 'topic') {
    const t = known.topic || ai.getTopic(refId);
    if (!t) return null;
    return [`${t.title} (${chatName(t.chatId)}, ${new Date(t.toTs).toISOString().slice(0, 7)})`, t.summary, t.keywords.join(' '), t.decisions.join(' ')].filter(Boolean).join('\n');
  }
  const rec = store.get(refId);
  if (!rec || rec.purged || rec.hidden || store.isHidden?.(refId)) return null;
  let label = labelOf(kind);
  if (!label) return null;
  // A document's own words stay on this PC unless the owner allowed them to
  // be sent: the vector is made from its name, the facts and the file name.
  if (kind === 'document' && !('sendText' in known ? known.sendText : sendsDocumentText())) label = withoutBody(label);
  const when = new Date(rec.ts).toISOString().slice(0, 7);
  const head = `${kind} from ${rec.chat || 'unknown'}, ${when}` + (rec.docName ? `, file ${rec.docName}` : '') + (rec.caption ? `, caption: ${String(rec.caption).slice(0, 120)}` : '');
  return [head, ai.labelText(label)].filter(Boolean).join('\n').slice(0, 6000);
}

function sendsDocumentText() {
  try { return require('../settings').read().aiSendDocumentText === true; } catch (_) { return false; }
}
// A document label without the text taken from the file itself.
function withoutBody(label) {
  if (!label || typeof label !== 'object') return label;
  const { chunks, text_excerpt, caption, ...rest } = label;   // eslint-disable-line no-unused-vars
  return rest;
}

const hashFor = (text, model) => ai.sha1(model + '\n' + text);
// The models whose vectors settle an item. With `keep`, one that another
// model made from the same text counts: it was paid for, and it is only
// made again when the owner asks for that.
const settledBy = (model, keep) => [model, ...(keep ? ai.embeddingModels().map((r) => r.model).filter((m) => m !== model) : [])];

// Which labelled things still lack a vector for this model. Read in bulk:
// every label once, every stored hash once, the chat names once. (Asking the
// database about each item in turn took 3.8 s on 27,000 labels.)
function pending(model, { keep = false } = {}) {
  const out = [];
  const models = settledBy(model, keep);
  const held = ai.embeddingHashes();
  const chatNames = new Map(messages.listChats().map((c) => [c.chatId, c.chatName]));
  const sendText = sendsDocumentText();
  const lacks = (kind, refId, text) => { const hash = held.get(ai.markKey(kind, refId)); return !hash || !models.some((m) => hash === hashFor(text, m)); };
  for (const kind of ['image', 'video', 'document', 'audio', 'chat']) {
    for (const row of ai.labelsOfKinds([kind])) {
      const text = textFor(kind, row.refId, { label: row.label, chatNames, sendText });
      if (text && lacks(kind, row.refId, text)) out.push({ kind, refId: row.refId });
    }
  }
  for (const t of ai.allTopics()) {
    const text = textFor('topic', t.id, { topic: t, chatNames });
    if (text && lacks('topic', t.id, text)) out.push({ kind: 'topic', refId: t.id });
  }
  return out;
}

// jobs: ai_jobs rows whose ref_id is "<kind>:<refId>". One call for the lot.
async function embedBatch(cfg, jobs, { keep = false } = {}) {
  const items = [];
  const models = settledBy(cfg.embedModel, keep);
  for (const j of jobs) {
    const i = j.ref_id.indexOf(':');
    const kind = j.ref_id.slice(0, i), refId = j.ref_id.slice(i + 1);
    const text = textFor(kind, refId);
    items.push({ job: j, kind, refId, text });
  }
  const live = items.filter((x) => x.text && !models.some((m) => ai.hasEmbedding(x.kind, x.refId, hashFor(x.text, m))));
  const results = new Map(items.map((x) => [x.job.id, x.text ? { cached: true } : { skipped: 'nothing to embed' }]));
  if (!live.length) return { results, usage: { in: 0, out: 0 }, cost: 0, costCap: 0, embedded: 0 };
  const res = await embed(cfg, live.map((x) => x.text), { inputType: 'passage' });
  live.forEach((x, i) => {
    ai.putEmbedding({ kind: x.kind, refId: x.refId, model: cfg.embedModel, contentHash: hashFor(x.text, cfg.embedModel), vec: res.vectors[i] });
    results.set(x.job.id, { done: true });
  });
  return { results, usage: res.usage, cost: res.cost, costCap: res.costCap, embedded: live.length };
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

// The model to search with: the one most of the library is embedded in.
function bestModel() {
  const rows = ai.embeddingModels();
  return rows.length ? rows[0].model : null;
}

// [{kind, refId, score}], best first. The query is embedded with the given
// cfg (which must use the same model as the vectors) — one small call.
// timeoutMs: how long the search may wait for the provider (a search asks
// with a few seconds, so the local results are not held up). onUsage: where
// the call is booked, so a search counts against the monthly cap. Nothing is
// sent when no vector of this model is stored: there would be nothing to
// compare the question with.
async function search(cfg, query, { limit = 40, minScore = 0.25, timeoutMs, onUsage } = {}) {
  const model = cfg.embedModel;
  const key = model + '|' + query.toLowerCase().trim();
  let qv = QUERY_CACHE.get(key);
  if (!qv) {
    if (!ai.embeddingModels().some((r) => r.model === model)) return [];
    const res = await embed(onUsage ? { ...cfg, onUsage } : cfg, [query], { inputType: 'query', ...(timeoutMs ? { timeoutMs } : {}) });
    qv = res.vectors[0];
    if (QUERY_CACHE.size >= QUERY_CACHE_MAX) QUERY_CACHE.delete(QUERY_CACHE.keys().next().value);
    QUERY_CACHE.set(key, qv);
  }
  const all = ai.allEmbeddings(model);
  const scored = [];
  for (const e of all) {
    const s = cosine(qv, e.vec);
    if (s >= minScore) scored.push({ kind: e.kind, refId: e.refId, score: s });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

module.exports = { textFor, withoutBody, pending, embedBatch, search, bestModel, cosine, BATCH };

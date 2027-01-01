'use strict';
// Looking everywhere at once.
//
// A plan (see plan.js) is run against everything the app knows: the names,
// captions and chats of every file; what the AI wrote about each photo and
// video; the text of documents, page by page; voice-note transcripts; every
// message; the topics, summaries, albums and projects the AI made; the address
// book; and, when vectors exist, the meaning of it all. Each finding carries
// the passage that matched, so the screen can show why it is there and open
// the document at that page or the video at that second.
//
// Everything is scored the same way, so a message, a photo and a contract can
// be put in one order:
//   coverage  how many of the things asked for were found
//   together  how many of them sit in the same passage
//   strength  whole words count for more than the start of a longer word
// A match by meaning is weighed against these, and a thing found both ways
// rises above either.
const contentSearch = require('../content/search');
const { breather } = require('../content/label-data');
const previewFormat = require('../../public/preview-format');

const { normalize } = contentSearch;
const HEBREW = /[֐-׿]/;
// "and", "the", "in", "to", "from", "that" and "as" are written onto the
// front of a Hebrew word: הספק is ספק.
const PARTICLE = '[והבלמשכ]{0,2}';
// The same, spelled out for the message index, which matches from the start
// of a word: one particle, and the pairs that are written every day ("and
// the", "that the", "from the", "and in" ...).
const FRONTS = [...'והבלמשכ', 'וה', 'שה', 'מה', 'וב', 'ול', 'ומ', 'וש', 'שב', 'של', 'שמ'];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const prefixable = (w) => w.length >= 4 && !/^[\d ]+$/.test(w);
const MEDIA_TYPES = ['image', 'video', 'document', 'audio'];
const typeOfKind = (kind) => (kind === 'image' || kind === 'video' || kind === 'document' ? kind : (kind === 'voice' || kind === 'audio') ? 'audio' : 'document');
const LIMITS = { image: 120, video: 48, document: 60, audio: 48, message: 60, topic: 24, chat: 12, album: 12, contact: 8 };
const EXPANDED = 600;
const isPicture = rec => rec.kind === 'image' || rec.kind === 'sticker' ||
  (rec.kind === 'document' && previewFormat.of(rec) === 'image');

/* ---------------- matching ---------------- */
function compile(plan) {
  const alt = (words) => words.map((w) => (HEBREW.test(w) ? PARTICLE : '') + esc(w)).join('|');
  const group = (words, exact) => {
    // A reference typed as "INV-4021" is also met, less surely, by its number
    // alone: the file may be called "Invoice 4021.pdf".
    const digits = exact ? words.flatMap((w) => w.split(' ').filter((part) => /^\d{4,}$/.test(part))).filter((d) => !words.includes(d)) : [];
    // Almost every passage has none of the words anywhere in it. Seeing that
    // takes one plain look, before the slower tests for whole words.
    const literal = [...words, ...digits].map(esc).join('|');
    if (digits.length) return { words, exact, literal, anywhere: new RegExp(literal), whole: new RegExp('(?:^| )(?:' + alt(words) + ')(?= |$)'), prefix: new RegExp('(?:^| )(?:' + alt(digits) + ')(?= |$)') };
    const long = exact ? [] : words.filter(prefixable);
    return {
      words, exact, literal, anywhere: new RegExp(literal),
      whole: new RegExp('(?:^| )(?:' + alt(words) + ')(?= |$)'),
      prefix: long.length ? new RegExp('(?:^| )(?:' + alt(long) + ')') : null,
    };
  };
  const groups = [...plan.groups.filter((g) => g.length).map((g) => ({ ...group(g, false), docType: !!g.docType })), ...plan.exact.map((x) => group([x], true))];
  const out = plan.exclude.flat().filter(Boolean);
  const outLong = out.filter(prefixable), outShort = out.filter((w) => !prefixable(w));
  const parts = [];
  if (outLong.length) parts.push('(?:^| )(?:' + alt(outLong) + ')');
  if (outShort.length) parts.push('(?:^| )(?:' + alt(outShort) + ')(?= |$)');
  // The single words of "price list", so each can be lit up in a snippet.
  const pieces = new Set(groups.flatMap((g) => g.words).filter((w) => w.includes(' ')).flatMap((w) => w.split(' ')).filter((w) => w.length >= 3));
  return { groups, n: groups.length, anywhere: groups.length > 1 ? new RegExp(groups.map((g) => g.literal).join('|')) : null,
    exclude: parts.length ? new RegExp(parts.join('|')) : null, pieces, docType: groups.findIndex((g) => g.docType) };
}
const strengthOf = (g, text) => (!g.anywhere.test(text) ? 0 : g.whole.test(text) ? 1 : g.prefix && g.prefix.test(text) ? 0.6 : 0);
const lexScore = (coverage, together, strength, field = 1) => coverage * coverage * (0.5 + 0.3 * together * field + 0.2 * strength);

// How well a set of passages answers the plan. `free` is a group that is
// already known to be satisfied (a document the AI filed as an invoice).
function scorePassages(passages, m, free = -1) {
  // Most archive items match nothing. Allocate scores only for actual hits.
  let strength = null;
  if (free >= 0) { strength = new Array(m.n).fill(0); strength[free] = 1; }
  let best = null, bestScore = 0, bestHits = 0, fields = 0;
  for (const p of passages) {
    const text = p.normalized;
    if (m.exclude && m.exclude.test(text)) return null;
    if (m.anywhere && !m.anywhere.test(text)) continue;
    let hits = 0, sum = 0;
    for (let g = 0; g < m.n; g++) {
      const s = strengthOf(m.groups[g], text);
      if (!s) continue;
      if (!strength) strength = new Array(m.n).fill(0);
      hits++; sum += s;
      if (s > strength[g]) strength[g] = s;
    }
    if (!hits) continue;
    fields++;
    const field = p.generatedName ? 0.8 : p.metadata ? 0.9 : 1;
    const score = (sum / m.n) * field + (p.page != null || p.seconds != null ? 0.02 : 0);
    if (score > bestScore) { bestScore = score; best = p; bestHits = hits; }
  }
  if (!strength) return null;
  const covered = strength.filter(Boolean).length;
  const field = best ? (best.generatedName ? 0.8 : best.metadata ? 0.9 : 1) : 0.9;
  const together = best ? Math.max(bestHits, free >= 0 ? 1 : 0) / m.n : 1 / m.n;
  return { coverage: covered / m.n, lex: lexScore(covered / m.n, together, strength.reduce((a, b) => a + b, 0) / covered, field), passage: best, fields };
}

/* ---------------- snippets ---------------- */
const WORD = /[\p{L}\p{N}]+/gu;
function tokenHits(m, token) {
  const t = normalize(token);
  if (!t) return false;
  if (m.pieces.has(t)) return true;
  for (const g of m.groups) if (g.whole.test(t) || (g.prefix && g.prefix.test(t))) return true;
  return false;
}
// A stretch of the text around the first word that matched, with every
// matching word marked [[like this]] for the screen to light up.
function snippet(text, m, { length = 240 } = {}) {
  const source = String(text || '').replace(/\s+/g, ' ').trim();
  if (!source) return '';
  if (!m || !m.n) return source.length > length ? source.slice(0, length).replace(/\s+\S*$/, '') + '…' : source;
  const marks = [];
  for (const match of source.matchAll(WORD)) {
    if (tokenHits(m, match[0])) marks.push([match.index, match.index + match[0].length]);
    if (marks.length >= 60) break;
  }
  let start = 0;
  if (marks.length && marks[0][0] > length * 0.45) {
    start = Math.max(0, marks[0][0] - Math.floor(length * 0.3));
    const space = source.indexOf(' ', start);
    if (space > 0 && space < marks[0][0]) start = space + 1;
  }
  let end = Math.min(source.length, start + length);
  if (end < source.length) { const space = source.lastIndexOf(' ', end); if (space > start + length * 0.6) end = space; }
  let out = '', at = start;
  for (const [a, b] of marks) {
    if (b <= start || a >= end) continue;
    out += source.slice(at, Math.max(a, start)) + '[[' + source.slice(Math.max(a, start), Math.min(b, end)) + ']]';
    at = Math.min(b, end);
  }
  out += source.slice(at, end);
  return (start > 0 ? '…' : '') + out + (end < source.length ? '…' : '');
}

/* ---------------- people and chats ---------------- */
const safe = (fn, fallback) => { try { return fn(); } catch (_) { return fallback; } };
function readSummaries(ai) {
  const summaries = new Map();
  for (const row of safe(() => ai.labelsOfKinds(['chat']), [])) {
    summaries.set(row.refId, { summary: String((row.label && row.label.summary) || ''), normalized: normalize(ai.labelText(row.label)) });
  }
  return summaries;
}
const readTopics = (ai) => safe(() => ai.allTopics(), []).map((t) => ({
  topic: t,
  passages: [
    { text: t.title, normalized: normalize(t.title), evidence: 'Topic' },
    { text: [t.summary, t.decisions.length ? 'Decided: ' + t.decisions.join('; ') : ''].filter(Boolean).join(' '), normalized: normalize([t.summary, t.decisions.join(' '), t.keywords.join(' '), t.people.join(' ')].join(' ')), evidence: 'Topic summary' },
  ],
}));
function readGroups(ai) {
  const groups = [];
  for (const [kind, label] of [['media', 'Album'], ['chat', 'Project'], ['topic', 'Theme']]) {
    for (const g of safe(() => ai.listGroups(kind), [])) {
      if (!g.members) continue;
      const names = [g.name, ...safe(() => ai.aliasesOf(g), [])].filter(Boolean);
      groups.push({ id: g.id, groupKind: kind, label, name: g.name, description: g.description || '', members: g.members,
        passages: [{ text: g.name, normalized: normalize(names.join(' ')), evidence: label }, { text: g.description || '', normalized: normalize(g.description), evidence: label }].filter((p) => p.normalized) });
    }
  }
  return groups;
}
function readDocTypes(ai) {
  const docTypes = new Map();
  for (const [key, fields] of safe(() => ai.labelFields(['document'], ['doc_type']), new Map())) {
    if (fields && fields.doc_type) docTypes.set(String(key).slice(String(key).indexOf('\n') + 1), String(fields.doc_type));
  }
  return docTypes;
}

// Everything about the chats and the AI's side tables that a search reads.
// Each part is kept until what it was made from has changed.
let side = null;
function sideTables() {
  const ai = require('../ai/store'), messages = require('../messages');
  const old = side, chats = messages.listChats();          // the same list until messages were written
  // The AI's counters know what this program wrote; SQLite tells when another one did.
  const others = safe(() => messages.handle().prepare('PRAGMA data_version').get().data_version, 0);
  const rev = (name, ...args) => others + '/' + safe(() => (typeof ai[name] === 'function' ? ai[name](...args) : ai.revision()), '');
  // Topics of a chat that was emptied are taken out without the counters moving.
  const revs = [rev('kindRevision', ['chat']), rev('topicsRevision') + '/' + safe(() => ai.topicCount(), 0), rev('groupsRevision'), rev('kindRevision', ['document'])];
  const kept = (i) => !!old && old.revs[i] === revs[i];
  if (old && old.chats === chats && revs.every((r, i) => kept(i))) return old;
  const names = old ? old.names : new Map();
  const chatRows = old && old.chats === chats ? old.chatRows
    : chats.map((c) => ({ chatId: c.chatId, name: c.chatName || '', normalized: normalizedName(names, c.chatName), lastTs: c.lastTs, count: c.cnt }));
  side = {
    revs, chats, names, chatRows,
    byId: old && old.chatRows === chatRows ? old.byId : new Map(chatRows.map((c) => [c.chatId, c])),
    summaries: kept(0) ? old.summaries : readSummaries(ai),
    topics: kept(1) ? old.topics : readTopics(ai),
    groups: kept(2) ? old.groups : readGroups(ai),
    docTypes: kept(3) ? old.docTypes : readDocTypes(ai),
  };
  return side;
}
function normalizedName(names, name) {
  let n = names.get(name);
  if (n === undefined) { n = normalize(name); names.set(name, n); }
  return n;
}
const forget = () => { side = null; };

// Whether these words name a saved chat: every word starts a word of the name.
function nameTest(person) {
  const words = normalize(person).split(' ').filter(Boolean);
  if (!words.length) return null;
  // A word of the name may be half typed; one or two letters must be a word of their own ("de" is not "Design").
  const tests = words.map((w) => new RegExp('(?:^| )' + (HEBREW.test(w) ? PARTICLE : '') + esc(w) + (w.length < 3 ? '(?= |$)' : '')));
  return (normalizedName) => tests.every((t) => t.test(normalizedName));
}
// `whole`: a chat called by this very word, first of its name: "jan" is
// "Jan de Vries", and neither "Janssen" nor "Jan 2025 trip".
function isChat(name, whole = false) {
  if (whole) return sideTables().chatRows.some((c) => c.normalized.startsWith(name) && /^(?: \D|$)/.test(c.normalized.slice(name.length)));
  const test = nameTest(name);
  return !!test && sideTables().chatRows.some((c) => test(c.normalized));
}
// The chats a name stands for, under any of the spellings given.
function resolvePerson(plan) {
  const spellings = [plan.person, ...(plan.personSpellings || [])].filter(Boolean);
  if (!spellings.length) return null;
  const tests = spellings.map(nameTest).filter(Boolean);
  const matches = (normalizedName) => !!normalizedName && tests.some((t) => t(normalizedName));
  const tables = sideTables();
  const rows = tables.chatRows.filter((c) => matches(c.normalized));
  // The chat whose name is closest in length is the one meant: "Lotte" is
  // "Lotte Design" before it is "Lotte and the bakery team".
  const wanted = normalize(plan.person).length;
  const best = rows.slice().sort((a, b) => Math.abs(a.normalized.length - wanted) - Math.abs(b.normalized.length - wanted) || b.lastTs - a.lastTs)[0];
  return { name: best ? best.name : '', chatIds: new Set(rows.map((c) => c.chatId)), matches, spellings };
}

/* ---------------- the files ---------------- */
async function mediaHits(plan, m, ctx, signal) {
  const store = require('../store');
  const tables = sideTables();
  const wantTypes = plan.kinds.length ? plan.kinds.filter((k) => MEDIA_TYPES.includes(k)) : MEDIA_TYPES;
  if (!wantTypes.length) return [];
  const nameOf = (chat) => normalizedName(tables.names, chat);
  const passes = (rec) => {
    if (!rec || rec.sample || rec.purged || rec.hidden || store.isHidden?.(rec.id) || store.isImportHeld?.(rec)) return false;
    if (plan.from && rec.ts < plan.from) return false;
    if (plan.to && rec.ts >= plan.to) return false;
    if (plan.dir && rec.dir !== plan.dir) return false;
    if (ctx.person && !ctx.person.matches(nameOf(rec.chat || ''))) return false;
    return true;
  };
  const out = [];
  const entries = await contentSearch.entries();
  // Typing a new word cancels the previous request. A shared index build
  // still finishes for the next one, but only live requests score it.
  if (signal?.aborted) return [];
  const breathe = signal && breather(12);
  let scanned = 0;
  for (const entry of entries) {
    if (breathe && ++scanned % 256 === 0) {
      await breathe();
      if (signal.aborted) return [];
    }
    const type = typeOfKind(entry.kind);
    const rec = store.get(entry.id);
    if (!passes(rec)) continue;
    // A picture sent as a document is still a picture. Keep its ordinary
    // record/type so the Library and the original message open as usual.
    const picture = plan.visual && isPicture(rec);
    if (!wantTypes.includes(type) && !(picture && wantTypes.includes('image'))) continue;
    const indexed = !!entry.stamp;
    ctx.coverage[indexed ? 'indexed' : 'unindexed']++;
    if (picture) {
      if (m.exclude && entry.passages.some(p => m.exclude.test(p.normalized))) continue;
      if (!indexed) {
        // Order a deeper pass by useful clues, without calling a same-name
        // chat a match. Artwork is often a PNG sent as a file attachment.
        let priority = 0;
        if (plan.visual === 'logo') {
          if (rec.kind === 'document' || rec.kind === 'sticker' || /\.(?:png|webp)$/i.test(rec.filename)) priority++;
          if (ctx.anchors.length && ctx.anchors.every(g => strengthOf(g, nameOf(rec.chat || '')))) priority += 2;
        }
        ctx.unread[priority].push(entry.id);
      }
    }
    if (!m.n) {
      // Nothing to look for: everything inside the filters, newest first.
      if (m.exclude && entry.passages.some((p) => m.exclude.test(p.normalized))) continue;
      if (plan.docType && tables.docTypes.get(entry.id) !== plan.docType) continue;
      out.push({ key: 'media:' + entry.id, type, id: entry.id, rec, indexed, coverage: 1, lex: 0.5, passage: null, ts: rec.ts });
      continue;
    }
    const free = m.docType >= 0 && type === 'document' && tables.docTypes.get(entry.id) === plan.docType ? m.docType : -1;
    // Chat names are copied into WhatsApp's generated file names too.
    // Neither is evidence that every picture in a brand's chat is its logo.
    let passages = entry.passages;
    if (plan.visual === 'logo') {
      passages = passages.filter(p => !p.metadata);
      const text = [rec.docName, rec.originalFilename, rec.caption, rec.filename && !rec.filename.includes('__') ? rec.filename : ''].filter(Boolean).join(' ');
      if (text) passages.push({ text, normalized: normalize(text), metadata: true });
    }
    const context = picture && ctx.attachments.get(entry.id);
    let s = scorePassages(passages, m, free);
    if (context && (!s || s.coverage < 1)) {
      s = { lex: context.direct ? 0.87 : 0.7, coverage: context.direct ? 1 : 0, fields: 1,
        passage: { text: context.row.body, evidence: context.direct ? 'Message caption' : 'Nearby message' } };
    }
    if (!s) continue;
    // A picture named for the brand is worth checking even without a label saying
    // "logo". An unrelated brand's logo is never an alternative spelling.
    if (plan.visual === 'logo' && s.coverage < 1 && !context) {
      if (!picture || !ctx.anchors.length || !ctx.anchors.every(g => passages.some(p => strengthOf(g, p.normalized)))) continue;
    }
    // Three things make a file the surer find among those that have the words:
    // it is called that (or captioned so), the AI filed it as the kind asked
    // for, and the words turn up in more than one place in it.
    let lex = s.lex;
    if (s.coverage >= 1) {
      const own = normalize([rec.docName, rec.caption, rec.originalFilename].filter(Boolean).join(' '));
      if (own && m.groups.every((g) => strengthOf(g, own))) lex += 0.06;
      if (free >= 0) lex += 0.04;
      lex += 0.02 * Math.min(2, Math.max(0, s.fields - 1));
    }
    if (plan.visual === 'logo' && picture && s.coverage === 1) {
      lex += 0.24;
      if (s.passage && /\b(transparent|isolated|standalone|wordmark)\b/.test(s.passage.normalized)) lex += 0.08;
    }
    out.push({ key: 'media:' + entry.id, type, id: entry.id, rec, indexed, picture, context,
      coverage: s.coverage, lex, passage: s.passage, ts: rec.ts });
  }
  return out;
}

/* ---------------- the messages ---------------- */
// The plan as an FTS5 expression: (a* OR b*) AND (c* OR d*). A Hebrew word is
// also looked for with the particles that are written onto it.
function ftsExpression(plan, { any = false } = {}) {
  const quote = (w) => '"' + w.replace(/"/g, ' ').trim() + '"';
  // The first few Hebrew words of a group also with a particle in front; the
  // count keeps a long list of translations from growing without end.
  const forms = (group) => {
    let hebrew = 0;
    return group.flatMap((w) => {
      const out = [quote(w) + (prefixable(w) && !w.includes(' ') ? '*' : '')];
      if (HEBREW.test(w) && !w.includes(' ') && hebrew++ < 3) for (const p of FRONTS) out.push(quote(p + w) + '*');
      return out;
    });
  };
  const parts = [];
  for (const g of plan.groups) {
    const terms = forms(g.filter((w) => w && /[\p{L}\p{N}]/u.test(w)));
    if (terms.length) parts.push('(' + terms.join(' OR ') + ')');
  }
  for (const phrase of plan.exact) if (phrase) parts.push(quote(phrase));
  return parts.length ? parts.join(any ? ' OR ' : ' AND ') : null;
}

function messageHits(plan, m, ctx, { loose = false } = {}) {
  const messages = require('../messages');
  const store = require('../store');
  if (plan.kinds.length && !plan.kinds.includes('message')) return [];
  if (typeof messages.find !== 'function') return [];
  const filters = { from: plan.from, to: plan.to, limit: 400, includeMediaId: true };
  if (plan.dir) filters.fromMe = plan.dir === 'out';
  if (ctx.person) {
    if (!ctx.person.chatIds.size) return [];
    filters.chatIds = [...ctx.person.chatIds].slice(0, 400);
  }
  let rows = [];
  if (m.n) {
    const expr = ftsExpression(plan, { any: loose });
    if (!expr) return [];
    rows = messages.find({ ...filters, expr, like: plan.groups[0] ? plan.groups[0][0] : plan.exact[0] });
  } else {
    // Filters alone list messages only when they were asked for by name or
    // the request is about one chat: "everything from March" is about files.
    if (!plan.kinds.includes('message') && !ctx.person) return [];
    rows = messages.find({ ...filters, limit: 120 });
  }
  const out = [];
  for (const row of rows) {
    // A caption can be found again as a message, including when the
    // underlying file has a different ID from its WhatsApp message.
    if (!visibleMessage(row, store)) continue;
    const normalized = normalize(row.body);
    if (!normalized) continue;
    let coverage = 1, lex = 0.5;
    if (m.n) {
      const s = scorePassages([{ normalized }], m);
      if (!s) continue;
      coverage = s.coverage; lex = s.lex;
    } else if (m.exclude && m.exclude.test(normalized)) continue;
    out.push({ key: 'message:' + row.id, type: 'message', id: row.id, row, coverage, lex, ts: row.ts });
  }
  return out;
}

const visibleMessage = (row, store) => ![row.id, row.mediaId].some(id => {
  if (!id) return false;
  const rec = store.get(id);
  return store.isHidden?.(id) || rec?.purged || rec?.hidden || rec?.sample || (rec && store.isImportHeld?.(rec));
});

// A caption may live on a separate message. Use the actual chat ID and
// message/media IDs, never a same-name chat or a coincidental file time.
// Bounded, indexed windows keep a common search from walking every thread.
function nearbyPictures(hits) {
  const messages = require('../messages'), store = require('../store');
  const links = new Map();
  const link = (source, row) => {
    const id = source.mediaId || source.id;
    const rec = store.get(id);
    if (!rec || !isPicture(rec) || !visibleMessage(source, store)) return;
    const distance = Math.abs(source.ts - row.ts);
    const direct = source.id === row.id;
    const previous = links.get(id);
    if (previous && (previous.direct || (!direct && previous.distance <= distance))) return;
    links.set(id, { row, source, direct, distance });
  };
  for (const { row, coverage } of hits.slice(0, 24)) {
    if (coverage < 1) continue;
    link(row, row);
    if (!messages.windowFrom || !row.chatId) continue;
    const span = 90 * 1000;
    for (const source of messages.windowFrom(row.chatId, row.ts - span, '', 24)) {
      if (source.ts > row.ts + span) break;
      if (source.mediaId || source.mediaKind) link(source, row);
    }
  }
  return links;
}

/* ---------------- topics, chats, albums, people ---------------- */
function topicHits(plan, m, ctx) {
  if (plan.kinds.length && !plan.kinds.includes('topic')) return [];
  const tables = sideTables();
  const out = [];
  for (const { topic, passages } of tables.topics) {
    if (plan.from && topic.toTs < plan.from) continue;
    if (plan.to && topic.fromTs >= plan.to) continue;
    if (ctx.person && !ctx.person.chatIds.has(topic.chatId) && !topic.people.some((p) => ctx.person.matches(normalize(p)))) continue;
    if (!m.n) {
      if (!plan.kinds.includes('topic')) continue;
      out.push({ key: 'topic:' + topic.id, type: 'topic', id: topic.id, topic, coverage: 1, lex: 0.5, passage: passages[1], ts: topic.toTs });
      continue;
    }
    const s = scorePassages(passages, m);
    if (s) out.push({ key: 'topic:' + topic.id, type: 'topic', id: topic.id, topic, coverage: s.coverage, lex: s.lex, passage: s.passage || passages[1], ts: topic.toTs });
  }
  return out;
}

function chatHits(plan, m, ctx) {
  if (plan.kinds.length && !plan.kinds.includes('chat')) return [];
  const tables = sideTables();
  const out = [];
  for (const chat of tables.chatRows) {
    const label = tables.summaries.get(chat.chatId);
    const named = ctx.person && ctx.person.chatIds.has(chat.chatId);
    if (ctx.person && !named) continue;
    if (plan.from && chat.lastTs < plan.from) continue;
    const passages = [{ text: chat.name, normalized: chat.normalized, evidence: 'Chat name', metadata: true }];
    if (label && label.normalized) passages.push({ text: label.summary, normalized: label.normalized, evidence: 'Chat summary' });
    if (!m.n) {
      if (!named && !plan.kinds.includes('chat')) continue;
      out.push({ key: 'chat:' + chat.chatId, type: 'chat', id: chat.chatId, chat, coverage: 1, lex: named ? 0.95 : 0.5, passage: passages[1] || null, ts: chat.lastTs });
      continue;
    }
    const s = scorePassages(passages, m);
    // The chat that was named is shown whatever its summary says.
    if (s) out.push({ key: 'chat:' + chat.chatId, type: 'chat', id: chat.chatId, chat, coverage: s.coverage, lex: s.lex, passage: s.passage, ts: chat.lastTs });
    else if (named) out.push({ key: 'chat:' + chat.chatId, type: 'chat', id: chat.chatId, chat, coverage: 1, lex: 0.6, passage: passages[1] || null, ts: chat.lastTs, aside: true });
  }
  return out;
}

function albumHits(plan, m) {
  if (plan.kinds.length && !plan.kinds.includes('album')) return [];
  if (!m.n) {
    if (!plan.kinds.includes('album')) return [];
    return sideTables().groups.map((g) => ({ key: 'album:' + g.id, type: 'album', id: g.id, group: g, coverage: 1, lex: 0.5, passage: null, ts: 0 }));
  }
  const out = [];
  for (const g of sideTables().groups) {
    const s = scorePassages(g.passages, m);
    if (s) out.push({ key: 'album:' + g.id, type: 'album', id: g.id, group: g, coverage: s.coverage, lex: s.lex, passage: s.passage, ts: 0 });
  }
  return out;
}

function contactHits(plan, m, ctx) {
  if (plan.kinds.length && !plan.kinds.includes('contact')) return [];
  const messages = require('../messages');
  const asked = [];
  if (plan.person) asked.push(plan.person, ...(plan.personSpellings || []));
  // A short request may be nothing but a name.
  else if (plan.groups.length && plan.groups.length <= 2) asked.push(plan.groups.map((g) => g[0]).join(' '), ...(plan.groups.length === 2 ? [] : plan.groups[0].slice(0, 2)));
  const seen = new Set(), out = [];
  for (const text of asked) {
    if (!text || text.length < 2) continue;
    let rows = [];
    try { rows = messages.searchContacts(text, 8); } catch (_) { rows = []; }
    for (const c of rows) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      const name = c.name || c.pushname || '';
      const hasChat = sideTables().byId.has(c.id);
      out.push({ key: 'contact:' + c.id, type: 'contact', id: c.id, contact: { id: c.id, name, number: c.number || '', isGroup: !!c.isGroup, hasChat }, coverage: 1, lex: ctx.person ? 0.7 : 0.55, passage: null, ts: 0 });
      if (out.length >= LIMITS.contact) return out;
    }
  }
  return out;
}

/* ---------------- meaning ---------------- */
// Vector matches as findings. `hits` is [{ kind, refId, score }] from
// src/ai/embed.search, best first.
function vectorHits(hits, plan, ctx) {
  if (!Array.isArray(hits) || !hits.length) return [];
  const store = require('../store');
  const tables = sideTables();
  const top = hits[0].score, low = hits[hits.length - 1].score;
  const spread = Math.max(0.0001, top - low);
  const out = [];
  for (const h of hits) {
    // The best of them is a strong match; the last one let in is a faint one.
    const sem = 0.3 + 0.5 * ((h.score - low) / spread) * Math.min(1, Math.max(0.4, (top - 0.2) / 0.3));
    if (h.kind === 'topic') {
      const found = tables.topics.find((t) => t.topic.id === h.refId);
      if (!found || (plan.kinds.length && !plan.kinds.includes('topic'))) continue;
      const t = found.topic;
      if ((plan.from && t.toTs < plan.from) || (plan.to && t.fromTs >= plan.to)) continue;
      if (ctx.person && !ctx.person.chatIds.has(t.chatId)) continue;
      out.push({ key: 'topic:' + t.id, type: 'topic', id: t.id, topic: t, sem, passage: found.passages[1], ts: t.toTs });
    } else if (h.kind === 'chat') {
      const chat = tables.byId.get(h.refId);
      if (!chat || (plan.kinds.length && !plan.kinds.includes('chat'))) continue;
      if (ctx.person && !ctx.person.chatIds.has(chat.chatId)) continue;
      const label = tables.summaries.get(chat.chatId);
      out.push({ key: 'chat:' + chat.chatId, type: 'chat', id: chat.chatId, chat, sem, passage: label ? { text: label.summary, evidence: 'Chat summary' } : null, ts: chat.lastTs });
    } else {
      const rec = store.get(h.refId);
      // Embeddings can outlive a visible file. The quarantine list is kept
      // separately from the record, so check it before handing results to AI.
      if (!rec || rec.sample || rec.hidden || rec.purged || store.isHidden?.(rec.id) || store.isImportHeld?.(rec)) continue;
      const type = typeOfKind(rec.kind);
      if (plan.kinds.length && !plan.kinds.includes(type)) continue;
      if ((plan.from && rec.ts < plan.from) || (plan.to && rec.ts >= plan.to) || (plan.dir && rec.dir !== plan.dir)) continue;
      if (ctx.person && !ctx.person.matches(normalize(rec.chat || ''))) continue;
      out.push({ key: 'media:' + rec.id, type, id: rec.id, rec, indexed: true, sem, passage: null, ts: rec.ts });
    }
  }
  return out;
}

/* ---------------- one order ---------------- */
const relevance = (lex, sem) => Math.max(lex, sem) + 0.2 * Math.min(lex, sem);

// Runs the plan. `vectors` are the matches by meaning, when there are any.
async function run(plan, { vectors = null, expand = '', signal } = {}) {
  if (signal?.aborted) return null;
  const person = resolvePerson(plan);
  // A name that is no chat is something to look for in the text instead.
  let effective = plan;
  let ctxPerson = person;
  if (person && !person.chatIds.size) {
    ctxPerson = null;
    const words = [...new Set(person.spellings.map(normalize).filter(Boolean))];
    effective = { ...plan, groups: [...plan.groups, words].slice(0, 9) };
  }
  // A kind of document is a thing to look for, in every language it is
  // written in, and is met outright by a document the AI filed as that kind.
  if (effective.docType) {
    const words = require('./lexicon').docTypeWords(effective.docType).map(normalize);
    const at = effective.groups.findIndex((g) => g.some((w) => words.includes(w)));
    const groups = effective.groups.map((g) => g.slice());
    // Whatever the reader listed, every spelling the app knows is looked for.
    const whole = [...new Set([...(at >= 0 ? groups[at] : []), ...words])];
    whole.docType = true;
    if (at >= 0) groups[at] = whole; else if (words.length) groups.push(whole);
    effective = { ...effective, groups };
  }
  const m = compile(effective);
  const ctx = { person: ctxPerson, unread: [[], [], [], []], coverage: { indexed: 0, unindexed: 0, checked: 0, unindexedChecked: 0, skipped: 0 } };
  const logo = effective.visual === 'logo';
  if (logo) ctx.anchors = m.groups.filter(g => !g.words.includes('logo'));
  const store = require('../store');
  const before = store.catalogRevision?.();
  let messages = messageHits(effective, m, ctx);
  if (effective.visual) {
    const related = effective.kinds.length ? messageHits({ ...effective, kinds: ['message'] }, m, ctx) : messages;
    ctx.attachments = nearbyPictures(related);
  }

  let media = await mediaHits(effective, m, ctx, signal);
  if (signal?.aborted) return null;
  // The owner may have moved an earlier result to Trash during a long scan.
  if (before !== store.catalogRevision?.()) {
    messages = messages.filter(h => visibleMessage(h.row, store));
    media = media.filter(h => store.get(h.id) === h.rec && visibleMessage(h.rec, store) &&
      (!h.context || (visibleMessage(h.context.source, store) && visibleMessage(h.context.row, store))));
  }
  const lists = [
    media,
    messages,
    ...(logo ? [] : [topicHits(effective, m, ctx), chatHits(effective, m, ctx), albumHits(effective, m), contactHits(effective, m, ctx)]),
  ];
  const byKey = new Map();
  for (const list of lists) for (const hit of list) { hit.sem = 0; byKey.set(hit.key, hit); }
  for (const hit of vectorHits(vectors, effective, ctx)) {
    const known = byKey.get(hit.key);
    if (known) known.sem = Math.max(known.sem, hit.sem);
    else if (!logo && !m.exclude) byKey.set(hit.key, { coverage: 0, lex: 0, ...hit });
  }
  let all = [...byKey.values()];
  // Everything asked for, or found by meaning. Things with only some of the
  // words are shown when there is little else, and said to be partial.
  const full = (h) => h.coverage >= 1 || (!logo && h.sem > 0);
  let strict = all.filter(full);
  let loose = false;
  if (effective.visual) {
    const related = all.filter(h => !full(h) && h.picture && (logo || h.context)).sort((a, b) => b.lex - a.lex).slice(0, 12);
    if (related.length) {
      loose = true;
      for (const h of related) h.partial = true;
      strict = strict.concat(related);
    }
  }
  if (!logo && m.n >= 2 && strict.filter((h) => !h.aside).length < 6) {
    const more = messageHits(effective, m, ctx, { loose: true });
    for (const hit of more) if (!byKey.has(hit.key)) { hit.sem = 0; byKey.set(hit.key, hit); all.push(hit); }
    const partial = all.filter((h) => !h.partial && !full(h) && h.coverage >= 0.5);
    if (partial.length) { loose = true; for (const h of partial) h.partial = true; strict = strict.concat(partial); }
  }
  for (const h of strict) h.rel = relevance(h.lex || 0, h.sem || 0);
  const byTime = plan.sort === 'newest' ? (a, b) => (b.ts || 0) - (a.ts || 0) : plan.sort === 'oldest' ? (a, b) => (a.ts || Infinity) - (b.ts || Infinity) : null;
  const byRelevance = (a, b) => (b.rel - a.rel) || ((b.ts || 0) - (a.ts || 0));
  // With an order asked for, whole matches come in that order, partial ones after.
  const order = byTime ? (a, b) => ((a.partial ? 1 : 0) - (b.partial ? 1 : 0)) || byTime(a, b) : byRelevance;
  strict.sort(order);

  const counts = {}, groups = {};
  for (const h of strict) {
    counts[h.type] = (counts[h.type] || 0) + 1;
    const cap = expand === h.type ? EXPANDED : LIMITS[h.type] || 20;
    const list = groups[h.type] || (groups[h.type] = []);
    if (list.length < cap) list.push(h);
  }
  const unread = ctx.unread.reverse().flat();
  return { groups, counts, images: strict.filter((h) => h.type === 'image'), ranked: strict.slice(0, 400), total: strict.length, loose, matcher: m, person: ctxPerson, plan: effective, tables: sideTables(),
    coverage: { ...ctx.coverage, remaining: unread.length, nextOffset: 0 }, unread };
}

module.exports = { run, compile, scorePassages, snippet, ftsExpression, resolvePerson, isChat, vectorHits, typeOfKind, forget, tables: sideTables, LIMITS, EXPANDED, MEDIA_TYPES };

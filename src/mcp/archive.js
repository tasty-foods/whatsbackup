'use strict';

// Read the same catalogue and SQLite connection as capture. In particular a
// search is a local plan, never an implicit call to a paid model. Project the
// fields we need here: records and labels can also carry paths, provider job
// IDs and diagnostics that aren't part of the archived content.
const store = require('../store');
const messages = require('../messages');
const labels = require('../ai/store');
const library = require('../library');
const planner = require('../find/plan');
const retrieve = require('../find/retrieve');
const content = require('../content/search');
const { titleFor } = require('../../public/content-names');
const { fail } = require('./context');

const string = (maxLength, description) => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S', description });
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const choice = (...values) => ({ type: 'string', enum: values });
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const tool = (name, description, properties, required, run) => ({ name, description, inputSchema: schema(properties, required), run });
const query = string(500, 'Words or a short request in the language of the archive.');
const id = string(2048, 'The full id from search, including its prefix, e.g. media:abc or message:abc.');
const chatId = string(500, 'WhatsApp chatId from list_chats or a message.');
const offset = integer(0, 10000000);
const paging = { offset, limit: integer(1, 40) };
const interval = {
  from: string(32, 'Inclusive ISO date or timestamp with timezone. A date alone starts at midnight UTC.'),
  to: string(32, 'Exclusive ISO date or timestamp with timezone. A date alone starts at midnight UTC.'),
};
const direction = choice('in', 'out');
const sources = ['whatsapp', 'keyphone', 'gmail', 'chatgpt', 'gemini', 'googlephotos', 'googledrive', 'dropbox', 'pcloud'];
const kinds = ['image', 'video', 'document', 'voice', 'audio', 'sticker'];
const clip = (s, n = 160) => typeof s === 'string' ? s.slice(0, n).replace(/[\ud800-\udbff]$/, '') : '';
const strings = value => Array.isArray(value) ? value.filter(s => typeof s === 'string').join(', ') : '';
const iso = ts => Number.isFinite(ts) && Math.abs(ts) <= 8640000000000000 ? new Date(ts).toISOString() : null;
const fileName = r => clip(String(r.docName || r.originalFilename || r.filename || '').split(/[\\/]/).pop(), 260);
const sourceOf = r => r.source || 'whatsapp';
const raw = (prefix, value) => value?.startsWith(prefix + ':') ? value.slice(prefix.length + 1) : value;
const unavailable = () => { throw fail('This archive item is unavailable. Search again for its current id.'); };

function asTime(value) {
  const ts = Date.parse(value);
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d))?$/.test(value) ||
      !Number.isFinite(ts) || iso(Date.parse(value.slice(0, 10)))?.slice(0, 10) !== value.slice(0, 10)) {
    throw fail('Use YYYY-MM-DD or an ISO timestamp with its timezone.');
  }
  return ts;
}

function bounds(args) {
  const from = args.from ? asTime(args.from) : 0;
  const to = args.to ? asTime(args.to) : Number.MAX_SAFE_INTEGER;
  if (from >= to) throw fail('The end must be later than the start.');
  return { from, to };
}

function page(items, { offset = 0, limit = 20 }, project) {
  const end = offset + limit;
  return { total: items.length, items: items.slice(offset, end).map(project), nextOffset: end < items.length ? end : null };
}

function visible(r) {
  return !!r && typeof r.id === 'string' && !/^(keyphone-|sample_)/i.test(r.id) && !r.hidden && !r.purged && !r.sample && !r.localPreview &&
    !store.isHidden(r.id) && !store.isImportHeld?.(r) && sources.includes(sourceOf(r)) && kinds.includes(r.kind) &&
    (r.source !== 'keyphone' || r.kind === 'image');
}

// Media captions can also be saved as messages, with either the same ID
// or an explicit link. Never bring a set-aside item back through that route.
function visibleMessage(row) {
  if (!row || row.mediaServe?.startsWith('/api/keyphone/') || (row.mediaId && !store.has(row.mediaId))) return false;
  for (const key of [row.id, row.mediaId]) {
    if (key && (/^(keyphone-|sample_)/.test(key) || store.isHidden(key) || (store.has(key) && !visible(store.get(key))))) return false;
  }
  return true;
}

function messageInfo(m) {
  const file = store.get(m.mediaId || m.id);
  return {
    messageId: m.id, chatId: m.chatId, chat: clip(m.chatName), time: iso(m.ts),
    direction: m.fromMe ? 'out' : 'in', author: m.fromMe ? 'me' : clip(m.authorName || m.author || m.chatName),
    type: clip(m.type, 48), edited: !!m.edited, revoked: !!m.revoked,
    ...(visible(file) ? { mediaId: file.id, mediaKind: file.kind } : {}),
  };
}

function fileInfo(r) {
  return {
    mediaId: r.id, kind: r.kind, source: sourceOf(r), chat: clip(r.chat), time: iso(r.ts),
    direction: r.dir, filename: fileName(r), bytes: Number.isFinite(r.size) ? r.size : null,
  };
}

function fileLabel(r) {
  const kind = r.kind === 'voice' ? 'audio' : r.kind === 'sticker' ? 'image' : r.kind;
  return labels.getLabel(kind, r.id)?.label || null;
}

function fileText(r, label, pageNumber) {
  const chunks = Array.isArray(label?.chunks) ? label.chunks : [];
  const parts = [];
  const add = (name, value) => { if (typeof value === 'string' && value) parts.push('[' + name + ']\n' + value); };
  if (!pageNumber) {
    add('File', fileName(r));
    add('Caption', r.caption);
    add('Summary', label?.summary);
    add('Transcript', label?.transcript);
    if (r.kind !== 'video' || label?.visual !== false) {
      if (label?.caption !== label?.summary) add('Description', label?.caption);
      add('Text in image', label?.text_in_image);
      add('Details', strings(label?.details));
      add('Tags', strings(label?.tags));
      for (const f of Array.isArray(label?.frames) ? label.frames : []) {
        if (Number.isFinite(f?.seconds)) add('Frame at ' + f.seconds + 's', f.description);
      }
    }
    add('Action items', strings(label?.action_items));
    add('References', strings(label?.reference_numbers));
    add('Amounts', strings(label?.amounts));
    if (!chunks.length) add('Excerpt', label?.text_excerpt);
  }
  // Keep each indexed chunk once. The search index also has overlapping
  // snippets, which would duplicate several lines at each page boundary.
  for (const chunk of chunks) {
    if (!chunk || (pageNumber && chunk.page !== pageNumber)) continue;
    const name = Number.isInteger(chunk.page) ? 'Page ' + chunk.page : 'Document';
    add([name, clip(chunk.section), chunk.ocr ? 'OCR' : chunk.visual ? 'image description' : ''].filter(Boolean).join(' · '), chunk.text);
  }
  if (pageNumber && !parts.length) throw fail('No indexed text for this page.');
  return parts.join('\n\n') || titleFor(r, label);
}

function resolve(id, pageNumber) {
  const cut = id.indexOf(':'), type = id.slice(0, cut), key = id.slice(cut + 1);
  if (cut < 1 || !key) unavailable();
  if (pageNumber && type !== 'media') throw fail('Use a media id to select a page.');
  switch (type) {
    case 'media': {
      const r = store.get(key);
      if (!visible(r)) unavailable();
      const label = fileLabel(r);
      return { title: titleFor(r, label), text: fileText(r, label, pageNumber),
        metadata: { ...fileInfo(r), indexed: !!label, indexTruncated: !!label?.truncated,
          totalPages: Number.isInteger(label?.totalPages) ? label.totalPages : null, hasTranscript: !!label?.transcript } };
    }
    case 'message': {
      const m = messages.getById(key);
      if (!visibleMessage(m)) unavailable();
      const info = messageInfo(m);
      return { title: [info.chat, info.time, info.author].filter(Boolean).join(' · '),
        text: (m.body || '[' + info.type + ']') + (m.edited && m.originalBody ? '\n\n[Before edit]\n' + m.originalBody : ''), metadata: info };
    }
    case 'chat': {
      const chat = messages.listChats().find(c => c.chatId === key);
      const known = messages.getChat(key);
      if (!chat && !known) unavailable();
      const title = chatName(chat, known);
      return { title, text: labels.getLabel('chat', key)?.label?.summary || title,
        metadata: { chatId: key, messages: chat?.cnt || 0, lastSaved: iso(chat?.lastTs) } };
    }
    case 'contact': {
      const c = messages.getContact(key);
      if (!c || c.is_me) unavailable();
      const title = clip(c.name || c.pushname || c.number || key);
      return { title, text: [title, clip(c.number)].filter(Boolean).join('\n'), metadata: contactInfo(c) };
    }
    case 'topic': {
      const t = labels.getTopic(key);
      if (!t) unavailable();
      return { title: clip(t.title), text: [t.summary, strings(t.decisions), strings(t.people), strings(t.keywords)].filter(Boolean).join('\n') || clip(t.title),
        metadata: { topicId: key, chatId: t.chatId, start: iso(t.fromTs), end: iso(t.toTs), messages: t.msgCount } };
    }
    case 'album': {
      for (const kind of ['media', 'chat', 'topic']) {
        const group = labels.listGroups(kind).find(g => g.id === key);
        if (group) return { title: clip(group.name), text: group.description || group.name, metadata: { groupId: key, kind } };
      }
    }
  }
  unavailable();
}

function readContent({ id, offset = 0, limit = 18000, page }, ctx) {
  const item = resolve(id, page);
  // Never cut a pair in half. The tunnel requires valid Unicode and the
  // next call must start at the first complete character after this one.
  let end = offset + limit;
  if (/[\udc00-\udfff]/.test(item.text.charAt(end))) end++;
  return { id, title: item.title, url: ctx.link(id), text: item.text.slice(offset, end),
    metadata: { ...item.metadata, page, offset, textLength: item.text.length, nextOffset: end < item.text.length ? end : null } };
}

async function search({ query }, ctx) {
  const plan = planner.localPlan(query, Date.now(), { isChat: retrieve.isChat });
  if (!planner.hasWords(plan) && !planner.hasFilters(plan)) return { results: [] };
  const { ranked, matcher } = await retrieve.run(plan);
  const results = [];
  for (const hit of ranked) {
    if (hit.rec && !visible(store.get(hit.id))) continue;
    if (hit.row && !visibleMessage(messages.getById(hit.id))) continue;
    const p = hit.passage;
    const evidence = hit.row?.body || (!p?.metadata && p?.text);
    const excerpt = evidence ? retrieve.snippet(evidence, matcher, { length: 100 }).replace(/\[\[|\]\]/g, '') : '';
    const title = [hit.partial && 'Partial match', hit.rec?.kind || hit.type, hit.row?.chatName,
      hit.rec ? titleFor(hit.rec) : hit.chat?.name || hit.topic?.title || hit.group?.name || hit.contact?.name || hit.contact?.number,
      iso(hit.ts || null)?.slice(0, 10), p?.page && 'p. ' + p.page, excerpt].filter(Boolean).join(' · ');
    results.push({ id: hit.key, title: clip(title, 300), url: ctx.link(hit.key) });
    if (results.length === 20) break;
  }
  return { results };
}

async function browse(args) {
  const { from, to } = bounds(args);
  const favorites = new Set(library.read().favorites);
  const album = args.albumId && new Set(labels.membersOf(raw('album', args.albumId)).map(member => member.ref_id));
  const hits = args.query && new Map((await content.entries()).map(entry => [entry.id, entry]));
  const words = args.query && [...new Set(content.normalize(args.query).split(' ').filter(Boolean))];
  const rows = store.listRecords({ kind: args.kind, since: from, direction: args.direction, chat: args.chat }).filter(r => {
    if (!visible(r) || r.ts >= to || (args.source && sourceOf(r) !== args.source && !Object.hasOwn(r.alsoFrom || {}, args.source))) return false;
    if (album && !album.has(r.id)) return false;
    if (args.favorite != null && favorites.has(r.id) !== args.favorite) return false;
    return !words || (words.length && words.every(word => hits.get(r.id)?.passages.some(p => p.normalized.includes(word))));
  });
  if (args.order === 'oldest') rows.reverse();
  return page(rows, args, r => {
    const label = fileLabel(r);
    return { id: 'media:' + r.id, ...fileInfo(r), title: titleFor(r, label), favorite: favorites.has(r.id),
      caption: clip(r.caption, 240), indexed: !!label, hasTranscript: !!label?.transcript };
  });
}

function chatName(c, known) {
  return clip((c?.chatName && c.chatName !== 'unknown' ? c.chatName : known?.name) || c?.chatId || known?.id);
}

function listChats(args) {
  const chats = new Map(messages.listChats().map(c => [c.chatId, { c }]));
  for (const k of messages.allChats()) if (k.id !== 'status@broadcast') chats.set(k.id, { ...chats.get(k.id), k });
  const rows = [];
  for (const [chatId, { c, k }] of chats) {
    const name = chatName(c, k);
    const last = Math.max(c?.lastTs || 0, k?.last_ts || 0);
    const behind = !!k && k.last_ts > (k.synced_ts || 0) && k.last_ts > (c?.lastTs || 0) + 60000;
    if (args.query && !matches(name + ' ' + chatId, args.query)) continue;
    if (args.behind != null && behind !== args.behind) continue;
    rows.push({ id: 'chat:' + chatId, chatId, name, messages: c?.cnt || 0, group: k ? !!k.is_group : chatId.endsWith('@g.us'),
      lastSaved: iso(c?.lastTs), lastKnown: iso(last || null), behind });
  }
  rows.sort((a, b) => (b.lastKnown || '').localeCompare(a.lastKnown || ''));
  return page(rows, args, row => row);
}

const matches = (value, term) => content.normalize(value).replace(/ /g, '').includes(content.normalize(term).replace(/ /g, '') || '\0');
function contactInfo(c) {
  return { contactId: c.id, name: clip(c.name || c.pushname), number: clip(c.number, 64), group: !!c.is_group, business: !!c.is_business };
}

function contacts(args) {
  const rows = messages.allContacts().filter(c => !c.is_me && matches([c.name, c.pushname, c.number].join(' '), args.query));
  rows.sort((a, b) => (a.name || a.pushname || '').localeCompare(b.name || b.pushname || ''));
  return page(rows, args, c => ({ id: 'contact:' + c.id, ...contactInfo(c) }));
}

// The dashboard has a newest-first cursor for threads and a ranked search
// without paging. Here we need the same exact cursor across a search, too.
// All values are bound. The only SQL fragments are fixed options below.
function messagePage({ query, chatId, cursor, direction, limit = 20, order = 'newest', ...range }) {
  const db = messages.handle();
  const { from, to } = bounds(range);
  const filters = ['m.ts >= ?', 'm.ts < ?'], args = [from, to];
  const oldest = order === 'oldest';
  if (chatId) { filters.push('m.chat_id = ?'); args.push(raw('chat', chatId)); }
  if (direction) { filters.push('m.from_me = ?'); args.push(direction === 'out' ? 1 : 0); }
  if (cursor) {
    filters.push(oldest ? '(m.ts, m.id) > (?, ?)' : '(m.ts, m.id) < (?, ?)');
    args.push(cursor.ts, cursor.id);
  }
  const expr = query && messages.hasFts() && messages.ftsQuery(query);
  if (expr) { filters.push('messages_fts MATCH ?'); args.push(expr); }
  else if (query) { filters.push('instr(lower(m.body), lower(?)) > 0'); args.push(query); }
  const join = expr ? ' JOIN messages_fts ON messages_fts.rowid = m.rowid' : '';
  const sort = oldest ? 'm.ts, m.id' : 'm.ts DESC, m.id DESC';
  const sql = 'SELECT m.id FROM messages m' + join + ' WHERE ' + filters.join(' AND ') + ' ORDER BY ' + sort;
  const items = [];
  let last, nextCursor = null;
  for (const { id } of db.prepare(sql).iterate(...args)) {
    const m = messages.getById(id);
    if (!visibleMessage(m) || (query && !m.body)) continue;
    if (items.length >= limit) { nextCursor = last; break; }
    items.push({ id: 'message:' + m.id, ...messageInfo(m), text: clip(m.body, 900), truncated: m.body.length > 900 });
    last = { ts: m.ts, id: m.id };
  }
  return { items, nextCursor };
}

function activity(args) {
  const { from, to } = bounds(args);
  const chats = messages.handle().prepare(
    'SELECT chat_id AS chatId, COUNT(*) AS count, SUM(from_me) AS sent FROM messages WHERE ts >= ? AND ts < ? GROUP BY chat_id ORDER BY count DESC, chat_id'
  ).all(from, to);
  const count = chats.reduce((n, c) => n + c.count, 0);
  const sent = chats.reduce((n, c) => n + c.sent, 0);
  const bySource = {}, byKind = {};
  let files = 0, knownBytes = 0;
  for (const r of store.listRecords({ since: from })) {
    if (!visible(r) || r.ts >= to) continue;
    files++;
    knownBytes += Number.isFinite(r.size) ? r.size : 0;
    bySource[sourceOf(r)] = (bySource[sourceOf(r)] || 0) + 1;
    byKind[r.kind] = (byKind[r.kind] || 0) + 1;
  }
  return {
    messages: { count, sent, received: count - sent, chats: chats.length,
      busiest: chats.slice(0, 10).map(c => ({ ...c, name: clip(messages.bestNameFor(c.chatId)) })) },
    library: { files, knownBytes, bySource, byKind },
  };
}

const messageFilters = {
  chatId, ...interval, direction, order: choice('newest', 'oldest'), limit: integer(1, 25),
  cursor: schema({ ts: integer(0, Number.MAX_SAFE_INTEGER), id: string(1024, 'Raw WhatsApp message id.') }, ['ts', 'id']),
};

module.exports = [
  tool('search', 'Search the local WhatsBackUp archive across messages, chats, contacts, photos, video descriptions, documents, OCR, transcripts, topics and albums. Up to 20 ranked matches. Use fetch on a result id.', { query }, ['query'], search),
  tool('fetch', 'Read a search result with its citation and raw IDs. Continue long text with read_content using metadata.nextOffset.', { id }, ['id'], readContent),
  tool('read_content', 'Read indexed text, a document page, transcript, video descriptions or long message. Repeat with metadata.nextOffset and the same page until null. No new analysis.', { id, page: integer(1, 100000), offset, limit: integer(1, 20000) }, ['id'], readContent),
  tool('browse_library', 'Browse archived files including imported phone photos, newest first. Optional query requires all words in names, captions or indexed content. Use nextOffset to continue and mediaId for file actions.', {
    ...paging, ...interval, source: choice(...sources), kind: choice(...kinds), direction, query,
    chat: string(160, 'Part of chat name or sender.'), albumId: string(500, 'Media group id.'), favorite: { type: 'boolean' }, order: choice('newest', 'oldest'),
  }, [], browse),
  tool('list_chats', 'Find WhatsApp chat IDs, saved message counts and last known activity. Filter behind=true for chats that may need sync. Use nextOffset to continue.', { ...paging, query, behind: { type: 'boolean' } }, [], listChats),
  tool('search_contacts', 'Look up WhatsApp contacts by name or phone number. Use nextOffset to continue.', { ...paging, query }, ['query'], contacts),
  tool('search_messages', 'Search saved WhatsApp message text by keyword, optionally within one chat. Newest first by default. Reuse the same filters and pass nextCursor as cursor for more.', { ...messageFilters, query }, ['query'], messagePage),
  tool('read_thread', 'Read saved WhatsApp messages for a chat, including attachment IDs and edit flags. Newest first by default. Reuse the same filters and pass nextCursor as cursor for more.', messageFilters, ['chatId'], messagePage),
  tool('archive_activity', 'Count archived WhatsApp messages by direction, identify busiest chats and summarize visible Library files by source, kind and known bytes for a date range. Messages and attachments can overlap.', interval, [], activity),
];

// The local dashboard opens a citation after a page reload, including after
// the tunnel has disconnected. Recheck visibility against the live archive.
// Only return the fields used by the dashboard's existing result openers.
module.exports.citation = function citation(key) {
  const cut = key.indexOf(':'), type = key.slice(0, cut), id = key.slice(cut + 1);
  if (type === 'media') return visible(store.get(id)) ? { type, id } : null;
  if (type === 'message') {
    const row = messages.getById(id);
    return visibleMessage(row) ? { type, id, chat: row.chatName, chatId: row.chatId, ts: row.ts } : null;
  }
  if (type === 'topic') {
    const topic = labels.getTopic(id);
    return topic ? { type, id, chatId: topic.chatId, fromTs: topic.fromTs } : null;
  }
  if (type === 'album') {
    for (const groupKind of ['media', 'chat', 'topic']) {
      if (labels.listGroups(groupKind).some(g => g.id === id)) return { type, id, groupKind };
    }
  }
  if (type === 'chat') {
    const c = messages.listChats().find(row => row.chatId === id), known = messages.getChat(id);
    return c || known ? { type, id, chatId: id, title: chatName(c, known) } : null;
  }
  if (type === 'contact') {
    const c = messages.getContact(id);
    if (!c || c.is_me) return null;
    return { type, id: c.id, title: clip(c.name || c.pushname || c.number), number: clip(c.number, 64),
      hasChat: messages.listChats().some(row => row.chatId === c.id) };
  }
  return null;
};

// Shared with the related conversation tools. The registry iterates only
// the descriptors; helpers are not themselves exposed as MCP tools.
Object.assign(module.exports, { visible, visibleMessage, messageInfo, clip, iso, raw, page, bounds, interval, integer, string, choice, tool, messagePage });

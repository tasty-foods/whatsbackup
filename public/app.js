'use strict';

/* dash-pure:start
   Helpers that touch nothing on the page. tests/dash-pure.test.cjs loads the
   text between these two markers, so keep this block free of DOM and globals. */
const DashPure = (() => {
  function sameRecord(a, b) {
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const k of keys) {
      const x = a[k], y = b[k];
      if (x === y) continue;
      if (x === null || y === null || typeof x !== 'object' || typeof y !== 'object') return false;
      if (JSON.stringify(x) !== JSON.stringify(y)) return false;
    }
    return true;
  }

  // What a fresh copy of the library changes, by id. `same` means there is
  // nothing to redraw; `reordered` means rows that stayed swapped places.
  function diffCatalog(oldItems, newItems) {
    const position = new Map();
    oldItems.forEach((r, i) => position.set(r.id, i));
    const seen = new Set();
    const added = [], changed = [], removed = [];
    let last = -1, reordered = false;
    for (const row of newItems) {
      seen.add(row.id);
      const at = position.get(row.id);
      if (at === undefined) { added.push(row); continue; }
      if (at < last) reordered = true;
      last = at;
      if (!sameRecord(oldItems[at], row)) changed.push(row);
    }
    for (const r of oldItems) if (!seen.has(r.id)) removed.push(r.id);
    return { added, changed, removed, reordered, same: !added.length && !changed.length && !removed.length && !reordered };
  }

  // The parts of an AI label a gallery tile shows. Two labels with the same
  // signature draw the same tile, so the tile can be left alone.
  function labelSignature(row, title = '') {
    if (!row) return '';
    const l = row.label || {};
    const transcript = String(l.transcript || '');
    return [title, row.groupId, row.groupName, row.groupEmoji, l.caption, l.title, l.summary, l.doc_type, transcript.length, transcript.slice(0, 60)]
      .map((v) => (v === undefined || v === null ? '' : String(v))).join('\u0001');
  }

  // Is something stopping new WhatsApp messages from being saved, and is it
  // worth a banner yet? `state` is the /api/state reply, or null when the app
  // did not answer. `downMs` is how long capture has not been ready, `polls`
  // how many checks in a row saw that, `sticky` whether this outage was
  // already announced, `linkedBefore` whether this archive ever had a link.
  function captureProblem({ state, linkedBefore = false, downMs = 0, polls = 0, sticky = false } = {}) {
    if (!state) {
      if (!sticky && polls < 2 && downMs < 60000) return null;
      return { kind: 'engine', tone: 'bad', text: 'The app is not answering. New messages are not being saved.', button: 'Open app settings', action: 'app' };
    }
    const link = state.link || {};
    if (link.disabled) return null;
    const status = link.status || state.status;
    if (status === 'ready') return null;
    if (state.needsRelink || link.needsRelink) {
      return status === 'qr'
        ? { kind: 'relink', tone: 'bad', text: 'WhatsApp is no longer linked. New messages are not being saved. Scan the QR code to link again.', button: 'Show QR code', action: 'qr' }
        : { kind: 'relink', tone: 'bad', text: 'WhatsApp is no longer linked. New messages are not being saved.', button: 'Link again', action: 'connection' };
    }
    if (status === 'qr') {
      return linkedBefore
        ? { kind: 'qr', tone: 'bad', text: 'WhatsApp is not linked. New messages are not being saved.', button: 'Show QR code', action: 'qr' }
        : null;
    }
    const connecting = status === 'starting' || status === 'authenticated';
    const due = sticky || (connecting ? downMs >= 300000 : (polls >= 2 || downMs >= 60000));
    if (!due) return null;
    return connecting
      ? { kind: 'down', tone: 'warn', text: 'WhatsApp is still connecting. New messages are not being saved yet.', button: 'Check connection', action: 'connection' }
      : { kind: 'down', tone: 'bad', text: 'WhatsApp is not connected. New messages are not being saved.', button: 'Check connection', action: 'connection' };
  }

  // Dismissing hides one kind of problem. A different problem, or the same one
  // returning after it had gone away, is shown again.
  function keepDismissed(dismissedKind, problem) {
    return problem && problem.kind === dismissedKind ? dismissedKind : null;
  }

  // A 2.6.2 preview is read directly from the phone backup. Once imported,
  // the matching archive record takes its place and has normal file actions.
  function isKeyphonePreview(row) {
    return row.source === 'keyphone' && (row.localPreview === true || row.id.startsWith('keyphone-'));
  }
  function withKeyphonePreviews(archive, previews) {
    if (!previews.length) return archive;
    const imported = new Set(archive.filter(r => r.source === 'keyphone').map(r => r.id));
    return archive.concat(previews.filter(row => !imported.has(row.id.replace(/^keyphone-/, 'kp_'))));
  }

  return { sameRecord, diffCatalog, labelSignature, captureProblem, keepDismissed, isKeyphonePreview, withKeyphonePreviews };
})();
/* dash-pure:end */

/* dash2-pure:start
   More page-free helpers, for conversations, Quick play and the AI settings.
   tests/dash2-pure.test.cjs loads the text between these markers. */
const Dash2Pure = (() => {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // A message search snippet marks the matching words with [[ and ]]. The text
  // is escaped first, so only the markers become markup.
  function snippetToHtml(snippet) {
    return esc(snippet).replace(/\[\[([\s\S]*?)\]\]/g, '<mark>$1</mark>').replace(/\[\[|\]\]/g, '');
  }

  // Which Quick play slide a scroll position stands for. While a step is
  // gliding towards `pending`, the positions on the way mean nothing: null.
  function indexForScroll(scrollTop, height, pending) {
    if (!(height > 0)) return null;
    if (pending !== null && pending !== undefined) {
      return Math.abs(scrollTop - pending * height) < 2 ? pending : null;
    }
    return Math.round(scrollTop / height);
  }

  // The monthly AI budget box: blank means "leave the saved cap alone" (null),
  // otherwise a number of dollars rounded to cents. Not a number: NaN.
  function parseMoney(text) {
    const t = String(text == null ? '' : text).trim().replace(',', '.');
    if (!t) return null;
    const n = Number(t);
    if (!Number.isFinite(n) || n < 0) return NaN;
    return Math.round(n * 100) / 100;
  }

  // What the chat Sync button says when the app turns it down.
  function syncRefusal(message) {
    const m = String(message || '');
    if (/already running/i.test(m)) return 'A sync of this chat is already running. Its new messages appear here when it finishes.';
    if (/not linked|not connected|scan/i.test(m)) return 'WhatsApp is not connected on this PC, so nothing can be fetched right now.';
    if (/history/i.test(m)) return 'The history import is running. Try Sync again when it has finished.';
    if (/timeout|timed out|aborted/i.test(m)) return 'The sync is taking long. It goes on in the background - new messages appear when it is done.';
    return m || 'Could not sync this chat.';
  }

  // Older WhatsApp chats can only be imported after the phone is linked.
  function conversationStart(channel, status) {
    if (channel === 'sms') return { title: 'No texts to display', hint: 'Check your Bluetooth backup in Phone.', action: 'keyphone', text: 'Open Phone' };
    if (status === 'ready') return { title: 'No saved chats yet', hint: 'Bring in your older WhatsApp messages.', action: 'history', text: 'Import older chats' };
    if (status === 'qr') return { title: 'Link WhatsApp', hint: 'On your phone, open Linked devices.', action: 'link', text: 'Show QR code' };
    return { title: 'No saved chats yet', hint: 'Check your WhatsApp connection to start saving messages.', action: 'connection', text: 'WhatsApp settings' };
  }

  return { snippetToHtml, indexForScroll, parseMoney, syncRefusal, conversationStart };
})();
/* dash2-pure:end */

const els = {
  sub: document.getElementById('sub'),
  link: document.getElementById('link'),
  linkTitle: document.getElementById('link-title'),
  qrwrap: document.getElementById('qrwrap'),
  gallery: document.getElementById('gallery'),
  empty: document.getElementById('empty'),
  search: document.getElementById('search'),
  tabs: document.getElementById('kind'),
  lightbox: document.getElementById('lightbox'),
  lbStage: document.getElementById('lb-stage'),
  lbMeta: document.getElementById('lb-meta'),
  lbClose: document.getElementById('lb-close'),
  lbPrev: document.getElementById('lb-prev'),
  lbNext: document.getElementById('lb-next'),
};

// Where a record came from. Records older than the second source carry no
// source at all, and those are WhatsApp's.
const SOURCES = [
  { id: 'whatsapp', label: 'WhatsApp', glyph: '💬', badgeIn: '↓ Received', badgeOut: '↑ Sent' },
  { id: 'chatgpt', label: 'ChatGPT', glyph: '✦', badgeIn: '✦ ChatGPT', badgeOut: '↑ To ChatGPT' },
  { id: 'gemini', label: 'Gemini', glyph: '✦', badgeIn: '✦ Gemini', badgeOut: '✦ Gemini' },
  { id: 'googlephotos', label: 'Google Photos', glyph: '▧', badgeIn: '↓ Google Photos', badgeOut: '↓ Google Photos' },
  { id: 'pcloud', label: 'pCloud', glyph: '☁', badgeIn: '↓ pCloud', badgeOut: '↓ pCloud' },
  { id: 'googledrive', label: 'Google Drive', glyph: '△', badgeIn: '↓ Google Drive', badgeOut: '↓ Google Drive' },
  { id: 'dropbox', label: 'Dropbox', glyph: '◇', badgeIn: '↓ Dropbox', badgeOut: '↓ Dropbox' },
  { id: 'gmail', label: 'Gmail', glyph: '✉', badgeIn: '↓ Gmail', badgeOut: '↓ Gmail' },
  { id: 'keyphone', label: 'Phone', glyph: '', badgeIn: 'Phone', badgeOut: 'Phone' },
];
const srcOf = (r) => r.source || 'whatsapp';
const fromSource = (r, key) => srcOf(r) === key || Object.hasOwn(r.alsoFrom || {}, key);
let allItems = [];         // full list, newest first
let keyphonePhotos = [], keyphoneRevision = '', keyphonePending = null;
// Filter state lives up here with the rest: render() runs during the first
// load, long before the bottom of this file has executed, and a const declared
// down there is still in its dead zone when the first render reaches it.
// One object decides what the gallery shows. Every control reads and writes
// this and re-renders from it; none keeps a private copy. If two controls
// could disagree, one of them would be wrong.
const F = {
  q: '', contentScope: 'all', source: '', kind: '', fileType:'', exact: '', dir: '', album: '', project: '', tag: '', backup: '', final: '', from: '', to: '', sort: 'new', favorite: false,
};
const thumbUrl = (r) => '/api/thumbnail/' + encodeURIComponent(r.id);
const fEl = (id) => document.getElementById(id);

let filteredCache = [];    // allItems with the current filter applied
let renderedCount = 0;     // how many of filteredCache are in the DOM
let lastDayRendered = null;
let sentinel = null;
let io = null;
let archiveRevision = null;
let labelsRevision = null;
let lastLabelRefresh = 0;
let loadingItems = null;
let listLoaded = false;    // the library has been drawn at least once
let lastHeavyRefresh = 0;  // when a refresh last downloaded the whole list or rebuilt the gallery
const HEAVY_REFRESH_MS = 20000;
const viewScroll = {};     // how far down each view was when it was left
let mediaAnchor = null;    // the Library tile that was at the top of the screen when it was left
const tileLabelSig = new WeakMap();   // tile -> signature of the AI label it was drawn with
let lbId = null;           // id of the item currently open in the lightbox
const CHUNK = 72;

function dayKey(ms) { return ms === null ? 'undated' : new Date(ms).toDateString(); }
function dayLabel(ms) {
  if (ms === null) return 'Date unknown';
  const d = new Date(ms), now = new Date();
  const same = (a, b) => a.toDateString() === b.toDateString();
  const yest = new Date(now); yest.setDate(now.getDate() - 1);
  if (same(d, now)) return 'Today';
  if (same(d, yest)) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}
function escapeHtml(s) {
  return (s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// One look for "nothing here" and "could not load" everywhere: a short title,
// an optional plain sentence and optional buttons ({ text, attrs }).
function emptyStateHtml(title, hint, buttons, opts = {}) {
  const cls = 'empty-state' + (opts.error ? ' is-error' : '') + (opts.extra ? ' ' + opts.extra : '');
  const actions = (buttons || []).map((b) => '<button class="btn small" type="button"' + (b.attrs ? ' ' + b.attrs : '') + '>' + escapeHtml(b.text) + '</button>').join('');
  return '<div class="' + cls + '"' + (opts.error ? ' role="alert"' : '') + '><p class="empty-title">' + escapeHtml(title) + '</p>'
    + (hint ? '<p class="empty-hint">' + escapeHtml(hint) + '</p>' : '')
    + (actions ? '<div class="empty-actions">' + actions + '</div>' : '') + '</div>';
}
// A failed request, drawn where its answer would have gone, with a Try again
// that repeats only that request. Never shown as "nothing here".
function showLoadError(el, what, retry, extra) {
  if (!el) return;
  el.innerHTML = emptyStateHtml('Could not load ' + what, 'The app did not answer. Try again in a moment.', retry ? [{ text: 'Try again', attrs: 'data-retry' }] : [], { error: true, extra });
  const button = el.querySelector('[data-retry]');
  if (button) button.addEventListener('click', () => { button.disabled = true; button.textContent = 'Trying again…'; retry(); });
}
// Shown while a list loads for the first time, so a view never opens blank.
function showLoading(el, what, extra) {
  if (el) el.innerHTML = emptyStateHtml('Loading ' + what + '…', '', [], { extra });
}
// Stickers sit with images; voice notes, audio and documents are "files".
const FILE_KINDS = new Set(['voice', 'audio', 'document']);
const KIND_ICON = { voice: '🎤', audio: '🎵', document: '📄', sticker: '🌟' };
const KIND_LABEL = { voice: 'Voice note', audio: 'Audio', document: 'Document', sticker: 'Sticker' };

// Reuse a title until either the record or its saved description changes.
const libraryTitles = new WeakMap();
function libraryTitle(record) {
  if (DashPure.isKeyphonePreview(record)) return record.filename;
  const row = AI.labelFor(record.id);
  const cached = libraryTitles.get(record);
  if (cached && cached.row === row) return cached.title;
  const title = ContentNaming.titleFor(record, row?.label, row?.groupName);
  libraryTitles.set(record, { row, title });
  return title;
}
function libraryDownloadName(record) {
  return ContentNaming.downloadName(record, libraryTitle(record));
}

function matchesFilter(r) {
  if (F.favorite && window.Workspace && !window.Workspace.isFavorite(r.id)) return false;
  // Search reads the chat, the caption, a file name and — once labelled —
  // what is actually in the picture.
  if (F.q) {
    if (window.ContentSearch && window.ContentSearch.current(F.q)) {
      if (!window.ContentSearch.matches(r.id)) return false;
      return typeof matchesAdvanced === 'function' ? matchesAdvanced(r) : true;
    }
    const hay = [libraryTitle(r), r.chat, r.caption, r.docName, r.filename].filter(Boolean).join(' ').toLowerCase();
    if (!hay.includes(F.q) && !(typeof AI !== 'undefined' && AI.matchesText(r, F.q))) return false;
  }
  return typeof matchesAdvanced === 'function' ? matchesAdvanced(r) : true;
}

function makeDayLabel(ms) {
  const el = document.createElement('div');
  el.className = 'day-label';
  el.dataset.day = dayKey(ms);
  el.textContent = dayLabel(ms);
  return el;
}

function tile(r) {
  const el = document.createElement('div');
  el.className = 'tile';
  el.dataset.id = r.id;
  // A picture from ChatGPT is still sent or received - you uploaded it, or it
  // made it - but the badge says which source, since that is the question the
  // gallery cannot otherwise answer.
  const s = SOURCES.find((x) => x.id === (F.source && fromSource(r, F.source) ? F.source : srcOf(r))) || SOURCES[0];
  const badge = '<span class="badge ' + (r.dir === 'out' ? 'out' : 'in') + '" data-source="' + s.id + '">' + (r.dir === 'out' ? s.badgeOut : s.badgeIn) + '</span>';
  const lbl = typeof AI !== 'undefined' ? AI.labelFor(r.id) : null;
  // Kept as a final, or one of a set the AI has a suggestion about.
  const fin = typeof Finals !== 'undefined' ? (Finals.isKept(r.id) ? '<span class="fin" title="Kept as a final — a copy is in your Finals folder">★ Final</span>'
    : Finals.isSuggested(r.id) ? '<span class="fin sug" title="One of several versions — the AI has a suggestion. See Finals.">✦ versions</span>' : '') : '';
  if (r.kind === 'image' || r.kind === 'sticker') {
    el.innerHTML = `<img loading="lazy" decoding="async" src="/api/thumbnail/${encodeURIComponent(r.id)}" alt="${escapeHtml(lbl?.label?.caption || r.caption || 'Saved photo')}" />${fin}${badge}`;
  } else if (r.kind === 'video') {
    // A real first frame as the still, made once by the engine; the clip
    // itself is only fetched when the pointer rests on it.
    el.innerHTML = `<div class="videotile">
        <video class="tile-vid" muted playsinline loop preload="none" poster="/api/thumbnail/${encodeURIComponent(r.id)}" data-src="${r.serve}#t=${PREVIEW_AT}"></video>
        <div class="play">▶</div>
        <div class="mutehint" title="Muted while previewing — click to open it with sound">🔇</div>
      </div>${fin}${badge}`;
  } else {
    const name = libraryTitle(r);
    const l = lbl && lbl.label;
    const title = l && (l.summary || (l.title && l.title !== name)) ? `<div class="filetitle">${escapeHtml((l.title && l.title !== name ? l.title : '') || String(l.summary || '').slice(0, 90))}</div>` : '';
    el.innerHTML = `<div class="filetile"><div class="fileicon">${homeIcon(FILE_KINDS.has(r.kind) ? r.kind : 'document')}</div>
        <div class="filename">${escapeHtml(name)}</div>
        <div class="filekind">${escapeHtml(KIND_LABEL[r.kind] || r.kind)}${l && l.doc_type && l.doc_type !== 'other' ? ' · ' + escapeHtml(l.doc_type) : ''}</div>${title}</div>${fin}${badge}`;
    FilePreviews.decorateCard(el, r, l);
  }
  el.addEventListener('click', (event) => {
    if (event.target.closest('.tile-favorite,.tile-select')) return;
    event.preventDefault();
    // In selection mode the whole tile toggles its checkbox. Read-only
    // Phone previews have no checkbox and can still be opened.
    const check = (document.body.classList.contains('selecting') || event.ctrlKey || event.metaKey || event.shiftKey) && el.querySelector('.tile-select input');
    if (check) check.click();
    else openLightbox(r);
  });
  if (window.Workspace) window.Workspace.decorateTile(el, r);
  if (window.ContentSearch) window.ContentSearch.decorate(el, r);
  if (r.kind === 'video') wireVideoPreview(el);
  tileLabelSig.set(el, DashPure.labelSignature(lbl, libraryTitle(r)));
  return el;
}

// A picture that will not load, handled in one place so that no markup needs
// an inline handler: data-full names the full file to try once, data-fallback
// is a sign to show instead, and anything else is only marked.
document.addEventListener('error', (event) => {
  const img = event.target;
  // A picture with a handler of its own is left to it.
  if (!img || img.tagName !== 'IMG' || img.onerror) return;
  if (img.dataset.full && img.dataset.fullTried !== '1') { img.dataset.fullTried = '1'; img.src = img.dataset.full; return; }
  if (img.dataset.fallback) {
    const box = document.createElement('div');
    box.className = (img.className + ' file').trim();
    box.textContent = img.dataset.fallback;
    img.replaceWith(box);
    return;
  }
  img.classList.add('imgerr');
}, true);

/* ---------- Hover previews -----------------------------------------------
   Point at a video and it plays silently in place, the way a feed does;
   click and it opens with sound. Silent because a grid that starts talking
   when the pointer crosses it is unbearable — and because browsers refuse
   to autoplay with sound anyway. */
const PREVIEW_AT = 0.5;          // seconds in: past any black leading frame

function loadTileVideo(v) {
  if (!v || v.dataset.loaded === '1') return;
  v.dataset.loaded = '1';
  v.preload = 'metadata';
  v.src = v.dataset.src;         // carries #t=, so a frame is painted, not a black box
}

// Video bytes are fetched only after an intentional hover or open.

// Someone who has asked the system for less motion should not get video
// starting under the pointer; they still get the still frame and the click.
const wantsStill = (() => {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_) { return false; }
})();

function wireVideoPreview(el) {
  const v = el.querySelector('.tile-vid');
  if (!v) return;
  if (wantsStill) return;
  let hold = null;
  el.addEventListener('mouseenter', () => {
    if (window.Workspace && !window.Workspace.videoPreview()) return;
    clearTimeout(hold);
    // A beat before starting, so sweeping the pointer across the grid doesn't
    // kick off a dozen downloads that are all abandoned immediately.
    hold = setTimeout(() => {
      if (document.hidden || (window.Workspace && !window.Workspace.videoPreview())) return;
      loadTileVideo(v);
      try { v.currentTime = 0; } catch (_) {}
      v.play().then(() => el.classList.add('previewing')).catch(() => {});
    }, 180);
  });
  el.addEventListener('mouseleave', () => {
    clearTimeout(hold);
    el.classList.remove('previewing');
    try { v.pause(); v.currentTime = PREVIEW_AT; } catch (_) {}   // back to the still
  });
}

/* ---------- Chunked rendering (only materialize what's needed) ---------- */
function ensureSentinel() {
  if (!sentinel) { sentinel = document.createElement('div'); sentinel.id = 'sentinel'; }
  els.gallery.appendChild(sentinel);
  if (io) io.observe(sentinel);
}
function appendChunk() {
  if (sentinel && sentinel.parentNode) sentinel.parentNode.removeChild(sentinel);
  const next = filteredCache.slice(renderedCount, renderedCount + CHUNK);
  const frag = document.createDocumentFragment();
  for (const r of next) {
    if (F.sort === 'new' || F.sort === 'old') {
      const ms = LibraryOrder.time(r), dk = dayKey(ms);
      if (dk !== lastDayRendered) { frag.appendChild(makeDayLabel(ms)); lastDayRendered = dk; }
    }
    frag.appendChild(tile(r));
  }
  els.gallery.appendChild(frag);
  renderedCount += next.length;
  ensureSentinel();
}
function fillViewport() {
  // A hidden gallery has a zero-height sentinel; filling it would build the entire archive.
  if (!els.gallery.getClientRects().length) return;
  let guard = 0;
  while (renderedCount < filteredCache.length && guard++ < 40) {
    const rect = sentinel ? sentinel.getBoundingClientRect() : null;
    if (rect && rect.top > window.innerHeight + 900) break;
    appendChunk();
  }
}
function libraryEmptyState() {
  const search = window.ContentSearch?.state(F.q);
  if (search === 'searching') return '';
  if (search === 'failed') {
    return emptyStateHtml('Search incomplete', '', [
      { text: 'Retry local search', attrs: 'data-library-action="retry"' },
      { text: 'Clear search', attrs: 'data-library-action="clear-query"' },
    ]);
  }
  if (F.backup && !Backup.canFilter()) {
    return emptyStateHtml('Can’t filter by backup yet', Backup.describe()?.text || 'Checking your cloud folder…', [
      { text: 'Clear backup filter', attrs: 'data-library-action="clear-backup"' },
      { text: 'Storage & copies', attrs: 'data-source-action="storage"' },
    ]);
  }
  const searchArchive = { text: 'Search whole archive', attrs: 'data-library-action="search-archive"' };
  if (!allItems.length && !F.source) {
    if (F.q && lastStateSeen?.conversations?.messages) {
      return emptyStateHtml('No files yet', 'You can still search your saved messages.', [searchArchive]);
    }
    const linked = lastStateSeen?.status === 'ready';
    return emptyStateHtml('No files yet', 'Your saved photos, videos, documents and recordings will appear here.',
      [linked ? { text: 'Import WhatsApp history', attrs: 'data-source-action="history"' }
        : { text: 'Connect a source', attrs: 'data-source-action="connection"' }]);
  }
  if (F.favorite && !allItems.some(item => window.Workspace?.isFavorite(item.id))) {
    if (window.Workspace?.loadFailed?.()) return emptyStateHtml('Could not load your favourites', 'The app did not answer. Try again in a moment.',
      [{ text: 'Try again', attrs: 'data-library-action="favourites"' }], { error: true });
    return emptyStateHtml('No favourites yet', 'Select the star on a file to keep it here.',
      [{ text: 'Browse the Library', attrs: 'data-library-action="browse"' }]);
  }
  if (F.source && !allItems.some(r => fromSource(r, F.source))) {
    const phone = F.source === 'keyphone';
    const label = SOURCES.find(s => s.id === F.source)?.label || 'this source';
    return emptyStateHtml(phone ? 'No Phone photos yet' : 'No files from ' + label + ' yet',
      phone ? 'Import photos from your phone backups over USB or Bluetooth.' : '', [
        phone ? { text: 'Open Phone', attrs: 'data-source-action="keyphone"' }
          : { text: label + ' settings', attrs: 'data-source-action="connection" data-source-name="' + escapeHtml(label) + '"' },
        { text: 'All sources', attrs: 'data-library-action="all-sources"' },
      ]);
  }
  const actions = [{ text: 'Clear filters', attrs: 'data-library-action="clear"' }];
  if (F.q) actions.unshift(searchArchive);
  return emptyStateHtml('No matching files', '', actions);
}
els.empty.addEventListener('click', event => {
  const action = event.target.closest('[data-library-action]')?.dataset.libraryAction;
  if (!action) return;
  if (action === 'search-archive') {
    // Keep the Library filters for Back. Only an explicit submission in Search can use AI.
    setView('search');
    Search.run(els.search.value);
    return;
  }
  if (action === 'favourites') { event.target.disabled = true; window.Workspace.load(); return; }
  if (action === 'retry') window.ContentSearch.query(els.search.value);
  else if (action === 'clear-query') clearOne('q');
  else if (action === 'clear-backup') clearOne('backup');
  else if (action === 'all-sources') clearOne('source');
  else if (action === 'browse') clearAll();
  else clearOne('*');
  if (action === 'retry' || action === 'clear-query') els.search.focus();
  else if (action === 'all-sources') fEl('library-source').focus();
  else els.tabs.querySelector('.active').focus();
});
function render(all) {
  if (all !== undefined) allItems = all;
  // Every render rebuilds the gallery, so a place remembered in it no longer holds.
  viewScroll.media = 0; mediaAnchor = null;
  const sortBox = fEl('f-sort');
  if (F.sort === 'match' && !F.q) F.sort = 'new';
  sortBox.value = F.sort;
  sortBox.querySelector('[value="match"]').disabled = !F.q;
  filteredCache = allItems.filter(matchesFilter);
  if (typeof sortRecords === 'function') sortRecords(filteredCache);
  if (typeof updateFilterCount === 'function') updateFilterCount(filteredCache.length, allItems.length);
  FilePreviews.resetCards();
  els.gallery.querySelectorAll('video').forEach(video => { video.pause(); video.removeAttribute('src'); video.load(); });
  els.gallery.innerHTML = '';
  renderedCount = 0; lastDayRendered = null; sentinel = null;
  // Until the library's first answer, an empty list means "not here yet":
  // the loading line (or the could-not-load box) stays instead.
  const none = filteredCache.length === 0 && listLoaded;
  if (listLoaded) els.empty.classList.toggle('hidden', !none);
  if (none) els.empty.innerHTML = libraryEmptyState();
  if (io) io.disconnect();
  io = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting) && renderedCount < filteredCache.length) appendChunk();
  }, { rootMargin: '900px' });
  fillViewport();
  if (window.Workspace) window.Workspace.onRender();
}

/* ---------- Keeping your place -------------------------------------------
   New data is not a new question: when the library is redrawn because a file
   arrived or a label changed, the tile you were looking at stays where it was. */
// The first tile that is at least partly on screen, and where its top edge sits.
function galleryAnchor() {
  if (window.scrollY <= 0 || !els.gallery.getClientRects().length) return null;
  for (const node of els.gallery.querySelectorAll('.tile')) {
    const box = node.getBoundingClientRect();
    if (box.bottom > 0) return { id: node.dataset.id, top: box.top, scrollY: window.scrollY };
  }
  return { id: null, top: 0, scrollY: window.scrollY };
}
// Puts that tile back where it was, building as many tiles as it takes to reach it.
function restoreGalleryAnchor(anchor) {
  if (!anchor || !els.gallery.getClientRects().length) return;
  const at = anchor.id === null ? -1 : filteredCache.findIndex((r) => r.id === anchor.id);
  let guard = 0;
  if (at >= 0) {
    while (at >= renderedCount && renderedCount < filteredCache.length && guard++ < 1000) appendChunk();
    const node = els.gallery.querySelector('.tile[data-id="' + CSS.escape(anchor.id) + '"]');
    if (node) {
      const top = window.scrollY + node.getBoundingClientRect().top - anchor.top;
      if (Math.abs(top - window.scrollY) >= 1) window.scrollTo({ top: Math.max(0, top), behavior: 'instant' });
      return;
    }
  }
  // That tile is no longer shown, so stay at the same depth instead.
  while (renderedCount < filteredCache.length && guard++ < 1000
    && document.documentElement.scrollHeight < anchor.scrollY + window.innerHeight) appendChunk();
  window.scrollTo({ top: anchor.scrollY, behavior: 'instant' });
}
// Redraws the gallery for new data, not a new filter, without moving the page.
function renderKeepingPlace(all) {
  const anchor = galleryAnchor();
  const awayScroll = viewScroll.media, awayAnchor = mediaAnchor;
  render(all === undefined ? allItems : all);
  if (anchor) restoreGalleryAnchor(anchor);
  // Drawn while another view is open: the place to come back to still stands.
  else if (!els.gallery.getClientRects().length) { viewScroll.media = awayScroll; mediaAnchor = awayAnchor; }
}
function refreshRender(all) { renderKeepingPlace(all); }

// Prepend genuinely new (newest) items without rebuilding the whole gallery.
// Answers true when the gallery had to be rebuilt after all.
function prependNew(items) {
  if (F.sort !== 'new') { renderKeepingPlace(allItems); return true; }
  // Replace the setup prompt even if an active search hides the first import.
  if (!filteredCache.length && (allItems.length === items.length || (F.source && items.some(r => fromSource(r, F.source))))) {
    renderKeepingPlace(allItems);
    return true;
  }
  const matching = sortRecords(items.filter(matchesFilter));
  if (!matching.length) { updateFilterCount(); window.Workspace?.onRender(); return false; }
  if (!filteredCache.length || LibraryOrder.compare('new')(matching[matching.length - 1], filteredCache[0]) >= 0) {
    renderKeepingPlace(allItems);
    return true;
  }
  const anchor = galleryAnchor();
  filteredCache = matching.concat(filteredCache);
  const oldFirstLabel = els.gallery.querySelector('.day-label');
  const lastNewDay = dayKey(LibraryOrder.time(matching[matching.length - 1]));
  const frag = document.createDocumentFragment();
  let ld = null;
  for (const r of matching) {
    const ms = LibraryOrder.time(r), dk = dayKey(ms);
    if (dk !== ld) { frag.appendChild(makeDayLabel(ms)); ld = dk; }
    frag.appendChild(tile(r));
  }
  els.gallery.insertBefore(frag, els.gallery.firstChild);
  if (oldFirstLabel && oldFirstLabel.dataset.day === lastNewDay) oldFirstLabel.remove();
  if (!renderedCount) lastDayRendered = lastNewDay;
  renderedCount += matching.length;
  els.empty.classList.add('hidden');
  updateFilterCount();
  if (window.Workspace) window.Workspace.onRender();
  if (anchor) restoreGalleryAnchor(anchor);
  return false;
}

/* ---------- Lightbox (tracked by id so it survives live updates) ---------- */
function currentIndex() { return filteredCache.findIndex((r) => r.id === lbId); }
let lightboxOpener = null;
// The record the viewer was opened on. Finals, Search and Topics open items
// the Library's own filters may be hiding at that moment, so the viewer cannot
// count on finding the item in the filtered list: without this it opened
// empty, beside the previous item's details and buttons.
let lbRecord = null;
function openLightbox(r, resumePage) { lightboxOpener = document.activeElement; lbId = r.id; lbRecord = r; els.lightbox.classList.remove('hidden'); showCurrent(resumePage); els.lbClose.focus(); }
function closeLightbox() {
  const opener = lightboxOpener;
  els.lightbox.classList.add('hidden');
  els.lbStage.replaceChildren();
  els.lbMeta.replaceChildren();
  lbId = null;
  lbRecord = null;
  lightboxOpener = null;
  requestAnimationFrame(() => {
    const focused = document.activeElement;
    if (opener?.isConnected && !opener.closest('[inert]') && (focused === document.body || els.lightbox.contains(focused))) {
      opener.focus({ preventScroll: true });
    }
  });
}
function showCurrent(resumePage) {
  const i = currentIndex();
  const r = i >= 0 ? filteredCache[i] : (lbRecord && lbRecord.id === lbId ? lbRecord : null);
  if (!r) return;
  FilePreviews.layout(r);
  els.lbStage.innerHTML = '';
  const lbl = typeof AI !== 'undefined' ? AI.labelFor(r.id) : null;
  const l = lbl && lbl.label;
  let el;
  if (r.kind === 'image' || r.kind === 'sticker') { el = document.createElement('img'); el.src = r.serve; el.alt = libraryTitle(r); }
  else if (r.kind === 'video') { el = document.createElement('video'); el.src = r.serve; el.controls = true; el.autoplay = true; el.playsInline = true; }
  else if (FilePreviews.isRecording(r)) el = FilePreviews.recording(r, l);
  else if (r.kind === 'document') el = FilePreviews.documentViewer(r, resumePage ? { page: resumePage } : window.ContentSearch?.hitFor(r.id));
  else {
    el = document.createElement('div');
    el.className = 'lb-file';
    el.innerHTML = `<div class="fileicon big">${KIND_ICON[r.kind] || '📎'}</div>
      <div class="filename">${escapeHtml(libraryTitle(r))}</div>`;
  }
  el.onerror = () => {
    if (!el.isConnected) return;   // the viewer has moved on
    els.lbStage.innerHTML = `<div class="lb-unavailable">⚠ This ${escapeHtml(r.kind)} can't be loaded right now.` +
      (r.kind === 'video' ? '<br><span>If it’s stored in a cloud folder, the drive may be offline.</span>' : '') + '</div>';
  };
  els.lbStage.appendChild(el);
  const sizeKb = r.size ? (r.size / 1024).toFixed(0) + ' KB' : '';
  if (DashPure.isKeyphonePreview(r)) {
    // This is a view into a separate backup. The archive's file actions,
    // cloud status, AI labels and status queue do not apply to it.
    els.lbMeta.innerHTML = `<span class="m-chat">${escapeHtml(r.filename)}</span>
      <span class="m-sub">Phone · Saved on this PC · ${new Date(r.ts).toLocaleString()} · ${sizeKb}</span>
      <a href="${r.serve}" download="${escapeHtml(r.filename)}">Download a copy</a>`;
    return;
  }
  const cloudTag = !r.sample && typeof Backup !== 'undefined' && Backup.canFilter()
    ? (Backup.onlyHere().has(r.id) ? ' · <span class="tag warn">⚠ On this PC only</span>' : ' · <span class="tag ok">☁ In cloud folder</span>')
    : '';
  const aiBlock = l ? `<span class="m-ai">${escapeHtml(l.title && l.title !== (r.docName || '') ? l.title + ' — ' : '')}${escapeHtml(String(l.summary || l.caption || '').slice(0, 400))}
      ${(l.tags || []).slice(0, 6).map((t) => `<em>${escapeHtml(t)}</em>`).join('')}
      ${l.text_in_image ? `<span class="m-ocr">reads: “${escapeHtml(String(l.text_in_image).slice(0, 120))}”</span>` : ''}
      ${l.visual === false ? '<span class="m-ocr">described from its chat — no frame of this video could be read</span>' : ''}
      ${l.sampledFrames ? `<span class="m-ocr">seen as ${l.sampledFrames} frames</span>` : ''}
    </span>` : '';
  const kept = typeof Finals !== 'undefined' && Finals.isKept(r.id);
  els.lbMeta.innerHTML = `<span class="m-chat">${escapeHtml(libraryTitle(r))}</span>
    <span class="m-sub">${escapeHtml([r.chat, LibraryOrder.filename(r)].filter(Boolean).join(' · '))}</span>
    <span class="m-sub">${r.dir === 'out' ? 'Sent' : 'Received'} · ${new Date(r.ts).toLocaleString()} · ${sizeKb}${cloudTag}</span>
    <section id="lb-file-actions" class="file-location-card" aria-label="File actions and storage location"></section>
    ${aiBlock}
    ${r.kind === 'image' && !r.sample ? '<a href="#" data-people id="lb-people">Name people in this photo</a>' : ''}
    <span id="lb-extra"></span>
    ${typeof AI !== 'undefined' && AI.groups().length ? AI.albumPicker(r) : ''}
    <a href="#" id="lb-final" class="final${kept ? ' on' : ''}" title="${kept ? 'A copy is in your Finals folder. Click to take it out again.' : 'Copy this into your Finals folder and mark it as the one to keep'}">${kept ? '★ Kept as final' : '☆ Keep as final'}</a>
    <a href="${r.serve}" download="${escapeHtml(libraryDownloadName(r))}">⭳ Download</a>
    ${(r.kind === 'image' || r.kind === 'video') ? '<a href="#" id="lb-queue-status" title="Add to the status queue">📣 Queue as status</a>' : ''}
    `;
  if (typeof AI !== 'undefined') AI.bindAlbumPicker(r);
  if (window.FileActions) window.FileActions.viewer(r);
  if (window.Workspace) window.Workspace.viewer(r);
  if (window.ContentSearch) window.ContentSearch.viewer(r);
  const fb = document.getElementById('lb-final');
  if (fb && typeof Finals !== 'undefined') fb.addEventListener('click', async (e) => {
    e.preventDefault();
    fb.textContent = '…';
    const now = await Finals.toggleKeep(r.id);
    if (lbId !== r.id) return;
    fb.classList.toggle('on', now);
    fb.textContent = now ? '★ Kept as final' : '☆ Keep as final';
    const t = document.querySelector('.tile[data-id="' + CSS.escape(r.id) + '"]');
    if (t) { const old = t.querySelector('.fin'); if (old) old.remove(); if (now) t.insertAdjacentHTML('afterbegin', '<span class="fin">★ Final</span>'); }
  });
  // The long parts — a transcript, a document's details — come for one item at a time.
  if (r.kind === 'document' || r.kind === 'voice' || r.kind === 'audio' || r.kind === 'video' || (l && l.kind)) fillLightboxExtra(r);
  const qs = document.getElementById('lb-queue-status');
  // One click queues it once: a second click while it is being added, or
  // after, would put the same picture out as a status twice.
  let queueing = false;
  if (qs) qs.addEventListener('click', async (e) => {
    e.preventDefault();
    if (queueing || !qs.isConnected || qs.tagName !== 'A') return;
    queueing = true;
    qs.textContent = 'Adding to the status queue…';
    try {
      await requestJson('/api/status/queue', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recordId: r.id }) });
      const done = document.createElement('span');
      done.id = qs.id; done.textContent = '✓ In the status queue';
      qs.replaceWith(done);
    } catch (err) {
      qs.textContent = '✗ Could not queue: ' + err.message;
      queueing = false;
    }
  });
  els.lbPrev.style.visibility = i > 0 ? 'visible' : 'hidden';
  els.lbNext.style.visibility = i >= 0 && i < filteredCache.length - 1 ? 'visible' : 'hidden';
}
async function fillLightboxExtra(r) {
  let d = null;
  try { d = await requestJson('/api/media/' + encodeURIComponent(r.id) + '/label'); } catch (_) { return; }
  if (lbId !== r.id) return;
  const box = document.getElementById('lb-extra');
  if (!box || !d || !d.label) return;
  const l = d.label;
  const bits = [];
  if (d.kind === 'document') {
    const row = (k, v) => v && v.length ? `<b>${k}:</b> ${escapeHtml(Array.isArray(v) ? v.join(' · ') : v)}` : '';
    const parts = [row('Type', l.doc_type && l.doc_type !== 'other' ? l.doc_type : ''), row('From/to', l.parties), row('Dates', l.dates), row('Amounts', l.amounts), row('References', l.reference_numbers), l.totalPages ? `<b>Pages:</b> ${l.totalPages}${l.truncated ? ' (first part read)' : ''}` : '', l.version_hint ? `<b>Version:</b> ${escapeHtml(l.version_hint)}` : ''].filter(Boolean);
    if (parts.length) bits.push(`<span class="m-doc">${parts.join(' &nbsp; ')}</span>`);
    if (l.unreadable) bits.push('<span class="m-doc">No readable text — a scan or a picture of a page.</span>');
  }
  if (d.kind === 'image' || d.kind === 'video') {
    const facts = [l.kind && l.kind !== 'other' && l.kind !== 'photo' ? `<b>Kind:</b> ${escapeHtml(l.kind)}` : '', l.people ? `<b>People:</b> ${l.people}` : '', l.version_hint ? `<b>Version mark:</b> ${escapeHtml(l.version_hint)}` : '', l.quality ? `<b>Quality:</b> ${'★'.repeat(l.quality)}` : ''].filter(Boolean);
    if (facts.length) bits.push(`<span class="m-doc">${facts.join(' &nbsp; ')}</span>`);
  }
  if (l.transcript && !FilePreviews.isRecording(r)) bits.push(`<span class="m-transcript">${escapeHtml(l.transcript)}</span>`);
  if (Array.isArray(l.action_items) && l.action_items.length) bits.push(`<span class="m-doc"><b>To do:</b> ${escapeHtml(l.action_items.join(' · '))}</span>`);
  if (d.set) bits.push(`<span class="m-set">One of ${d.set.members} versions${d.set.status === 'suggested' ? ' — the AI suggests ' + (d.set.suggestedId === r.id ? 'this one' : 'another one') : d.set.status === 'kept' ? ' — decided' : ''}. <a href="#" id="lb-open-set">See the set</a></span>`);
  box.innerHTML = bits.join('');
  const os = document.getElementById('lb-open-set');
  if (os) os.addEventListener('click', (e) => { e.preventDefault(); closeLightbox(); setView('finals'); if (typeof Finals !== 'undefined') Finals.showSet(d.set.id); });
}

function step(d) {
  const i = currentIndex();
  if (i < 0) return;
  const j = i + d;
  if (j < 0 || j >= filteredCache.length) return;
  lbId = filteredCache[j].id;
  showCurrent();
}
els.lbClose.addEventListener('click', closeLightbox);
els.lbPrev.addEventListener('click', () => step(-1));
els.lbNext.addEventListener('click', () => step(1));
els.lightbox.addEventListener('click', (e) => { if (e.target === els.lightbox) closeLightbox(); });
document.addEventListener('keydown', (e) => {
  if (els.lightbox.classList.contains('hidden')) return;
  if (e.key === 'Escape') { e.preventDefault(); closeLightbox(); return; }
  if (e.key === 'Tab') {
    const items = [...els.lightbox.querySelectorAll('button,a[href],input,select,iframe,[tabindex="0"],video[controls],audio[controls]')].filter(el => !el.disabled && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
    if (e.shiftKey && document.activeElement === items[0]) { e.preventDefault(); items.at(-1)?.focus(); }
    else if (!e.shiftKey && document.activeElement === items.at(-1)) { e.preventDefault(); items[0]?.focus(); }
  }
  if (e.target.closest('input,select,textarea,video,audio')) return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
  if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
});

/* ---------- Controls ---------- */
function syncKindUi() {
  if (!els.tabs) return;
  // A shortcut such as Documents should highlight Files & audio, never All.
  if (F.exact) F.kind = categoryForType(F.exact);
  for (const button of els.tabs.querySelectorAll('button[data-kind]')) {
    const active = button.dataset.kind === F.kind;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  if (F.kind !== 'files') {
    F.fileType = '';
    if (fEl('document-type')) fEl('document-type').value = '';
  }
}
if (els.tabs) els.tabs.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-kind]'); if (!b) return;
  F.kind = b.dataset.kind || '';
  // A category click replaces a narrower shortcut, including one from Search.
  // “Files & audio” after Voice notes should show all files again.
  if (F.exact) F.exact = fEl('f-exact').value = '';
  if (F.fileType) F.fileType = fEl('document-type').value = '';
  syncKindUi();
  render(allItems);
});
function categoryForType(type) {
  if (type === 'image' || type === 'sticker') return 'photos';
  if (type === 'video') return 'videos';
  return FILE_KINDS.has(type) ? 'files' : '';
}
let searchT;
els.search.addEventListener('input', () => {
  clearTimeout(searchT);
  searchT = setTimeout(() => { F.q = els.search.value.trim().toLowerCase(); if (window.ContentSearch) window.ContentSearch.query(F.q); else render(allItems); }, 250);
});

/* ---------- Capture banner ------------------------------------------------
   When new WhatsApp messages are not being saved (the link is gone, down for a
   while, or the app is not answering), say so on every view, in words, with
   the one button that helps. Built here so the page markup needs no change. */
const CaptureBanner = (() => {
  let box = null, textEl = null, button = null;
  let downSince = 0, polls = 0, shown = null, dismissed = null, lastText = '';
  function build() {
    if (box) return box;
    box = document.createElement('div');
    box.id = 'capture-banner'; box.className = 'banner hidden'; box.setAttribute('role', 'alert');
    textEl = document.createElement('span');
    button = document.createElement('button'); button.type = 'button'; button.className = 'btn small';
    const dismiss = document.createElement('button'); dismiss.type = 'button'; dismiss.className = 'btn small ghost'; dismiss.textContent = 'Dismiss';
    box.append(textEl, button, dismiss);
    button.addEventListener('click', () => act(shown && shown.action));
    dismiss.addEventListener('click', () => { dismissed = shown && shown.kind; box.classList.add('hidden'); });
    const health = document.getElementById('health-banner');
    if (health && health.parentNode) health.parentNode.insertBefore(box, health); else document.body.prepend(box);
    return box;
  }
  function act(what) {
    if (what === 'qr') openLinkPanel();
    else openSettingsTab(what === 'app' ? 'app' : 'connection');
  }
  // Whether this archive was ever linked: a QR screen then means the link was lost.
  function linkedBefore(s) {
    try {
      if (s && s.status === 'ready') localStorage.setItem('wb-linked-before', '1');
      if (localStorage.getItem('wb-linked-before') === '1') return true;
    } catch (_) {}
    return !!(s && s.me) || allItems.some((r) => srcOf(r) === 'whatsapp' && !r.sample);
  }
  function note(s) {
    const status = s ? ((s.link && s.link.status) || s.status) : null;
    if (s && status === 'ready') { downSince = 0; polls = 0; }
    else { if (!downSince) downSince = Date.now(); polls++; }
    const problem = DashPure.captureProblem({
      state: s, linkedBefore: s ? linkedBefore(s) : false,
      downMs: downSince ? Date.now() - downSince : 0, polls, sticky: !!shown,
    });
    dismissed = DashPure.keepDismissed(dismissed, problem);
    shown = problem;
    build();
    if (!problem || dismissed) { box.classList.add('hidden'); lastText = ''; return; }
    // Written only when it changes, so a screen reader hears it once.
    if (problem.text !== lastText) {
      lastText = problem.text;
      textEl.textContent = problem.text;
      button.textContent = problem.button;
      box.dataset.tone = problem.tone;
    }
    box.classList.remove('hidden');
  }
  return { note };
})();

/* ---------- Data + live updates ---------- */
let stateReading = null;
let stateFails = 0;        // checks in a row that the app did not answer
let restartingUntil = 0;   // the page asked for a restart: silence is expected until then
function loadState() {
  return stateReading ||= readState().finally(() => { stateReading = null; });
}
async function readState() {
  let s;
  try { s = await requestJson('/api/state'); }
  catch (e) {
    stateFails++;
    const restarting = Date.now() < restartingUntil;
    els.sub.innerHTML = restarting ? '<span class="dot warn"></span>Restarting - reconnecting…'
      : stateFails <= 2 ? '<span class="dot warn"></span>Reconnecting…'
      : '<span class="dot bad"></span>Cannot reach the archive. Try opening the app again.';
    els.sub.title = '';
    SourceOverview.noteState(null);
    S.conn.textContent = els.sub.textContent;
    S.health.hidden = true;
    syncLinkPanel(restarting ? { status:'starting' } : null);
    if (!restarting) CaptureBanner.note(null);
    return null;
  }
  stateFails = 0;
  // restartingUntil is not cleared here: the engine keeps answering while it
  // shuts down, and the silence that follows is still the restart.
  lastStateSeen = s;                      // the backup card reads the link from here
  // Drawing is kept apart from the request: a slip in here is not a lost connection.
  try {
    if (typeof updateConn === 'function') updateConn(s);
    CaptureBanner.note(s);
    if (typeof renderBackfill === 'function') renderBackfill(s.backfill);
    // Which version this is doesn't depend on whether WhatsApp is linked.
    if (typeof showVersion === 'function') showVersion(s.version);
    const status = s.status;
    window.ArchiveDesk?.identity(s);
    els.sub.title = s.lastError || '';
    // Imports can add older files or change records without changing the count.
    // The revision avoids rescanning and parsing the same archive while idle.
    let changed = s.catalogRevision && s.catalogRevision !== archiveRevision;
    if (!s.catalogRevision && s.counts) {
      const haveTotal = Number.isInteger(s.counts.total);
      const archive = keyphonePhotos.length ? allItems.filter(r => !DashPure.isKeyphonePreview(r)) : allItems;
      const haveNow = haveTotal ? archive.length : archive.filter(r => r.kind === 'image' || r.kind === 'video').length;
      changed = haveNow !== (haveTotal ? s.counts.total : (s.counts.images || 0) + (s.counts.videos || 0));
    }
    // A refresh that had to fetch everything or rebuild the gallery is not
    // repeated straight away: during an import the library changes every few
    // seconds, and the next look picks up all of it in one go.
    if (changed && Date.now() - lastHeavyRefresh >= HEAVY_REFRESH_MS) {
      loadItems(true).then(() => { renderSourceBar(); if (currentView === 'overview') Overview.render(); });
    }
    if (Number.isInteger(s.labelsRevision)) {
      // Album changes move no label, so they are counted separately by the engine.
      const revision = `${String(s.catalogRevision || '').split(':')[0]}:${s.labelsRevision}:${s.groupsRevision ?? ''}`;
      if (labelsRevision === null) labelsRevision = revision;
      else if (labelsRevision !== revision && Date.now() - lastLabelRefresh >= 20000) refreshArchiveLabels(revision);
    }
    syncLinkPanel(s);
    if (status === 'ready') {
      const synced = typeof syncLine === 'function' ? syncLine(s) : '';
      const catching = s.sync && s.sync.running ? ` · <span class="warn-text">catching up ${s.sync.done}/${s.sync.chats} chats</span>` : '';
      els.sub.innerHTML = `<span class="dot ok"></span>Linked${s.me ? ' as ' + escapeHtml(s.me) : ''} · ${s.counts.images} photos · ${s.counts.videos} videos${synced}${catching}`;
    } else if (s.link?.disabled) {
      els.sub.textContent = 'WhatsApp linking is off in this session.';
    } else if (status === 'qr') {
      els.sub.innerHTML = '<span class="dot warn"></span>WhatsApp isn’t linked';
    } else if (status === 'authenticated' || status === 'starting') {
      els.sub.innerHTML = `<span class="dot warn"></span>${status === 'authenticated' ? 'WhatsApp signed in · waiting for sync' : 'Connecting to WhatsApp'} · saved files are available`;
    } else if (s.needsRelink) {
      els.sub.innerHTML = '<span class="dot bad"></span>WhatsApp is no longer linked. Open Sources to reconnect.';
    } else {
      const message = status === 'disconnected' ? 'WhatsApp is disconnected - new messages are not being saved' : 'WhatsApp is not connected - new messages are not being saved';
      els.sub.innerHTML = '<span class="dot bad"></span>' + message;
    }
  } catch (e) { console.error('Could not draw the app state', e); }
  Backup.noteState(lastStateSeen);
  SourceOverview.noteState(lastStateSeen);
  return lastStateSeen;
}

// The local preview and the archive have independent revisions. Keep a
// selected Phone filter even if both are empty or previews are turned off.
function applyWithPreviews(archive) {
  const rows = DashPure.withKeyphonePreviews(archive, keyphonePhotos);
  if (lbId?.startsWith('keyphone-') && !rows.some(photo => photo.id === lbId)) closeLightbox();
  return applyFullList(rows);
}
function refreshKeyphone() {
  if (!listLoaded) return;
  return keyphonePending ||= readKeyphonePhotos().finally(() => { keyphonePending = null; });
}
async function readKeyphonePhotos() {
  try {
    const data = await requestJson('/api/keyphone/photos?after=' + encodeURIComponent(keyphoneRevision));
    if (!Array.isArray(data.items)) return;
    keyphoneRevision = data.revision;
    if (!data.items.length && !keyphonePhotos.length) return;
    keyphonePhotos = data.items;
    applyWithPreviews(allItems.filter(item => !DashPure.isKeyphonePreview(item)));
    renderSourceBar();
    if (currentView === 'overview') Overview.render();
  } catch { /* A local folder check must not block the rest of the library. */ }
}
window.refreshKeyphoneLibrary = async function () {
  // An active poll may have started before the import finished.
  await Promise.all([loadingItems?.promise, keyphonePending]);
  await loadItems(true);
  await refreshKeyphone();
  renderSourceBar();
  Backup.refresh().catch(() => {});
};

function loadItems(initial) {
  if (loadingItems?.initial || (loadingItems && !initial)) return loadingItems.promise;
  // An explicit full refresh must take precedence over an incremental poll.
  const job = { initial };
  const previous = loadingItems;
  loadingItems = job;
  return job.promise = Promise.resolve(previous?.promise).then(() => readItems()).finally(() => {
    if (loadingItems === job) loadingItems = null;
  });
}
async function readItems() {
  try {
    const first = !listLoaded;
    // After the first load, ask only for what was added since. The engine
    // answers with just the additions when it can, and with the whole list
    // when something was renamed, hidden or removed in between.
    const url = !first && archiveRevision ? '/api/list?after=' + encodeURIComponent(archiveRevision) : '/api/list';
    let revision = null;
    const reply = await requestJson(url, { readHeaders: headers => { revision = headers.get('X-Archive-Revision'); } });
    if (!Array.isArray(reply)) {
      archiveRevision = (reply && reply.token) || revision || archiveRevision;
      const known = new Set(allItems.map((r) => r.id));
      const fresh = (reply && Array.isArray(reply.added) ? reply.added : []).filter((r) => !known.has(r.id));
      if (!fresh.length) return;
      if (keyphonePhotos.length && fresh.some(r => r.source === 'keyphone')) {
        applyWithPreviews(fresh.concat(allItems.filter(r => !DashPure.isKeyphonePreview(r))));
        lastHeavyRefresh = Date.now();
      } else {
        allItems = fresh.concat(allItems);
        if (prependNew(fresh)) lastHeavyRefresh = Date.now();
      }
      renderSourceBar();
      if (currentView === 'overview') Overview.renderRecent?.();
      return;
    }
    archiveRevision = revision;
    if (first) { listLoaded = true; render(reply); refreshKeyphone(); return; }
    lastHeavyRefresh = Date.now();
    if (applyWithPreviews(reply)) {
      renderSourceBar();
      if (currentView === 'overview') Overview.renderRecent?.();
    }
  } catch (e) {
    // Later polls fail quietly and try again; a first load that fails says so
    // where the library would be, rather than leaving an empty page.
    if (!listLoaded) {
      els.empty.classList.remove('hidden');
      showLoadError(els.empty, 'your library', () => { showLoading(els.empty, 'your library'); loadItems(true); });
    }
  }
}
// A whole new copy of the library has arrived. Tiles hold on to the record
// they were drawn from, so records that are still there are updated in place,
// and the gallery is rebuilt only when what it shows has really changed.
// Answers whether anything changed.
function applyFullList(rows) {
  const diff = DashPure.diffCatalog(allItems, rows);
  if (diff.same) return false;
  const old = new Map(allItems.map((r) => [r.id, r]));
  for (const row of diff.changed) {
    const rec = old.get(row.id);
    for (const k of Object.keys(rec)) if (!(k in row)) delete rec[k];
    Object.assign(rec, row);
  }
  allItems = rows.map((row) => old.get(row.id) || row);
  if (diff.added.length && !diff.changed.length && !diff.removed.length && !diff.reordered) prependNew(diff.added);
  else renderKeepingPlace(allItems);
  return true;
}
/* ---------- Desktop bridge (absent when opened in a plain browser) ---------- */
const bridge = window.desktop && window.desktop.available ? window.desktop : null;
let appInfo = null;

/* ---------- Quit for real ---------------------------------------------------
   Closing the window leaves it in the tray on purpose, which is right for
   something whose job is to be running. It is wrong when the answer to "is it
   off?" has to be yes. This is the only control that ends it, so it says what
   stops when it does, and it asks first. */
const exitBtn = document.getElementById("app-exit");
if (exitBtn) exitBtn.addEventListener("click", async () => {
  if (!bridge) {
    alert("This page is open in a browser, which cannot close the app.\n\nQuit it from the WhatsBackUp icon in the system tray.");
    return;
  }
  const ok = confirm("Close WhatsBackUp completely?\n\nIt will stop saving new photos and messages, and stop posting any scheduled status, until you open it again.\n\nNothing already saved is deleted.");
  if (!ok) return;
  exitBtn.disabled = true;
  exitBtn.textContent = "⏳";
  try {
    await bridge.quit();
  } catch (e) {
    // Still here means it did not go: say so rather than leave a dead button.
    exitBtn.disabled = false;
    exitBtn.textContent = "⏻";
    alert("Could not close it: " + (e && e.message ? e.message : e) + "\n\nQuit from the tray icon instead.");
  }
});

/* ---------- Linked sources -----------------------------------------------
   One card per outside account, all the same shape: a
   status line, what the last look found, connect / back up / forget. State
   is polled while Settings is open, because a connect or a scan runs in the
   engine for minutes and the card should say so rather than go quiet. */
function makeSourceCard(prefix, api, label) {
  const el = (id) => document.getElementById(id);
  const status = el(prefix + "-status"), last = el(prefix + "-last");
  const bConnect = el(prefix + "-connect"), bScan = el(prefix + "-scan"), bForget = el(prefix + "-disconnect");
  const bStop = el(prefix + '-stop');
  const mediaNoun = prefix === 'gp' ? 'media files' : 'photos';
  if (!status) return { refresh() {}, start() {}, stop() {} };
  let timer = null, lastImport = null, reading = false;

  const ago = (ms) => { const m = Math.round((Date.now() - ms) / 60000); return m < 1 ? "just now" : m < 60 ? m + " min ago" : Math.round(m / 60) + " h ago"; };
  const inWhen = (ms) => { const m = Math.round((ms - Date.now()) / 60000); return m < 60 ? "in " + Math.max(1, m) + " min" : "in " + Math.round(m / 60) + " h"; };
  const span = (cls, text) => "<span class=" + String.fromCharCode(34) + cls + String.fromCharCode(34) + ">" + text + "</span>";

  async function refresh() {
    if (document.hidden || reading) return;
    let s = null;
    reading = true;
    try { s = await requestJson(api + '/state'); }
    catch (e) { status.textContent = 'Source status unavailable — try again shortly.'; return; }
    finally { reading = false; }
    if (prefix === 'gp') s.lastRun = s.lastBrowserRun;
    const busy = !!s.busy;
    let line;
    if (s.stopping) line = span('warn-text', '● Stopping import…');
    else if (s.status === "connecting") line = span("warn-text", "● A window is open — sign in there");
    else if (s.status === "scanning") {
      const pr = s.progress || {};
      const bits = [];
      if (pr.phase === 'made') bits.push("images ChatGPT made" + (pr.of ? ": " + (pr.images || 0) + " of " + pr.of : ""));
      else if (pr.phase === 'sent') bits.push("your latest uploads");
      else if (pr.phase === 'listing') bits.push("getting your list of chats to look for older photos");
      else if (pr.phase === 'chats') {
        bits.push("looking for older photos: " + pr.conversations + " of " + pr.of + " chats");
        if (pr.unchanged) bits.push(pr.unchanged + " already searched");
      } else if (pr.of) bits.push(pr.conversations + " of " + pr.of);
      if (pr.phase !== 'made' && pr.images) bits.push(pr.images + ' ' + mediaNoun + ' found');
      if (pr.saved) bits.push(pr.saved + " saved");
      if (pr.phase === 'photos' && pr.skipped) bits.push(pr.skipped + ' already saved');
      if (pr.phase === 'photos' && pr.failed) bits.push(pr.failed + ' failed');
      if (pr.waitingUntil && pr.waitingUntil > Date.now()) bits.push("paused " + Math.max(1, Math.round((pr.waitingUntil - Date.now()) / 1000)) + "s — " + escapeHtml(pr.waitReason || "waiting"));
      line = span("warn-text", "● Importing…" + (bits.length ? " " + bits.join(" · ") : ""));
    }
    else if (s.status === "error") line = span("bad-text", "● " + escapeHtml(s.lastError || "Something went wrong"));
    else if (s.lastRun && s.lastRun.failed) line = span('warn-text', '● Import incomplete');
    else if (s.lastRun && s.lastRun.cancelled) line = span('warn-text', '● Import stopped — saved files kept');
    else if (prefix === 'gp' && s.hasSavedSession && !s.connectionVerified) line = span('muted', 'Sign-in saved · waiting for a timeline check');
    else if (s.linked) line = span("ok-text", "● Connected");
    else line = span("muted", "● Not connected");
    status.innerHTML = line;

    const bits = [];
    if (s.lastRun) bits.push((s.lastRun.saved ? s.lastRun.saved + " new" : "nothing new") + " of " + s.lastRun.images + ' ' + mediaNoun + (s.lastRun.conversations ? " in " + s.lastRun.conversations + " chats" : "") + ", " + ago(s.lastRun.at));
    else if (s.linked) bits.push("No completed import recorded on this installation");
    if (s.status === 'scanning' && s.progress && s.progress.phase === 'chats') bits.push('Only photos are kept. Stopping loses nothing; it picks up where it left off.');
    if (s.lastRun && s.lastRun.failed) bits.push(s.lastRun.failed + ' failed — import again to retry missing items');
    if (s.lastRun && s.lastRun.firstError && s.lastError !== s.lastRun.firstError) bits.push(escapeHtml(s.lastRun.firstError));
    if (s.lastRun && s.lastRun.cancelled) bits.push('Choose Import now to continue; files already saved are skipped.');
    if (s.enabled && s.nextScanAt && !busy) bits.push("next look " + inWhen(s.nextScanAt));
    if (!s.enabled && s.linked) bits.push("schedule off — use Import now");
    if (s.lastError && s.status !== "error") bits.push(escapeHtml(s.lastError));
    last.innerHTML = bits.join(" · ");

    bConnect.disabled = busy;
    bConnect.textContent = prefix === 'gp' ? (s.hasSavedSession ? 'Sign in again…' : 'Sign in to timeline…') : s.linked ? "Sign in again…" : "Connect " + label + "…";
    bScan.disabled = busy || !(s.linked || (prefix === 'gp' && s.hasSavedSession));
    bForget.disabled = busy || !(s.linked || (prefix==='gp'&&s.hasSavedSession));
    if (bStop) { bStop.classList.toggle('hidden', s.status !== 'scanning'); bStop.disabled = !!s.stopping; }
    // The library itself notices new pictures within seconds (the state check
    // compares revisions), so a finished import only refreshes the totals here.
    const importAt = s.lastRun && (s.lastRun.finishedAt || s.lastRun.at);
    if (!busy && importAt && importAt !== lastImport) {
      if (prefix === 'gp' && s.lastRun.saved) fillSourceWhere();
      lastImport = importAt;
    }
    clearTimeout(timer); timer = null;
    if (busy && modalTimer) timer = setTimeout(refresh, 2500);
  }

  const post = async (url, what = 'start') => {
    try { return await requestJson(url, { method: 'POST' }); }
    catch (e) { alert('Could not ' + what + ': ' + e.message); }
  };
  bConnect.addEventListener("click", async () => { bConnect.disabled = true; await post(api + "/connect"); refresh(); });
  bScan.addEventListener("click", async () => { bScan.disabled = true; await post(api + "/scan"); refresh(); });
  if (bStop) bStop.addEventListener('click', async () => { bStop.disabled = true; await post(api + '/cancel', 'stop the import'); refresh(); });
  bForget.addEventListener("click", async () => {
    if (!confirm("Forget the " + label + " account on this PC?" + String.fromCharCode(10, 10) + "The pictures already saved stay. To back up again you would sign in again.")) return;
    await post(api + "/disconnect", 'forget the account'); refresh();
  });

  let modalTimer = null;
  const start = () => { if (!modalTimer) { modalTimer = setInterval(refresh, 8000); refresh(); } };
  const stop = () => { clearInterval(modalTimer); modalTimer = null; clearTimeout(timer); timer = null; };
  return { refresh, start, stop };
}
const ChatGptSource = makeSourceCard("cgpt", "/api/chatgpt", "ChatGPT");
const GeminiSource = makeSourceCard("gem", "/api/gemini", "Gemini");
const GooglePhotosSource = makeSourceCard('gp', '/api/google-photos', 'Google Photos');
// The active cloud folder can differ from an edited path until capture restarts.
const CloudCard = (function () {
  const el = (id) => document.getElementById(id);
  const status = el("cloud-status"), counts = el("cloud-counts");
  const bSweep = el("cloud-sweep"), bOpen = el("cloud-open");
  if (!status) return { refresh() {}, start() {}, stop() {} };
  let timer = null;
  function refresh() {
    if (document.hidden) return;
    const st = Backup.status(), d = Backup.describe();
    const configured = st?.configured && !d?.unchecked;
    bSweep.parentElement.hidden = !configured;
    bOpen.hidden = !bridge;
    status.className = d?.state === 'ok' ? 'ok-text' : d?.state === 'warn' ? 'warn-text' : 'muted';
    if (!configured) {
      status.textContent = d?.unchecked ? d.text : st ? 'No cloud folder in use. Media stays on this PC.' : 'Checking…';
      counts.textContent = '';
      bSweep.disabled = true;
      return;
    }
    status.textContent = st.available ? 'Backing up to ' + st.root : 'Folder offline. Saving to this PC for now.';
    const sw = st.sweep || {};
    const bits = [];
    bits.push((st.available ? "" : "Last known · ") + st.onCloud + " backed up \u00b7 " + st.onlyHere + " on this PC only" + (st.unknown > 0 ? " \u00b7 " + st.unknown + " not checked yet" : ""));
    if (sw.running) bits.push("copying\u2026 " + sw.copied + " so far");
    else if (sw.lastSweepAt) bits.push("last check " + ago(sw.lastSweepAt) + (sw.copied ? ", " + sw.copied + " copied" : ""));
    if (sw.lastError) bits.push(sw.lastError);   // counts is filled as plain text
    counts.textContent = bits.join(" \u00b7 ");
    bSweep.disabled = !st.available || !!sw.running;
    bSweep.textContent = sw.running ? "Working\u2026" : "Back up now";
    clearTimeout(timer); timer = null;
    if (sw.running && modalTimer) timer = setTimeout(async () => { if (!document.hidden) { await Backup.refresh(); refresh(); } }, 3000);
  }
  bSweep.addEventListener("click", async () => { bSweep.disabled = true; bSweep.textContent = "Working\u2026"; await Backup.sweep(); refresh(); });
  bOpen.addEventListener("click", () => { const st = Backup.status(); if (st && st.root && bridge) bridge.openPath(st.root); });
  let modalTimer = null;
  const start = () => {
    if (modalTimer) return;
    const refreshCard = async () => { if (!document.hidden) { await Backup.refresh(); refresh(); } };
    modalTimer = setInterval(refreshCard, 15000);
    refreshCard();
  };
  const stop = () => { clearInterval(modalTimer); modalTimer = null; clearTimeout(timer); timer = null; };
  return { pane: 'storage', refresh, start, stop };
})();
const SourceCards = [ChatGptSource, GeminiSource, GooglePhotosSource, CloudCard];

// Where each source's photos live and how much of them there is — said on
// the card, in the same words the Where tab uses.
function cloudLayoutLabel(layout) {
  return layout === 'content' ? 'subject folders' : layout === 'source-date' ? 'source / month / file type' : 'Images / Videos / Files';
}
async function fillSourceWhere() {
  let s = null;
  try { s = await (await fetch('/api/sources/summary')).json(); } catch (e) { return; }
  const line = (k) => {
    const n = s[k] ? s[k].count : 0, b = s[k] ? s[k].bytes : 0;
    return (n ? n + (k === 'googlephotos' ? ' media file' : ' photo') + (n === 1 ? '' : 's') + ' · ' + fmtBytes(b) : 'Nothing imported yet') + ' · saved to ' + escapeHtml(s.dirs.images)
      + (k === 'googlephotos' ? ' (photos) and ' + escapeHtml(s.dirs.localVideos || s.dirs.videos) + ' (videos)' : '')
      + (s.dirs.cloudRoot ? ' · cloud copies: ' + escapeHtml(s.dirs.cloudRoot) + (' / ' + cloudLayoutLabel(s.dirs.cloudLayout)) : '');
  };
  const c = document.getElementById('cgpt-where'); if (c) c.innerHTML = line('chatgpt');
  const g = document.getElementById('gem-where'); if (g) g.innerHTML = line('gemini');
  const gp = document.getElementById('gp-where'); if (gp) gp.innerHTML = line('googlephotos');
  const kp = document.getElementById('kp-where'); if (kp) kp.innerHTML = line('keyphone');
  return s;
}
/* ---------- Clean up ------------------------------------------------------
   The engine says what could go and why; this screen lets you tick it and
   move it. Selection lives here, not in the engine, so looking again never
   loses what was ticked. */
const Cleanup = (function () {
  const $c = (id) => document.getElementById(id);
  const groupsEl = $c("cl-groups"), summary = $c("cl-summary");
  const bQuar = $c("cl-quarantine"), bRefresh = $c("cl-refresh");
  const quarList = $c("cl-quar-list"), quarCount = $c("cl-quar-count");
  const bRestore = $c("cl-restore"), bPurge = $c("cl-purge");
  const imports = $c("cl-import-list"), importFilter = $c("cl-import-filter"), importAll = $c("cl-import-all");
  const keepImports = $c("cl-import-keep"), asideImports = $c("cl-import-aside"), moreImports = $c("cl-import-more");
  const importTotal = $c("cl-import-total"), importResult = $c("cl-import-result"), hold = $c("cl-hold");
  const screenToggle = $c('cl-screen'), skipped = $c('cl-skipped'), skipList = $c('cl-skipped-list');
  const sourceNames = { gmail:'Gmail', pcloud:'pCloud', googledrive:'Google Drive', googlephotos:'Google Photos', photofolder:'Photo folder', dropbox:'Dropbox', whatsapp:'WhatsApp' };
  const deciding = () => importFilter.value === 'import-uncertain';
  let screenOffset = 0, screenSequence = 0;
  const chosenImports = new Set();
  let importGroups = [], importRows = [], shown = 36, saving = false;
  if (!groupsEl) return { enter() {} };

  const picked = new Set();      // ids ticked in the suggestions
  const pickedQ = new Set();     // ids ticked in quarantine
  let data = null;

  const mb = (b) => b >= 1e9 ? (b / 1e9).toFixed(2) + " GB" : b >= 1e6 ? (b / 1e6).toFixed(1) + " MB" : b < 1024 ? b + " B" : Math.round(b / 1024) + " KB";
  const thumb = (it) => !['image','sticker'].includes(it.kind)
    ? "<div class=" + q("cl-thumb vid") + ">&#9654;</div>"
    // Something set aside is shown from where it now lies: it has no place in
    // the thumbnail cache, and asking for one drew a blank square in the very
    // list where "Delete forever" is chosen.
    : "<img class=" + q("cl-thumb") + " loading=" + q("lazy") + " decoding=" + q("async") + " src=" + q(it.id ? '/api/thumbnail/' + encodeURIComponent(it.id) : it.serve) + " alt=" + q("") + ">";
  // A quoted, escaped attribute value: record ids are text from outside.
  function q(s) { return String.fromCharCode(34) + escapeHtml(String(s ?? '')) + String.fromCharCode(34); }

  function renderGroups() {
    if (!data) return;
    const files = data.library + (data.library === 1 ? ' file' : ' files');
    summary.textContent = data.totalCount
      ? data.totalCount + (data.totalCount === 1 ? ' suggestion' : ' suggestions') + ' · ' + mb(data.totalBytes) + ' · ' + files + ' in the Library'
      : files + ' checked · No suggestions';
    groupsEl.innerHTML = "";
    for (const g of data.groups) {
      const sec = document.createElement("section");
      sec.className = "cl-group";
      const allOn = g.items.every((it) => picked.has(it.id));
      sec.innerHTML = "<div class=" + q("cl-group-head") + ">"
        + "<label class=" + q("cl-all") + "><input type=" + q("checkbox") + " " + (allOn ? "checked" : "") + " data-all=" + q(g.reason) + "> <b>" + escapeHtml(g.label) + "</b></label>"
        + "<span class=" + q("cl-sure " + g.sure) + ">" + ({ exact:"Identical contents",certain: "Verified copy", likely: "Review", optional: "Your call" })[g.sure] + "</span>"
        + "<span class=" + q("muted small") + ">" + g.count + " item" + (g.count === 1 ? "" : "s") + " · " + mb(g.bytes) + "</span>"
        + "</div>"
        + "<p class=" + q("muted small cl-detail") + ">" + escapeHtml(g.detail) + "</p>"
        + "<div class=" + q("cl-grid") + ">" + g.items.map((it) => 
            "<label class=" + q("cl-item" + (picked.has(it.id) ? " on" : "")) + " data-id=" + q(it.id) + ">"
            + "<input type=" + q("checkbox") + " " + (picked.has(it.id) ? "checked" : "") + ">"
            + thumb(it)
            + "<span class=" + q("cl-meta") + ">" + escapeHtml((it.chat || "").slice(0, 26)) + "<i>" + mb(it.bytes) + "</i></span>"
            + (it.keep ? "<span class=" + q("cl-keep") + " title=" + q("the one that is kept") + ">keeping " + (['image','sticker'].includes(it.kind) ? "<img loading=" + q("lazy") + " decoding=" + q("async") + " src=" + q("/api/thumbnail/" + encodeURIComponent(it.keep.id)) + " alt=" + q("") + ">" : "<span aria-hidden=" + q("true") + ">&#9654;</span>") + "</span>" : "")
            + "</label>").join("")
        + "</div>";
      groupsEl.appendChild(sec);
    }
    bQuar.disabled = picked.size === 0;
    bQuar.textContent = picked.size ? "Set aside " + picked.size + " (" + mb(pickedBytes()) + ")" : "Set aside selected";
  }
  function pickedBytes() {
    let n = 0; if (!data) return 0;
    for (const g of data.groups) for (const it of g.items) if (picked.has(it.id)) n += it.bytes || 0;
    return n;
  }

  function selection() {
    const n = chosenImports.size;
    asideImports.textContent = deciding() ? 'Skip' : 'Set aside';
    keepImports.disabled = asideImports.disabled = !n || saving;
    importAll.disabled = !importRows.length || saving;
    importAll.checked = !!n && n === importRows.length;
    importAll.indeterminate = n > 0 && n < importRows.length;
    importFilter.disabled = !importGroups.length || saving;
    importTotal.textContent = n ? n + ' selected' : importRows.length ? importRows.length + ' shown' : 'No imports need review';
  }
  function renderImports() {
    const rows = importGroups.filter(g => importFilter.value === 'all' ? g.reason !== 'import-uncertain' : g.reason === importFilter.value).flatMap(g => g.items);
    importRows = rows.slice(0, shown);
    const available = new Set(importRows.map(r => r.id));
    for (const id of chosenImports) if (!available.has(id)) chosenImports.delete(id);
    imports.innerHTML = importRows.map((r,index) => {
      const name = r.originalFilename || r.filename || 'Attachment';
      const ext = name.match(/\.([a-z0-9]{1,6})$/i)?.[1]?.toUpperCase();
      const image = r.kind === 'image' || ext === 'PDF'
        ? '<img class="cl-thumb" loading="lazy" decoding="async" alt="" src="/api/thumbnail/' + encodeURIComponent(r.id) + '">'
        : '<span class="cl-thumb vid">' + escapeHtml(ext || 'File') + '</span>';
      const evidence = r.evidence === 'ai' ? 'AI suggestion' : r.evidence === 'text' ? 'Document text' : r.held ? 'Waiting for review' : 'File details';
      const control = 'cl-choose-' + index;
      const preview = '<button type="button" class="cl-import-preview" data-preview="' + index + '" aria-label=' + q('Preview ' + name) + '>' + image + '</button>';
      return '<div class="cl-import-row"><input type="checkbox" id=' + q(control) + ' value=' + q(r.id) + (chosenImports.has(r.id) ? ' checked' : '') + '>' + preview
        + '<label class="cl-import-info" for=' + q(control) + '><b dir="auto" title=' + q(name) + '>' + escapeHtml(name) + '</b>'
        + '<span class="cl-import-why">' + escapeHtml(r.why || '') + '</span>'
        + '<span class="muted small">' + escapeHtml(sourceNames[r.source] || 'Library') + ' · ' + evidence + ' · ' + mb(r.bytes) + '</span></label></div>';
    }).join('');
    moreImports.hidden = rows.length <= shown;
    moreImports.textContent = 'Show ' + Math.min(36, Math.max(0, rows.length - shown)) + ' more';
    selection();
  }
  function showReview(groups, reset = false) {
    importGroups = groups.filter(g => g.review);
    const previous = reset ? '' : importFilter.value;
    const older = importGroups.filter(g => g.reason !== 'import-uncertain');
    const total = older.reduce((n,g) => n + g.items.length, 0);
    const count = importGroups.find(g => g.reason === 'import-uncertain')?.items.length || 0;
    $c('cl-import-actions').hidden = !(count || total);
    importFilter.innerHTML = (count ? '<option value="import-uncertain">Needs your decision (' + count + ')</option>' : '') +
      (total ? '<option value="all">Other suggestions (' + total + ')</option>' : '') +
      older.map(g => '<option value=' + q(g.reason) + '>' + escapeHtml(g.label) + ' (' + g.items.length + ')</option>').join('');
    if ([...importFilter.options].some(o => o.value === previous)) importFilter.value = previous;
    renderImports();
  }
  importFilter.onchange = () => { chosenImports.clear(); shown = 36; imports.scrollTop = 0; renderImports(); };
  async function heldPreview(r) {
    $c('cl-preview-title').textContent = r.originalFilename || r.name || 'File preview';
    const body = $c('cl-preview-body');
    const preview = document.createElement(r.kind === 'document' ? 'pre' : 'img');
    body.replaceChildren(preview);
    $c('cl-preview').showModal();
    if (r.kind === 'document') {
      preview.textContent = 'Reading a local preview…';
      try {
        const data = await requestJson('/api/media/' + encodeURIComponent(r.id) + '/document-preview?compact=1');
        preview.textContent = data.chunks?.map(c => c.text).join(' ').slice(0,2000) || 'No readable text in the preview.';
      } catch (_) { preview.textContent = 'No text preview available.'; }
      if (/\.pdf$/i.test(r.originalFilename || r.name || '') && preview.isConnected) {
        const image = document.createElement('img'); image.id='cl-preview-img'; image.alt='First page';
        image.src = '/api/thumbnail/' + encodeURIComponent(r.id); image.onerror=()=>image.remove(); body.prepend(image);
      }
    } else {
      preview.id = 'cl-preview-img'; preview.alt = 'Image preview';
      preview.src = '/api/thumbnail/' + encodeURIComponent(r.id);
    }
  }
  imports.onclick = e => {
    const button = e.target.closest('.cl-import-preview');
    if (!button) return;
    const r = importRows[Number(button.dataset.preview)];
    if (r.held) heldPreview(r);
    else openLightbox(allItems.find(item => item.id === r.id) || {...r, size:r.bytes, docName:r.originalFilename});
  };
  imports.onchange = e => {
    if (!e.target.matches('input[type="checkbox"]')) return;
    if (e.target.checked) chosenImports.add(e.target.value); else chosenImports.delete(e.target.value);
    selection();
  };
  importAll.onchange = () => {
    chosenImports.clear();
    if (importAll.checked) for (const rec of importRows) chosenImports.add(rec.id);
    renderImports();
  };
  moreImports.onclick = () => { shown += 36; renderImports(); };
  function holdStatus() {
    $c('cl-legacy-hold').hidden = screenToggle.checked;
    $c('cl-hold-status').textContent = screenToggle.checked
      ? 'Review uncertain files here. Junk skips the Library and backup. Documents are checked on this PC. Your AI provider can check image previews within your budget.'
      : (hold.checked
      ? 'Held images stay on this PC, outside AI analysis and cloud backup.'
      : 'New Gmail images go to the Library. Earlier suggestions stay here.') + ' Screening can send image previews to your AI provider within your budget.';
  }
  const extras = $c('cl-filter-extras');
  extras.onchange = async () => {
    extras.disabled = true;
    try {
      const r = await post('/api/settings', { filterImportExtras: extras.checked });
      if (r.settings?.filterImportExtras !== extras.checked) throw Error('Please try again.');
    } catch (e) { extras.checked = !extras.checked; importResult.textContent = e.message; }
    finally { extras.disabled = false; }
  };
  screenToggle.onchange = async () => {
    screenToggle.disabled = true;
    try {
      const r = await post('/api/settings', {importScreening:screenToggle.checked});
      if (r.settings?.importScreening !== screenToggle.checked) throw Error('Please try again.');
      chosenImports.clear(); holdStatus(); showReview(importGroups,true); loadSkipped();
    } catch (e) { screenToggle.checked = !screenToggle.checked; holdStatus(); importResult.textContent = e.message; }
    finally { screenToggle.disabled = false; }
  };
  async function loadSkipped(offset = 0) {
    const seq = ++screenSequence;
    try {
      const data = await requestJson('/api/cleanup/skipped-imports?offset=' + offset);
      if (seq !== screenSequence) return;
      if (!data.items.length && data.total && offset) return loadSkipped(Math.max(0,offset-40));
      screenOffset = data.offset;
      skipped.hidden = !data.total && !skipped.open;
      $c('cl-skipped-count').textContent = ' · ' + data.total + ' total · ' + data.beforeDownload + ' before download';
      $c('cl-skip-back').hidden = !screenOffset;
      $c('cl-skip-next').hidden = screenOffset + data.items.length >= data.total;
      skipList.replaceChildren();
      for (const item of data.items) {
        const row = document.createElement('div'); row.className = 'cl-import-row';
        const info = document.createElement('div'); info.className = 'cl-import-info';
        const name = document.createElement('b'); name.dir = 'auto'; name.title = name.textContent = item.name;
        const why = document.createElement('span'); why.className = 'cl-import-why'; why.textContent = item.reason;
        const facts = document.createElement('span'); facts.className = 'muted small';
        facts.textContent = [sourceNames[item.source] || 'File',item.local ? 'On this PC' : 'At source',mb(item.size),new Date(item.at).toLocaleDateString()].join(' · ');
        info.append(name, why, facts); row.appendChild(info);
        if (item.local) {
          const preview = document.createElement('button'); preview.className='btn small'; preview.textContent='Preview';
          preview.onclick=()=>heldPreview(item); row.appendChild(preview);
        }
        const keep = document.createElement('button'); keep.className = 'btn small';
        keep.textContent = item.local ? 'Keep' : item.retry ? 'Cancel retry' : 'Import';
        keep.onclick=async()=>{
          keep.disabled=true;
          try {
            const answer=await post('/api/cleanup/recover-import',{id:item.id,cancel:!!item.retry});
            if (!answer.ok) throw Error(answer.error);
            $c('cl-skip-result').textContent = item.retry ? 'Further retries cancelled. An import already in progress can finish.' : answer.queued ? 'Queued for the next check of this source.' : 'Kept in your Library.';
            await loadSkipped(screenOffset);
            if (answer.restored && typeof loadItems==='function') loadItems(true);
          } catch(e) { keep.disabled=false; $c('cl-skip-result').textContent=e.message; }
        };
        row.appendChild(keep); skipList.appendChild(row);
      }
    } catch (_) { skipped.hidden = false; $c('cl-skip-result').textContent='Could not load skipped items. Choose Check again.'; }
  }
  $c('cl-skip-back').onclick=()=>loadSkipped(Math.max(0,screenOffset-40));
  $c('cl-skip-next').onclick=()=>loadSkipped(screenOffset+40);
  hold.onchange = async () => {
    hold.disabled = true;
    try {
      const r = await post('/api/settings', {gmailHoldJunk: hold.checked});
      if (r.settings?.gmailHoldJunk !== hold.checked) throw Error('Please try again.');
      holdStatus();
    } catch (e) { hold.checked = !hold.checked; $c('cl-hold-status').textContent = 'Could not save this setting. ' + e.message; }
    finally { hold.disabled = false; }
  };
  async function reviewAction(keep) {
    if (saving || !chosenImports.size) return;
    const skip = !keep && deciding();
    saving = true; selection(); imports.inert = true; moreImports.disabled = true;
    importResult.textContent = keep ? 'Keeping selected files…' : skip ? 'Skipping selected files…' : 'Moving selected files to Set aside…';
    try {
      const r = await post(keep ? '/api/cleanup/keep-imports' : skip ? '/api/cleanup/skip-imports' : '/api/cleanup/quarantine', {ids:[...chosenImports], reason:'import-review'});
      if (!r.ok) throw Error(r.error || 'Please check again.');
      chosenImports.clear();
      for (const item of r.failed || []) chosenImports.add(item.id);
      importResult.textContent = (keep ? r.kept + ' kept in your Library.' : skip ? r.skipped + ' skipped. Find them in Skipped imports.' : r.moved + ' moved to Set aside. You can restore them below.')
        + (r.failed?.length ? ' ' + r.failed.length + ' unchanged. ' + r.failed[0].error : '');
      await load();
      if (typeof loadItems === 'function') loadItems(true);
    } catch (e) { importResult.textContent = e.message; }
    finally { saving = false; imports.inert = false; moreImports.disabled = false; selection(); }
  }
  keepImports.onclick = () => reviewAction(true);
  asideImports.onclick = () => reviewAction(false);

  groupsEl.addEventListener("change", (e) => {
    const all = e.target.closest("input[data-all]");
    if (all) {
      const g = data.groups.find((x) => x.reason === all.dataset.all);
      for (const it of g.items) { if (all.checked) picked.add(it.id); else picked.delete(it.id); }
      renderGroups(); return;
    }
    const item = e.target.closest(".cl-item");
    if (!item) return;
    if (e.target.checked) picked.add(item.dataset.id); else picked.delete(item.dataset.id);
    item.classList.toggle("on", e.target.checked);
    bQuar.disabled = picked.size === 0;
    bQuar.textContent = picked.size ? "Set aside " + picked.size + " (" + mb(pickedBytes()) + ")" : "Set aside selected";
  });

  async function load() {
    summary.textContent = "Checking your library…";
    if (hold.disabled && !saving) await requestJson('/api/settings').then(r => {
      hold.checked = r.settings.gmailHoldJunk !== false;
      extras.checked = r.settings.filterImportExtras !== false;
      extras.disabled = false;
      screenToggle.checked = !!r.settings.importScreening;
      screenToggle.disabled = false;
      hold.disabled = false; holdStatus();
    }).catch(() => { $c('cl-hold-status').textContent = 'Could not read Gmail settings. Choose Check again.'; });
    // requestJson, so an error reply is an error here too, not a list with no groups.
    let fresh;
    try { fresh = await requestJson("/api/cleanup/suggest"); }
    catch (e) {
      summary.textContent = "Could not check the library.";
      // Suggestions already on screen stay; with none yet, say so where they would be.
      if (!data) showLoadError(groupsEl, "suggestions", load);
      return;
    }
    showReview(fresh.groups);
    loadSkipped();
    data = { ...fresh, groups: fresh.groups.filter(g => !g.review) };
    $c('cl-other').hidden = !data.groups.length;
    // Drop ticks for things that are no longer suggested.
    const live = new Set(); for (const g of data.groups) for (const it of g.items) live.add(it.id);
    for (const id of [...picked]) if (!live.has(id)) picked.delete(id);
    renderGroups();
    loadQuar();
  }

  async function loadQuar() {
    let qd = null;
    try { qd = await requestJson("/api/cleanup/list"); }
    catch (e) {
      $c('cl-quar').hidden = false;
      if (!quarList.querySelector(".cl-item")) showLoadError(quarList, "what was set aside", loadQuar);
      return;
    }
    $c('cl-quar').hidden = !qd.count;
    const available = new Set(qd.items.map(it => it.id));
    for (const id of pickedQ) if (!available.has(id)) pickedQ.delete(id);
    quarCount.textContent = qd.count + " item" + (qd.count === 1 ? "" : "s") + " · " + mb(qd.bytes);
    quarList.innerHTML = qd.count ? "<div class=" + q("cl-grid") + ">" + qd.items.map((it) =>
        "<label class=" + q("cl-item" + (pickedQ.has(it.id) ? " on" : "")) + " data-qid=" + q(it.id) + ">"
        + "<input type=" + q("checkbox") + " " + (pickedQ.has(it.id) ? "checked" : "") + ">"
        + thumb({ kind: it.kind, serve: "/quarantine/" + encodeURIComponent(it.filename) })
        + "<span class=" + q("cl-meta") + ">" + escapeHtml((it.chat || "").slice(0, 26)) + "<i>" + mb(it.bytes) + "</i></span>"
        + "</label>").join("") + "</div>"
      : "";
    const any = pickedQ.size > 0;
    bRestore.disabled = !any; bPurge.disabled = !any;
  }
  quarList.addEventListener("change", (e) => {
    const item = e.target.closest(".cl-item"); if (!item) return;
    if (e.target.checked) pickedQ.add(item.dataset.qid); else pickedQ.delete(item.dataset.qid);
    item.classList.toggle("on", e.target.checked);
    const any = pickedQ.size > 0; bRestore.disabled = !any; bPurge.disabled = !any;
  });

  // The engine can refuse an action (a duplicate scan is running, another
  // action has not finished) and can fail on single items. Both used to pass
  // silently: the ticks were cleared and nothing had happened. A refusal now
  // says why and leaves the ticks alone; items that failed are counted.
  const post = (url, body) => requestJson(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const leftOver = (r, what) => {
    if (!r || !r.failed || !r.failed.length) return;
    const why = r.failed[0] && (r.failed[0].error || r.failed[0].reason);
    alert(r.failed.length + " couldn’t be " + what + ". The rest were." + (why ? String.fromCharCode(10, 10) + why : ""));
  };

  bQuar.addEventListener("click", async () => {
    if (!picked.size) return;
    bQuar.disabled = true;
    let r;
    try { r = await post("/api/cleanup/quarantine", { ids: [...picked], reason: "chosen" }); }
    catch (e) { summary.textContent = "Nothing was set aside — " + e.message; bQuar.disabled = false; return; }
    picked.clear();
    leftOver(r, "set aside");
    load();
    if (typeof loadItems === "function") loadItems(true);
  });
  bRefresh.addEventListener("click", load);
  bRestore.addEventListener("click", async () => {
    if (!pickedQ.size) return;
    let r;
    try { r = await post("/api/cleanup/restore", { ids: [...pickedQ] }); }
    catch (e) { summary.textContent = "Nothing was brought back — " + e.message; return; }
    pickedQ.clear();
    leftOver(r, "brought back");
    load();
    if (typeof loadItems === "function") loadItems(true);
  });
  bPurge.addEventListener("click", async () => {
    if (!pickedQ.size) return;
    const n = pickedQ.size;
    if (!confirm("Delete " + n + " item" + (n === 1 ? "" : "s") + " forever?" + String.fromCharCode(10, 10) + "This cannot be undone.")) return;
    if (!confirm("Last check - really delete " + n + " forever?")) return;
    let r;
    try { r = await post("/api/cleanup/purge", { ids: [...pickedQ] }); }
    catch (e) { summary.textContent = "Nothing was deleted — " + e.message; return; }
    pickedQ.clear();
    leftOver(r, "deleted");
    loadQuar();
  });

  return { enter: load };
})();

/* ---------- Settings ---------- */
const $ = (id) => document.getElementById(id);

// Every simple setting is <input id="set-<key>">; the type says how to read it.
const FIELDS = {
  uiTheme: 'enum', uiLayout: 'enum', uiDensity: 'enum', uiStartView: 'enum',
  uiReduceMotion: 'bool', uiVideoPreview: 'bool', uiShowCaptions: 'bool',
  captureImages: 'bool', captureVideos: 'bool', captureVoice: 'bool', captureAudio: 'bool',
  captureDocuments: 'bool', captureStickers: 'bool',
  captureSent: 'bool', captureReceived: 'bool', captureGroups: 'bool', captureConversations: 'bool', backupConversations: 'bool',
  mirrorImages: 'bool', startWithWindows: 'bool', startMinimized: 'bool', closeToTray: 'bool',
  notifyArrivals: 'bool', notifyMessages: 'bool', notifyBackups: 'bool', notifySources: 'bool', notifyTasks: 'bool', notifyUpdates: 'bool', notifyStatus: 'bool',
  notifyOnProblem: 'bool', autoUpdate: 'bool',
  mediaRoot: 'text', cloudRoot: 'text', excludedChats: 'lines',
  port: 'int', downloadTimeoutSec: 'int', logMaxMB: 'int',
  autoImportHours: 'int',
  aiEnabled: 'bool', aiConsent: 'bool', aiAnalyseImages: 'bool', aiAnalyseChats: 'bool',
  aiAnalyseVideos: 'bool', aiAnalyseDocuments: 'bool', autoReadImportedDocuments: 'bool', aiVideoFrames: 'int', aiDocumentPages: 'int', aiOcrPages: 'int', aiResumeOnLaunch: 'bool', performanceMode: 'enum',
  aiTranscribeAudio: 'bool', aiTopics: 'bool', aiEmbeddings: 'bool', aiFinals: 'bool', aiSendDocumentText: 'bool',
  // aiMode is a menu and saves when it is changed, like every other menu here.
  aiProvider: 'text', aiModel: 'text', aiBaseUrl: 'text', aiMode: 'enum', aiMonthlyBudget: 'money',
  aiOpenaiApiMode: 'text', aiOpenaiReasoningEffort: 'text', aiOpenaiModelMode: 'text', aiOpenaiStrength: 'text',
  chatgptEnabled: 'bool', chatgptScanHours: 'int', chatgptUploads: 'bool', chatgptGenerated: 'bool', chatgptSearchChats: 'bool',
  geminiEnabled: 'bool', geminiScanHours: 'int',
  googlePhotosEnabled: 'bool', googlePhotosScanHours: 'interval',
};

const S = {
  open: $('open-settings'), modal: $('settings'), close: $('settings-close'),
  tabs: $('settabs'),
  conn: $('conn-status'), health: $('health-status'),
  limit: $('backfill-limit'), btnBackfill: $('btn-backfill'),
  backfillStatus: $('backfill-status'), progress: $('backfill-progress'), bar: $('backfill-bar'),
  pathStatus: $('path-status'), paths: $('paths'), storage: $('storage-table'),
  btnExport: $('btn-export'), exportStatus: $('export-status'),
  restartNote: $('restart-note'), version: $('version-line'),
  save: $('settings-save'), saveStatus: $('save-status'),
};

// The control for a setting: set-<key>, or the few that carry an id of their own.
const FIELD_IDS = { aiSendDocumentText: 'ai-send-document-text' };
function fieldEl(key) { return $('set-' + key) || (FIELD_IDS[key] ? $(FIELD_IDS[key]) : null); }
function readField(key, type) {
  const el = fieldEl(key);
  if (!el) return undefined;
  // A <select> filled from the network is empty until that answer arrives.
  // Saving in the meantime read '' off it and stored that — and an empty
  // aiProvider is not a harmless blank: the runner falls back to a different
  // preset than the one the model name belongs to, so every request goes to
  // the wrong endpoint and the whole library fails to sort, silently. An
  // unpopulated control has no opinion, so it says nothing rather than ''.
  if (el.tagName === 'SELECT' && el.options.length === 0) return undefined;
  if (type === 'bool') return el.checked;
  if (type === 'interval') return el.value ? Number(el.value) : undefined;
  if (type === 'int') { const n = parseInt(el.value, 10); return Number.isFinite(n) ? n : undefined; }
  // Money keeps its cents: 0.5 is fifty cents, not "no limit". Blank or junk says nothing.
  if (type === 'money') { const n = Dash2Pure.parseMoney(el.value); return n === null || Number.isNaN(n) ? undefined : n; }
  if (type === 'lines') return el.value.split('\n').map((x) => x.trim()).filter(Boolean);
  return el.value.trim();
}
function writeField(key, type, value) {
  const el = fieldEl(key);
  if (!el) return;
  if (type === 'bool') el.checked = !!value;
  else if (type === 'lines') el.value = (value || []).join('\n');
  else el.value = value === undefined || value === null ? '' : value;
}

let settingsOpener = null;
function resetSettingsScroll() {
  S.modal.querySelector('.modal-body').scrollTop = 0;
  S.tabs.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
function openSettings() {
  if (!S.modal.classList.contains('hidden')) return;
  settingsOpener = document.activeElement;
  S.modal.classList.remove('hidden');
  resetSettingsScroll();
  S.close.focus();
  loadSettings();
  showSettingsCards(S.tabs.querySelector('.active')?.dataset.t);
}
function showSettingsCards(tab) {
  for (const card of SourceCards) {
    if (tab === (card.pane || 'connection')) card.start();
    else card.stop();
  }
  if (tab === 'connection') fillSourceWhere();
}
// Typed boxes and picked folders wait for Save. This remembers which of them
// hold something that has not been saved, so that closing the dialog (the X,
// a click outside, Esc, Ctrl+K) cannot drop it without a word.
const settingsDirty = new Set();
const settingsTouched = new Set();   // changed on screen since the settings were last asked for
let closePrompt = false;       // the footer is asking: save, or discard?
let startupLoaded = null;      // 'Start with Windows' as the form was last filled
let restartWanted = false;     // something saved is waiting for capture to restart
const discardBtn = document.createElement('button');
discardBtn.type = 'button'; discardBtn.id = 'settings-discard'; discardBtn.className = 'btn hidden'; discardBtn.textContent = 'Discard';
S.save.parentNode.insertBefore(discardBtn, S.save);
discardBtn.addEventListener('click', () => closeSettings(true));
// Said beside the Save button on whichever tab is open, and kept there:
// folders, the port and the timeouts are only read when capture starts.
const restartPending = document.createElement('span');
restartPending.id = 'restart-pending'; restartPending.className = 'warn-text small hidden';
restartPending.append(document.createElement('span'), ' ');
const restartNow = document.createElement('button');
restartNow.type = 'button'; restartNow.className = 'btn small'; restartNow.textContent = 'Restart capture now';
restartPending.append(restartNow);
S.save.parentNode.insertBefore(restartPending, S.saveStatus && S.saveStatus.parentNode === S.save.parentNode ? S.saveStatus : S.save);
restartNow.addEventListener('click', () => restartCapture());
function showRestartPending(text) {
  restartPending.firstChild.textContent = text || '';
  restartPending.classList.toggle('hidden', !text);
}
// What the footer says when nothing else is being reported.
function restStatus() {
  if (!S.saveStatus) return;
  if (!settingsDirty.size) { S.saveStatus.textContent = ''; return; }
  S.saveStatus.innerHTML = '<span class="warn-text">' + (closePrompt ? 'You have unsaved changes. Save them, or discard them to close.' : 'Unsaved changes') + '</span>';
}
function showDirty() {
  const dirty = settingsDirty.size > 0;
  if (!dirty) closePrompt = false;
  const onAppearance = !!S.tabs.querySelector('[data-t="appearance"].active');
  S.save.classList.toggle('hidden', (onAppearance || !!S.tabs.querySelector('[data-t="mcp"].active')) && !dirty);
  S.save.textContent = dirty ? 'Save changes' : 'Save settings';
  const hint = document.getElementById('appearance-save-hint');
  if (hint) hint.classList.toggle('hidden', !onAppearance || dirty);
  discardBtn.classList.toggle('hidden', !(dirty && closePrompt));
  clearTimeout(savedFlash);
  restStatus();
}
function markDirty(...keys) {
  keys.forEach((k) => settingsDirty.add(k));
  showDirty();
}
function clearDirty(keys) {
  if (!settingsDirty.size) return;
  if (keys) keys.forEach((k) => settingsDirty.delete(k)); else settingsDirty.clear();
  showDirty();
}
// Answers false when the dialog stayed open to ask about unsaved changes.
function closeSettings(force) {
  if (S.modal.classList.contains('hidden')) return true;
  if (force !== true && settingsDirty.size) {
    closePrompt = true;
    showDirty();
    S.save.focus();
    return false;
  }
  // Home can launch the picker again before the saved settings finish loading.
  if (settingsDirty.has('cloudRoot')) $('set-cloudRoot').value = '';
  settingsDirty.clear();
  showDirty();
  const yiddishKey = $('yiddish-tools-key');
  if (yiddishKey) { yiddishKey.value = ''; $('btn-yiddish-tools-save').disabled = true; }
  S.modal.classList.add('hidden'); if (typeof SourceCards !== 'undefined') SourceCards.forEach((c) => c.stop()); const opener = settingsOpener; requestAnimationFrame(() => { if (opener?.isConnected && document.activeElement === document.body) opener.focus(); });
  return true;
}
// Ctrl+K closes Settings on its way to the search box (workspace.js). With
// unsaved changes the dialog stays open, so the shortcut has to stop here
// instead of moving the caret into a box behind it.
window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || String(e.key).toLowerCase() !== 'k') return;
  if (S.modal.classList.contains('hidden') || !settingsDirty.size) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  closeSettings();
}, true);
function openSettingsTab(name) {
  openSettings();
  const button = document.querySelector('#settabs [data-t="' + name + '"]');
  if (button) button.click();
}
S.modal.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab') return;
  const items = [...S.modal.querySelectorAll('button, input, select, textarea, a[href], [tabindex="0"]')].filter((el) => !el.disabled && el.getClientRects().length);
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});
S.open.addEventListener('click', openSettings);
S.close.addEventListener('click', closeSettings);

// A switch, a menu or a number applies the moment it is set, and says so; the
// footer Save is for the text you type and the folders you pick. Those are
// marked as unsaved until Save has run.
let savedFlash = null;
function flashSaved(text, failed = false) {
  if (!S.saveStatus) return;
  S.saveStatus.innerHTML = '<span class="' + (failed ? 'bad-text' : 'ok-text') + '">' + escapeHtml(text || 'Saved ✓') + '</span>';
  clearTimeout(savedFlash);
  if (!failed) savedFlash = setTimeout(restStatus, 3500);
}
const RESTART_TEXT = 'Saved. This is used after capture restarts.';
// The menus that wait for Save, and what AiModels.saved() calls them.
const AI_MENUS = { aiProvider: 'provider', aiOpenaiModelMode: 'modelMode', aiOpenaiApiMode: 'apiMode', aiOpenaiReasoningEffort: 'effort' };
S.modal.addEventListener('input', (e) => {
  const el = e.target;
  if (!el || !el.id || !el.id.startsWith('set-') || el.tagName === 'SELECT') return;
  const key = el.id.slice(4);
  const type = FIELDS[key];
  if (type) settingsTouched.add(key);
  if (key === 'cloudRoot') S.pathStatus.textContent = '';
  if ((type === 'text' || type === 'lines' || type === 'int' || type === 'money') && !settingsDirty.has(key)) { settingsDirty.add(key); showDirty(); }
});
S.modal.addEventListener('change', async (e) => {
  const el = e.target;
  if (!el || !el.id) return;
  // The document-text switch has its own id in the page; it saves like the
  // switches beside it.
  const key = Object.keys(FIELD_IDS).find((k) => FIELD_IDS[k] === el.id) || (el.id.startsWith('set-') ? el.id.slice(4) : '');
  const type = FIELDS[key];
  if (!type) return;
  settingsTouched.add(key);
  if (type === 'text' || type === 'lines') {
    // A menu that waits for Save, such as the AI provider. AI strength saves itself.
    if (el.tagName !== 'SELECT' || key === 'aiOpenaiStrength') return;
    const saved = window.AiModels?.saved();
    if (saved && saved[AI_MENUS[key]] === el.value) clearDirty([key]); else markDirty(key);
    return;
  }
  const v = readField(key, type);
  if (v === undefined) return;
  try {
    if (key === 'startWithWindows' && bridge) {
      // Windows has the last word: show what it answered, not what was asked.
      const now = await bridge.setStartup(v);
      if (appInfo) appInfo.startWithWindows = now;
      startupLoaded = now;
      if (now !== v) { el.checked = now; flashSaved('Windows did not accept that change. Starting with Windows is still ' + (now ? 'on' : 'off') + '.', true); return; }
    }
    const r = await requestJson('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [key]: v }) });
    if (window.Workspace) window.Workspace.applyPreferences(r.settings);
    if (settingsDirty.delete(key)) showDirty();
    if (r && r.restartRequired) { restartWanted = true; showRestartPending(RESTART_TEXT); }
    flashSaved('Saved ✓');
  } catch (err) { if (key.startsWith('ui') && window.Workspace) window.Workspace.applyPreferences({}); flashSaved('Could not save: ' + err.message, true); }
});
S.modal.addEventListener('click', (e) => { if (e.target === S.modal) closeSettings(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !S.modal.classList.contains('hidden')) closeSettings(); });

S.tabs.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b || b.hidden || b.disabled) return;
  [...S.tabs.children].forEach((c) => c.classList.toggle('active', c === b));
  document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== b.dataset.t));
  resetSettingsScroll();
  // Appearance saves by itself, so its Save button is hidden - unless a typed
  // change from another tab is still waiting.
  const onAppearance = b.dataset.t === 'appearance', dirty = settingsDirty.size > 0;
  S.save.classList.toggle('hidden', (onAppearance || b.dataset.t === 'mcp') && !dirty);
  const hint = document.getElementById('appearance-save-hint');
  if (hint) hint.classList.toggle('hidden', !onAppearance || dirty);
  showSettingsCards(b.dataset.t);
  if (b.dataset.t === 'storage') loadStorage();
  if (b.dataset.t === 'ai') { AI.loadSettingsTab(); if (typeof Chain !== 'undefined') Chain.refresh(true); }
});

const fmtBytes = (n) => {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return (n / Math.pow(1024, i)).toFixed(i ? 1 : 0) + ' ' + u[i];
};

// Whether the form has ever been filled from the saved settings. Until it
// has, its boxes are empty and its switches off, and saving it would write
// exactly that: capture switched off and the folders blank.
let settingsLoaded = false;
async function loadSettings() {
  settingsTouched.clear();
  // What is changed while this loads stays: the answer may be older than the change.
  const mine = (key) => settingsDirty.has(key) || settingsTouched.has(key);
  try {
    const d = await requestJson('/api/settings');
    for (const [key, type] of Object.entries(FIELDS)) if (!mine(key)) writeField(key, type, d.settings[key]);
    settingsLoaded = true;
    $('settings-load-error')?.remove();
    if (S.saveStatus.textContent === 'Could not load settings') S.saveStatus.textContent = '';
    window.AiModels?.setSaved({ provider: d.settings.aiProvider, model: d.settings.aiModel, modelMode: d.settings.aiOpenaiModelMode || 'manual', baseUrl: d.settings.aiBaseUrl, apiMode: d.settings.aiOpenaiApiMode || 'auto', effort: d.settings.aiOpenaiReasoningEffort || 'auto' });
    if (window.Workspace) window.Workspace.applyPreferences(Object.fromEntries(Object.entries(d.settings).filter(([key]) => !mine(key))));
    noteSettingsRestored(d.settings.settingsRestoredAt);
    S.limit.value = d.settings.backfillLimit;

    // A folder saved but not yet in use: capture reads folders when it starts.
    const trimmed = (v) => String(v || '').trim();
    const waiting = (d.effectiveCloudRoot !== undefined && trimmed(d.settings.cloudRoot) !== trimmed(d.effectiveCloudRoot))
      || (d.effectiveMediaRoot !== undefined && !!trimmed(d.settings.mediaRoot) && trimmed(d.settings.mediaRoot) !== trimmed(d.effectiveMediaRoot));
    if (waiting) { restartWanted = true; showRestartPending('Saved. The new folder is used after capture restarts.'); }
    else if (!restartWanted) showRestartPending('');
    if (!mine('cloudRoot')) S.pathStatus.textContent = '';

    const p = d.paths;
    S.paths.innerHTML = [
      ['App data folder', p.home], ['Images', p.images], ['Legacy video folder', p.videos], ['Files', p.files],
      ['Message database', p.data], ['Settings file', p.settingsFile], ['Log file', p.log],
      ['WhatsApp link', p.auth], ['ChatGPT sign-in', p.chatgptProfile || '—'], ['Gemini sign-in', p.geminiProfile || '—'],
      ['Google Photos sign-in', p.googlePhotosProfile || '—'],
      ['Cloud copies', d.settings.cloudRoot ? d.settings.cloudRoot + ' (' + cloudLayoutLabel(d.settings.cloudLayout) + ')' : 'no cloud folder set'],
      ['Dashboard address', 'http://localhost:' + d.port],
    ].map(([k, v]) => `<tr><td class="k">${k}</td><td class="v">${escapeHtml(v)}</td></tr>`).join('');

    // 'Start with Windows': Windows itself when the app can ask it, else the
    // saved setting (kept in step by the app). The app details are read once.
    let startup = !!d.settings.startWithWindows;
    if (bridge && typeof bridge.getStartup === 'function') {
      try { const r = await bridge.getStartup(); if (r && typeof r.enabled === 'boolean') startup = r.enabled; } catch (_) {}
    }
    if (!mine('startWithWindows')) {
      writeField('startWithWindows', 'bool', startup);
      startupLoaded = startup;
      if (appInfo) appInfo.startWithWindows = startup;
    }
    if (bridge && !appInfo) appInfo = await bridge.info();
    if (appInfo && bridge?.updateStatus) {
      await refreshUpdateStatus();
    } else if (appInfo) {
      S.version.textContent = `Version ${appInfo.version}${appInfo.packaged ? '' : ' (running from source)'}`;
    } else {
      S.version.textContent = 'Running in a browser — bridge features are in the app window.';
    }
    showDirty();
  } catch (e) {
    S.saveStatus.textContent = 'Could not load settings';
    // Said at the top of the dialog too, with a way to ask again, since the
    // form below is not filled in and should not be trusted.
    if (settingsLoaded) return;
    let box = $('settings-load-error');
    if (!box) { box = document.createElement('div'); box.id = 'settings-load-error'; S.modal.querySelector('.modal-body')?.prepend(box); }
    showLoadError(box, 'your settings', loadSettings);
  }
}

async function loadStorage() {
  S.storage.innerHTML = '<tr><td class="k">Measuring…</td><td class="v"></td></tr>';
  try {
    const s = await (await fetch('/api/storage')).json();
    let src = null;
    try { src = await (await fetch('/api/sources/summary')).json(); } catch (e) {}
    const per = (k, label) => src && src[k] ? [label, `${fmtBytes(src[k].bytes)} · ${src[k].count} ${['gmail','googlephotos','pcloud','dropbox','googledrive'].includes(k) ? 'files' : 'photos'}`] : null;
    S.storage.innerHTML = [
      ['Images', `${fmtBytes(s.images.bytes)} · ${s.images.files} files`],
      per('whatsapp', '   from WhatsApp'), per('chatgpt', '   from ChatGPT'), per('gemini', '   from Gemini'),
      per('keyphone', 'Phone photos'),
      ['Videos', `${fmtBytes(s.videos.bytes)} · ${s.videos.files} files${s.videos.cloud ? ' (cloud folder)' : ''}`],
      per('googlephotos', 'Google Photos (photos and videos)'),
      per('gmail','Gmail attachments'),
      per('pcloud','pCloud imports'), per('googledrive','Google Drive'), per('dropbox','Dropbox'),
      ['Voice, audio, documents', `${fmtBytes(s.files.bytes)} · ${s.files.files} files`],
      ['Messages & index', fmtBytes(s.data.bytes)],
      ['Total', fmtBytes(s.total)],
    ].filter(Boolean).map(([k, v]) => `<tr><td class="k">${escapeHtml(k)}</td><td class="v">${escapeHtml(v)}</td></tr>`).join('');
  } catch (e) { S.storage.innerHTML = '<tr><td class="k">Could not measure</td><td class="v"></td></tr>'; }
}

S.save.addEventListener('click', async () => {
  if (window.AiModels && !window.AiModels.canSave()) { flashSaved('Test the selected model first, or keep the current model.', true); return; }
  if (!settingsLoaded) {
    // The form never received the saved values (the engine was not answering
    // when Settings opened). Try once more; save only what was really loaded.
    await loadSettings();
    flashSaved(settingsLoaded ? 'Your settings have only now loaded. Check them, then save again.' : 'Nothing was saved: the settings could not be loaded. Try again in a moment.', true);
    return;
  }
  S.saveStatus.textContent = 'Saving…';
  const body = { backfillLimit: parseInt(S.limit.value, 10) || 400 };
  for (const [key, type] of Object.entries(FIELDS)) {
    const v = readField(key, type);
    if (v !== undefined) body[key] = v;
  }
  const closing = closePrompt;
  try {
    // Windows is told only about a real change: writing back the value the
    // form was filled with could undo a change made elsewhere.
    if (bridge && typeof body.startWithWindows === 'boolean' && body.startWithWindows !== startupLoaded) {
      const now = await bridge.setStartup(body.startWithWindows);
      if (typeof now === 'boolean') {
        startupLoaded = now;
        if (appInfo) appInfo.startWithWindows = now;
        if (now !== body.startWithWindows) { writeField('startWithWindows', 'bool', now); body.startWithWindows = now; }
      }
    } else if (bridge) delete body.startWithWindows;
    const r = await requestJson('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    window.AiModels?.setSaved({ provider: r.settings.aiProvider, model: r.settings.aiModel, modelMode: r.settings.aiOpenaiModelMode || 'manual', baseUrl: r.settings.aiBaseUrl, apiMode: r.settings.aiOpenaiApiMode || 'auto', effort: r.settings.aiOpenaiReasoningEffort || 'auto' });
    if (r.settings.aiOpenaiModelMode === 'auto') window.AiModels?.refreshAutoSummary();
    clearDirty();
    if (r.restartRequired) { restartWanted = true; showRestartPending(RESTART_TEXT); }
    flashSaved('Saved ✓');
    // Saved from the 'unsaved changes' question: now the dialog can close.
    if (closing) closeSettings(true);
  } catch (e) { flashSaved('Could not save: ' + e.message, true); }
});

/* ---------- Folder pickers ---------- */
async function pickInto(inputId, title) {
  const el = $(inputId);
  if (!bridge) { el.focus(); return; }
  const dir = await bridge.pickFolder({ title, defaultPath: el.value || undefined });
  // A picked folder waits for Save like a typed one, and is marked as unsaved.
  if (dir && dir !== el.value) { el.value = dir; el.dispatchEvent(new Event('input', { bubbles: true })); }
}
$('btn-browse-media').addEventListener('click', () => pickInto('set-mediaRoot', 'Where should media be saved?'));
$('btn-browse-cloud').addEventListener('click', () => pickInto('set-cloudRoot', 'Choose your cloud folder'));
$('btn-open-media').addEventListener('click', async () => {
  const target = $('set-mediaRoot').value.trim() || (appInfo && appInfo.paths.images);
  if (bridge && target) bridge.openPath(target);
});
$('btn-checkpath').addEventListener('click', async () => {
  const value = $('set-cloudRoot').value.trim();
  if (!value) { S.pathStatus.innerHTML = '<span class="muted">No cloud folder set.</span>'; return; }
  S.pathStatus.textContent = 'Checking…';
  try {
    const r = await (await fetch('/api/check-path', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: value }) })).json();
    S.pathStatus.innerHTML = `<span class="${r.writable ? 'ok-text' : 'bad-text'}">${escapeHtml(r.message)}</span>`;
  } catch (e) { S.pathStatus.textContent = 'Check failed'; }
});

/* ---------- Connection actions ---------- */
$('btn-reconnect').addEventListener('click', async () => {
  S.conn.textContent = 'Reconnecting…';
  try { await fetch('/api/reconnect', { method: 'POST' }); } catch (e) {}
});
$('btn-unlink').addEventListener('click', async () => {
  if (!confirm('Unlink this PC from WhatsApp?\n\nYour saved photos, videos and messages stay exactly where they are. You will need to scan a QR code again to keep capturing.')) return;
  const b = $('btn-unlink');
  b.disabled = true;      // one unlink at a time: a second click started a second client
  S.conn.textContent = 'Unlinking…';
  try {
    const r = await requestJson('/api/unlink', { method: 'POST', timeoutMs: 60000 });
    // The phone was not told (WhatsApp was not reachable): the PC still shows there.
    if (r && r.phoneTold === false) alert('Unlinked on this PC.\n\nWhatsApp could not be told, so the phone may still list this PC. Remove it there too: WhatsApp > Settings > Linked devices.');
  } catch (e) {
    S.conn.textContent = 'Could not unlink: ' + e.message;
  } finally {
    // Once a new QR code is up there is nothing left to unlink; until then the
    // state poll redraws this line anyway.
    setTimeout(() => { b.disabled = false; }, 5000);
  }
});

/* ---------- App actions ---------- */
$('btn-open-logs').addEventListener('click', async () => {
  if (!bridge) return;
  const info = appInfo || (appInfo = await bridge.info());
  bridge.openPath(info.paths.logs);
});
$('btn-copy-diag').addEventListener('click', async () => {
  if (!bridge) return;
  try {
    await bridge.copyDiagnostics();
    S.restartNote.textContent = 'Diagnostic report copied to the clipboard — paste it into an email.';
  } catch (e) { S.restartNote.textContent = 'The diagnostic report could not be made. Open the logs folder instead.'; }
});
// Also offered beside Save when a saved change only applies after a restart.
async function restartCapture() {
  if (!confirm('Restart the capture engine? It reconnects using your saved link (no re-scan).')) return;
  S.restartNote.textContent = 'Restarting… the dashboard reconnects in a few seconds.';
  showRestartPending('');
  restartWanted = false;
  restartingUntil = Date.now() + 30000;
  if (bridge) bridge.restart();
  else { try { await fetch('/api/restart', { method: 'POST' }); } catch (e) {} }
}
$('btn-restart').addEventListener('click', restartCapture);
$('btn-remove-samples').addEventListener('click', async () => {
  try {
    const r = await (await fetch('/api/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ all: false }) })).json();
    S.saveStatus.innerHTML = `<span class="ok-text">Removed ${r.removed} sample(s)</span>`;
    loadItems(true);
    setTimeout(() => { S.saveStatus.textContent = ''; }, 2500);
  } catch (e) {}
});

/* ---------- History import ----------
   Drawn from the regular state check, so an import started from the tray, by
   the schedule or from another window shows here too, and can be stopped. */
let backfillWasRunning = null;   // the import state at the previous check
let backfillStopping = false;
const btnBackfillStop = $('btn-backfill-stop');
S.btnBackfill.addEventListener('click', async () => {
  S.btnBackfill.disabled = true;
  S.backfillStatus.textContent = 'Starting…';
  try {
    const r = await (await fetch('/api/backfill', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ limit: parseInt(S.limit.value, 10) || undefined }) })).json();
    if (!r.ok) { S.backfillStatus.textContent = r.message || 'Could not start'; S.btnBackfill.disabled = false; return; }
    S.progress.classList.remove('hidden');
    backfillWasRunning = true;
    watchBackfill();
  } catch (e) { S.backfillStatus.textContent = 'Failed to start'; S.btnBackfill.disabled = false; }
});
if (btnBackfillStop) btnBackfillStop.addEventListener('click', async () => {
  btnBackfillStop.disabled = true;
  backfillStopping = true;
  S.backfillStatus.textContent = 'Stopping after the current chat…';
  try {
    const r = await requestJson('/api/backfill/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (r.message) S.backfillStatus.textContent = r.message;
  } catch (e) {
    backfillStopping = false;
    btnBackfillStop.disabled = false;
    S.backfillStatus.innerHTML = `<span class="bad-text">${escapeHtml('Could not stop the import: ' + e.message)}</span>`;
  }
  loadState();
});

function renderBackfill(bf) {
  if (!bf) return;
  if (bf.running) {
    const pct = bf.totalChats ? Math.round((bf.doneChats / bf.totalChats) * 100) : 0;
    S.progress.classList.remove('hidden');
    S.bar.style.width = pct + '%';
    S.btnBackfill.disabled = true;
    if (btnBackfillStop) { btnBackfillStop.classList.remove('hidden'); btnBackfillStop.disabled = backfillStopping; }
    S.backfillStatus.textContent = backfillStopping ? 'Stopping after the current chat…'
      : `Scanning chats ${bf.doneChats || 0}/${bf.totalChats || 0} · ${bf.saved || 0} new items found`;
  } else {
    if (btnBackfillStop) btnBackfillStop.classList.add('hidden');
    backfillStopping = false;
    // Said once, when an import that was running here has just ended.
    if (backfillWasRunning === true) {
      S.bar.style.width = '100%';
      if (bf.error) S.backfillStatus.innerHTML = `<span class="bad-text">${escapeHtml(bf.error)}</span>`;
      else if (bf.cancelled) S.backfillStatus.textContent = `Stopped. ${bf.saved || 0} item(s) were imported from ${bf.doneChats || 0} of ${bf.totalChats || 0} chats, and are kept.`;
      else if (!bf.finishedAt) S.backfillStatus.innerHTML = '<span class="bad-text">Import was interrupted. Click “Import history now” to continue.</span>';
      else S.backfillStatus.innerHTML = `<span class="ok-text">Done — imported ${bf.saved} item(s) from ${bf.totalChats} chats${bf.skipped ? `, ${bf.skipped} skipped (mostly media WhatsApp no longer stores)` : ''}.</span>`;
    }
    if (backfillWasRunning !== null) S.btnBackfill.disabled = false;
  }
  backfillWasRunning = !!bf.running;
}

// While the import pane is open and an import runs, look a little more often
// than the regular check so the bar moves smoothly.
let backfillPoll = null;
function watchBackfill() {
  if (backfillPoll) clearInterval(backfillPoll);
  backfillPoll = setInterval(() => {
    if (backfillWasRunning === false) { clearInterval(backfillPoll); backfillPoll = null; return; }
    if (document.hidden || S.modal.classList.contains('hidden') || document.querySelector('[data-pane="history"]').classList.contains('hidden')) return;
    loadState();
  }, 1500);
}

/* ---------- Catching up and names ---------- */
(function bindSyncButtons() {
  const cu = $('btn-catchup'), sc = $('btn-sync-contacts'), out = $('sync-status');
  if (!cu || !sc) return;
  // The copy of conversations in the cloud folder: when it was last made, and a button to make one now.
  const ab = $('btn-archive-backup'), abOut = $('archive-backup-status');
  const showArchiveBackup = async () => {
    if (!abOut) return;
    try {
      const s = await requestJson('/api/archive-backup');
      abOut.textContent = !s.configured ? 'Choose a cloud folder first (Settings → Where).'
        : s.running ? 'Copying…'
        : s.lastError ? 'Last attempt: ' + s.lastError
        : s.lastAt ? 'Last copied ' + new Date(s.lastAt).toLocaleString() + ' · ' + s.dir
        : s.enabled ? 'No copy yet. The first one is made within half an hour, or press Copy now.' : 'Not copied. Switch it on and save, or press Copy now for a single copy.';
    } catch (e) { abOut.textContent = ''; }
  };
  if (ab) {
    ab.addEventListener('click', async () => {
      ab.disabled = true; abOut.textContent = 'Copying conversations and the index…';
      const send = (force) => requestJson('/api/archive-backup/run', { timeoutMs: 30 * 60000, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force }) });
      try { await send(false); await showArchiveBackup(); }
      catch (e) {
        if (/much larger/.test(e.message) && confirm(e.message + String.fromCharCode(10, 10) + 'Replace the copy in the cloud folder with this PC\'s archive? The copy it replaces is kept as "previous".')) {
          try { await send(true); await showArchiveBackup(); } catch (e2) { abOut.textContent = e2.message; }
        } else abOut.textContent = e.message;
      }
      ab.disabled = false;
    });
    document.querySelectorAll('[data-settings-tab], #open-settings, .settabs button').forEach((b) => b.addEventListener('click', () => setTimeout(showArchiveBackup, 400)));
    showArchiveBackup();
  }
  cu.addEventListener('click', async () => {
    cu.disabled = true; out.textContent = 'Checking every chat that moved…';
    try {
      const r = await requestJson('/api/chats/sync', { timeoutMs: 30 * 60000, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      out.textContent = r.ok ? `${r.chats} chats checked — ${r.newMessages || 0} messages and ${r.newMedia || 0} files were missing and are now saved.` : (r.error || 'Could not catch up');
      if (r.ok && (r.newMessages || r.newMedia)) loadItems(true);
    } catch (e) { out.textContent = e.message; }
    cu.disabled = false;
  });
  sc.addEventListener('click', async () => {
    sc.disabled = true; out.textContent = 'Reading the address book from the phone…';
    try {
      const r = await requestJson('/api/contacts/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      out.textContent = r.ok ? `${r.names} names on file. Chats and group messages now show them.` : (r.error || 'Could not read the address book');
      if (r.ok && currentView === 'convo') Convo.refreshChats();
    } catch (e) { out.textContent = e.message; }
    sc.disabled = false;
  });
})();

/* ---------- Export transcript ---------- */
S.btnExport.addEventListener('click', async () => {
  S.btnExport.disabled = true; S.exportStatus.textContent = 'Exporting…';
  try {
    const r = await (await fetch('/api/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    S.exportStatus.innerHTML = r.ok
      ? `<span class="ok-text">Saved ${r.messages} messages from ${r.chats} chats →</span> <span class="small">${escapeHtml(r.dir)}</span>`
      : `<span class="bad-text">${escapeHtml(r.error || 'failed')}</span>`;
    if (r.ok && bridge) bridge.openPath(r.dir);
  } catch (e) { S.exportStatus.textContent = 'Export failed'; }
  S.btnExport.disabled = false;
});

/* ---------- Connection + health summary ---------- */
const healthBanner = $('health-banner');
let healthDismissed = false;    // 'Capture may be broken', until downloads work again
let storageDismissed = false;   // 'New files cannot be saved', until saving works again
let listDismissed = '';         // what was said about the list of saved files, until it is whole again
let healthShowing = '';         // which of these the banner holds
$('health-dismiss').addEventListener('click', () => {
  if (healthShowing === 'storage') storageDismissed = true;
  else if (healthShowing === 'list') listDismissed = $('health-text').textContent;
  else if (healthShowing === 'restored') {
    restoredSeen = restoredAt;
    try { localStorage.setItem(RESTORED_KEY, String(restoredAt)); } catch (_) {}
  } else healthDismissed = true;
  healthBanner.classList.add('hidden');
});
// settings.json was unusable and its backup copy took over, which may miss the
// last change. Said for a week, until it is dismissed.
const RESTORED_KEY = 'wb-settings-restored-seen';
let restoredAt = 0, restoredSeen = 0;
try { restoredSeen = Number(localStorage.getItem(RESTORED_KEY)) || 0; } catch (_) {}
function noteSettingsRestored(at) {
  restoredAt = Number(at) || 0;
  if (lastStateSeen) updateConn(lastStateSeen);
}
$('health-update').addEventListener('click', () => { if (bridge) bridge.checkUpdates(); });

// The media folder is full, gone or refusing writes: new files are being lost.
function storageLine(h) {
  return 'New files cannot be saved: ' + (h.storageError || h.lastStorageError || 'the media folder could not be written to.').replace(/\.?$/, '.')
    + ' Free up disk space or check the media folder in Settings.';
}
// Written only when the words change, so a screen reader announces the banner once.
function setHealthText(text) { const el = $('health-text'); if (el.textContent !== text) el.textContent = text; }
function updateConn(s) {
  if (S.conn) {
    const disabled = !!s.link?.disabled;
    $('btn-reconnect').hidden = disabled || (s.status === 'qr' && !!s.qr);
    $('btn-unlink').hidden = $('unlink-note').hidden = disabled || s.status === 'qr';
    if (disabled) S.conn.textContent = 'WhatsApp linking is off in this session.';
    else if (s.status === 'ready') S.conn.innerHTML = `<span class="ok-text">● Linked${s.me ? ' as ' + escapeHtml(s.me) : ''}</span> · ${s.counts.images} images · ${s.counts.videos} videos saved`;
    else if (s.status === 'qr') S.conn.textContent = s.qr ? 'Ready to link your phone.' : 'Waiting for a QR code…';
    else if (s.needsRelink) S.conn.textContent = 'Your phone was unlinked. Reconnect to get a new code.';
    else S.conn.textContent = s.status === 'starting' ? 'Connecting to WhatsApp…'
      : s.status === 'authenticated' ? 'Signed in, waiting for sync…'
      : s.status === 'disconnected' ? 'Disconnected, reconnecting by itself'
      : 'Could not connect' + (s.lastError ? ': ' + s.lastError : '');
  }
  const h = s.health;
  const storageFailing = !!(h && h.storageOk === false);
  if (S.health && h) {
    S.health.hidden = !!s.link?.disabled && h.ok && !storageFailing;
    S.health.innerHTML = storageFailing ? `<span class="bad-text">${escapeHtml(storageLine(h))}</span>`
      : h.ok && s.status === 'ready'
      ? `Downloads working${h.lastCaptureAt ? ' · last saved ' + new Date(h.lastCaptureAt).toLocaleString() : ''}`
      : h.ok ? 'Capture is waiting for WhatsApp to connect. Saved files remain available.' : `<span class="bad-text">${h.consecutiveFailures} downloads failed in a row${h.lastError ? ' — ' + escapeHtml(h.lastError) : ''}</span>`;
  }
  if (!h) return;
  // Each problem re-arms its own Dismiss once it has gone away.
  if (!storageFailing) storageDismissed = false;
  if (h.ok) healthDismissed = false;
  const list = s.listProblem;
  if (!list) listDismissed = '';
  const update = $('health-update');
  if (storageFailing && !storageDismissed) {
    setHealthText(storageLine(h));
    if (update) update.classList.add('hidden');      // an update does not free disk space
    healthShowing = 'storage';
    healthBanner.classList.remove('hidden');
  } else if (list && list.text !== listDismissed && (list.unreadable || h.ok || healthDismissed)) {
    setHealthText(list.text);
    if (update) update.classList.add('hidden');
    healthShowing = 'list';
    healthBanner.classList.remove('hidden');
  } else if (!h.ok && !storageFailing && !healthDismissed) {
    setHealthText(`Capture may be broken - ${h.consecutiveFailures} downloads failed in a row. WhatsApp may have changed something.`);
    if (update) update.classList.remove('hidden');
    healthShowing = 'downloads';
    healthBanner.classList.remove('hidden');
  } else if (restoredAt > restoredSeen && Date.now() - restoredAt < 7 * 86400000) {
    setHealthText('Your settings were restored from the backup copy. Check the last thing you changed.');
    if (update) update.classList.add('hidden');
    healthShowing = 'restored';
    healthBanner.classList.remove('hidden');
  } else {
    healthBanner.classList.add('hidden');
    healthShowing = '';
  }
}

/* ---------- WhatsApp linking ----------
   Only show a code on request. Polls may replace it but never undo Link later.
   Remove the previous code when capture restarts or stops answering. */
let linkMode = 'idle';
function canLink(s) {
  return !s?.link?.disabled && !['ready', 'authenticated'].includes(s?.status);
}
function syncLinkPanel(s) {
  const pending = canLink(s) && s?.status === 'qr';
  const hasCode = pending && !!s.qr;
  $('btn-show-qr').hidden = !hasCode;
  $('status-qr').hidden = !hasCode;
  if (s && WZ.current === 'startup') WZ.showFinish(s);
  if (!canLink(s)) linkMode = 'idle';
  else if (pending && linkMode === 'idle') linkMode = 'later';
  const visible = linkMode !== 'idle';
  const expanded = linkMode === 'expanded';
  const focus = document.activeElement;
  const hadFocus = els.link.contains(focus);
  els.link.classList.toggle('hidden', !visible);
  const showCode = hasCode && expanded;
  els.qrwrap.hidden = $('link-guide').hidden = !showCode;
  if (!showCode) {
    if (els.qrwrap.firstChild) els.qrwrap.replaceChildren();
  } else if (els.qrwrap.firstChild?.getAttribute('src') !== s.qr) {
    const img = document.createElement('img');
    img.src = s.qr;
    img.alt = 'Scan this QR code with WhatsApp on your phone';
    els.qrwrap.replaceChildren(img);
  }
  if (!visible) {
    if (hadFocus) $('workspace-content').focus({ preventScroll: true });
    return;
  }
  els.link.classList.toggle('collapsed', !expanded);
  const toggle = $('link-toggle');
  toggle.setAttribute('aria-expanded', String(expanded));
  const label = expanded ? 'Link later' : hasCode ? 'Show QR code' : 'Link WhatsApp';
  if (toggle.textContent !== label) toggle.textContent = label;
  $('link-settings').hidden = !expanded || showCode;
  const title = expanded ? 'Link WhatsApp' : s ? 'WhatsApp isn’t linked' : 'Connection unavailable';
  if (els.linkTitle.textContent !== title) els.linkTitle.textContent = title;
  const status = $('link-status');
  const message = !expanded ? '' : showCode ? 'Keep WhatsBackUp open to save new items.'
    : pending || s?.status === 'starting' ? 'Waiting for a QR code…'
    : 'No QR code available. Check the connection or link later.';
  if (status.textContent !== message) status.textContent = message;
  if (focus === $('link-settings') && showCode) toggle.focus();
}
function openLinkPanel({ restarting = false } = {}) {
  if (!closeSettings()) return;
  setView('media');
  linkMode = 'expanded';
  syncLinkPanel(restarting ? { status: 'starting' } : stateFails ? null : lastStateSeen);
  requestAnimationFrame(() => {
    if (els.link.classList.contains('hidden')) return;
    els.link.scrollIntoView({ block: 'center' });
    els.linkTitle.focus({ preventScroll: true });
  });
}
function linkLater() {
  linkMode = 'later';
  syncLinkPanel(stateFails ? null : lastStateSeen);
}
$('btn-show-qr').addEventListener('click', () => openLinkPanel());
$('status-qr').addEventListener('click', () => openLinkPanel());
$('link-toggle').addEventListener('click', () => linkMode === 'expanded' ? linkLater() : openLinkPanel());
$('link-settings').addEventListener('click', () => openSettingsTab('connection'));

/* ---------- First run ---------- */
const WZ = {
  root: $('wizard'),
  history: [],
  current: null,
  step: (name) => document.querySelector(`.wz-step[data-step="${name}"]`),
  showFinish(s) {
    const link = canLink(s);
    $('wz-finish').textContent = link ? 'Link WhatsApp' : 'Open archive';
    $('wz-later').hidden = !link;
    $('wz-next').textContent = link ? 'Scan a code with your phone now, or link later from Library.'
      : s?.link?.disabled ? 'WhatsApp linking is off in this session. Add other sources in Settings.'
      : 'WhatsApp is signed in. You can change these options in Settings.';
  },
  show(name, push = true) {
    if (push && WZ.current && WZ.current !== name) WZ.history.push(WZ.current);
    WZ.current = name;
    const heading = WZ.step(name).querySelector('h1');
    for (const step of WZ.root.querySelectorAll('.wz-progress li')) {
      if (step.id === heading.getAttribute('aria-describedby')) step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
    }
    if (name === 'startup') WZ.showFinish(lastStateSeen);
    document.querySelectorAll('.wz-step').forEach(step => step.classList.toggle('hidden', step.dataset.step !== name));
    document.querySelectorAll('.wz-back').forEach(button => button.classList.toggle('hidden', !WZ.history.length));
    $('wizard-error').textContent = '';
    heading.before($('wizard-error'));
    WZ.root.classList.remove('hidden');
    WZ.root.scrollTop = 0;
    heading.focus({ preventScroll: true });
  },
  done() { WZ.current = null; WZ.root.classList.add('hidden'); },
};

async function maybeRunWizard() {
  let settings, effectiveMediaRoot;
  try { ({ settings, effectiveMediaRoot } = await requestJson('/api/settings')); } catch (_) { return; }
  if (settings.setupComplete) return;

  const mediaInput = $('wz-media-root');
  const cloudInput = $('wz-cloud-root');
  const custom = WZ.root.querySelector('[name="wz-loc"][value="custom"]');
  const mirror = $('wz-mirror');
  // A person can close setup after saving a step. Keep their previous choices.
  mediaInput.value = settings.mediaRoot || '';
  if (!settings.mediaRoot && effectiveMediaRoot) $('wz-default-path').textContent = effectiveMediaRoot;
  custom.checked = Boolean(settings.mediaRoot);
  WZ.root.querySelector('[name="wz-loc"][value="default"]').checked = !custom.checked;
  $('wz-custom-row').hidden = !custom.checked;
  cloudInput.value = settings.cloudRoot || '';
  $('wz-cloud-options').open = Boolean(cloudInput.value);
  mirror.checked = Boolean(settings.mirrorImages);
  mirror.disabled = !cloudInput.value.trim();
  $('wz-startup').checked = Boolean(settings.startWithWindows);
  $('wz-convos').checked = settings.captureConversations !== false;
  $('wz-browse-media').hidden = $('wz-browse-cloud').hidden = !bridge;

  const post = (url, body) => requestJson(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  // Keep the folder being checked and the folder being saved identical.
  // Serialize navigation, especially while an earlier archive is being copied.
  function action(id, work) {
    $(id).addEventListener('click', async () => {
      if (WZ.root.getAttribute('aria-busy') === 'true') return;
      const current = WZ.current;
      const controls = WZ.step(current).querySelectorAll('button:enabled, input:enabled');
      controls.forEach(control => { control.disabled = true; });
      if (id === 'wz-storage-next') $(id).textContent = 'Checking…';
      WZ.root.setAttribute('aria-busy', 'true');
      $('wizard-error').textContent = '';
      WZ.step(current).prepend($('wizard-error'));
      let invalid, focusAfter;
      try {
        focusAfter = await work();
      } catch (error) {
        $('wizard-error').textContent = error.message || 'This step could not finish. Try again.';
        invalid = error.field;
        WZ.root.scrollTop = 0;
      } finally {
        controls.forEach(control => { control.disabled = false; });
        if (id === 'wz-storage-next') $(id).textContent = 'Continue';
        mirror.disabled = !cloudInput.value.trim();
        $('wz-consent-next').disabled = !$('wz-consent').checked;
        WZ.root.removeAttribute('aria-busy');
        if (current === WZ.current) {
          if (invalid) {
            invalid.closest('.row').after($('wizard-error'));
            invalid.setAttribute('aria-invalid', 'true');
            invalid.setAttribute('aria-describedby', 'wizard-error');
            invalid.focus();
            $('wizard-error').scrollIntoView({ block:'nearest' });
          }
          else (focusAfter || $(id)).focus({ preventScroll: true });
        }
      }
    });
  }
  WZ.root.addEventListener('click', event => {
    if (event.target.closest('.wz-back') && WZ.history.length) WZ.show(WZ.history.pop(), false);
  });
  WZ.root.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return;
    const focusable = [...WZ.step(WZ.current).querySelectorAll('button:enabled, input:enabled:not([type=radio]), input[type=radio]:checked:enabled, summary')]
      .filter(item => item.getClientRects().length);
    const first = focusable[0], last = focusable.at(-1);
    if (!first) { event.preventDefault(); return; }
    if (event.shiftKey && (document.activeElement === first || document.activeElement.tagName === 'H1')) {
      event.preventDefault(); last.focus();
    } else if (last && !event.shiftKey && document.activeElement === last) {
      event.preventDefault(); first.focus();
    }
  });
  $('wz-consent').addEventListener('change', event => {
    $('wz-consent-next').disabled = !event.target.checked || WZ.root.getAttribute('aria-busy') === 'true';
  });
  action('wz-consent-next', async () => {
    if (!$('wz-consent').checked) return;
    if (bridge) appInfo = appInfo || await bridge.info();
    if (appInfo?.home) $('wz-default-path').textContent = appInfo.home + '\\media';
    await post('/api/settings', { consentAccepted: true });
    const old = appInfo?.oldInstall;
    if (!old) { WZ.show('storage'); return; }
    $('wz-found').innerHTML = `<b>${escapeHtml(old.path)}</b><br>
      ${old.images} images · ${old.records} gallery entries · ${old.messages} messages
      ${old.hasSession ? '· <span class="ok-text">WhatsApp link found</span>' : ''}`;
    WZ.show('import');
  });
  let archiveCopied = false;
  let replaceOffered = false;
  function importChoice(confirm) {
    replaceOffered = confirm;
    const copy = $('wz-import-go'), skip = $('wz-import-skip');
    copy.textContent = confirm ? 'Replace current archive' : 'Copy earlier archive';
    skip.textContent = confirm ? 'Keep current archive' : 'Skip import';
    copy.classList.toggle('danger', confirm);
    copy.classList.toggle('primary', !confirm);
    skip.classList.toggle('primary', confirm);
    // The action under the pointer must never turn into Replace.
    if (confirm) skip.before(copy);
    else { skip.after(copy); $('wz-import-status').textContent = ''; }
  }
  // Going back or skipping must never leave the next import pre-approved.
  WZ.step('import').querySelector('.wz-back').addEventListener('click', () => importChoice(false));
  $('wz-import-skip').addEventListener('click', () => { importChoice(false); WZ.show('storage'); });
  action('wz-import-go', async () => {
    const status = $('wz-import-status');
    if (!archiveCopied) {
      const replaceConfirmed = replaceOffered;
      importChoice(false);
      status.textContent = 'Copying your archive. Keep the app open.';
      const unsubscribe = bridge.onMigrateProgress?.(message => { status.textContent = `Copying ${message.step}…`; });
      try {
        const result = await bridge.migrate(replaceConfirmed ? { force: true } : undefined);
        status.textContent = '';
        if (result && result.needsConfirm) {
          // This PC already holds an archive. Show both sizes and make replacing
          // it a second, deliberate click; Skip is the safe way on.
          const ex = result.existing || {}, inc = result.incoming || {};
          const counts = data => `${Number(data.records || 0).toLocaleString()} entries · ${Number(data.messages || 0).toLocaleString()} messages`;
          status.innerHTML = `<b>This PC</b> · ${counts(ex)}<br><b>Earlier archive</b> · ${counts(inc)}<br>`
            + '<span class="warn-text">Importing replaces the archive on this PC. We’ll keep a copy of its data first.</span>';
          importChoice(true);
          return $('wz-import-skip');
        }
        if (!result.ok) throw new Error(result.message);
        archiveCopied = true;
        $('wz-import-skip').hidden = true;
        WZ.step('import').querySelector('.wz-back').hidden = true;
        $('wz-import-go').textContent = 'Open archive';
        if (result.complete === false) {
          status.textContent = result.message || 'Some items did not copy. Keep your earlier archive.';
          return;
        }
      } finally {
        unsubscribe?.();
      }
    }
    // The desktop shell restarts the engine after copying. Reload only once the
    // imported archive is being served, and never repeat a successful copy.
    status.textContent = 'Your archive was copied. Opening it…';
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        const info = await requestJson('/api/settings', { signal: AbortSignal.timeout(1500) });
        if (info.settings.setupComplete) { location.reload(); return; }
      } catch (_) { /* The local engine may still be starting. */ }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    status.textContent = 'Your archive was copied. Choose Open archive to try again, or reopen WhatsBackUp.';
  });

  WZ.root.querySelectorAll('[name="wz-loc"]').forEach(radio => radio.addEventListener('change', () => {
    $('wz-custom-row').hidden = !custom.checked;
    clearPathError();
  }));
  function clearPathError() {
    $('wizard-error').textContent = '';
    for (const field of [mediaInput, cloudInput]) {
      field.removeAttribute('aria-invalid');
      field.removeAttribute('aria-describedby');
    }
  }
  mediaInput.addEventListener('input', clearPathError);
  cloudInput.addEventListener('input', clearPathError);
  cloudInput.addEventListener('input', () => {
    mirror.disabled = !cloudInput.value.trim();
    if (mirror.disabled) mirror.checked = false;
  });
  action('wz-browse-media', async () => {
    const dir = await bridge.pickFolder({ title: 'Choose your media folder' });
    if (dir) { mediaInput.value = dir; clearPathError(); }
  });
  action('wz-browse-cloud', async () => {
    const dir = await bridge.pickFolder({ title: 'Choose your cloud folder' });
    if (dir) { cloudInput.value = dir; clearPathError(); }
  });
  async function checkFolder(input, label, sub) {
    try {
      const result = await post('/api/check-path', { path: input.value.trim(), sub });
      if (!result.writable) throw new Error(result.message);
    } catch (error) {
      if (input === cloudInput) $('wz-cloud-options').open = true;
      throw Object.assign(new Error(`Check the ${label} folder. ${error.message}`), { field: input });
    }
  }
  action('wz-storage-next', async () => {
    const mediaRoot = custom.checked ? mediaInput.value.trim() : '';
    const cloudRoot = cloudInput.value.trim();
    if (custom.checked) {
      if (!mediaRoot) throw Object.assign(new Error('Choose a media folder or use the WhatsBackUp folder.'), { field: mediaInput });
      await checkFolder(mediaInput, 'media', 'images');
    }
    if (cloudRoot) await checkFolder(cloudInput, 'cloud', 'Videos');
    await post('/api/settings', { mediaRoot, cloudRoot, mirrorImages: Boolean(cloudRoot) && mirror.checked });
    WZ.show('startup');
  });
  async function finish(link) {
    let startup = $('wz-startup').checked;
    if (bridge) {
      // Keep what Windows answered, so Settings shows the truth without a reload.
      const now = await bridge.setStartup(startup);
      if (typeof now === 'boolean') startup = now;
      if (appInfo) appInfo.startWithWindows = startup;
    }
    await post('/api/settings', {
      startWithWindows: startup, captureConversations: $('wz-convos').checked, setupComplete: true,
    });
    if (bridge) { restartingUntil = Date.now() + 30000; await bridge.restart(); } // The capture engine applies new folders on startup.
    WZ.done();
    if (link && canLink(lastStateSeen)) openLinkPanel({ restarting: !!bridge });
    else {
      if (canLink(lastStateSeen)) linkLater();
      requestAnimationFrame(() => $('workspace-content').focus());
    }
  }
  action('wz-finish', () => finish(!$('wz-later').hidden));
  action('wz-later', () => finish(false));
  WZ.show('welcome');
}

/* ---------- Open one media item in the lightbox (from a message bubble) ---------- */
function openSingleMedia(serve, kind) {
  const archived = allItems.find(record => record.serve === serve && record.kind === kind);
  if (archived) return openLightbox(archived);
  lightboxOpener = document.activeElement;
  lbId = null;
  els.lightbox.classList.remove('hidden');
  els.lbStage.innerHTML = '';
  // Branch on kind like the gallery lightbox does — a voice note or document is
  // served from /media/files and would render as a broken <img> ("unavailable")
  // even though the file is right there on disk.
  let el;
  if (kind === 'video') { el = document.createElement('video'); el.src = serve; el.controls = true; el.autoplay = true; el.playsInline = true; }
  else if (kind === 'voice' || kind === 'audio') { el = document.createElement('audio'); el.src = serve; el.controls = true; el.autoplay = true; }
  else if (kind === 'image' || kind === 'sticker') { el = document.createElement('img'); el.src = serve; }
  else {
    el = document.createElement('div');
    el.className = 'lb-file';
    el.innerHTML = `<div class="fileicon big">${KIND_ICON[kind] || '📎'}</div>
      <div class="filename">${escapeHtml(decodeURIComponent((serve || '').split('/').pop() || ''))}</div>`;
  }
  el.onerror = () => { if (el.isConnected) els.lbStage.innerHTML = '<div class="lb-unavailable">⚠ Media unavailable.</div>'; };
  els.lbStage.appendChild(el);
  els.lbMeta.innerHTML = `<a href="${serve}" download>⭳ Download</a>`;
  els.lbPrev.style.visibility = 'hidden';
  els.lbNext.style.visibility = 'hidden';
  els.lbClose.focus();
}

/* ---------- View switching (Media / Conversations) ---------- */
const V = {
  media: document.getElementById('view-media'),
  convo: document.getElementById('view-convo'),
  toggle: document.getElementById('viewtoggle'),
};
let currentView = 'media';
let viewChanges = 0;
V.toggle.addEventListener('click', (e) => {
  const view = e.target.closest('button')?.dataset.v;
  if (!view) return;
  if (view === 'media' && F.favorite) {
    F.favorite = false;
    render(allItems);
  }
  setView(view);
});
function setView(v) {
  if(v==='documents'){clearAll();F.kind='files';syncKindUi();render(allItems);v='media';}
  // Remember how far down the view being left was, so coming back lands there.
  const from = currentView;
  if (from !== v) {
    viewScroll[from] = window.scrollY;
    if (from === 'media') mediaAnchor = galleryAnchor();
  }
  currentView = v;
  viewChanges++;
  document.body.dataset.view = v;
  V.toggle.querySelectorAll('button[data-v]').forEach(button => {
    const active = button.dataset.v === v;
    button.classList.toggle('active', active);
    // A place to go, not a switch: the open view is the current page.
    if (active) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
    if (active && button.closest('details')) button.closest('details').open = true;
  });
  for (const name of ['overview', 'cleanup', 'status', 'search', 'topics', 'finals', 'news', 'keyphone']) {
    const el = document.getElementById('view-' + name);
    if (el) el.classList.toggle('hidden', v !== name);
  }
  V.media.classList.toggle('hidden', v !== 'media');
  V.convo.classList.toggle('hidden', v !== 'convo');
  if (from === 'convo' && v !== 'convo') Convo.leave();
  if (from === 'search' && v !== 'search') window.Find?.leave();
  if (v === 'keyphone' || from === 'keyphone') window.KeyphoneView?.setActive(v === 'keyphone');
  if (v === 'media') fillViewport();
  if (v === 'convo') Convo.enter();
  if (v === 'status' && typeof StatusView !== 'undefined') StatusView.enter();
  if (v === 'overview' && typeof Overview !== 'undefined') Overview.enter();
  if (v === 'overview' && typeof SourceOverview !== 'undefined') { if (lastStateSeen) SourceOverview.noteState(lastStateSeen); SourceOverview.refresh(); }
  if (v === 'cleanup' && typeof Cleanup !== 'undefined') Cleanup.enter();
  if (v === 'topics' && typeof Topics !== 'undefined') Topics.enter();
  if (v === 'finals' && typeof Finals !== 'undefined') Finals.enter();
  if (v === 'search' && typeof Search !== 'undefined') Search.enter();
  if (window.Workspace) window.Workspace.onView(v);
  // A different view opens where it was left; the same one again goes to the top.
  try {
    if (from !== v && v === 'media' && mediaAnchor) restoreGalleryAnchor(mediaAnchor);
    else window.scrollTo({ top: from !== v ? (viewScroll[v] || 0) : 0, behavior: 'instant' });
  } catch (_) {}
}

/* ---------- Conversations ---------- */
const Convo = (function () {
  const chatsEl = document.getElementById('chats');
  const searchEl = document.getElementById('convo-search');
  const headEl = document.getElementById('thread-head');
  const bodyEl = document.getElementById('thread-body');
  const initialBody = bodyEl.innerHTML, initialHead = headEl.innerHTML;
  const phone = createPhoneView(openRecipient, onSubmitted);
  const channels = document.getElementById('convo-channels');
  const narrow = window.matchMedia?.('(max-width: 700px)');
  const latestButton = document.getElementById('convo-latest');
  latestButton.onclick = () => {
    if (!activeChat) return;
    if (activeChat.focused) return openChat(activeChat);
    pinned = true;
    bodyEl.scrollTop = bodyEl.scrollHeight;
    latestButton.hidden = true;
  };
  const sourceMark = sms => sms
    ? '<svg class="source-mark source-text" role="img" aria-label="SMS" viewBox="0 0 24 24"><title>SMS</title><path d="M5 4h14a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-9l-6 4v-4a3 3 0 0 1-2-3V7a3 3 0 0 1 3-3Z"/><path d="M7 9h10M7 13h7"/></svg>'
    : '<svg class="source-mark source-wa" role="img" aria-label="WhatsApp" viewBox="0 0 24 24"><title>WhatsApp</title><path d="M7 20a10 10 0 1 0-3-3l-1 5z"/><path d="M8 7q-3 2 3 7t6 1l-3-2-1 1q-3-1-3-4l1-1-2-3Z"/></svg>';
  for (const key of ['sms', 'whatsapp']) channels.querySelector('[data-channel="' + key + '"]').insertAdjacentHTML('afterbegin', sourceMark(key === 'sms'));
  function receipt(m) {
    if (!m?.sms || !m.fromMe) return '';
    const delivered = m.delivery === 'delivered';
    const label = m.submitted ? 'Submitted to phone. Waiting for Sent.' :
      delivered ? 'Delivered' : m.delivery === 'sent' ? 'Sent' : 'In Sent. No delivery report.';
    const shape = m.submitted ? '<circle cx="10" cy="8" r="6"/><path d="M10 4v4l2 1"/>' :
      '<path d="m1.5 8 4 4 8-9"/>' + (delivered ? '<path d="m9 11 1.5 1.5L19 3"/>' : '');
    return '<span class="sms-check' + (delivered ? ' delivered' : '') + '" role="img" title="' + label + '" aria-label="' + label + '"><svg aria-hidden="true" viewBox="0 0 21 16">' + shape + '</svg></span>';
  }
  let channel = 'all', listRequest = 0;
  let activeChat = null;
  let oldestTs = null;
  let oldestId = null;      // (ts, id) cursor — ts alone loses rows cut mid-second by LIMIT
  let newestTs = 0;
  let canLoadOlder = false;
  let loading = false;
  const seenIds = new Set();  // the live poll asks ts >= newest, so dedupe by id
  // A thread is `ready` once a reply for the chat on screen has been drawn;
  // until then the older-page loader and the live poll leave it alone, so a
  // late answer for the chat before cannot land in this one.
  let ready = false;
  let polling = false, loadingNewer = false;
  // Whether the view sits at the newest message. Pictures that finish loading
  // above it push it down; while pinned, each one brings it back into view.
  let pinned = true;
  function resetThread() {
    latestButton.hidden = true;
    oldestTs = null; oldestId = null; newestTs = 0;
    canLoadOlder = false; ready = false; pinned = true;
    seenIds.clear();
  }
  let searchMode = false;

  const fmtT = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const TYPE_LABEL = { ptt: '🎤 voice note', audio: '🎵 audio', document: '📄 document', sticker: '🌟 sticker', location: '📍 location', vcard: '👤 contact', multi_vcard: '👤 contacts', call_log: '📞 call' };
  const prettyType = (t) => TYPE_LABEL[t] || `[${escapeHtml(t)}]`;
  function shortDay(ms) {
    const d = new Date(ms), n = new Date();
    if (d.toDateString() === n.toDateString()) return fmtT(ms);
    return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  }

  async function enter() { refreshTranscripts(); if (!searchMode) await loadChats(); }
  function openRecipient(person, stub) {
    clearTimeout(searchT2);
    ++listRequest;
    searchEl.value = project = '';
    searchMode = false;
    const known = lastChats.find(c => c.phoneNumber === person.number) ||
      lastChats.find(c => c.chatId === person.chatId && !c.phoneNumber);
    renderChats(known ? lastChats : [stub, ...lastChats.filter(c => !c.chatId.startsWith('sms:new:'))]);
    openChat(known || stub);
    [...chatsEl.children].find(x => x.classList.contains('active'))?.scrollIntoView({ block: 'nearest' });
    return !known;
  }
  function onSubmitted(number) {
    const here = $('sms-recipient').textContent === number;
    if (here) {
      searchEl.value = '';
      searchMode = false;
      pinned = true;
    }
    if (!searchMode) loadChats(null, here ? number : null);
  }
  function closeThread() {
    ++chatRequest;
    activeChat = null;
    $('view-convo').classList.remove('thread-open');
    phone.bind(null);
    resetThread();
    headEl.innerHTML = initialHead;
    bodyEl.innerHTML = initialBody;
    $('thread-topics').classList.add('hidden');
  }
  function leave(keepSms = false) {
    phone.clear(keepSms);
    // Only texts and names from a phone are released here. Without them the
    // list and the search stay, also a search that is still under way.
    if (!phone.hasData()) return;
    ++listRequest;
    clearTimeout(searchT2);
    if (!window.desktop?.keyphone || channel === 'whatsapp') return;
    if (activeChat?.sms) closeThread();
    lastChats = [];
    chatsEl.replaceChildren();
    chatsLoaded = false;
    searchEl.value = '';
    searchMode = false;
    $('convo-browse-options').hidden = true;
  }
  function changeChannel(next) {
    const id = activeChat?.chatId;
    clearTimeout(searchT2);
    leave(channel !== 'whatsapp' && next !== 'whatsapp');
    closeThread();
    chatsEl.replaceChildren();
    lastChats = [];
    chatsLoaded = false;
    channel = next;
    phone.channelUi(channel);
    project = '';
    sort = 'recent';
    if (sortSel) sortSel.value = sort;
    chatsEl.scrollTop = 0;
    searchEl.value = '';
    searchMode = false;
    $('convo-browse-options').hidden = true;
    if (currentView !== 'convo') { setView('convo'); return; }
    loadChats(id, null, true);
  }
  channels.addEventListener('click', event => {
    const next = event.target.closest('[data-channel]')?.dataset.channel;
    if (next && next !== channel) changeChannel(next);
  });
  document.addEventListener('visibilitychange', () => {
    if (currentView !== 'convo' || !window.desktop?.keyphone) return;
    if (document.hidden) leave(); else enter();
  });
  document.addEventListener('keydown', event => {
    if (currentView !== 'convo' || event.key !== 'Escape' || event.target === $('sms-text') ||
        document.querySelector('dialog[open], [aria-modal="true"]:not(.hidden)')) return;
    if (narrow?.matches && activeChat) {
      headEl.querySelector('.th-back')?.click();
    } else if (channel !== 'whatsapp' && !channels.hidden && !searchEl.value) {
      changeChannel('whatsapp');
    }
  });
  let chatsLoaded = false;   // the list has been drawn from a real answer at least once
  async function loadChats(reopen, submittedTo, switching = false) {
    if (currentView !== 'convo') return;
    const ticket = ++listRequest;
    if (!chatsLoaded && !chatsEl.children.length) showLoading(chatsEl, 'conversations', 'convo-empty');
    try {
      const [wa] = await Promise.all([requestJson('/api/chats'), phone.load(channel)]);
      if (ticket !== listRequest || searchEl.value.trim()) return;
      const chats = phone.combine(wa, channel);
      chatsLoaded = true;
      renderChats(chats);
      if (submittedTo && $('sms-recipient').textContent === submittedTo) {
        const target = chats.find(x => x.phoneNumber === submittedTo);
        if (target) { openChat(target); return; }
      }
      const c = chats.find(x => x.chatId === (reopen || activeChat?.chatId));
      if (switching && !activeChat && chats.length && !narrow?.matches) {
        const selected = c || chats.find(x => !x.empty) || chats[0];
        openChat(selected);
        chatsEl.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (!c) {
        if (activeChat?.sms) {
          const moved = activeChat.phoneNumber && chats.find(x => x.phoneNumber === activeChat.phoneNumber);
          if (moved) openChat(moved); else closeThread();
        }
        return;
      }
      if (reopen && !activeChat) { openChat(c); return; }
      if (activeChat?.chatId !== c.chatId) return;
      if (activeChat.sms && (!c.sms || c.phoneNumber !== activeChat.phoneNumber)) { openChat(c); return; }
      if (c.sms && (activeChat.smsOnly !== c.smsOnly || activeChat.chatName !== c.chatName)) {
        activeChat.chatName = c.chatName;
        activeChat.phoneNumber = c.phoneNumber;
        activeChat.smsOnly = c.smsOnly;
        renderHead(c, headEl.querySelector('.th-latest'));
      }
      phone.bind(c);
      if (c.sms) {
        activeChat.sms = c.sms;
        if (ready) insertTexts();
      }
    } catch (e) {
      // A list already on screen stays; the next refresh tries again.
      if (ticket === listRequest && !searchEl.value.trim() && !chatsLoaded) showLoadError(chatsEl, 'your conversations', () => loadChats(), 'convo-empty');
    }
  }
  function refreshChats() { if (!searchMode) loadChats(); }

  // Keep the controls to one row even when there are many projects.
  let project = '';
  let sort = 'recent';   // newest chat first, the way the phone lists them; "Project" is one choice away
  let lastChats = [];
  const projectOf = (id) => (typeof AI !== 'undefined' && AI.chatLabelFor(id)) || null;

  const projectSel = document.getElementById('convo-projects');
  const sortSel = document.getElementById('convo-sort');
  let projectOptions = '';
  function renderBrowseOptions() {
    const groups = channel === 'sms' ? [] : AI.chatGroups();
    if (project && !groups.some(g => g.id === project)) project = '';
    projectSel.hidden = !groups.length;
    const html = '<option value="">All projects</option>' + groups.map(g =>
      '<option value="' + escapeHtml(g.id) + '">' + escapeHtml((g.emoji ? g.emoji + ' ' : '') + g.name) + '</option>').join('');
    if (html !== projectOptions) projectSel.innerHTML = projectOptions = html;
    projectSel.value = project;
    sortSel.querySelector('[value="project"]').hidden = !groups.length;
    if (!groups.length && sort === 'project') sortSel.value = sort = 'recent';
    $('convo-browse-options').hidden = searchMode || (!project && lastChats.length < 2);
  }
  projectSel.addEventListener('change', () => {
    project = projectSel.value;
    chatsEl.scrollTop = 0;
    renderChats(lastChats);
  });
  if (sortSel) sortSel.addEventListener('change', () => { sort = sortSel.value; renderChats(lastChats); });

  // Opening a project from Home applies the same filter as the menu.
  function setProject(id) {
    if (channel === 'sms') changeChannel('all');
    clearTimeout(searchT2);
    searchEl.value = '';
    searchMode = false;
    project = id || '';
    if (sortSel && sort !== 'project' && project) { sort = 'project'; sortSel.value = 'project'; }
    if (narrow?.matches && activeChat) closeThread();
    renderChats(lastChats);
  }

  function renderStart(status) {
    const start = Dash2Pure.conversationStart(channel, status);
    const current = chatsEl.querySelector('[data-source-action]');
    if (current?.dataset.sourceAction === start.action) return;
    const focused = current === document.activeElement;
    chatsEl.innerHTML = emptyStateHtml(start.title, start.hint,
      [{ text: start.text, attrs: 'data-source-action="' + start.action + '"' }], { extra: 'convo-empty' });
    if (focused) chatsEl.querySelector('button').focus({ preventScroll: true });
  }
  function noteState(wa) {
    // Connection changes can arrive before the next chat refresh. Only
    // replace a setup prompt, never search results, errors or loaded chats.
    if (chatsEl.querySelector('.convo-empty [data-source-action]')) renderStart(wa?.status);
  }
  function renderChats(chats) {
    lastChats = chats;
    renderBrowseOptions();
    if (!chats.length) return renderStart(stateFails ? null : lastStateSeen?.status);
    let list = chats.slice();
    if (project) list = list.filter((c) => { const p = projectOf(c.chatId); return p && p.groupId === project; });
    const hasProjects = list.some((c) => projectOf(c.chatId) && projectOf(c.chatId).groupName);
    const grouped = sort === 'project' && hasProjects;
    if (grouped) {
      list.sort((a, b) => {
        const pa = projectOf(a.chatId), pb = projectOf(b.chatId);
        const na = (pa && pa.groupName) || '￿', nb = (pb && pb.groupName) || '￿';
        return na === nb ? (b.lastTs || 0) - (a.lastTs || 0) : na.localeCompare(nb);
      });
    } else if (sort === 'name') {
      list.sort((a, b) => String(a.chatName || a.chatId).localeCompare(String(b.chatName || b.chatId)));
    } else {
      list.sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
    }
    if (!list.length) { chatsEl.innerHTML = emptyStateHtml('No conversations in this project yet', 'Choose All projects to see every chat.', [], { extra: 'convo-empty' }); return; }
    let lastProject = null;
    const rows = [];
    for (const c of list) {
      if (grouped) {
        const p = projectOf(c.chatId);
        const name = (p && p.groupName) || 'No project yet';
        if (name !== lastProject) {
          lastProject = name;
          const h = document.createElement('div');
          h.className = 'projecthead';
          h.textContent = ((p && p.groupEmoji) ? p.groupEmoji + ' ' : '') + name;
          rows.push(h);
        }
      }
      const el = document.createElement('div');
      el.className = 'chatitem' + (activeChat && activeChat.chatId === c.chatId ? ' active' : '') + (c.empty ? ' empty' : '');
      el.dataset.chat = c.chatId;
      const last = c.empty ? 'Open and sync to load messages' : (c.lastType && c.lastType !== 'chat' && !c.lastBody) ? '[' + c.lastType + ']' : (c.lastBody || '');
      const behind = c.behind && !c.empty ? '<span class="ci-behind" title="Newer messages on WhatsApp">↻</span>' : '';
      const outgoingSms = c.lastSms && c.lastFromMe ? c.sms.at(-1) : null;
      el.innerHTML = `<div class="ci-top"><span class="ci-name">${escapeHtml(c.chatName || c.chatId)}${behind}</span><span class="ci-time">${c.lastTs ? shortDay(c.lastTs) : ''}</span></div>
        <div class="ci-last">${channel === 'all' && !channels.hidden ? sourceMark(c.lastSms) : ''}${outgoingSms ? receipt(outgoingSms) : c.lastFromMe && !c.empty ? 'You: ' : ''}<bdi>${escapeHtml(last.slice(0, 90))}</bdi></div>`;
      el.addEventListener('click', () => openChat(c));
      el.tabIndex = 0; el.setAttribute('role', 'button');
      el.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); el.click(); } });
      rows.push(el);
    }
    // The list is read again every few seconds. Rows that would look the same
    // stay, so the keyboard focus and the place in the list are not lost.
    const old = [...chatsEl.children];
    if (old.length === rows.length && rows.every((row, i) => row.className === old[i].className && row.dataset.chat === old[i].dataset.chat && row.innerHTML === old[i].innerHTML)) return;
    const focused = chatsEl.contains(document.activeElement) && document.activeElement.dataset.chat, top = chatsEl.scrollTop;
    chatsEl.replaceChildren(...rows);
    chatsEl.scrollTop = top;
    if (focused) rows.find(row => row.dataset.chat === focused)?.focus({ preventScroll: true });
  }

  // null when the app could not answer, so a failure is not shown as an empty chat.
  async function fetchThread(chatId, before, beforeId) {
    const url = '/api/thread?chat=' + encodeURIComponent(chatId)
      + (before ? '&before=' + before + '&beforeId=' + encodeURIComponent(beforeId || '') : '') + '&limit=200';
    return fetchRows(url);
  }
  async function fetchRows(url) {
    try {
      const r = await fetch(url);
      if (!r.ok) return null;
      const rows = await r.json();
      return Array.isArray(rows) ? rows : null;
    } catch (e) { return null; }
  }
  // A thread that could not be read says so, with a Try again that repeats the same open.
  function threadFailed(retry) { showLoadError(bodyEl, 'this conversation', retry, 'convo-empty'); }

  let chatRequest = 0;
  // The head of a thread: the name, a Sync button that pulls this chat's recent
  // messages from WhatsApp now, and the topics the AI found in it.
  function renderHead(c, extra) {
    const opening = !$('view-convo').classList.contains('thread-open');
    $('view-convo').classList.add('thread-open');
    const number = c.phoneNumber && c.phoneNumber !== activeChat.chatName ? ' · ' + escapeHtml(c.phoneNumber) : '';
    const detail = c.sms ? '<small>' + (c.smsOnly ? 'SMS' : 'WhatsApp + SMS') + number + '</small>' : '';
    const sync = c.smsOnly ? '' : `<span class="th-sync" id="th-sync"></span><button class="btn small" id="th-sync-btn" title="Pull this chat's recent messages and media from WhatsApp now">↻ Sync${c.sms ? ' WhatsApp' : ''}</button>`;
    headEl.innerHTML = `<span class="th-name"><bdi>${escapeHtml(activeChat.chatName)}</bdi>${detail}</span><span class="th-tools">${sync}</span>`;
    const tools = headEl.querySelector('.th-tools');
    const back = document.createElement('button');
    back.className = 'btn small th-back';
    back.textContent = '← Chats';
    back.onclick = () => {
      const row = [...chatsEl.children].find(x => x.dataset.chat === activeChat?.chatId);
      closeThread();
      row?.classList.remove('active');
      (row || searchEl).focus();
    };
    headEl.prepend(back);
    if (opening && narrow?.matches) back.focus();
    if (extra) { extra.classList.add('th-latest'); tools.prepend(extra); }
    phone.bind(c);
    if (c.smsOnly) { $('thread-topics').classList.add('hidden'); return; }
    const b = document.getElementById('th-sync-btn');
    const out = document.getElementById('th-sync');
    if (b) b.addEventListener('click', async () => {
      const chatId = c.chatId, chatName = activeChat.chatName;
      b.disabled = true; out.textContent = 'syncing…';
      let text, found = false;
      try {
        // A first sync of a chat full of media can take many minutes.
        const r = await requestJson('/api/chats/sync', { timeoutMs: 15 * 60000, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatId, limit: 300 }) });
        text = `${r.newMessages || 0} new messages, ${r.newMedia || 0} new files`;
        found = !!(r.newMessages || r.newMedia);
      } catch (e) { text = Dash2Pure.syncRefusal(e.message); }
      const stillHere = activeChat?.chatId === chatId && b.isConnected;
      if (found) { loadChats(); if (typeof loadItems === 'function') loadItems(true); }
      if (stillHere) {
        // Reopen it to show what arrived, then say so in the new head.
        if (found) await openChat(c);
        const now = document.getElementById('th-sync');
        if (now && activeChat && activeChat.chatId === chatId) now.textContent = text;
        const btn = document.getElementById('th-sync-btn');
        if (btn) btn.disabled = false;
      } else if (window.Workspace && typeof window.Workspace.toast === 'function') {
        window.Workspace.toast((chatName || 'Chat') + ': ' + text);
      }
    });
    renderThreadTopics(c.chatId);
  }

  // The topics the AI found in this chat, as chips that jump to them.
  async function renderThreadTopics(chatId) {
    const bar = document.getElementById('thread-topics');
    if (!bar) return;
    bar.classList.add('hidden'); bar.innerHTML = '';
    let t = null;
    try { t = await requestJson('/api/topics?chat=' + encodeURIComponent(chatId)); } catch (_) { return; }
    if (!activeChat || activeChat.smsOnly || activeChat.chatId !== chatId || !t || !t.topics.length) return;
    bar.innerHTML = '<span class="muted small" style="flex:0 0 auto;padding-top:3px">Topics:</span>' + t.topics.slice().reverse().map((x) => `<button class="chip" data-ts="${x.fromTs}" title="${escapeHtml(x.summary || '')}">${escapeHtml(x.title)}</button>`).join('');
    bar.classList.remove('hidden');
    bar.querySelectorAll('button[data-ts]').forEach((b) => b.addEventListener('click', () => openAt(chatId, parseInt(b.dataset.ts, 10), activeChat.chatName)));
  }

  async function openChat(c, match = null) {
    const ticket = ++chatRequest;
    c = lastChats.find(x => x.chatId === c.chatId) || c;
    activeChat = { chatId: c.chatId, chatName: c.chatName || c.chatId, focused: !!match && !c.smsOnly, sms: c.sms, smsOnly: c.smsOnly, phoneNumber: c.phoneNumber };
    [...chatsEl.children].forEach((x) => x.classList.toggle('active', x.dataset.chat === c.chatId));
    let latest = null;
    if (match) { latest = document.createElement('button'); latest.className = 'btn small'; latest.textContent = 'Latest messages'; latest.onclick = () => openChat(c); }
    renderHead(c, latest);
    resetThread();
    showLoading(bodyEl, 'messages', 'convo-empty');
    const rows = c.smsOnly ? [] : await fetchThread(c.chatId, match?.ts || null, match?.id);
    if (ticket !== chatRequest) return;
    if (!rows) { threadFailed(() => openChat(c, match)); return; }
    if (match && !match.sms) rows.push(match);
    if (!drawThread(rows)) return;
    bodyEl.scrollTop = bodyEl.scrollHeight;
    if (match) { pinned = false; const found = [...bodyEl.children].find(el => el.dataset.messageId === match.id); found?.classList.add('search-hit'); found?.scrollIntoView({ block: 'center' }); }
  }

  // Draws a freshly read page as the whole thread. False when it was empty.
  function drawThread(rows, more = rows.length >= 200) {
    bodyEl.innerHTML = '';
    ready = true;
    if (activeChat.smsOnly && !activeChat.sms.length) {
      bodyEl.innerHTML = emptyStateHtml('Start a conversation', 'Type your first SMS below.', [], { extra: 'convo-empty' });
      return false;
    }
    if (!rows.length && !activeChat.sms) { bodyEl.innerHTML = emptyStateHtml('No messages saved for this chat yet', 'Press Sync above to fetch what WhatsApp still has.', [], { extra: 'convo-empty' }); return false; }
    oldestTs = rows[0]?.ts; oldestId = rows[0]?.id; newestTs = rows.at(-1)?.ts || 0;
    for (const r of rows) seenIds.add(r.id);
    canLoadOlder = more;
    bodyEl.appendChild(buildBubbles(rows));
    insertTexts(true);
    return true;
  }

  // WhatsApp owns the paging cursors. Insert phone texts only in the time
  // interval already covered by those pages. Keep loaded media nodes intact.
  function insertTexts(force = false) {
    if (!activeChat?.sms?.length) return;
    const rows = activeChat.sms.filter(m => (!canLoadOlder || m.ts >= oldestTs) &&
      (!activeChat.focused || !newestTs || m.ts <= Math.max(newestTs, activeChat.focusTs || 0)));
    const visible = bodyEl.querySelectorAll('.bubble.sms');
    if (!force && visible.length === rows.length && rows.every((m, i) =>
      visible[i].dataset.messageId === m.id && visible[i].dataset.delivery === (m.delivery || ''))) return;
    const anchor = !pinned && [...bodyEl.querySelectorAll('.bubble')].find(b => b.offsetTop >= bodyEl.scrollTop);
    const top = anchor && anchor.getBoundingClientRect().top;
    const wa = [...bodyEl.querySelectorAll('.bubble:not(.sms)')];
    for (const node of bodyEl.querySelectorAll('.day-sep:not(.older-failed), .bubble.sms, .convo-empty')) node.remove();
    const texts = buildBubbles(rows);
    let i = 0;
    for (const node of texts.querySelectorAll('.bubble')) {
      while (i < wa.length && Number(wa[i].dataset.ts) <= Number(node.dataset.ts)) i++;
      bodyEl.insertBefore(node, wa[i] || null);
    }
    let last = '';
    for (const node of bodyEl.querySelectorAll('.bubble')) {
      const ts = Number(node.dataset.ts), day = dayKey(ts);
      if (day === last) continue;
      last = day;
      const sep = document.createElement('div');
      sep.className = 'day-sep'; sep.dataset.day = day; sep.textContent = dayLabel(ts);
      node.before(sep);
    }
    if (pinned) bodyEl.scrollTop = bodyEl.scrollHeight;
    else if (anchor) {
      const same = anchor.isConnected ? anchor : [...bodyEl.querySelectorAll('.bubble.sms')].find(b => b.dataset.messageId === anchor.dataset.messageId);
      if (same) bodyEl.scrollTop += same.getBoundingClientRect().top - top;
    }
  }

  // Open a chat at a moment in it — a topic's start, a search hit — with the
  // messages before and after, and the one at that moment marked.
  async function openAt(chatId, ts, chatName, hitId) {
    const smsHit = typeof hitId === 'string' && hitId.startsWith('sms:');
    if (!smsHit && channel === 'sms') changeChannel('all');
    const c = lastChats.find(x => x.chatId === chatId) || { chatId, chatName };
    if (c.smsOnly || chatId.startsWith('sms:')) {
      if (c.sms) return openChat(c, c.sms.find(m => m.id === hitId));
      return;
    }
    const ticket = ++chatRequest;
    const name = c.chatName || chatName || chatId;
    activeChat = { chatId, chatName: name, focused: true, focusTs: ts, sms: c.sms, smsOnly: c.smsOnly, phoneNumber: c.phoneNumber };
    [...chatsEl.children].forEach((x) => x.classList.toggle('active', x.dataset.chat === chatId));
    const latest = document.createElement('button'); latest.className = 'btn small'; latest.textContent = 'Latest messages'; latest.onclick = () => openChat({ chatId, chatName: name });
    renderHead(c, latest);
    resetThread();
    showLoading(bodyEl, 'messages', 'convo-empty');
    const AFTER = 120;
    const [before, after] = await Promise.all([
      fetchThread(chatId, ts + 1000, '￿'),
      fetchRows('/api/thread?chat=' + encodeURIComponent(chatId) + '&after=' + ts + '&limit=' + AFTER),
    ]);
    if (ticket !== chatRequest) return;
    if (!before && !after) { threadFailed(() => openAt(chatId, ts, chatName, hitId)); return; }
    const ids = new Set((before || []).map((r) => r.id));
    const rows = (before || []).concat((after || []).filter((r) => !ids.has(r.id)));
    // The thread reaches the newest message: let the live poll add new ones.
    if (after && after.length < AFTER) activeChat.focused = false;
    if (!drawThread(rows, !!before && before.length >= 200)) return;
    pinned = false;
    const bubbles = [...bodyEl.querySelectorAll('.bubble')];
    const target = hitId
      ? bubbles.find((b) => b.dataset.messageId === hitId)
      : bubbles.find((b) => parseInt(b.dataset.ts, 10) >= ts) || bodyEl.querySelector('.bubble:last-child');
    if (hitId && !target) window.Workspace?.toast('That message is unavailable in this view.');
    if (target) { target.classList.add('hl'); if (hitId) target.classList.add('search-hit'); target.scrollIntoView({ block: 'center' }); setTimeout(() => target.classList.remove('hl'), 4000); }
  }

  async function loadOlder() {
    if (loading || !activeChat || !ready || !canLoadOlder || oldestTs == null) return;
    loading = true;
    const ticket = chatRequest;
    const rows = await fetchThread(activeChat.chatId, oldestTs, oldestId);
    loading = false;
    if (ticket !== chatRequest) return;
    // No answer: say so at the top; the next scroll up tries again.
    if (!rows) { olderFailed(true); return; }
    olderFailed(false);
    if (!rows.length) { canLoadOlder = false; insertTexts(); return; }
    canLoadOlder = rows.length >= 200;
    const prevH = bodyEl.scrollHeight, prevTop = bodyEl.scrollTop;
    oldestTs = rows[0].ts; oldestId = rows[0].id;
    for (const r of rows) seenIds.add(r.id);
    bodyEl.insertBefore(buildBubbles(rows), bodyEl.firstChild);
    dedupeDays();
    insertTexts(true);
    bodyEl.scrollTop = prevTop + (bodyEl.scrollHeight - prevH);
  }
  function olderFailed(on) {
    const row = bodyEl.querySelector(':scope > .older-failed');
    if (!on) { if (row) row.remove(); return; }
    if (row) return;
    const el = document.createElement('div');
    el.className = 'day-sep older-failed';
    el.setAttribute('role', 'status');
    el.textContent = 'Could not load earlier messages - scroll up to try again';
    const prevH = bodyEl.scrollHeight, prevTop = bodyEl.scrollTop;
    bodyEl.insertBefore(el, bodyEl.firstChild);
    bodyEl.scrollTop = prevTop + (bodyEl.scrollHeight - prevH);
  }
  // Each batch starts with its own day line; where a live batch or an older
  // page meets the thread on the same day, only the first line stays. The
  // key is the date, not the words, so a 'Today' from before midnight stays apart.
  function dedupeDays() {
    let lastDay = null;
    for (const el of [...bodyEl.children]) {
      if (!el.classList.contains('day-sep') || !el.dataset.day) continue;
      if (el.dataset.day === lastDay) el.remove(); else lastDay = el.dataset.day;
    }
  }

  // Update only the recordings in the loaded thread. Rebuilding a whole chat
  // when an index job finishes would lose the reader's place.
  function showTranscript(bubble, label) {
    const words = bubble.querySelector('.b-transcript');
    const text = label?.transcript || '';
    if (words.textContent !== text) words.textContent = text;
    words.hidden = !text;
    const source = bubble.querySelector('.b-source');
    source.hidden = label?.transcriptionProvider !== 'yiddish-tools';
  }
  function refreshTranscripts() {
    let changed = false;
    for (const bubble of bodyEl.querySelectorAll('[data-recording]')) {
      const label = AI.labelFor(bubble.dataset.recording)?.label;
      if (bubble.querySelector('.b-transcript').textContent !== (label?.transcript || '')) changed = true;
      showTranscript(bubble, label);
    }
    if (changed && pinned) bodyEl.scrollTop = bodyEl.scrollHeight;
  }
  function buildBubbles(rows) {
    const frag = document.createDocumentFragment();
    let lastDay = null;
    for (const m of rows) {
      const day = dayLabel(m.ts);
      if (day !== lastDay) { const s = document.createElement('div'); s.className = 'day-sep'; s.dataset.day = new Date(m.ts).toDateString(); s.textContent = day; frag.appendChild(s); lastDay = day; }
      const b = document.createElement('div');
      b.className = 'bubble' + (m.fromMe ? ' out' : '') + (m.sms ? ' sms' : '');
      b.dataset.messageId = m.id;
      b.dataset.ts = m.ts;
      if (m.sms) b.dataset.delivery = m.delivery || '';
      let media = '';
      const mediaId = m.mediaId || m.id;
      const openTag = (what, text) => `<button type="button" class="b-open b-mediatag" aria-label="Open ${what}">${text}</button>`;
      if (m.mediaServe && m.mediaKind === 'image') media = `<button type="button" class="b-open b-media" aria-label="Open photo"><img loading="lazy" src="/api/thumbnail/${encodeURIComponent(mediaId)}" alt="" data-full="${escapeHtml(m.mediaServe)}"></button>`;
      else if (m.mediaServe && m.mediaKind === 'video') media = openTag('video', '▶ video');
      else if (m.mediaServe && (m.mediaKind === 'voice' || m.mediaKind === 'audio')) {
        b.dataset.recording = mediaId;
        media = `<button type="button" class="b-mediatag b-recording"><span aria-hidden="true">▶</span>${m.mediaKind === 'voice' ? 'Voice note' : 'Audio'}<span class="b-source" hidden>· Yiddish Tools</span></button>`;
      }
      else if (m.mediaServe && m.mediaKind === 'document') media = openTag('document', '📄 document');
      else if (m.mediaKind === 'image' || m.mediaKind === 'video') media = `<div class="b-mediatag">[${m.mediaKind} — not saved]</div>`;
      else if (m.mediaServe && m.type && m.type !== 'chat') media = openTag(m.mediaKind === 'sticker' ? 'sticker' : 'file', prettyType(m.type));
      else if (m.type && m.type !== 'chat') media = `<div class="b-mediatag">${prettyType(m.type)}</div>`;
      // What the AI heard in a voice note, or read in a document, right under it.
      const lab = (m.mediaServe && typeof AI !== 'undefined') ? AI.labelFor(mediaId) : null;
      const ll = lab && lab.label;
      let extra = '';
      if (b.dataset.recording) extra = '<div class="b-transcript" dir="auto" hidden></div>';
      else if (ll && m.mediaKind === 'document' && (ll.summary || (ll.title && ll.title !== (ll.caption || '')))) extra = `<div class="b-transcript">${escapeHtml(ll.title || '')}${ll.title && ll.summary ? ' — ' : ''}${escapeHtml(String(ll.summary || '').slice(0, 200))}</div>`;
      const author = (!m.fromMe && m.author && m.author !== 'me') ? `<div class="b-author">${escapeHtml(m.author)}</div>` : '';
      const rawCard = m.type === 'vcard' || m.type === 'multi_vcard';
      const text = (m.body && !rawCard) ? `<div class="b-text" dir="auto">${escapeHtml(m.body)}</div>` : '';
      const flags = (m.revoked ? '<div class="b-deleted">deleted on WhatsApp — kept here</div>' : '') + (m.edited ? '<div class="b-deleted">edited</div>' : '');
      const source = activeChat?.sms && !activeChat.smsOnly ? sourceMark(m.sms) : '';
      b.innerHTML = `${author}${media}${text}${extra}${flags}<div class="b-meta">${source}${fmtT(m.ts)}${receipt(m)}</div>`;
      if (b.dataset.recording) showTranscript(b, ll);
      if (m.mediaServe) {
        const mt = b.querySelector('.b-media, .b-mediatag');
        if (mt) mt.addEventListener('click', () => openSingleMedia(m.mediaServe, m.mediaKind));
      }
      frag.appendChild(b);
    }
    return frag;
  }

  // Appends rows newer than the last one shown; true when any were new.
  function appendNewer(rows) {
    const fresh = rows.filter((r) => !seenIds.has(r.id));
    if (!fresh.length) return false;
    for (const r of fresh) seenIds.add(r.id);
    const nearBottom = pinned || bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight < 100;
    bodyEl.appendChild(buildBubbles(fresh));
    dedupeDays();
    newestTs = fresh[fresh.length - 1].ts;
    insertTexts(true);
    if (nearBottom) bodyEl.scrollTop = bodyEl.scrollHeight;
    return true;
  }

  async function pollActive() {
    if (currentView !== 'convo' || !activeChat || activeChat.smsOnly || !ready || activeChat.focused || searchMode || polling) return;
    polling = true;
    const ticket = chatRequest, chatId = activeChat.chatId;
    try {
      if (!newestTs) {
        // Nothing was stored when the chat opened: read its newest page the way
        // opening does, rather than asking for everything after the year 1970.
        const rows = await fetchThread(chatId);
        if (ticket !== chatRequest || !rows || !rows.length) return;
        drawThread(rows);
        bodyEl.scrollTop = bodyEl.scrollHeight;
        return;
      }
      // The server returns ts >= newest so same-second arrivals aren't lost;
      // rows already rendered come back too and are dropped here by id.
      const got = await fetchRows('/api/thread?chat=' + encodeURIComponent(chatId) + '&after=' + newestTs + '&limit=200');
      if (ticket !== chatRequest || !got) return;
      appendNewer(got);
    } finally { polling = false; }
  }

  // Reading down from a search hit or a topic: the next page, until the
  // newest message is reached and the live poll takes over.
  async function loadNewer() {
    if (loadingNewer || !activeChat || !ready || !activeChat.focused || !newestTs) return;
    loadingNewer = true;
    const ticket = chatRequest;
    const got = await fetchRows('/api/thread?chat=' + encodeURIComponent(activeChat.chatId) + '&after=' + newestTs + '&limit=200');
    loadingNewer = false;
    if (ticket !== chatRequest || !got) return;
    appendNewer(got);
    if (got.length < 200) { activeChat.focused = false; insertTexts(); }
  }

  let searchT2;
  searchEl.addEventListener('input', () => { clearTimeout(searchT2); searchT2 = setTimeout(runSearch, 220); });
  searchEl.addEventListener('keydown', event => {
    if (event.isComposing || event.repeat || event.key !== 'Enter' || !searchEl.value.trim()) return;
    event.preventDefault();
    clearTimeout(searchT2);
    runSearch(true);
  });
  async function runSearch(openFirst = false) {
    const q = searchEl.value.trim();
    const ticket = ++listRequest;
    searchMode = Boolean(q);
    $('convo-browse-options').hidden = searchMode;
    if (!q) { loadChats(); return; }
    const ql = q.toLowerCase();
    // Chat names work before AI has indexed any conversations.
    try {
      const [wa, msgs] = await Promise.all([
        requestJson('/api/chats'),
        channel !== 'sms' && q.length >= 2 ? requestJson('/api/search?q=' + encodeURIComponent(q)) : [],
        channel === 'sms' ? null : AI.ensureChatGroups().catch(() => {}),
        phone.load(channel),
      ]);
      if (ticket !== listRequest || searchEl.value.trim() !== q) return;
      lastChats = phone.combine(wa, channel);
      const matches = lastChats.filter(c => (c.chatName || c.chatId).toLowerCase().includes(ql) ||
        PhoneThreads.matches(c, q) || (!c.smsOnly && AI.matchesChat(c.chatId, ql)));
      const texts = PhoneThreads.search(lastChats, q);
      renderSearch(texts.length ? msgs.concat(texts).sort((a,b) => b.ts - a.ts).slice(0, 200) : msgs, q, matches);
      if (openFirst === true && currentView === 'convo' && document.activeElement === searchEl) chatsEl.querySelector('.chatitem')?.click();
    } catch (error) {
      if (ticket === listRequest && searchEl.value.trim() === q) showLoadError(chatsEl, 'search results', runSearch, 'convo-empty');
    }
  }
  function renderSearch(res, q, about) {
    about = about || [];
    if (!res.length && !about.length) {
      chatsEl.innerHTML = emptyStateHtml('No matching chats or messages', 'Try a name or another word.', [], { extra: 'convo-empty' });
      return;
    }
    chatsEl.innerHTML = '';

    if (about.length) {
      const head = document.createElement('div');
      head.className = 'projecthead';
      head.textContent = 'Chats (' + about.length + ')';
      chatsEl.appendChild(head);
      for (const c of about) {
        const row = (!c.smsOnly && typeof AI !== 'undefined' && AI.chatLabelFor(c.chatId)) || null;
        const l = (row && row.label) || {};
        const topics = (l.topics || []).slice(0, 4).join(' · ');
        const el = document.createElement('div');
        el.className = 'chatitem';
        el.innerHTML = '<div class="ci-top"><span class="ci-name">' + escapeHtml(c.chatName || c.chatId) + '</span>'
          + (row && row.groupName ? '<span class="ci-time">' + escapeHtml(row.groupName) + '</span>' : '')
          + '</div><div class="ci-last">' + escapeHtml(c.sms ? (c.smsOnly ? 'SMS' : 'WhatsApp and SMS') + (c.phoneNumber ? ' · ' + c.phoneNumber : '') : String(l.summary || '').slice(0, 130)) + '</div>'
          + (topics ? '<div class="ci-last" style="opacity:.65">' + escapeHtml(topics) + '</div>' : '');
        el.addEventListener('click', () => { searchEl.value = ''; runSearch(); openChat(c); });
        el.tabIndex = 0; el.setAttribute('role', 'button');
        el.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); el.click(); } });
        chatsEl.appendChild(el);
      }
    }

    if (res.length) {
      const head = document.createElement('div');
      head.className = 'projecthead';
      head.textContent = res.length >= 200 ? 'Messages (first 200)' : 'Messages (' + res.length + ')';
      chatsEl.appendChild(head);
      for (const m of res) {
        const el = document.createElement('div');
        el.className = 'chatitem';
        el.innerHTML = '<div class="ci-top"><span class="ci-name">' + escapeHtml(m.chatName || m.chatId) + '</span>'
          + '<span class="ci-time">' + shortDay(m.ts) + '</span></div>'
          + '<div class="ci-last">' + (m.sms ? '<span class="ci-channel">SMS</span> · ' : '') + (m.snippet ? Dash2Pure.snippetToHtml(m.snippet) : escapeHtml((m.body || '').slice(0, 100))) + '</div>';
        // The hit opens with what was said before and after it.
        el.addEventListener('click', () => { searchEl.value = ''; runSearch(); openAt(m.chatId, m.ts, m.chatName, m.id); });
        el.tabIndex = 0; el.setAttribute('role', 'button');
        el.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); el.click(); } });
        chatsEl.appendChild(el);
      }
    }
  }

  bodyEl.addEventListener('scroll', () => {
    const gap = bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight;
    pinned = gap < 100;
    latestButton.hidden = !activeChat || (pinned && !activeChat.focused);
    if (bodyEl.scrollTop < 60) loadOlder();
    if (gap < 60 && activeChat && activeChat.focused) loadNewer();
  });
  // A picture that finishes loading grows the thread; keep the newest message in view.
  bodyEl.addEventListener('load', (e) => {
    if (pinned && e.target && e.target.tagName === 'IMG') bodyEl.scrollTop = bodyEl.scrollHeight;
  }, true);

  function snapshot() {
    if (!activeChat || activeChat.sms) return null;
    const atBottom = bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight < 100;
    const offset = bodyEl.getBoundingClientRect().top;
    const message = !atBottom || activeChat.focused ? [...bodyEl.querySelectorAll('[data-ts]')].find(el => el.getBoundingClientRect().bottom > offset) : null;
    return { chatId: activeChat.chatId, chatName: activeChat.chatName, timestamp: Number(message?.dataset.ts) || null };
  }
  return { enter, leave, noteState, showSms: () => changeChannel('sms'), showWhatsApp: () => changeChannel('whatsapp'), pollActive, refreshChats, refreshTranscripts, setProject, openChat, openAt, snapshot, hasSearch: () => !!searchEl.value.trim() };
})();


/* ---------- AI sorting ---------- */
const AI = (function () {
  const state = { labels: new Map(), groups: [], chatGroups: new Map(), status: null, presets: [] };
  let pollTimer = null;

  const bar = $('albumbar');
  const $$ = (id) => document.getElementById(id);

  /* --- data --- */
  // The label list is one large reply — megabytes on a big library. A caller
  // that knows something changed (an album was assigned, a run finished) asks
  // plainly and always gets a new read. One that only needs the labels to be
  // there — start-up, opening the Overview — passes { shared: true } and takes
  // a read already in flight or a few seconds old. Without that, start-up
  // fetched and parsed the same list four times over.
  let labelsReading = null;
  let labelsReadAt = 0;
  let labelsDrawn = false;     // the gallery has been drawn with labels at least once
  const LABELS_SHARED_MS = 3000;
  function loadLabels({ shared = false } = {}) {
    if (shared && labelsReading) return labelsReading;
    // Nothing new to fetch, but what is drawn from the labels may predate the
    // library's own load (start-up asks in that order), so it is drawn again.
    if (shared && Date.now() - labelsReadAt < LABELS_SHARED_MS) { drawFromLabels(); return Promise.resolve(); }
    const reading = readLabels().finally(() => { if (labelsReading === reading) labelsReading = null; });
    labelsReading = reading;
    return reading;
  }
  async function readLabels() {
    try {
      const rows = await (await fetch('/api/ai/labels?kind=media')).json();
      state.labels = new Map(rows.map((r) => [r.refId, r]));
      const g = await (await fetch('/api/ai/groups?kind=media')).json();
      state.groups = g.groups || [];
      labelsReadAt = Date.now();
    } catch (e) { /* AI not set up */ }
    drawFromLabels();
  }
  function drawFromLabels() {
    if (currentView === 'convo') Convo.refreshTranscripts();
    renderAlbumBar();
    // The menus are built from the labels, so they are rebuilt when the labels
    // change — a run that invents a new album or a new tag offers it straight
    // away, without waiting for the panel to be opened again.
    if (typeof refreshFilterOptions === 'function') refreshFilterOptions();
    renderTagBar();
    if (!state.labels.size && !labelsDrawn) return;
    // Tiles are built before labels arrive on first load, so the gallery is
    // drawn again once the album each photo belongs to is actually known. The
    // same goes for a view that is chosen or ordered by what the labels say.
    // Otherwise only the tiles whose label really changed are replaced, where
    // they stand: emptying the gallery every time the AI finished a few more
    // items threw anyone who had scrolled down back to the top.
    if (currentView === 'overview') Overview.renderRecent(true);
    const first = !labelsDrawn;
    labelsDrawn = true;
    if (first || F.album || F.tag || F.project || F.q || F.sort === 'match' || F.sort === 'name') { renderKeepingPlace(allItems); return; }
    const records = new Map(filteredCache.slice(0, renderedCount).map(record => [record.id, record]));
    let replaced = 0;
    for (const node of els.gallery.querySelectorAll('.tile[data-id]')) {
      const rec = records.get(node.dataset.id);
      if (!rec || (tileLabelSig.get(node) || '') === DashPure.labelSignature(state.labels.get(rec.id), libraryTitle(rec))) continue;
      node.replaceWith(tile(rec));
      replaced++;
    }
    if (replaced && window.Workspace) window.Workspace.onRender();
  }

  async function loadChatGroups() {
    try {
      const rows = await (await fetch('/api/ai/labels?kind=chat')).json();
      state.chatGroups = new Map(rows.map((r) => [r.refId, r]));
    } catch (e) {}
  }

  /* --- album bar over the gallery --- */
  function renderAlbumBar() {
    if (!state.groups.length) { bar.classList.add('hidden'); return; }
    const unsorted = allItems.filter((r) => !(state.labels.get(r.id) || {}).groupId).length;
    const chip = (id, emoji, name, count) =>
      `<button class="chip${(F.album || 'all') === id ? ' active' : ''}" data-album="${id}">${emoji ? escapeHtml(emoji) + ' ' : ''}${escapeHtml(name)}<span class="n">${count}</span></button>`;
    bar.innerHTML = chip('all', '', 'All', allItems.length)
      + state.groups.map((g) => chip(g.id, g.emoji, g.name, g.items.length)).join('')
      + (unsorted ? chip('unsorted', '', 'No album yet', unsorted) : '');
    bar.classList.remove('hidden');
  }

  // The tags the model reached for most, as one click each. The dropdown in
  // Filters holds all sixty; this is the handful worth seeing without opening
  // anything, and it is the same F.tag underneath, so the two stay in step.
  const tagBar = $$("tagbar");
  function renderTagBar() {
    if (!tagBar) return;
    const tags = tagCounts(2).slice(0, 14);
    if (!tags.length) { tagBar.classList.add("hidden"); return; }
    const cur = (typeof F !== "undefined" && F.tag) || "";
    tagBar.innerHTML = tags.map((x) =>
      '<button class="chip tag' + (cur === x.tag ? ' active' : '') + '" data-tag="' + escapeHtml(x.tag) + '">'
      + escapeHtml(x.tag) + '<span class="n">' + x.count + '</span></button>').join('')
      + (cur ? '<button class="chip clear" data-tag="">clear</button>' : '');
    tagBar.classList.remove("hidden");
  }

  if (tagBar) tagBar.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-tag]");
    if (!b) return;
    const picked = b.dataset.tag;
    // Clicking the chip that is already on takes it off, which is what a
    // toggle looks like to anyone who did not read a manual.
    F.tag = (F.tag === picked) ? "" : picked;
    const sel = document.getElementById("f-tag");
    if (sel) sel.value = F.tag;
    renderTagBar();
    render(allItems);
  });

  bar.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-album]');
    if (!b) return;
    F.album = b.dataset.album === 'all' ? '' : b.dataset.album;
    const sel = fEl('f-album'); if (sel) sel.value = F.album === 'unsorted' ? '' : F.album;
    renderAlbumBar();
    render(allItems);
  });

  // Text search should find a photo by what is in it, not just by chat name.
  function matchesText(r, q) {
    const l = (state.labels.get(r.id) || {}).label;
    if (!l) return false;
    return [l.caption, l.scene, l.text_in_image, (l.tags || []).join(' '), (l.subjects || []).join(' ')]
      .filter(Boolean).join(' ').toLowerCase().includes(q);
  }

  // The same idea for a conversation: search what the AI understood it to be
  // about, not the words that happen to appear in it. A chat about a late
  // delivery is findable by "delivery" even when nobody typed the word.
  function matchesChat(chatId, q) {
    const row = state.chatGroups.get(chatId);
    if (!row) return false;
    const l = row.label || {};
    return [l.summary, l.category, (l.topics || []).join(' '), row.groupName]
      .filter(Boolean).join(' ').toLowerCase().includes(q);
  }

  // A search typed before the chat labels have arrived would quietly match
  // nothing and look like the sorting had not worked. Wait for them once.
  let chatGroupsOnce = null;
  function ensureChatGroups() {
    if (state.chatGroups.size) return Promise.resolve();
    if (!chatGroupsOnce) chatGroupsOnce = loadChatGroups();
    return chatGroupsOnce;
  }

  // The tags are not a fixed list — the model invents them as it reads, so the
  // only honest source for a tag menu is what is actually on the photos right
  // now. Counted fresh whenever labels load, which is once per run.
  function tagCounts(minUses) {
    const n = new Map();
    for (const row of state.labels.values()) {
      const tags = (row && row.label && row.label.tags) || [];
      const seen = new Set();
      for (const raw of tags) {
        const k = String(raw || '').toLowerCase().trim();
        if (!k || seen.has(k)) continue;      // one photo counts once per tag
        seen.add(k);
        n.set(k, (n.get(k) || 0) + 1);
      }
    }
    const min = minUses || 2;
    return [...n.entries()].filter((e) => e[1] >= min)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map((e) => ({ tag: e[0], count: e[1] }));
  }

  const hasTag = (id, tag) => {
    const row = state.labels.get(id);
    if (!row || !row.label) return false;
    return (row.label.tags || []).some((x) => String(x || '').toLowerCase().trim() === tag);
  };

  const labelCount = () => state.labels.size;

  // Opening an album from somewhere else has to go through the same state the
  // album bar uses, or the bar and the gallery disagree about what is showing.
  function selectAlbum(id) {
    F.album = !id || id === 'all' ? '' : id;
    const sel = fEl('f-album'); if (sel) sel.value = F.album === 'unsorted' ? '' : F.album;
    renderAlbumBar();
    render(allItems);
  }

  const labelFor = (id) => state.labels.get(id) || null;
  const chatLabelFor = (chatId) => state.chatGroups.get(chatId) || null;

  // Media records carry the chat's display name, chat labels are keyed by chat
  // id — so the project filter matches on the name the two have in common.
  const chatGroupIdForName = (chatName) => {
    if (!chatName) return null;
    for (const row of state.chatGroups.values()) {
      if (row && row.chatName === chatName) return row.groupId || null;
    }
    return null;
  };

  // The distinct projects, for the filter menu.
  const chatGroups = () => {
    const seen = new Map();
    for (const row of state.chatGroups.values()) {
      if (row && row.groupId && !seen.has(row.groupId)) {
        seen.set(row.groupId, { id: row.groupId, name: row.groupName || 'Project', emoji: row.groupEmoji || '' });
      }
    }
    return [...seen.values()];
  };

  /* --- settings tab --- */
  async function loadSettingsTab() {
    refreshYiddishKey();
    const [st, pre] = await Promise.all([
      fetch('/api/ai/status').then((r) => r.json()).catch(() => null),
      fetch('/api/ai/presets').then((r) => r.json()).catch(() => ({ presets: [] })),
    ]);
    state.status = st;
    state.presets = pre.presets || [];

    const sel = $$('set-aiProvider');
    if (sel && !sel.options.length) {
      sel.innerHTML = state.presets.map((p) => `<option value="${p.id}">${escapeHtml(p.label)}</option>`).join('');
      sel.addEventListener('change', onProviderChange);
    }
    // The general settings load runs before these options exist, so the saved
    // provider has to be applied here rather than left blank.
    try {
      const d = await (await fetch('/api/settings')).json();
      const s = d.settings || {};
      // What was changed here and not saved yet stays as it is.
      const fill = (key, value) => { if (!settingsDirty.has(key)) $$('set-' + key).value = value; };
      if (s.aiProvider) fill('aiProvider', s.aiProvider);
      if (s.aiModel) fill('aiModel', s.aiModel);
      if (s.aiBaseUrl) fill('aiBaseUrl', s.aiBaseUrl);
      fill('aiOpenaiApiMode', s.aiOpenaiApiMode || 'auto');
      fill('aiOpenaiModelMode', s.aiOpenaiModelMode || 'manual');
      if ($$('set-aiOpenaiStrength')) $$('set-aiOpenaiStrength').value = s.aiOpenaiStrength || 'balanced';
      fill('aiOpenaiReasoningEffort', s.aiOpenaiReasoningEffort || 'auto');
      window.AiModels?.setSaved({ provider: s.aiProvider, model: s.aiModel, modelMode: s.aiOpenaiModelMode || 'manual', baseUrl: s.aiBaseUrl, apiMode: s.aiOpenaiApiMode || 'auto', effort: s.aiOpenaiReasoningEffort || 'auto' });
      if (s.aiMode) $$('set-aiMode').value = s.aiMode;
      $$('set-aiEnabled').checked = !!s.aiEnabled;
      $$('set-aiConsent').checked = !!s.aiConsent;
      $$('set-aiAnalyseImages').checked = s.aiAnalyseImages !== false;
      $$('set-aiAnalyseChats').checked = s.aiAnalyseChats !== false;
      for (const k of ['aiTopics', 'aiEmbeddings', 'aiFinals']) { const el = $$('set-' + k); if (el) el.checked = s[k] !== false; }
      const ta = $$('set-aiTranscribeAudio'); if (ta) ta.checked = !!s.aiTranscribeAudio;
      fill('aiMonthlyBudget', s.aiMonthlyBudget != null ? s.aiMonthlyBudget : 5);
      aiTabLoaded = !!sel && !!sel.value;
    } catch (e) {}
    onProviderChange();
    showSpend(st);
    showCapabilities(st);
    refreshEstimate();
    showRunState(st);
    if (st && st.running) { $$('ai-progress').classList.remove('hidden'); watch(); }
    else if (st && st.paused) $$('ai-run-status').innerHTML = '<span class="warn-text">Paused. Queued work is kept - press Analyse and sort to resume.</span>';
    await refreshKeys();
  }

  // The settings on screen are only safe to save once they have been filled in
  // from the app: before that the provider list is empty and the boxes hold
  // defaults, and saving them would overwrite the real choices.
  let aiTabLoaded = false;
  let keyProviders = null;      // providers with a key saved on this PC, when the desktop app says
  async function refreshKeys() {
    if (!bridge) return;
    try {
      const k = await bridge.hasAiKey();
      keyProviders = Array.isArray(k && k.providers) ? k.providers : null;
      showKeyHint(k && k.stored);
    } catch (_) {}
  }
  function showKeyHint(anyStored) {
    const who = $$('set-aiProvider') && $$('set-aiProvider').value;
    const has = keyProviders ? keyProviders.includes(who) : !!anyStored;
    $$('ai-key').placeholder = has ? '•••••••• (saved on this PC)' : 'Paste your key';
  }

  const yiddishInput = $$('yiddish-tools-key');
  const yiddishSave = $$('btn-yiddish-tools-save');
  const yiddishRemove = $$('btn-yiddish-tools-remove');
  const yiddishStatus = $$('yiddish-tools-status');
  const canManageYiddishKey = bridge?.setYiddishToolsKey && bridge?.yiddishToolsKeyStatus;
  const yiddishKeyHint = 'In Yiddish Tools, select your team and open API & MCP to create a key.';
  function showYiddishKey({ stored, usable }) {
    yiddishInput.placeholder = stored ? '•••••••• (saved on this PC)' : 'Paste your key';
    yiddishRemove.classList.toggle('hidden', !stored);
    yiddishStatus.textContent = usable ? 'Key saved and encrypted with your Windows account.'
      : stored ? 'Windows could not unlock this key. Paste a new one or remove it.' : yiddishKeyHint;
  }
  async function refreshYiddishKey() {
    if (!canManageYiddishKey || yiddishInput.disabled) return;
    $$('yiddish-tools-key-row').classList.remove('hidden');
    try { showYiddishKey(await bridge.yiddishToolsKeyStatus()); }
    catch (_) { yiddishStatus.textContent = 'Could not check the saved key. Reopen AI & search to try again.'; }
  }
  async function changeYiddishKey(remove) {
    const key = remove ? '' : yiddishInput.value.trim();
    if (yiddishInput.disabled || (!remove && !key)) return;
    yiddishInput.value = '';
    yiddishSave.disabled = yiddishRemove.disabled = yiddishInput.disabled = true;
    yiddishStatus.textContent = remove ? 'Removing key…' : 'Checking key with Yiddish Tools…';
    try {
      const result = await bridge.setYiddishToolsKey(key);
      if (result.ok) {
        showYiddishKey({ stored: !remove, usable: !remove });
        if (remove) yiddishStatus.textContent = 'Key removed. ' + yiddishKeyHint;
      } else yiddishStatus.textContent = result.message;
    } catch (_) {
      yiddishStatus.textContent = 'Could not update the Yiddish Tools key. Please try again.';
    } finally {
      yiddishRemove.disabled = yiddishInput.disabled = false;
      if (yiddishInput.offsetParent && document.activeElement === document.body) yiddishInput.focus();
    }
  }
  if (canManageYiddishKey) {
    yiddishInput.addEventListener('input', () => { yiddishSave.disabled = !yiddishInput.value.trim(); });
    yiddishInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); changeYiddishKey(false); }
    });
    yiddishSave.addEventListener('click', () => changeYiddishKey(false));
    yiddishRemove.addEventListener('click', () => changeYiddishKey(true));
  }
  // Start buttons are off until the tab is filled in and while a run goes on;
  // Pause only does something while there is work running or waiting.
  let testing = false;
  function showRunState(st) {
    const running = !!(st && st.running);
    const queued = !!(st && st.jobs && st.jobs.queued);
    for (const id of ['btn-ai-run', 'btn-ai-arrange']) { const b = $$(id); if (b) b.disabled = !aiTabLoaded || running; }
    const t = $$('btn-ai-test'); if (t && !testing) t.disabled = !aiTabLoaded;
    const c = $$('btn-ai-cancel'); if (c) c.disabled = !running && !queued;
  }

  // Setting a cap is no use without being able to see what has gone against it.
  // The two figures differ only when a model with no published price was used,
  // and in that case saying so is better than quietly showing a smaller number.
  function showSpend(st) {
    const el = $$('ai-spend');
    if (!el) return;
    if (!st || !st.lastRun) { el.innerHTML = '&nbsp;'; return; }
    const money = (n) => (n < 0.01 && n > 0 ? 'under a cent' : '$' + n.toFixed(2));
    const used = st.budgetUsed || 0, known = st.spendThisMonth || 0;
    let line = `Spent this month: ${money(known)}.`;
    if (used - known > 0.005) {
      line += ` Plus work on a model with no published price, counted as ${money(used - known)} against the limit.`;
    }
    if (st.budget) line += ` Limit ${money(st.budget)}.`;
    if (st.freePlans && st.freePlans.length) line += ` ${st.freePlans.join(' and ')} ${st.freePlans.length === 1 ? 'is' : 'are'} on a free plan, so ${st.freePlans.length === 1 ? 'its' : 'their'} work counts as $0.`;
    el.textContent = line;
  }

  // Which provider in the chain hears and which one makes vectors — said in
  // words beside the switch that needs it, so a switch that cannot work yet
  // says what would make it work.
  function showCapabilities(st) {
    const cap = (st && st.capabilities) || {};
    const chain = (st && st.chain) || [];
    const a = $$('ai-audio-note');
    if (a) a.textContent = cap.audio
      ? `${cap.audioBy} (${(chain.find((c) => c.provider === cap.audioBy) || {}).audioModel || 'speech model'}) transcribes voice notes first so WhatsBackUp can detect the language. Your provider’s rates apply.`
      : 'Add Groq or OpenAI to transcribe voice notes and detect the language first.';
    const e = $$('ai-embed-note');
    if (e) e.textContent = cap.embeddings
      ? `Vectors come from ${cap.embeddingsBy}. "broken machine" then finds the photo labelled "oven with a faulty thermostat". Costs next to nothing.`
      : 'No provider in your chain makes embeddings. Add Gemini (free) or OpenAI to the chain for search by meaning; search by words works regardless.';
  }

  function preset() { return state.presets.find((p) => p.id === $$('set-aiProvider').value) || {}; }

  function onProviderChange(event) {
    const p = preset();
    if (event?.type === 'change') {
      const saved = window.AiModels?.saved(), back = !!p.id && saved?.provider === p.id;
      $$('set-aiBaseUrl').value = (back && saved.baseUrl) || p.baseUrl || '';
      $$('set-aiModel').value = (back && saved.model) || p.defaultModel || '';
      if (back) clearDirty(['aiProvider', 'aiModel', 'aiBaseUrl']);   // as it was saved
      else markDirty('aiProvider', 'aiModel', 'aiBaseUrl');
    }
    $$('ai-key-hint').textContent = p.keyHint || '';
    $$('ai-key-row').style.display = p.keyRequired === false && p.local ? 'none' : '';
    $$('ai-baseurl-row').style.display = p.baseUrl === '' && p.id !== 'custom' ? 'none' : '';
    if (!$$('set-aiBaseUrl').value && p.baseUrl) $$('set-aiBaseUrl').value = p.baseUrl;
    $$('ai-model-list').innerHTML = (p.models || []).map((m) => `<option value="${m}">`).join('');
    if (!$$('set-aiModel').value && p.defaultModel) $$('set-aiModel').value = p.defaultModel;
    $$('ai-openai-options').classList.toggle('hidden', p.id !== 'openai');
    window.AiModels?.providerChanged({ provider: p.id, model: $$('set-aiModel').value, modelMode: $$('set-aiOpenaiModelMode').value, baseUrl: $$('set-aiBaseUrl').value, apiMode: $$('set-aiOpenaiApiMode').value, effort: $$('set-aiOpenaiReasoningEffort').value });
    // Additional online services can still receive data with a local model.
    const note = $$('ai-local-note');
    if (note) note.classList.toggle('hidden', !p.local);
    if (keyProviders) showKeyHint(false);
  }

  async function refreshEstimate() {
    const el = $$('ai-estimate');
    el.textContent = 'Working out what this would cost…';
    try {
      const e = await (await fetch('/api/ai/estimate')).json();
      const skipped = Object.entries(e.census.images.skipped || {}).concat(Object.entries((e.census.audio && e.census.audio.skipped) || {}));
      const parts = [];
      if (e.todo.images) parts.push(`${e.todo.images} photos`);
      if (e.todo.videos) parts.push(`${e.todo.videos} videos`);
      if (e.todo.documents) parts.push(`${e.todo.documents} documents`);
      if (e.todo.audio) parts.push(`${e.todo.audio} voice notes (${Math.max(1, Math.round((e.audioSeconds || 0) / 60))} min)`);
      if (e.todo.chats) parts.push(`${e.todo.chats} conversations`);
      if (e.todo.topicWindows) parts.push(`${e.todo.topicWindows} stretches of conversation for topics`);
      if (e.todo.embeddings) parts.push(`${e.todo.embeddings} items to embed`);
      if (e.todo.finals) parts.push(`${e.todo.finals} sets of versions to judge`);
      if (!parts.length) { el.innerHTML = '<span class="ok-text">Everything is already read and sorted.</span>'; return; }
      const cost = e.costKnown
        ? (e.cost < 0.01 ? 'under a cent' : '≈ $' + e.cost.toFixed(2))
        : 'an unknown amount (this model has no published price)';
      const audio = e.todo.audio ? (e.audioCost == null ? '' : e.audioCost < 0.01 ? ' Audio: under a cent.' : ` Audio: ≈ $${e.audioCost.toFixed(2)} on ${escapeHtml(e.audioBy || '')}.`) : (e.audioUnavailable ? ' <span class="warn-text">Voice notes wait for a provider that can transcribe.</span>' : '');
      el.innerHTML = `To do: ${parts.join(', ')} — ${cost} with ${escapeHtml(e.model)}.${audio}`
        + (skipped.length ? `<br><span class="muted">Skipping ${skipped.map(([k, v]) => `${v} ${k}`).join(', ')} — no charge for those.</span>` : '');
    } catch (err) { el.textContent = 'Could not work out an estimate.'; }
  }

  /* --- probes --- */
  async function test() {
    const btn = $$('btn-ai-test');
    const candidate = { provider: $$('set-aiProvider').value, model: $$('set-aiModel').value.trim(), modelMode: $$('set-aiOpenaiModelMode').value, baseUrl: $$('set-aiBaseUrl').value.trim(), apiMode: $$('set-aiOpenaiApiMode').value, effort: $$('set-aiOpenaiReasoningEffort').value };
    if (!candidate.model || /^sk-/i.test(candidate.model)) { $$('ai-test-status').textContent = 'Enter a model name in Model. API keys belong in the separate API key field.'; return; }
    btn.disabled = true; testing = true;
    window.AiModels?.testStarted(candidate);
    $$('ai-test-status').textContent = 'Asking the service three questions…';
    $$('ai-probe').classList.add('hidden');
    try {
      const r = await requestJson('/api/ai/probe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: candidate.provider, model: candidate.modelMode === 'auto' ? undefined : candidate.model, openaiModelMode: candidate.modelMode, baseUrl: candidate.baseUrl, openaiApiMode: candidate.apiMode, openaiReasoningEffort: candidate.effort }) });
      const line = (label, s) => s ? `<div class="probe-line ${s.ok ? 'ok' : 'bad'}"><b>${s.ok ? '✓' : '✕'} ${label}</b><span>${escapeHtml(s.detail || '')}</span></div>` : '';
      $$('ai-probe').innerHTML = line('Connected', r.reachable) + line('Structured replies', r.json) + line('Can see images', r.vision);
      $$('ai-probe').classList.remove('hidden');
      const ok = !!(r.reachable?.ok && r.json?.ok);
      const message = ok ? (r.vision?.ok ? 'Test passed. Model selected.' : 'Text and structured replies work. Photos need another provider in your fallback chain.') : 'Test failed. Your saved model was kept.';
      const stillSelected = window.AiModels ? window.AiModels.testFinished({ ...candidate, ok, message }) : candidate.provider === $$('set-aiProvider').value && candidate.model === $$('set-aiModel').value.trim();
      $$('ai-test-status').textContent = stillSelected ? message : 'Selection changed during the test. Test your current choice before saving.';
      // Remember what the probe found so calls are shaped to what this model honours.
      if (ok && stillSelected) {
        await saveAiSettings();
        await requestJson('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ aiJsonSchema: true }) });
        if (typeof Chain !== 'undefined') Chain.refresh();
        refreshEstimate();
        flashSaved('Model selected ✓');
      }
    } catch (e) { window.AiModels?.testFinished({ ...candidate, ok: false, message: 'Test failed. Your saved model was kept.' }); $$('ai-test-status').textContent = 'Test failed: ' + e.message; }
    testing = false;
    btn.disabled = !aiTabLoaded;
  }

  async function saveAiSettings() {
    if (!settingsLoaded || !aiTabLoaded || !$$('set-aiProvider').value) throw new Error('Settings are still loading - try again in a moment.');
    if (window.AiModels && !window.AiModels.canSave()) throw new Error('Test the selected model first, or keep the current model.');
    const budget = Dash2Pure.parseMoney($$('set-aiMonthlyBudget').value);
    if (Number.isNaN(budget)) throw new Error('Type the monthly limit as an amount, for example 5 or 2.50.');
    const body = {
      aiEnabled: $$('set-aiEnabled').checked,
      aiConsent: $$('set-aiConsent').checked,
      aiProvider: $$('set-aiProvider').value,
      aiModel: $$('set-aiModel').value.trim(),
      aiBaseUrl: $$('set-aiBaseUrl').value.trim(),
      aiOpenaiApiMode: $$('set-aiOpenaiApiMode').value,
      aiOpenaiModelMode: $$('set-aiOpenaiModelMode').value,
      aiOpenaiStrength: $$('set-aiOpenaiStrength') ? $$('set-aiOpenaiStrength').value : 'balanced',
      aiOpenaiReasoningEffort: $$('set-aiOpenaiReasoningEffort').value,
      aiMode: $$('set-aiMode').value,
      aiAnalyseImages: $$('set-aiAnalyseImages').checked,
      aiAnalyseChats: $$('set-aiAnalyseChats').checked,
      aiAnalyseVideos: $$('set-aiAnalyseVideos').checked,
      aiAnalyseDocuments: $$('set-aiAnalyseDocuments').checked,
      autoReadImportedDocuments: $$('set-autoReadImportedDocuments').checked,
      aiVideoFrames: Number($$('set-aiVideoFrames').value),
      aiDocumentPages: Number($$('set-aiDocumentPages').value),
      aiOcrPages: Number($$('set-aiOcrPages').value),
      aiResumeOnLaunch: $$('set-aiResumeOnLaunch').checked,
      performanceMode: $$('set-performanceMode').value,
    };
    // A blank box leaves the saved limit as it is rather than switching it off.
    if (budget !== null) body.aiMonthlyBudget = budget;
    for (const k of ['aiTranscribeAudio', 'aiTopics', 'aiEmbeddings', 'aiFinals']) { const el = $$('set-' + k); if (el) body[k] = el.checked; }
    const saved = await requestJson('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    // What was just saved here is no longer an unsaved change in the dialog.
    if (typeof clearDirty === 'function') clearDirty(Object.keys(body));
    window.AiModels?.setSaved({ provider: saved.settings.aiProvider, model: saved.settings.aiModel, modelMode: saved.settings.aiOpenaiModelMode || 'manual', baseUrl: saved.settings.aiBaseUrl, apiMode: saved.settings.aiOpenaiApiMode || 'auto', effort: saved.settings.aiOpenaiReasoningEffort || 'auto' });
    if (saved.settings.aiOpenaiModelMode === 'auto') window.AiModels?.refreshAutoSummary();
  }

  /* --- running --- */
  async function run(arrangeOnly) {
    // A setting the engine rejects (an untested model, say) or an engine that
    // is not answering used to leave the button looking dead: say what happened.
    let r;
    try {
      await saveAiSettings();
      r = await (await fetch('/api/ai/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ arrangeOnly }) })).json();
    } catch (e) { $$('ai-run-status').innerHTML = `<span class="bad-text">Not started: ${escapeHtml(e.message || 'the app did not answer')}</span>`; return; }
    if (!r.ok) { $$('ai-run-status').innerHTML = `<span class="bad-text">${escapeHtml(r.message)}</span>`; return; }
    $$('ai-progress').classList.remove('hidden');
    watch();
  }

  // One status call at a time: the next is asked for only after the last
  // answer. `watching` is the current loop; starting a new one ends the old.
  let watching = 0;
  function watch() {
    if (pollTimer) clearTimeout(pollTimer);
    const loop = ++watching;
    const again = () => { if (loop === watching) pollTimer = setTimeout(tick, 1200); };
    const tick = async () => {
      if (loop !== watching) return;
      if (document.hidden) { again(); return; }
      let s;
      try { s = await (await fetch('/api/ai/status')).json(); } catch (e) { again(); return; }
      if (loop !== watching) return;
      state.status = s;
      showRunState(s);
      const total = Math.max(1, s.done + s.failed + s.skipped + s.jobs.queued);
      $$('ai-bar').style.width = Math.round(((s.done + s.failed + s.skipped) / total) * 100) + '%';
      const spend = s.cost ? ` · $${s.cost.toFixed(3)} so far` : '';
      if (s.running) {
        $$('ai-run-status').textContent = s.phase === 'waiting'
          ? `${s.message || 'Waiting for free AI quota.'} ${s.done} done so far.`
          : s.phase === 'arranging'
          ? `Working out the ${s.current || 'groups'}…`
          : s.phase === 'finals' ? 'Looking for versions of the same thing…'
          : `Looked at ${s.done} of ${total}${s.skipped ? `, skipped ${s.skipped}` : ''}${s.failed ? `, ${s.failed} failed` : ''}${spend}${s.current ? ' · ' + s.current : ''}`;
        again();
      } else {
        pollTimer = null;
        $$('ai-bar').style.width = '100%';
        // A stop for the budget or a pause is not "Done".
        const stopped = /^(stopped|paused)/i.test(String(s.message || '')) || !!s.paused;
        $$('ai-run-status').innerHTML = s.error
          ? `<span class="bad-text">${escapeHtml(s.error)}</span>`
          : stopped
          ? `<span class="warn-text">${escapeHtml(s.message || 'Paused. Queued work is kept - press Analyse and sort to resume.')}${spend}</span>`
          : `<span class="ok-text">Done — ${escapeHtml(s.message || 'sorted')}${spend}</span>`;
        refreshEstimate();
        showSpend(s);
        loadLabels(); loadChatGroups();
        if (typeof Finals !== 'undefined') Finals.refreshMarks();
        if (currentView === 'convo') Convo.refreshChats();
      }
    };
    pollTimer = setTimeout(tick, 0);
  }

  /* --- wiring --- */
  showRunState(null);
  $$('btn-ai-test').addEventListener('click', test);
  $$('btn-ai-run').addEventListener('click', () => run(false));
  $$('btn-ai-arrange').addEventListener('click', () => run(true));
  $$('btn-ai-cancel').addEventListener('click', async () => {
    const b = $$('btn-ai-cancel');
    b.disabled = true;
    try {
      await requestJson('/api/ai/cancel', { method: 'POST' });
      $$('ai-run-status').innerHTML = '<span class="warn-text">Pausing after the current item…</span>';
      watch();
    } catch (e) {
      b.disabled = false;
      $$('ai-run-status').innerHTML = `<span class="bad-text">Could not pause: ${escapeHtml(e.message)}</span>`;
    }
  });
  $$('btn-ai-savekey').addEventListener('click', async () => {
    if (!bridge) return;
    const v = $$('ai-key').value.trim();
    if (!v) return;
    // Save it against the provider on screen, so a chain can hold one key each.
    const who = ($$('set-aiProvider') && $$('set-aiProvider').value) || '';
    // A key for a self-chosen service belongs to its address. Saving a new
    // address later drops the key (so a changed address never receives it),
    // so store the address on screen first and the key after it.
    if (who === 'custom') {
      const url = ($$('set-aiBaseUrl')?.value || '').trim();
      try {
        const cur = await requestJson('/api/settings', { timeoutMs: 15000 });
        if (url && url !== ((cur.settings || {}).aiBaseUrl || '')) {
          await requestJson('/api/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ aiProvider: 'custom', aiBaseUrl: url }), timeoutMs: 15000 });
        }
      } catch (e) {
        $$('ai-test-status').innerHTML = `<span class="bad-text">The address could not be saved, so the key was not saved either: ${escapeHtml(e.message)}</span>`;
        return;
      }
    }
    const r = await bridge.setAiKey(v, who);
    if (r.ok) window.AiModels?.invalidateTests?.();
    $$('ai-key').value = '';
    $$('ai-key').placeholder = r.ok ? '•••••••• (saved on this PC)' : 'Paste your key';
    if (r.ok) refreshKeys();
    $$('ai-test-status').innerHTML = r.ok
      ? `<span class="ok-text">Key saved for ${escapeHtml(who || 'this provider')}, encrypted with your Windows account.</span>`
      : `<span class="bad-text">${escapeHtml(r.message || 'Could not save the key')}</span>`;
    if (typeof Chain !== 'undefined') Chain.refresh();
  });
  $$('btn-ai-clearkey').addEventListener('click', async () => {
    if (!bridge) return;
    const who = ($$('set-aiProvider') && $$('set-aiProvider').value) || '';
    if (!who) { $$('ai-test-status').textContent = 'Choose a provider first.'; return; }
    let r;
    try { r = await bridge.setAiKey('', who); } catch (e) { r = { ok: false, message: e.message }; }
    if (r && r.ok) {
      window.AiModels?.invalidateTests?.();
      $$('ai-test-status').textContent = 'Key for ' + who + ' removed from this PC.';
    } else {
      $$('ai-test-status').innerHTML = `<span class="bad-text">${escapeHtml((r && r.message) || 'Could not remove the key.')}</span>`;
    }
    await refreshKeys();
    if (!keyProviders && r && r.ok) $$('ai-key').placeholder = 'Paste your key';
    if (typeof Chain !== 'undefined') Chain.refresh();
  });
  $$('btn-ai-preview').addEventListener('click', async () => {
    const el = $$('ai-preview');
    el.classList.remove('hidden');
    el.textContent = 'Loading…';
    try {
      const p = await (await fetch('/api/ai/preview')).json();
      el.textContent = [
        p.image ? `— for one photo —\nthe image file ${p.image.file} (${Math.round(p.image.sentBytes / 1024)} KB)\n${p.image.text}` : '',
        p.chat ? `\n\n— for one conversation (“${p.chat.name}”) —\n${p.chat.text}` : '',
        p.document ? `\n\n— for one document (“${p.document.name || p.document.file || ''}”) —\n${p.document.text || ''}` : '',
        '\n\nFor video indexing: sampled frames and their timestamps. For scanned documents: selected page images. For AI search: your query and matching saved descriptions. '
          + (fieldEl('aiSendDocumentText')?.checked
            ? 'Document text: up to 9,000 characters of each document go to the AI service, because "Also send the text of documents" is on. '
            : 'AI sorting excludes ordinary document text. ChatGPT access is a separate setting. ')
          + 'Content itself can contain personal information.',
      ].join('');
    } catch (e) { el.textContent = 'Could not build the preview.'; }
  });
  $$('btn-ai-wipe').addEventListener('click', async () => {
    if (!confirm('Delete every AI label and album?\n\n'
      + 'Your photos, videos and messages are not touched. Albums you corrected by hand and the versions you chose as final are forgotten too; files already kept in the Finals folder stay there.\n\n'
      + 'Automatic local document reading will be turned off. Running the sorting again reads everything again and is charged again. What was spent this month still counts towards your monthly limit.')) return;
    try { await requestJson('/api/ai/wipe', { method: 'POST' }); }
    catch (e) { alert('Could not delete the AI labels: ' + e.message); return; }
    $$('set-autoReadImportedDocuments').checked = false;
    state.labels = new Map(); state.groups = []; state.chatGroups = new Map();
    F.album = ''; F.tag = ''; F.project = '';
    for (const id of ['f-album', 'f-tag', 'f-project']) { const el = document.getElementById(id); if (el) el.value = ''; }
    renderAlbumBar(); renderTagBar();
    if (typeof refreshFilterOptions === 'function') refreshFilterOptions();
    render(allItems); refreshEstimate();
    try { const st = await requestJson('/api/ai/status'); state.status = st; showSpend(st); } catch (_) {}
    Convo.refreshChats();
  });

  /* --- correcting the AI, from the lightbox --- */
  // A move is not just a change of album — it is recorded and replayed as a
  // house rule the next time the groups are worked out.
  function albumPicker(r) {
    const cur = (state.labels.get(r.id) || {}).groupId || '';
    return `<span class="m-album"><label for="lb-album">Album</label><select id="lb-album">
      <option value="">— not in an album —</option>
      ${state.groups.map((g) => `<option value="${g.id}"${g.id === cur ? ' selected' : ''}>${escapeHtml((g.emoji ? g.emoji + ' ' : '') + g.name)}</option>`).join('')}
    </select></span>`;
  }

  function bindAlbumPicker(r) {
    const sel = document.getElementById('lb-album');
    if (!sel) return;
    let before = sel.value;
    sel.addEventListener('change', async () => {
      // Voice notes and audio are labelled as 'audio'; filed as 'image' the move was lost.
      const kind = r.kind === 'document' ? 'document' : r.kind === 'video' ? 'video'
        : (r.kind === 'voice' || r.kind === 'audio') ? 'audio' : 'image';
      const choice = sel.value;
      try {
        await requestJson('/api/ai/group/assign', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind, refId: r.id, groupId: choice || null }),
        });
      } catch (e) {
        sel.value = before;
        const msg = 'Could not move it to that album: ' + e.message;
        if (window.Workspace && typeof window.Workspace.toast === 'function') window.Workspace.toast(msg); else alert(msg);
        return;
      }
      before = choice;
      await loadLabels();     // redraws what the new album changes, and nothing else
    });
  }

  return {
    loadLabels, loadChatGroups, ensureChatGroups, loadSettingsTab, refreshEstimate, matchesText, matchesChat,
    labelFor, chatLabelFor, renderAlbumBar, renderTagBar, saveAiSettings, albumPicker, bindAlbumPicker, tagCounts, hasTag, labelCount, selectAlbum,
    groups: () => state.groups,
    chatGroups, chatGroupIdForName,
  };
})();

/* ---------- Boot + polling ---------- */
maybeRunWizard();
if (typeof bindFilters === 'function') bindFilters();
pollWhenVisible(loadState, 5000);
pollWhenVisible(refreshKeyphone, 10000);
pollWhenVisible(() => { if (currentView === 'convo') Convo.pollActive(); }, 6000);
pollWhenVisible(() => { if (currentView === 'convo') Convo.refreshChats(); }, 12000);
document.addEventListener('visibilitychange', () => { if (document.hidden) document.querySelectorAll('#gallery .tile-vid').forEach(media => media.pause()); });
// A file dragged from Explorer and dropped on the window used to replace the
// dashboard with that file, with no way back. Nothing here takes dropped files.
document.addEventListener('dragover', (e) => {
  if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'none'; }
});
document.addEventListener('drop', (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault(); });

// Keep the dashboard dormant when minimized and refresh immediately on return.
// Capture and scheduled jobs live in the engine and continue independently.
function pollWhenVisible(task, interval) {
  let timer;
  function schedule() {
    clearInterval(timer);
    if (!document.hidden) {
      task();
      timer = setInterval(task, interval);
    }
  }
  document.addEventListener('visibilitychange', schedule);
  timer = document.hidden ? null : setInterval(task, interval);
}

/* ---------- Quick play ---------------------------------------------------
   A vertical feed of the videos currently on screen. Scroll-snap does the
   paging; only the visible slide and its neighbours ever hold a <video>,
   because these files live on a cloud drive and mounting forty of them at
   once would spin the disk for minutes and hold the memory for as long. */
const Reels = (() => {
  const root = document.getElementById('reels');
  if (!root) return { open() {}, close() {}, isOpen: () => false, currentId: () => null };
  const track = document.getElementById('reels-track');
  const countEl = document.getElementById('reels-count');
  const hintEl = document.getElementById('reels-hint');
  const muteBtn = document.getElementById('reels-mute');

  let items = [];
  let current = -1;
  let opener = null;         // gets the focus back on close
  let muted = true;          // browsers refuse an unmuted autoplay; the button opts back in
  // The slide a deliberate step is gliding to. The track scrolls smoothly, and
  // the positions it passes on the way used to switch back to the video being
  // left half way through every step.
  let pending = null, pendingTimer = null;
  function aimAt(i) {
    pending = i;
    clearTimeout(pendingTimer);
    // Scroll events can be skipped while the page is not drawing; never wait forever.
    pendingTimer = setTimeout(() => { pending = null; }, 700);
  }
  function landed() { pending = null; clearTimeout(pendingTimer); pendingTimer = null; }

  const slideAt = (i) => track.children[i];
  const videoAt = (i) => { const s = slideAt(i); return s ? s.querySelector('video') : null; };

  function mount(i) {
    const slide = slideAt(i);
    if (!slide || slide.dataset.mounted === '1') return;
    slide.dataset.mounted = '1';
    const r = items[i];
    const v = document.createElement('video');
    v.src = r.serve;
    v.loop = true;
    v.muted = muted;
    v.playsInline = true;
    v.preload = 'auto';
    v.addEventListener('loadeddata', () => {
      const h = slide.querySelector('.reel-holder');
      if (h) h.remove();
    });
    v.addEventListener('error', () => {
      const h = slide.querySelector('.reel-holder');
      if (h) h.innerHTML = '<div class="reel-failed">This video cannot be played.<br>If it lives in your cloud folder, the drive may be offline.</div>';
    });
    slide.insertBefore(v, slide.firstChild);
  }

  function unmount(i) {
    const slide = slideAt(i);
    if (!slide || slide.dataset.mounted !== '1') return;
    const v = slide.querySelector('video');
    if (v) { v.pause(); v.removeAttribute('src'); v.load(); v.remove(); }
    slide.dataset.mounted = '';
    slide.classList.remove('is-paused');
    if (!slide.querySelector('.reel-holder')) {
      const h = document.createElement('div');
      h.className = 'reel-holder';
      h.innerHTML = '<div class="reel-spin"></div>';
      slide.insertBefore(h, slide.firstChild);
    }
  }

  function activate(i) {
    if (i === current || i < 0 || i >= items.length) return;
    current = i;
    countEl.textContent = (i + 1) + ' / ' + items.length;
    // Keep a one-slide window either side: the next video is already buffering
    // by the time it is scrolled to, and everything else is released.
    for (let k = 0; k < items.length; k++) {
      if (Math.abs(k - i) <= 1) mount(k); else unmount(k);
    }
    for (let k = 0; k < items.length; k++) {
      const v = videoAt(k);
      if (!v) continue;
      if (k === i) {
        v.muted = muted;
        try { v.currentTime = 0; } catch (_) {}
        // An unmuted autoplay can still be refused; fall back rather than sit
        // silent. Any other failure - a play() cut short because the video was
        // paused or moved past - says nothing about sound and is ignored.
        v.play().catch((err) => {
          if (err && err.name === 'NotAllowedError' && videoAt(current) === v) {
            muted = true; v.muted = true; syncMute(); v.play().catch(() => {});
          }
        });
      } else {
        v.pause();
      }
    }
    if (i > 0) hintEl.classList.add('gone');
  }

  function syncMute() {
    muteBtn.textContent = muted ? '🔇' : '🔊';
    muteBtn.title = muted ? 'Sound off — click for sound (M)' : 'Sound on (M)';
  }

  function toggleMute() {
    muted = !muted;
    syncMute();
    const v = videoAt(current);
    if (v) { v.muted = muted; if (!muted) v.play().catch(() => {}); }
  }

  function togglePlay() {
    const slide = slideAt(current);
    const v = slide ? slide.querySelector('video') : null;
    if (!v) return;
    if (v.paused) { v.play().catch(() => {}); slide.classList.remove('is-paused'); }
    else { v.pause(); slide.classList.add('is-paused'); }
  }

  function go(delta) {
    const next = current + delta;
    if (next < 0 || next >= items.length) return;
    aimAt(next);
    track.scrollTop = next * track.clientHeight;
    // Don't wait for the scroll event to report where we landed: scroll events
    // are dispatched with the rendering steps, which a page that isn't drawing
    // skips entirely. Moving deliberately, we already know the destination.
    activate(next);
  }

  function open(list, startIndex) {
    items = list || [];
    if (!items.length) return;
    track.innerHTML = '';
    current = -1;
    muted = true;
    syncMute();
    hintEl.classList.remove('gone');

    for (const r of items) {
      const slide = document.createElement('div');
      slide.className = 'reel';
      const when = new Date(r.ts).toLocaleString();
      const cap = r.caption ? '<div class="reel-cap">' + escapeHtml(r.caption) + '</div>' : '';
      slide.innerHTML = '<div class="reel-holder"><div class="reel-spin"></div></div>'
        + '<div class="reel-paused">⏸</div>'
        + '<div class="reel-meta">'
        + '<div class="reel-chat">' + escapeHtml(r.chat || 'unknown') + '</div>'
        + '<div class="reel-sub">' + (r.dir === 'out' ? 'Sent' : 'Received') + ' · ' + escapeHtml(when) + '</div>'
        + cap
        + '</div>';
      slide.addEventListener('click', (e) => { if (!e.target.closest('.reels-bar')) togglePlay(); });
      track.appendChild(slide);
    }

    if (root.classList.contains('hidden')) opener = document.activeElement;
    root.classList.remove('hidden');
    // On the feed itself, not on a button: Space is there to pause.
    root.focus({ preventScroll: true });

    const start = Math.max(0, Math.min(startIndex || 0, items.length - 1));
    aimAt(start);
    track.scrollTop = start * track.clientHeight;
    activate(start);
  }

  function close() {
    for (let k = 0; k < items.length; k++) unmount(k);
    root.classList.add('hidden');
    // One frame later: until then the page behind cannot take the focus.
    const back = opener;
    opener = null;
    requestAnimationFrame(() => {
      const focused = document.activeElement;
      if (back?.isConnected && !back.closest('[inert]') && (focused === document.body || root.contains(focused))) back.focus({ preventScroll: true });
    });
    track.innerHTML = '';
    items = [];
    current = -1;
    landed();
    resumeOnShow = false;
  }

  // Whatever moved the scroll - wheel, touch, keyboard, snap settling - the
  // slide on screen is scrollTop / height. Done synchronously and on purpose:
  // requestAnimationFrame is suspended whenever the page isn't drawing (a
  // background tab, a minimised window), and deferring to it there would leave
  // the feed scrolled to a video that never starts. The work is a division and
  // a comparison; activate() returns immediately unless the slide changed.
  track.addEventListener('scroll', () => {
    if (!items.length) return;
    const i = Dash2Pure.indexForScroll(track.scrollTop, track.clientHeight, pending);
    if (i === null) return;        // still gliding towards the slide a step chose
    if (pending !== null) landed();
    activate(i);
  });
  track.addEventListener('scrollend', () => {
    if (!items.length) return;
    landed();
    activate(Math.round(track.scrollTop / (track.clientHeight || 1)));
  });

  // Closing the window to the tray only hides it: stop the video (and its
  // sound) then, and carry on where it was when the window comes back.
  let resumeOnShow = false;
  document.addEventListener('visibilitychange', () => {
    if (root.classList.contains('hidden')) return;
    const v = videoAt(current);
    if (document.hidden) {
      resumeOnShow = !!(v && !v.paused);
      for (let k = 0; k < items.length; k++) { const x = videoAt(k); if (x) x.pause(); }
    } else if (resumeOnShow) {
      resumeOnShow = false;
      if (v) v.play().catch(() => {});
    }
  });

  // One wheel gesture, one video. Left to CSS alone, a normal notch or two of
  // wheel moves a few hundred pixels - less than half a slide - and mandatory
  // snapping pulls it straight back to the video it started on, so the feed
  // feels stuck. Taking the gesture ourselves is what makes it read like the
  // apps this is modelled on. Touch is left alone: a swipe already carries
  // enough momentum, and the native handling has the better feel.
  let wheelLock = false;
  track.addEventListener('wheel', (e) => {
    if (!items.length) return;
    e.preventDefault();
    if (wheelLock || Math.abs(e.deltaY) < 4) return;
    wheelLock = true;
    go(e.deltaY > 0 ? 1 : -1);
    setTimeout(() => { wheelLock = false; }, 420);   // ignore the tail of one flick
  }, { passive: false });

  document.getElementById('reels-close').addEventListener('click', close);
  document.getElementById('reels-back').addEventListener('click', close);
  // After a mouse click Space goes on pausing; from the keyboard the button keeps the focus.
  muteBtn.addEventListener('click', (e) => { toggleMute(); if (e.detail) root.focus({ preventScroll: true }); });

  document.addEventListener('keydown', (e) => {
    if (root.classList.contains('hidden')) return;
    if (e.key === 'Escape') { close(); return; }
    if (e.key === ' ' && e.target.closest('button')) return;   // that button does its own work
    // A held key repeats: one step per press, the same as one wheel gesture.
    if (e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === 'j') { e.preventDefault(); if (!e.repeat) go(1); }
    if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'k') { e.preventDefault(); if (!e.repeat) go(-1); }
    if (e.key === ' ') { e.preventDefault(); togglePlay(); }
    if (e.key === 'm' || e.key === 'M') toggleMute();
  });

  return {
    open: open, close: close, isOpen: () => !root.classList.contains('hidden'),
    currentId: () => (!root.classList.contains('hidden') && items[current] ? items[current].id : null),
  };
})();

// Plays whatever the current filter is showing, so a search for one chat and
// then Quick play walks that chat's videos and nothing else.
function openQuickPlay(startId) {
  const vids = filteredCache.filter((r) => r.kind === 'video');
  if (!vids.length) {
    alert('No videos to play here.\n\nPick the Videos tab, or clear the filter, and try again.');
    return;
  }
  const at = startId ? vids.findIndex((r) => r.id === startId) : 0;
  Reels.open(vids, at < 0 ? 0 : at);
}

(function bindQuickPlay() {
  const b = document.getElementById('reels-open');
  if (b) b.addEventListener('click', () => openQuickPlay(null));
})();

/* ---------- Filters --------------------------------------------------------
   The tab strip answers "photos or videos"; this answers everything else the
   records actually carry — kind, direction, album, project, a date range, and
   what order to read them in. Kept in one object so matchesFilter has a single
   place to look and the Clear button is one assignment. */

// Show every source, including ones that have not imported anything yet.
function renderSourceBar() {
  const counts = {};
  for (const r of allItems) {
    for (const id of [srcOf(r), ...Object.keys(r.alsoFrom || {})]) counts[id] = (counts[id] || 0) + 1;
  }
  const btn = (id, label, n) => '<button data-source="' + id + '"' + ((F.source || '') === id ? ' class="active"' : '') + '>' + escapeHtml(label) + '<span class="n">' + n + '</span></button>';
  const html = btn('', 'All', allItems.length) + SOURCES.map((s) => btn(s.id, s.glyph + ' ' + s.label, counts[s.id] || 0)).join('');
  const overview = fEl('ov-sources');
  if (overview) overview.innerHTML = html;
  const select = fEl('library-source');
  select.innerHTML = '<option value="">All sources</option>' + SOURCES.map(source =>
    '<option value="' + source.id + '">' + source.label + ' (' + (counts[source.id] || 0) + ')</option>').join('');
  select.value = F.source;
}
fEl('library-source').addEventListener('change', event => {
  F.source = event.target.value;
  renderSourceBar();
  render(allItems);
});
document.addEventListener('click', (e) => {
  const b = e.target.closest('#source button[data-source], #ov-sources button[data-source]');
  if (!b) return;
  F.source = b.dataset.source || '';
  renderSourceBar();
  render(allItems);
  if (typeof Overview !== 'undefined') Overview.render();
});

// Sort is never a filter: it changes the order, not what is shown.
function filtersActive() {
  return !!(F.favorite || F.q || F.source || F.kind || F.exact || F.dir || F.album || F.project || F.tag || F.backup || F.final || F.from || F.to);
}

// Everything the gallery can be narrowed by, one line each, so the bar above
// the gallery can say exactly what is in force and take any one of them off.
const ACTIVE_LABELS = {
  q: (v) => '“' + v + '”',
  contentScope: (v) => v === 'names' ? 'Names & captions' : 'Contents only',
  exact: (v) => ({ image: 'Photos only', video: 'Videos only', sticker: 'Stickers', voice: 'Voice notes', audio: 'Audio', document: 'Documents' })[v] || v,
  dir: (v) => v === 'in' ? 'Received' : 'Sent',
  album: (v) => v === 'unsorted' ? 'No album yet' : 'Album: ' + (((typeof AI !== 'undefined' && AI.groups()) || []).find((g) => g.id === v) || { name: v }).name,
  project: (v) => 'Project: ' + (((typeof AI !== 'undefined' && AI.chatGroups()) || []).find((g) => g.id === v) || { name: v }).name,
  tag: (v) => '#' + v,
  backup: (v) => v === 'local' ? 'On this PC only' : 'In cloud folder',
  final: (v) => v === 'kept' ? 'Kept as final' : 'Has versions',
  from: (v) => 'From ' + v,
  to: (v) => 'To ' + v,
};
function renderActiveBar() {
  const bar = fEl('activebar');
  if (!bar) return;
  const chips = [];
  // Category, file type, source and Favourites stay visible in their own controls.
  // Only filters that would otherwise be hidden need a removal button.
  for (const k of Object.keys(ACTIVE_LABELS)) {
    if (!F[k] || (k === 'contentScope' && F[k] === 'all')) continue;
    const label = escapeHtml(ACTIVE_LABELS[k](F[k]));
    chips.push('<button class="chip active" data-clear="' + k + '" aria-label="Remove ' + label + '"><span>' + label + '</span><span class="x" aria-hidden="true">×</span></button>');
  }
  const html = chips.length ? chips.join('') + '<button class="chip clear" data-clear="*">Clear filters</button>' : '';
  if (bar.innerHTML !== html) bar.innerHTML = html;
}
function clearAll() { resetLibraryFilters(''); }
window.openKeyphoneLibrary = function () {
  resetLibraryFilters('keyphone');
  setView('media');
  return window.refreshKeyphoneLibrary();
};
function resetLibraryFilters(source, favorite = false) {
  Object.assign(F, { q: '', contentScope: 'all', source, kind: '', fileType:'', exact: '', dir: '', album: '', project: '', tag: '', backup: '', final: '', from: '', to: '', favorite });
  if(fEl('document-type'))fEl('document-type').value='';
  if (fEl('content-scope')) fEl('content-scope').value = 'all';
  if (els.search) els.search.value = '';
  for (const id of ['f-exact', 'f-dir', 'f-album', 'f-project', 'f-tag', 'f-backup', 'f-final', 'f-from', 'f-to']) { const e = fEl(id); if (e) e.value = ''; }
  syncKindUi();
  if (typeof renderSourceBar === 'function') renderSourceBar();
  if (typeof AI !== 'undefined') { AI.renderAlbumBar(); AI.renderTagBar(); }
  if (window.ContentSearch) window.ContentSearch.query('');
  else render(allItems);
}
function clearOne(k) {
  if (k === '*') return resetLibraryFilters('', F.favorite);
  if (k === 'contentScope') {
    F.contentScope = fEl('content-scope').value = 'all';
    return window.ContentSearch.query(els.search.value);
  }
  F[k] = '';
  if (k === 'q' && els.search) { els.search.value = ''; if (window.ContentSearch) return window.ContentSearch.query(''); }
  const ids = { exact: 'f-exact', dir: 'f-dir', album: 'f-album', project: 'f-project', tag: 'f-tag', backup: 'f-backup', final: 'f-final', from: 'f-from', to: 'f-to' };
  if (ids[k]) { const e = fEl(ids[k]); if (e) e.value = ''; }
  if (k === 'kind') syncKindUi();
  if (k === 'source' && typeof renderSourceBar === 'function') renderSourceBar();
  if (k === 'album' && typeof AI !== 'undefined') AI.renderAlbumBar();
  if (k === 'tag' && typeof AI !== 'undefined') AI.renderTagBar();
  render(allItems);
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('#activebar button[data-clear]');
  if (!b) return;
  clearOne(b.dataset.clear);
  const next = fEl('activebar').querySelector('button') || fEl('filters-open');
  if (b.dataset.clear === 'contentScope') els.search.focus();
  else next.focus({ preventScroll: true });
});

// Applied after the tab strip and the search box have had their say.
function matchesAdvanced(r) {
  if (F.source && !fromSource(r, F.source)) return false;
  if (F.kind === 'photos' && !(r.kind === 'image' || r.kind === 'sticker')) return false;
  if (F.kind === 'videos' && r.kind !== 'video') return false;
  if (F.kind === 'files' && !FILE_KINDS.has(r.kind)) return false;
  if(F.kind==='files'&&F.fileType&&window.ArchiveTools?.fileType(r)!==F.fileType)return false;
  if (F.exact && r.kind !== F.exact) return false;
  if (F.backup) {
    // Unchecked files must never be inferred to have a cloud copy merely
    // because the app did not return them in the PC-only list.
    if (!Backup.canFilter() || r.sample || DashPure.isKeyphonePreview(r)) return false;
    const local = Backup.onlyHere().has(r.id);
    if (F.backup === 'local' ? !local : local) return false;
  }
  if (F.dir && r.dir !== F.dir) return false;
  if (F.from || F.to) {
    const ms = LibraryOrder.time(r);
    if (ms === null || (F.from && ms < Date.parse(F.from + 'T00:00:00')) || (F.to && ms > Date.parse(F.to + 'T23:59:59.999'))) return false;
  }
  if (F.album) {
    const g = (typeof AI !== 'undefined' && AI.labelFor(r.id)) || null;
    const inAlbum = g && g.groupId;
    if (F.album === 'unsorted' ? inAlbum : (!g || g.groupId !== F.album)) return false;
  }
  if (F.project) {
    // A media item belongs to a project through the chat it arrived in.
    const cg = typeof AI !== 'undefined' ? AI.chatGroupIdForName(r.chat) : null;
    if (cg !== F.project) return false;
  }
  if (F.tag && !(typeof AI !== 'undefined' && AI.hasTag(r.id, F.tag))) return false;
  if (F.final && typeof Finals !== 'undefined') {
    if (F.final === 'kept' && !Finals.isKept(r.id)) return false;
    if (F.final === 'suggested' && !Finals.isSuggested(r.id)) return false;
  }
  return true;
}

function sortRecords(list) {
  return list.sort(LibraryOrder.compare(F.sort, id => window.ContentSearch?.score(id) || 0, libraryTitle));
}

// Album and project lists come from whatever the AI actually produced, so the
// menus can't offer a grouping that doesn't exist.
function refreshFilterOptions() {
  if (typeof AI === 'undefined') return;
  const albums = AI.groups() || [];
  const projects = AI.chatGroups() || [];
  const fill = (sel, items, anyLabel) => {
    if (!sel) return;
    const keep = sel.value;
    sel.innerHTML = `<option value="">${anyLabel}</option>`
      + items.map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml((g.emoji ? g.emoji + ' ' : '') + g.name)}</option>`).join('');
    if ([...sel.options].some((o) => o.value === keep)) sel.value = keep;
  };
  fill(fEl('f-album'), albums, 'Any album');
  fill(fEl('f-project'), projects, 'Any project');

  // The tag menu is rebuilt from the labels themselves, so it always offers
  // exactly the words this library has been described with — and grows on its
  // own as more photos are read. A tag used once is noise in a menu; two is
  // the point at which it groups something.
  const tags = (AI.tagCounts && AI.tagCounts(2)) || [];
  const tagSel = fEl('f-tag');
  if (tagSel) {
    const keepTag = tagSel.value;
    tagSel.innerHTML = '<option value="">Any tag</option>'
      + tags.slice(0, 60).map((x) =>
        '<option value="' + escapeHtml(x.tag) + '">' + escapeHtml(x.tag) + ' (' + x.count + ')</option>').join('');
    if ([...tagSel.options].some((o) => o.value === keepTag)) tagSel.value = keepTag;
    tagSel.disabled = !tags.length;
  }
  const bar = fEl('filterbar');
  // Nothing to filter by yet is worth saying, rather than two empty menus.
  const none = !albums.length && !projects.length;
  const al = fEl('f-album'), pr = fEl('f-project');
  if (al) al.disabled = !albums.length;
  if (pr) pr.disabled = !projects.length;
  if (bar && none) bar.dataset.nogroups = '1'; else if (bar) delete bar.dataset.nogroups;
}

function bindFilters() {
  const open = fEl('filters-open'), bar = fEl('filterbar');
  if (!open || !bar) return;
  const showFilters = visible => {
    bar.classList.toggle('hidden', !visible);
    open.setAttribute('aria-expanded', String(visible));
    if (visible) {
      refreshFilterOptions();
      fEl('f-dir').focus({ preventScroll: true });
    } else open.focus();
  };
  open.addEventListener('click', () => showFilters(bar.classList.contains('hidden')));
  fEl('filters-done').addEventListener('click', () => showFilters(false));
  bar.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    showFilters(false);
  });
  // Dismiss the view popover before a dialog remembers its opener.
  const menu = fEl('library-menu');
  menu.addEventListener('click', event => {
    if (!event.target.closest('#save-view, #export-matching, #reels-open')) return;
    menu.hidePopover();
    fEl('library-view').focus({ preventScroll: true });
  }, true);
  fEl('f-exact').addEventListener('change', event => {
    F.exact = event.target.value;
    if (F.exact && F.fileType) F.fileType = fEl('document-type').value = '';
    syncKindUi();
    render(allItems);
  });
  const wire = (id, key) => {
    const el = fEl(id);
    if (!el) return;
    el.addEventListener('change', () => { F[key] = el.value; render(allItems); });
  };
  wire('f-backup', 'backup'); wire('f-dir', 'dir'); wire('f-final', 'final');
  wire('f-project', 'project'); wire('f-from', 'from'); wire('f-to', 'to');
  const albSel = fEl('f-album');
  if (albSel) albSel.addEventListener('change', () => { F.album = albSel.value; if (typeof AI !== 'undefined') AI.renderAlbumBar(); render(allItems); });
  const tagSel = fEl('f-tag');
  if (tagSel) tagSel.addEventListener('change', () => {
    F.tag = tagSel.value;
    if (typeof AI !== 'undefined' && AI.renderTagBar) AI.renderTagBar();
    render(allItems);
  });
  wire('f-sort', 'sort');
  // Clearing lives in the active bar above the gallery now (clearAll).
}

// "Showing 12 of 431" only when something is actually narrowing the view —
// otherwise it is noise restating the count already in the header.
function updateFilterCount() {
  renderActiveBar();
  const open = fEl('filters-open');
  if (open) {
    const count = Object.keys(ACTIVE_LABELS).filter(k => k !== 'q' && F[k] && !(k === 'contentScope' && F[k] === 'all')).length;
    open.classList.toggle('on', count > 0);
    open.querySelector('span').textContent = count ? 'Filters (' + count + ')' : 'Filters';
  }
}

/* ---------- Last synced ---------- */
function ago(ms) {
  if (!ms) return null;
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return m + (m === 1 ? ' minute ago' : ' minutes ago');
  const h = Math.round(m / 60);
  if (h < 24) return h + (h === 1 ? ' hour ago' : ' hours ago');
  const d = Math.round(h / 24);
  return d + (d === 1 ? ' day ago' : ' days ago');
}

function syncLine(s) {
  const saved = s.health && s.health.lastCaptureAt ? ago(s.health.lastCaptureAt) : null;
  const imported = s.backfill && s.backfill.lastImportAt ? ago(s.backfill.lastImportAt) : null;
  const el = document.getElementById('last-sync-line');
  if (el) {
    const gaps = s.sync && s.sync.gaps > 0 ? s.sync.gaps : 0;
    el.textContent = 'Last import: ' + (imported
      ? imported + ' (' + new Date(s.backfill.lastImportAt).toLocaleString() + ')'
      : 'never')
      + (gaps ? ' · ' + gaps + (gaps === 1 ? ' chat has' : ' chats have') + ' missing messages or files - run Import history' : '');
  }
  // Live capture is the one people mean by "is it working right now".
  return saved ? ' · saved ' + saved : '';
}


/* ---------- Version and updates -------------------------------------------
   Updating quietly in the background is right; being unable to find out which
   version you are on, or whether one is waiting, is not. The badge sits beside
   the title and turns green when an update has downloaded. */
let lastSeenVersion = null;

function showVersion(v) {
  const el = document.getElementById('ver-badge');
  if (!el || !v) return;
  lastSeenVersion = v;
  if (!el.dataset.state) el.textContent = 'v' + v;
}

function describeUpdate(u) {
  if (!u) return '';
  if (!u.packaged) return 'Running from source — updates apply to installed copies.';
  if (u.status === 'checking') return 'Checking for updates…';
  if (u.status === 'downloading') return `Downloading ${u.version || 'an update'}… ${u.percent || 0}%`;
  if (u.status === 'ready') return `Version ${u.version} is downloaded and installs when you quit.`;
  if (u.status === 'installing') return `Installing ${u.version}… The app will reopen automatically.`;
  if (u.status === 'error') return 'Could not check for updates: ' + (u.error || 'unknown');
  if (u.status === 'current' && u.latestVersion && u.latestVersion !== u.current) return `Installed: ${u.current}. Latest release: ${u.latestVersion}. No compatible update is available.`;
  if (u.status === 'current') return `You're on the latest version (${u.current}).`;
  return `Version ${u.current}`;
}

async function refreshUpdateStatus(update) {
  const line = document.getElementById('version-line');
  const badge = document.getElementById('ver-badge');
  if (!bridge || !bridge.updateStatus) {
    if (line) line.textContent = lastSeenVersion
      ? `Version ${lastSeenVersion} — open the desktop app for updates.` : '';
    return;
  }
  let u = null;
  try { u = update || await bridge.updateStatus(); } catch (e) { return; }
  if (line) line.textContent = describeUpdate(u);
  const checked = document.getElementById('update-checked-at');
  if (checked) checked.textContent = u.checkedAt ? 'Last successful check: ' + new Date(u.checkedAt).toLocaleString() : 'No successful update check yet.';
  if (badge && u.current) {
    // An update waiting is the one thing worth colouring; everything else is
    // just a number people occasionally want to read.
    if (u.status === 'ready') {
      badge.textContent = 'v' + u.current + ' → ' + u.version;
      badge.dataset.state = 'ready';
      badge.classList.add('update');
      badge.title = 'Version ' + u.version + ' is ready — click to install';
    } else {
      badge.textContent = 'v' + u.current;
      delete badge.dataset.state;
      badge.classList.remove('update');
      badge.title = describeUpdate(u);
    }
  }
}

(function bindVersionUi() {
  document.getElementById('read-release-notes').addEventListener('click', () => {
    if (!closeSettings()) return;
    setView('news');
    queueMicrotask(() => document.querySelector('#viewtoggle [data-v="news"]').focus());
  });
  const badge = document.getElementById('ver-badge');

  // One button in the header does the whole thing: asks, says what it found,
  // and installs from here. States are read from the shell, so what it says
  // is what the updater is doing.
  const ub = document.getElementById('update-btn');
  const settingsCheck = document.getElementById('btn-check-updates');
  if (ub) {
    let watching = null;
    const paint = (u) => {
      if (!u) return;
      const busy = ['checking', 'downloading', 'installing'].includes(u.status);
      settingsCheck?.classList.toggle('primary', u.status === 'ready');
      for (const button of [ub, settingsCheck].filter(Boolean)) {
        button.classList.toggle('busy', busy);
        button.classList.toggle('ready', u.status === 'ready');
        button.disabled = busy || !u.packaged;
        button.title = describeUpdate(u);
        button.setAttribute('aria-busy', String(busy));
        if (!u.packaged) button.textContent = 'Desktop app updates';
        else if (u.status === 'checking') button.textContent = 'Checking…';
        else if (u.status === 'downloading') button.textContent = 'Downloading ' + (u.percent || 0) + '%';
        else if (u.status === 'installing') button.textContent = 'Installing…';
        else if (u.status === 'ready') button.textContent = 'Install ' + u.version + ' and restart';
        else if (u.status === 'error') button.textContent = 'Retry update check';
        else if (u.status === 'current' && (!u.latestVersion || u.latestVersion === u.current) && u.checkedAt && Date.now() - u.checkedAt < 60000) button.textContent = 'Up to date · v' + u.current;
        else button.textContent = 'Check for updates';
      }
    };
    const poll = async () => {
      clearTimeout(watching);
      if (document.hidden) return;
      if (!bridge || !bridge.updateStatus) return;
      let u = null; try { u = await bridge.updateStatus(); } catch (e) { return; }
      paint(u);
      await refreshUpdateStatus(u);
      if (u && (u.status === 'checking' || u.status === 'downloading')) { clearTimeout(watching); watching = setTimeout(poll, 1500); }
    };
    const checkOrInstall = async () => {
      if (!bridge) { alert('Open the WhatsBackUp window to check for updates.'); return; }
      let u = null; try { u = await bridge.updateStatus(); } catch (e) {}
      if (u && u.status === 'ready' && bridge.installUpdate) {
        if (settingsDirty.size && !closeSettings()) return;
        if (!confirm('Install ' + u.version + ' and restart WhatsBackUp?\n\nCapture resumes when the app reopens.')) return;
        paint({ ...u, status: 'installing' });
        try { await bridge.installUpdate(); }
        catch { window.Workspace.toast('Could not start the update. Please try again.'); }
        await poll();
        return;
      }
      paint({ ...u, packaged: true, status: 'checking' });
      try { await bridge.checkUpdates(true); }
      catch (e) { paint({ ...u, packaged: true, status: 'error', error: e.message || 'The desktop updater did not respond.' }); return; }
      clearTimeout(watching);
      await poll();
    };
    ub.addEventListener('click', checkOrInstall);
    badge?.addEventListener('click', () => badge.dataset.state === 'ready' ? checkOrInstall() : openSettingsTab('app'));
    if (settingsCheck) settingsCheck.addEventListener('click', checkOrInstall);
    if (!bridge?.updateStatus) {
      ub.hidden = true;
      if (settingsCheck) settingsCheck.hidden = true;
      refreshUpdateStatus();
      return;
    }
    poll();
    pollWhenVisible(poll, 15000);
  } else pollWhenVisible(refreshUpdateStatus, 15000);
})();

/* ---------- Status Studio -------------------------------------------------
   The dashboard for automated statuses. Everything here talks to the engine
   over the same local API as the rest; nothing posts unless consent is on,
   and nothing posts for real while dry-run is on. */
const StatusView = (function () {
  const $$id = (x) => document.getElementById(x);
  const els2 = {
    consent: $$id('st-consent'), consentCheck: $$id('st-consent-check'), consentGo: $$id('st-consent-go'),
    main: $$id('st-main'),
    pillMode: $$id('st-pill-mode'), pillToday: $$id('st-pill-today'), pillNext: $$id('st-pill-next'),
    dryrun: $$id('st-dryrun'), paused: $$id('st-paused'),
    text: $$id('st-text'), templates: $$id('st-templates'),
    postNow: $$id('st-post-now'), queueAdd: $$id('st-queue-add'), composeNote: $$id('st-compose-note'),
    writer: $$id('st-writer'), aiPrompt: $$id('st-ai-prompt'), chatAware: $$id('st-chat-aware'), aiWrite: $$id('st-ai-write'), aiNote: $$id('st-ai-note'),
    slots: $$id('st-slots'), folderLine: $$id('st-folder-line'),
    nsKind: $$id('ns-kind'), nsWeekday: $$id('ns-weekday'), nsAt: $$id('ns-at'), nsEvery: $$id('ns-every'),
    nsSource: $$id('ns-source'), nsAlbum: $$id('ns-album'), nsAdd: $$id('ns-add'),
    queue: $$id('st-queue'), queueCount: $$id('st-queue-count'),
    history: $$id('st-history'),
    note: $$id('st-note'), slotNote: $$id('ns-note'), consentNote: $$id('st-consent-note'),
  };
  if (!els2.main) return { enter() {} };

  let template = 'gradient';
  let sum = null;

  const jpost = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }).then((r) => r.json());
  const saveSetting = (patch) => jpost('/api/settings', patch);
  // The same, but a refusal or an error reply is an error here too.
  const send = (url, body) => requestJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  // What the app said, or that it said nothing.
  const reason = (e) => (e.name === 'Error' ? e.message : 'The app did not answer. Try again in a moment.');
  function showNote(el, text) {
    el.textContent = text || '';
    el.classList.toggle('hidden', !text);
  }
  // The line under the switches. One about a failed refresh has a Try again,
  // and goes away by itself when a later refresh works.
  let refreshNote = false;
  function studioNote(text, retry) {
    refreshNote = !!retry;
    showNote(els2.note, text);
    if (!text) return;
    const line = document.createElement('span');
    line.textContent = text;
    els2.note.replaceChildren(line);
    if (!retry) return;
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'btn small'; button.style.marginLeft = '8px'; button.textContent = 'Try again';
    button.addEventListener('click', retry);
    els2.note.append(button);
  }

  /* ---- header pills ---- */
  function renderSummary() {
    if (!sum) return;
    els2.pillMode.textContent = sum.dryRun ? 'dry run — nothing sends' : 'LIVE';
    els2.pillMode.className = 'pill ' + (sum.dryRun ? 'warn' : 'live');
    els2.pillToday.textContent = `${sum.postsToday} posted today`;
    const nexts = (sum.slots || []).filter((s) => s.enabled && s.next_run_at).map((s) => s.next_run_at).sort();
    els2.pillNext.textContent = nexts.length ? 'next: ' + new Date(nexts[0]).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : 'no schedule yet';
    els2.dryrun.checked = !!sum.dryRun;
    els2.postNow.textContent = sum.dryRun ? 'Test without posting' : 'Post now';
    els2.paused.checked = !!sum.paused;
    els2.folderLine.textContent = 'Folder posts use the next photo in ' + sum.folder;
    showFolder();
    loadLimits();
  }

  function showFolder() {
    els2.folderLine.hidden = els2.nsSource.value !== 'folder' && !sum?.slots?.some(s => s.source === 'folder');
  }

  /* ---- the limits ----
     The scheduler has always enforced these; they were only unreachable. A
     feature that posts publicly on the user's behalf should show its own
     brakes, so they are read straight from settings and written back on
     change rather than hidden behind the Settings modal. */
  const LIMITS = ["statusMaxPerDay", "statusMinGapMin", "statusCatchupMin",
    "statusQuietFrom", "statusQuietTo", "statusFolder", "statusFooter"];

  async function loadLimits() {
    let s = null;
    try { s = (await requestJson("/api/settings")).settings; } catch (e) { return; }
    for (const k of LIMITS) {
      const el = document.getElementById("set-" + k);
      // The 30-second refresh used to put the saved text back while it was being typed.
      if (el && document.activeElement !== el && el.getAttribute('aria-invalid') !== 'true' && s[k] !== undefined && s[k] !== null) el.value = s[k];
    }
  }
  // One line under the limits that says why a value was not kept.
  function limitsNote(text) {
    let n = document.getElementById('st-limits-note');
    if (!n && text) {
      const card = document.getElementById('st-limits-card');
      if (!card) return;
      n = document.createElement('p');
      n.id = 'st-limits-note';
      n.className = 'small warn-text';
      n.setAttribute('role', 'status');
      card.appendChild(n);
    }
    if (n) n.textContent = text || '';
  }

  for (const k of LIMITS) {
    const el = document.getElementById("set-" + k);
    if (!el) continue;
    el.addEventListener("change", async () => {
      const raw = el.value.trim();
      // A number field left empty would clear a limit rather than keep it, and
      // "no cap" is not a thing the scheduler offers. Put the old value back.
      if (el.type === "number" && raw === "") { loadLimits(); return; }
      const val = el.type === "number" ? parseInt(raw, 10) : raw;
      if (el.type === "number" && !Number.isFinite(val)) { loadLimits(); return; }
      const patch = {}; patch[k] = val;
      let r;
      try { r = await saveSetting(patch); }
      catch (e) { el.setAttribute('aria-invalid', 'true'); limitsNote('Could not save this - the app did not answer. Try again in a moment.'); return; }
      if (!r || r.ok === false || (Array.isArray(r.rejected) && r.rejected.includes(k))) {
        // Keep what was typed so it can be corrected, and say what is allowed.
        el.setAttribute('aria-invalid', 'true');
        const range = el.min !== '' && el.max !== '' ? 'Choose ' + el.min + ' to ' + el.max + '.' : 'This value was not accepted.';
        limitsNote(range + ' The saved value is still in use.');
        return;
      }
      el.removeAttribute('aria-invalid');
      limitsNote('');
      loadLimits();
      refresh();
    });
  }

  /* ---- template swatches ---- */
  const TPLS = [['gradient', 'Green'], ['night', 'Night'], ['paper', 'Paper'], ['bold', 'Bold'], ['native', 'Plain text']];
  function renderTemplates() {
    els2.templates.innerHTML = TPLS.map(([id, label]) =>
      `<button type="button" class="st-tpl${template === id ? ' sel' : ''}" data-t="${id}" title="${label}" aria-pressed="${template === id}">${label}</button>`).join('');
  }
  els2.templates.addEventListener('click', (e) => {
    const el = e.target.closest('.st-tpl');
    if (!el) return;
    template = el.dataset.t;
    renderTemplates();
  });

  /* ---- slots ---- */
  const KINDS = { daily: 'Every day', weekly: 'Weekly', interval: 'Every N hours' };
  const SRC = { queue: 'from the queue', folder: 'from the drop folder', album: 'from an album', ai: 'AI writes it' };
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function slotWhen(s) {
    if (s.kind === 'interval') return `every ${s.every_hours || '?'}h`;
    if (s.kind === 'weekly') return `${DAYS[s.weekday ?? 1]} ${s.at}`;
    return `daily ${s.at}`;
  }
  // A switch that was not saved goes back: nothing here may look on when it is off.
  async function changeSlot(url, body, undo) {
    try { await send(url, body); showNote(els2.slotNote, ''); }
    catch (e) { if (undo) undo(); showNote(els2.slotNote, 'The schedule was not changed. ' + reason(e)); }
    refresh();
  }
  function renderSlots() {
    const slots = (sum && sum.slots) || [];
    els2.slots.replaceChildren();
    for (const s of slots) {
      const row = document.createElement('div');
      row.className = 'st-slot';
      const albumNote = s.source === 'album' && s.config && s.config.albumName ? ` · ${escapeHtml(s.config.albumName)}` : '';
      row.innerHTML = `<label class="row toggle" style="margin:0"><input type="checkbox" aria-label="Enable ${escapeHtml(slotWhen(s))} schedule" ${s.enabled ? 'checked' : ''}><span class="switch"></span></label>
        <span class="when">${escapeHtml(slotWhen(s))}</span>
        <span class="src">${escapeHtml(SRC[s.source] || String(s.source || ''))}${albumNote}</span>
        <span class="next">${s.enabled && s.next_run_at ? new Date(s.next_run_at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : ''}</span>
        <button title="Remove" aria-label="Remove ${escapeHtml(slotWhen(s))} schedule">✕</button>`;
      row.querySelector('input').addEventListener('change', (e) => {
        const box = e.target, want = box.checked;
        return changeSlot('/api/status/slots', { ...s, enabled: want, config: s.config }, () => { box.checked = !want; });
      });
      row.querySelector('button').addEventListener('click', () => changeSlot('/api/status/slots/delete', { id: s.id }));
      els2.slots.appendChild(row);
    }
  }

  els2.nsKind.addEventListener('change', () => {
    els2.nsWeekday.classList.toggle('hidden', els2.nsKind.value !== 'weekly');
    els2.nsAt.classList.toggle('hidden', els2.nsKind.value === 'interval');
    els2.nsEvery.classList.toggle('hidden', els2.nsKind.value !== 'interval');
  });
  els2.nsSource.addEventListener('change', async () => {
    showFolder();
    if (els2.nsSource.value === 'ai') els2.writer.open = true;
    const isAlbum = els2.nsSource.value === 'album';
    els2.nsAlbum.classList.toggle('hidden', !isAlbum);
    if (isAlbum && typeof AI !== 'undefined') {
      const groups = AI.groups() || [];
      els2.nsAlbum.innerHTML = groups.length
        ? groups.map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml((g.emoji ? g.emoji + ' ' : '') + g.name)}</option>`).join('')
        : '<option value="">no albums yet — run sorting first</option>';
    }
  });
  let adding = false;
  els2.nsAdd.addEventListener('click', async () => {
    if (adding) return;
    adding = els2.nsAdd.disabled = true;
    try { await addSlot(); }
    catch (e) { showNote(els2.slotNote, 'Nothing was added. ' + reason(e)); }
    finally { adding = els2.nsAdd.disabled = false; }
  });
  async function addSlot() {
    const kind = els2.nsKind.value;
    const source = els2.nsSource.value;
    const config = {};
    if (source === 'ai') {
      // A scheduled AI post writes from the saved instructions: save what is typed first.
      els2.writer.open = true;
      if (!els2.aiPrompt.value.trim() && !savedPrompt) { els2.aiNote.textContent = 'Write the instructions first.'; els2.aiPrompt.focus(); return; }
      if (els2.aiPrompt.value.trim() && !(await savePrompt())) return;
      config.prompt = ''; config.template = template === 'native' ? 'gradient' : template;
    }
    if (source === 'album') {
      config.albumId = els2.nsAlbum.value;
      const opt = els2.nsAlbum.selectedOptions[0];
      config.albumName = opt ? opt.textContent : '';
      if (!config.albumId) { showNote(els2.slotNote, 'Choose an album first.'); return; }
    }
    await send('/api/status/slots', {
      kind, at: els2.nsAt.value || '09:00',
      weekday: kind === 'weekly' ? parseInt(els2.nsWeekday.value, 10) : null,
      everyHours: kind === 'interval' ? parseInt(els2.nsEvery.value, 10) || 6 : null,
      source, config,
    });
    showNote(els2.slotNote, '');
    refresh();
  }

  /* ---- queue ---- */
  // Answers false when it could not be read. The rows already on screen stay.
  let queueRead = false, historyRead = false;
  async function renderQueue() {
    let q;
    try { q = await requestJson('/api/status/queue'); }
    catch (e) { if (!queueRead) showLoadError(els2.queue, 'the queue', renderQueue); return false; }
    queueRead = true;
    const setAside = q.filter((i) => i.failed_at).length, waiting = q.length - setAside;
    els2.queueCount.textContent = q.length ? `· ${waiting} waiting${setAside ? `, ${setAside} set aside` : ''}` : '';
    els2.queue.innerHTML = q.length ? '' : '<p class="muted small">Empty. Add a status above or queue a photo from its preview.</p>';
    for (const item of q) {
      const row = document.createElement('div');
      row.className = 'st-qitem';
      const what = item.type === 'text'
        ? `“${escapeHtml(item.body.slice(0, 70))}”`
        // A queued file is a plain path, not a URL: a name with a bare "%" in
        // it made the decode throw, and this row and every one after it were
        // never drawn (and could not be removed).
        : `${escapeHtml(String(item.type))}: ${escapeHtml(String(item.body).split(/[\\/]/).pop())}`;
      row.innerHTML = `<span class="what">${what}${item.failed_at ? ` <span class="bad-text small">- set aside: ${escapeHtml(item.fail_reason || 'it could not be posted')}. Queue it again to retry.</span>` : ''}</span><button title="Remove" aria-label="Remove from queue">✕</button>`;
      row.querySelector('button').addEventListener('click', async () => {
        try { await send('/api/status/queue/delete', { id: item.id }); studioNote(''); }
        catch (e) { studioNote('That item was not removed from the queue. ' + reason(e)); }
        renderQueue();
      });
      els2.queue.appendChild(row);
    }
    return true;
  }

  /* ---- history ---- */
  async function renderHistory() {
    let h;
    try { h = await requestJson('/api/status/history'); }
    catch (e) { if (!historyRead) showLoadError(els2.history, 'the history', renderHistory); return false; }
    historyRead = true;
    els2.history.innerHTML = h.length ? '' : '<p class="muted small">Nothing yet. Posts and dry runs appear here.</p>';
    for (const row of h) {
      const el = document.createElement('div');
      el.className = 'st-hitem';
      const tag = row.ok ? (row.dry ? '<span class="tag dry">dry run</span>' : '<span class="tag ok">posted</span>') : '<span class="tag fail">failed</span>';
      const thumb = row.card_file ? `<img loading="lazy" alt="" src="/media/status/${encodeURIComponent(row.card_file)}">` : '';
      const line = row.type === 'skip' || row.type === 'error'
        ? escapeHtml(row.error || '')
        : escapeHtml(row.body ? String(row.body).split(/[\\/]/).pop().slice(0, 80) : (row.type || ''));
      el.innerHTML = `${thumb}<div class="what"><div class="l1">${line}</div>
        <div class="when">${new Date(row.at).toLocaleString()} · ${escapeHtml(row.source || '')}</div></div>${tag}`;
      els2.history.appendChild(el);
    }
    return true;
  }

  /* ---- compose actions ---- */
  // One send at a time. Rendering and sending a status takes seconds, and a
  // second click in that time used to publish the same text twice.
  let composing = false;
  async function compose(note, work) {
    if (composing || els2.postNow.disabled) return;
    const text = els2.text.value.trim();
    if (!text) { els2.composeNote.textContent = 'Write something first.'; return; }
    composing = true;
    els2.postNow.disabled = true; els2.queueAdd.disabled = true;
    els2.composeNote.textContent = note;
    try {
      const r = await work(text);
      els2.composeNote.textContent = r.ok ? r.done : ('Failed: ' + (r.error || r.message || 'the app refused it'));
      if (r.ok) els2.text.value = '';
    } catch (e) {
      // No answer is not a "no": the status may have gone out all the same.
      els2.composeNote.textContent = 'Could not reach the app. Check History before trying again.';
    } finally {
      composing = false;
      els2.postNow.disabled = false; els2.queueAdd.disabled = false;
    }
  }
  els2.postNow.addEventListener('click', async () => {
    await compose(sum && sum.dryRun ? 'Dry run…' : 'Posting…', async (text) => {
      const r = await jpost('/api/status/test', { direct: { type: 'text', text, template } });
      return { ...r, done: r.dry ? 'Dry run recorded — see history.' : 'Posted ✓' };
    });
    refresh();
  });
  els2.queueAdd.addEventListener('click', async () => {
    await compose('Adding to the queue…', async (text) => {
      const r = await jpost('/api/status/queue', { text, template });
      return { ...r, done: 'Queued.' };
    });
    renderQueue();
  });
  // The writer's instructions and the chat-aware switch are used by scheduled
  // posts too, so they are saved as they change, not only by 'Write one'.
  let promptTimer = null;
  async function savePrompt() {
    clearTimeout(promptTimer); promptTimer = null;
    const prompt = els2.aiPrompt.value.trim();
    try {
      const r = await saveSetting({ statusAiPrompt: prompt });
      if (r && r.ok === false) throw new Error(r.error || 'refused');
      savedPrompt = prompt;
      els2.aiNote.textContent = 'Saved.';
      return true;
    } catch (e) { els2.aiNote.textContent = 'Could not save the instructions. Try again in a moment.'; return false; }
  }
  els2.aiPrompt.addEventListener('input', () => { clearTimeout(promptTimer); promptTimer = setTimeout(savePrompt, 800); });
  els2.aiPrompt.addEventListener('change', savePrompt);
  els2.chatAware.addEventListener('change', async () => {
    const want = els2.chatAware.checked;
    try {
      const r = await saveSetting({ statusAiChatAware: want });
      if (r && r.ok === false) throw new Error(r.error || 'refused');
      els2.aiNote.textContent = want ? 'Chat-aware is on.' : 'Chat-aware is off - recent messages are not sent.';
    } catch (e) {
      els2.chatAware.checked = !want;
      els2.aiNote.textContent = 'Could not save that switch. Try again in a moment.';
    }
  });
  // Each draft costs AI budget: one at a time. The text box is read-only until
  // the draft is here, so that it cannot replace words typed in the meantime.
  let writing = false;
  els2.aiWrite.addEventListener('click', async () => {
    if (writing) return;
    const prompt = els2.aiPrompt.value.trim();
    if (!prompt) { els2.aiNote.textContent = 'Give it instructions first.'; return; }
    if (els2.text.value.trim() && !confirm('Replace the text you are writing with a new draft?')) return;
    writing = els2.aiWrite.disabled = els2.text.readOnly = true;
    els2.aiNote.textContent = 'Writing…';
    try {
      await send('/api/settings', { statusAiPrompt: prompt, statusAiChatAware: els2.chatAware.checked });
      const r = await send('/api/status/preview', { source: 'ai', config: { prompt, template } });
      if (r.error) throw new Error(r.error);
      els2.text.value = r.text || '';
      els2.aiNote.textContent = 'Draft ready to edit.';
    } catch (e) { els2.aiNote.textContent = 'No draft was written. ' + reason(e); }
    finally { writing = els2.aiWrite.disabled = els2.text.readOnly = false; }
  });

  /* ---- toggles ---- */
  async function saveSwitch(box, key) {
    const want = box.checked;
    try { await send('/api/settings', { [key]: want }); studioNote(''); }
    catch (e) { box.checked = !want; studioNote('That switch was not saved. ' + reason(e)); }
    refresh();
  }
  els2.dryrun.addEventListener('change', async () => {
    if (!els2.dryrun.checked && !confirm('Go live?\n\nScheduled and manual posts will really be published to your status from now on.')) {
      els2.dryrun.checked = true;
      return;
    }
    await saveSwitch(els2.dryrun, 'statusDryRun');
  });
  els2.paused.addEventListener('change', () => saveSwitch(els2.paused, 'statusPaused'));

  /* ---- consent gate ---- */
  els2.consentCheck.addEventListener('change', () => { els2.consentGo.disabled = !els2.consentCheck.checked; });
  els2.consentGo.addEventListener('click', async () => {
    els2.consentGo.disabled = true;
    try { await send('/api/settings', { statusConsent: true, statusEnabled: true }); }
    catch (e) { showNote(els2.consentNote, 'Your choice was not saved. ' + reason(e)); return; }
    finally { els2.consentGo.disabled = false; }
    showNote(els2.consentNote, '');
    enter();
  });

  /* ---- entry ---- */
  let savedPrompt = '';
  let refreshes = 0;
  // A refresh that failed leaves the last good answer on screen and says so.
  async function refresh() {
    const turn = ++refreshes;
    let next = null;
    try { next = await requestJson('/api/status/summary'); } catch (e) { /* reported below */ }
    if (turn !== refreshes) return;
    if (next) { sum = next; renderSummary(); renderSlots(); }
    const read = await Promise.all([!!next, renderQueue(), renderHistory()]);
    if (turn !== refreshes) return;
    if (read.includes(false)) { if (refreshNote || els2.note.classList.contains('hidden')) studioNote('Could not refresh Status Studio. What you see may be out of date.', refresh); }
    else if (refreshNote) studioNote('');
  }
  // Where a failed first read is reported: neither the consent step nor the
  // studio is shown then, since either would be a guess.
  function loadErrorBox(show) {
    let box = document.getElementById('st-load-error');
    if (!show) { if (box) box.remove(); return null; }
    if (!box) { box = document.createElement('div'); box.id = 'st-load-error'; els2.consent.before(box); }
    return box;
  }
  async function enter() {
    let consent = false;
    try {
      const first = await requestJson('/api/status/summary');
      consent = !!first.consent;
      if (consent) { sum = first; renderSummary(); renderSlots(); }
    } catch (e) {
      els2.consent.classList.add('hidden');
      els2.main.classList.add('hidden');
      showLoadError(loadErrorBox(true), 'Status Studio', enter);
      return;
    }
    loadErrorBox(false);
    studioNote('');
    showNote(els2.slotNote, '');
    els2.consent.classList.toggle('hidden', consent);
    els2.main.classList.toggle('hidden', !consent);
    if (consent) {
      try {
        const s2 = await requestJson('/api/settings');
        savedPrompt = s2.settings.statusAiPrompt || '';
        if (document.activeElement !== els2.aiPrompt && !promptTimer) els2.aiPrompt.value = savedPrompt;
        els2.chatAware.checked = !!s2.settings.statusAiChatAware;
        if (els2.chatAware.checked || sum.slots?.some(s => s.source === 'ai')) els2.writer.open = true;
      } catch (_) { /* the studio still works; the saved prompt is filled in next time */ }
      renderTemplates();
      refresh();
    }
  }

  pollWhenVisible(() => { if (currentView === 'status' && sum) refresh(); }, 30000);
  return { enter, refresh };
})();


/* ---------- The provider chain ---------------------------------------------
   Free tiers run out; a chain means the sorting steps to the next provider
   instead of stopping. Rendered from the engine's own view, so what is shown
   is what the runner will actually do. */
const Chain = (function () {
  const list = document.getElementById('ai-chain-list');
  const pick = document.getElementById('ai-chain-pick');
  const add = document.getElementById('btn-chain-add');
  if (!list) return { refresh() {} };

  let presets = [];

  // Every provider here hands out keys with a house prefix; none of them is a
  // model name. Used to keep a key out of the model box.
  const KEYISH = /^(sk-|gsk_|AIza[0-9A-Za-z_-]|xai-|nvapi-|hf_|Bearer )/i;
  const looksLikeKey = (v) => KEYISH.test(String(v || '').trim());
  // "until 09:00", "45 s", "until tomorrow 09:00" — and why.
  function restLabel(until, why) {
    const ms = until - Date.now();
    const when = ms < 120000 ? Math.max(1, Math.round(ms / 1000)) + ' s'
      : 'until ' + (new Date(until).toDateString() !== new Date().toDateString() ? 'tomorrow ' : '') + new Date(until).toTimeString().slice(0, 5);
    return 'resting ' + when + (why ? ' — ' + why : '');
  }
  // A model name that plainly belongs to another provider would fail every
  // call — the Anthropic row once held OpenRouter's "google/gemma-…:free".
  function foreignModelFor(who, m) {
    if (!m) return '';
    if (who === 'anthropic' && !/^claude/i.test(m)) return 'Anthropic models start with "claude" — for example claude-haiku-4-5.';
    if (who === 'gemini' && !/^(models\/)?(gemini|gemma|learnlm)/i.test(m)) return 'Gemini models start with "gemini" — for example gemini-2.5-flash.';
    if (who === 'openai' && (m.includes('/') || (m.includes(':') && !/^ft:[A-Za-z0-9_.:-]+$/.test(m)))) return 'Use the exact OpenAI model ID, without an OpenRouter provider prefix.';
    return '';
  }
  let keyBoxes = [];
  let drawn = false;                    // the chain has been on screen: a later failure leaves it there
  const lastProbe = {};                 // provider -> { ok, text } from "Test every provider"
  async function testAll(btn, out) {
    btn.disabled = true; out.textContent = 'Testing each provider with its own key…';
    try {
      const r = await requestJson('/api/ai/probe-chain', { method: 'POST' });
      for (const p of r.results || []) {
        if (p.missingKey) { lastProbe[p.provider] = { ok: false, text: 'No key yet — paste one in the box under this row.' }; continue; }
        if (p.allResting) {
          lastProbe[p.provider] = /key was refused|no credit/i.test(p.why || '')
            ? { ok: false, text: (/no credit/i.test(p.why) ? '✗ This account has no credit left. Top it up, or remove ' : '✗ The key was refused. Paste a new key in the box below, or remove ') + p.provider + ' from the chain.' }
            : { ok: false, text: 'Every model is ' + restLabel(p.restingUntil, p.why) + '. It is used again then, by itself.' };
          continue;
        }
        const ok = !!(p.reachable && p.reachable.ok);
        lastProbe[p.provider] = ok
          ? { ok: true, text: '✓ answers' + (p.vision && p.vision.ok ? ' and reads photos' : ' — but cannot read photos, so only conversations go to it') + ' (' + p.model + (p.fallback ? ', a spare model' : '') + ')' }
          : { ok: false, text: '✗ ' + (p.why ? p.why : (p.reachable && p.reachable.detail) || 'did not answer') + (p.restingUntil ? ' · ' + restLabel(p.restingUntil, '') : '') };
      }
      const good = (r.results || []).filter((p) => p.reachable && p.reachable.ok).length;
      out.textContent = good + ' of ' + (r.results || []).length + ' providers answered.';
    } catch (e) { out.textContent = 'Could not test: ' + e.message; }
    btn.disabled = false;
    refresh();
  }
  function say(where, text, bad) {
    let el = where.querySelector('.ck-msg');
    if (!el) {
      el = document.createElement('span');
      el.className = 'ck-msg';
      where.appendChild(el);
    }
    el.textContent = text;
    el.className = 'ck-msg' + (bad ? ' bad' : ' good');
  }

  // Read the settings, change them and save. A change that was not saved is
  // taken back on screen, with the reason next to it.
  async function change(patch, note, undo) {
    try {
      const s = await requestJson('/api/settings');
      await requestJson('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch(s.settings)) });
    } catch (e) {
      if (undo) undo();
      note('Not saved. ' + (e.name === 'Error' ? e.message : 'The app did not answer. Try again in a moment.'));
      return;
    }
    note('');
    await refresh();
  }
  const chainNote = (text) => {
    const el = document.getElementById('chain-test-status');
    // A success takes away an earlier "Not saved", not the result of a test.
    if (el && (text || /^Not saved/.test(el.textContent))) el.textContent = text;
  };

  // Keys that are being typed stay in their boxes, except when the tab is opened anew.
  async function refresh(anew) {
    let st = null;
    try { st = await requestJson('/api/ai/status'); }
    catch (e) { if (!drawn) showLoadError(list, 'the fallback chain', () => refresh()); return; }
    drawn = true;
    if (!presets.length) {
      try { presets = (await requestJson('/api/ai/presets')).presets || []; } catch (e) {}
    }
    const chain = st.chain || [];
    const box = document.getElementById('set-aiChainEnabled');
    if (box) box.checked = !!st.chainEnabled;

    const typed = new Map(anew === true ? [] : keyBoxes.map((el) => [el.dataset.provider, el.value]));
    const typing = keyBoxes.includes(document.activeElement) ? document.activeElement.dataset.provider : null;
    keyBoxes = [];
    list.innerHTML = chain.length ? '' : '<p class="muted small">Just the service above. Add a spare so organising carries on when it runs out.</p>';
    chain.forEach((c, i) => {
      const row = document.createElement('div');
      row.className = 'chain-row';
      let tag = '<span class="st ready">ready</span>';
      if (c.keyRequired && !c.hasKey) tag = '<span class="st nokey">needs a key</span>';
      else if (c.needsModel) tag = '<span class="st nokey">needs a model</span>';
      else if (c.restingUntil) tag = `<span class="st resting" title="${escapeHtml(c.restWhy || '')}">${escapeHtml(restLabel(c.restingUntil, c.restWhy))}</span>`;
      else if (c.blind) tag = '<span class="st blind">can’t see photos</span>';
      const first = i === 0;
      const modelCell = c.modelMode === 'auto' ? '<span class="mdl">Auto · chooses for each job</span>' : c.editableModel
        ? `<input class="mdl chain-model" value="${escapeHtml(c.model || '')}" placeholder="model name for this provider" spellcheck="false">`
        : `<span class="mdl">${escapeHtml(c.model || '')}</span>`;
      row.innerHTML = `<span class="ord">${i + 1}</span>
        <span class="who">${escapeHtml(c.provider || '—')}</span>
        ${modelCell}
        ${tag}
        <button class="drop" title="${first ? 'The provider above — change it there' : 'Remove from the chain'}" ${first ? 'disabled style="opacity:.3;cursor:default"' : ''}>✕</button>`;
      const mi = row.querySelector('.chain-model');
      if (mi) mi.addEventListener('change', async () => {
        // This box is the model name. A key pasted here would be written to
        // settings.json in the clear and would never be used as a key, so it
        // is refused and the key box is opened instead.
        if (looksLikeKey(mi.value)) {
          mi.value = c.model || '';
          say(row, 'That is an API key, and this box is the model name. Put the key in the box below.', true);
          const box = row.nextElementSibling;
          if (box && box.classList.contains('chain-key-row')) box.querySelector('input').focus();
          return;
        }
        const foreign = foreignModelFor(c.provider, mi.value.trim());
        if (foreign) { mi.value = c.model || ''; say(row, foreign, true); return; }
        const model = mi.value.trim();
        await change((s) => ({ aiChainModels: { ...(s.aiChainModels || {}), [c.provider]: model } }), (text) => say(row, text, true), () => { mi.value = c.model || ''; });
      });
      const drop = row.querySelector('button.drop');
      if (!first) drop.addEventListener('click', async () => {
        drop.disabled = true;
        await change((s) => ({ aiChain: (s.aiChain || []).filter((x) => x !== c.provider) }), (text) => say(row, text, true));
        drop.disabled = false;
      });
      list.appendChild(row);
      const spares = (c.models || []).filter((m) => m.model !== c.model);
      if (spares.length) {
        const line = document.createElement('div');
        line.className = 'chain-models';
        line.innerHTML = '<span class="ord"></span><span>Also uses, when the first runs out: ' + spares.map((m) => escapeHtml(m.model) + (m.restingUntil ? ' <em title="' + escapeHtml(m.why) + '">(' + escapeHtml(restLabel(m.restingUntil, m.why)) + ')</em>' : '')).join(', ') + '</span>';
        list.appendChild(line);
      }
      const probe = lastProbe[c.provider];
      if (probe) {
        const line = document.createElement('div');
        line.className = 'chain-probe ' + (probe.ok ? 'ok' : 'bad');
        line.innerHTML = '<span class="ord"></span><span>' + escapeHtml(probe.text) + '</span>';
        list.appendChild(line);
      }

      // The key for this provider, asked for where the gap is. Saving it here
      // means never having to change the provider above and change it back.
      const keyTrouble = c.hasKey && c.restingUntil && /key was refused|no credit/i.test(c.restWhy || '');
      if (c.keyRequired && (!c.hasKey || keyTrouble)) {
        const kr = document.createElement('div');
        kr.className = 'chain-key-row';
        kr.innerHTML = `<span class="ord"></span>
          <input type="password" class="ck" placeholder="${keyTrouble ? 'paste a new ' + escapeHtml(c.provider) + ' key' : 'paste the ' + escapeHtml(c.provider) + ' key'}" autocomplete="off" spellcheck="false">
          <button class="btn small ck-save">Save key</button>
          <span class="ck-msg"></span>`;
        const input = kr.querySelector('input');
        input.dataset.provider = c.provider;
        input.value = typed.get(c.provider) || '';
        keyBoxes.push(input);
        const save = async () => {
          const v = input.value.trim();
          if (!v) return;
          if (!bridge) { say(kr, 'Keys can only be saved in the app itself.', true); return; }
          let r = null;
          try { r = await bridge.setAiKey(v, c.provider); } catch (e) { /* reported below */ }
          if (r && r.ok) { input.value = ''; say(kr, 'Saved, encrypted with your Windows account.'); await refresh(); }
          else say(kr, (r && r.message) || 'The key was not saved. Try again in a moment.', true);
        };
        kr.querySelector('.ck-save').addEventListener('click', save);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
        list.appendChild(kr);
        if (typing === c.provider) input.focus({ preventScroll: true });
      }
    });

    // Offer only providers that aren't already in the chain.
    const inChain = new Set(chain.map((c) => c.provider));
    const offer = presets.filter((p) => !inChain.has(p.id) && p.id !== 'demo');
    pick.innerHTML = offer.length
      ? offer.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label || p.id)}</option>`).join('')
      : '<option value="">' + (presets.length ? 'every provider is already in the chain' : 'the list could not be loaded') + '</option>';
    if (add) add.textContent = presets.length ? 'Add to chain' : 'Try again';
  }

  const testBtn = document.getElementById('btn-chain-test');
  if (testBtn) testBtn.addEventListener('click', () => testAll(testBtn, document.getElementById('chain-test-status')));

  if (add) add.addEventListener('click', async () => {
    const who = pick.value;
    if (!who && presets.length) return;
    add.disabled = true;
    if (!who) { await refresh(); add.disabled = false; return; }
    await change((s) => {
      const next = [...(s.aiChain || [])];
      if (!next.includes(who)) next.push(who);
      return { aiChain: next, aiChainEnabled: true };
    }, chainNote);
    add.disabled = false;
  });

  const box = document.getElementById('set-aiChainEnabled');
  if (box) box.addEventListener('change', async () => {
    const want = box.checked;
    await change(() => ({ aiChainEnabled: want }), chainNote, () => { box.checked = !want; });
  });

  return { refresh };
})();


/* ---------- Backup: what is actually on pCloud ------------------------------
   The engine checks the cloud folder itself and says which items are not in
   it. This keeps that answer, marks the tiles, fills the card on the Overview,
   the pill in the header and the banner when the folder goes away. */
let lastStateSeen = null;
const Backup = (function () {
  let st = null;                 // last /api/backup/status
  let statusError = false;
  let only = new Set();
  let dismissed = false, wasUp = null;
  let reading = null;
  const configured = () => !!(st && st.configured);
  const canFilter = () => configured() && st.available && !st.unknown && !statusError;
  const onlyHere = () => only;
  function refresh() { return reading ||= readBackup().finally(() => { reading = null; }); }
  async function readBackup() {
    const before = canFilter(), previous = st, failed = statusError;
    try { st = await requestJson('/api/backup/status'); statusError = false; }
    catch (e) { statusError = true; }
    fEl('f-backup').disabled = !canFilter();
    const next = new Set(st?.onlyHereIds || []);
    const changed = before !== canFilter() || next.size !== only.size || [...next].some(id => !only.has(id));
    const stateChanged = failed !== statusError || previous?.configured !== st?.configured || previous?.available !== st?.available;
    only = next;
    renderPill(); renderBanner();
    if (typeof Overview !== 'undefined') Overview.renderBackup();
    if (F.backup && (changed || stateChanged)) renderKeepingPlace(allItems);
    else if (currentView === 'media' && changed) {
      // One map for all the tiles: a search through the whole library per
      // tile took close to two seconds on a large one.
      const byId = new Map(allItems.map(item => [item.id, item]));
      document.querySelectorAll('#gallery .tile').forEach(tile => { const rec = byId.get(tile.dataset.id); if(rec && window.Workspace) window.Workspace.decorateTile(tile, rec); });
    }
  }
  function noteState(s) { lastStateSeen = s; renderPill(); renderBanner(); }
  function describe() {
    if (statusError) return { state: 'warn', unchecked: true, short: '☁ Backup unchecked', text: 'Backup status is unavailable. Restore the connection to the app, then check again.' };
    if (!st) return null;
    if (!st.configured) return { state: 'none', short: '☁ Local archive', text: 'Saved on this PC. Choose a cloud folder if you want a second copy of your media.' };
    if (!st.available) return { state: 'warn', short: '☁ Cloud folder offline', text: 'The cloud folder is unavailable. Copy counts are last known; reconnect the drive and check again.' };
    if (!st.total) return { state: 'none', short: '☁ Ready for media', text: 'Your cloud folder is ready. Import or capture some media to begin.' };
    // Files not looked at since the app started (the drive was away) are not
    // counted as unprotected: that would be a guess, not a finding.
    const unchecked = st.unknown > 0 ? ' ' + st.unknown + ' not checked yet.' : '';
    if (st.onlyHere > 0) return { state: 'warn', short: '☁ ' + st.onlyHere + ' not backed up', text: st.onlyHere + ' item' + (st.onlyHere === 1 ? ' is' : 's are') + ' on this PC only.' + unchecked };
    if (st.unknown > 0) return { state: 'warn', short: '☁ ' + st.unknown + ' not checked yet', text: st.unknown + ' item' + (st.unknown === 1 ? ' has' : 's have') + ' not been checked against the cloud folder yet.' };
    return { state: 'ok', short: '☁ Media copied', text: 'All media copies have matching file sizes. Open your cloud app to check upload progress.' };
  }
  function renderPill() {
    const p = fEl('cloud-pill'); if (!p) return;
    const d = describe();
    p.hidden = !d;
    if (!d) return;
    p.textContent = d.short;
    p.className = 'pill cloud ' + (d.state === 'ok' ? 'ok' : d.state === 'warn' ? 'warn' : '');
    p.title = d.text;
  }
  function renderBanner() {
    const b = fEl('cloud-banner'); if (!b || !st) return;
    const down = st.configured && !st.available;
    if (down && wasUp !== false) dismissed = false;     // a fresh outage is said again
    wasUp = !down;
    b.classList.toggle('hidden', !down || dismissed);
    if (down) fEl('cloud-text').textContent = 'Your cloud folder ' + (st.root || '') + ' is not reachable. New photos and videos are being kept on this PC only.';
  }
  // The copy runs in the app on its own: this starts it, then looks at how far
  // it is every few seconds, and says how it went once it has finished.
  let sweeping = null;
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  function sweepNote(text) {
    for (const id of ['ov-sweep', 'cloud-sweep']) {
      const b = document.getElementById(id);
      if (b) { b.disabled = !!text; if (text) b.textContent = text; }
    }
  }
  function sweep() { return sweeping ||= runSweep().finally(() => { sweeping = null; }); }
  async function runSweep() {
    let result;
    try {
      result = await requestJson('/api/backup/sweep', { method: 'POST' });
    } catch (e) { alert('Could not start the backup: ' + e.message); await refresh(); return; }
    // An older app answers only when the copy is done, with the counts in hand.
    let last = result && result.running ? null : result;
    if (result && result.running) {
      let misses = 0;
      while (true) {
        await pause(3000);
        let p;
        try { p = await requestJson('/api/backup/progress'); misses = 0; }
        catch (_) { if (++misses >= 5) { alert('Lost touch with the app while backing up. The copy may still be running.'); break; } continue; }
        if (!p.running) { last = p; break; }
        sweepNote('Copying… ' + (p.copied || 0) + ' so far');
      }
    }
    sweepNote('');
    await refresh();
    if (!last) return;
    const copied = last.copied || 0, failed = last.failed || 0;
    const tell = window.Workspace && typeof window.Workspace.toast === 'function' ? (m) => window.Workspace.toast(m) : null;
    if (failed) alert(failed + ' file(s) could not be copied' + (last.lastError ? ': ' + last.lastError : '.') + ' Check the media and cloud folders, then try again.');
    else if (tell) tell(copied ? 'Backup finished - ' + copied + ' file(s) copied to the cloud folder.' : 'Backup finished - everything was already in the cloud folder.');
  }
  // The pill goes to the items themselves when some are only here; to the
  // overview otherwise, where the whole picture is.
  // The Library with only the files that have no cloud copy yet. Here,
  // `render` is the gallery's; inside Overview it is Overview's own.
  function showOnlyHere() {
    clearAll(); F.backup = 'local'; const s = fEl('f-backup'); if (s) s.value = 'local';
    setView('media'); render(allItems);
  }
  const pill = fEl('cloud-pill'); if (pill) pill.addEventListener('click', () => {
    if (st && st.configured && st.onlyHere > 0) showOnlyHere();
    else {
      setView('overview');
      const card = $('ov-backup'), group = $('home-connections');
      if (card && group && group.contains(card)) group.open = true;
      if (card) { card.tabIndex = -1; card.scrollIntoView({ block: 'center' }); card.focus({ preventScroll: true }); }
      else if (group) { group.open = true; group.querySelector('summary').focus(); }
    }
  });
  const chk = fEl('cloud-check'); if (chk) chk.addEventListener('click', sweep);
  const dis = fEl('cloud-dismiss'); if (dis) dis.addEventListener('click', () => { dismissed = true; renderBanner(); });
  const cs = fEl('cloud-settings'); if (cs) cs.addEventListener('click', () => { openSettings(); const tab = document.querySelector('#settabs [data-t="storage"]'); if (tab) tab.click(); });
  pollWhenVisible(refresh, 60000);
  return { refresh, sweep, configured, canFilter, onlyHere, describe, showOnlyHere, status: () => st, noteState };
})();

// Home uses the same line icons as the sidebar. Every icon has adjacent text
// or a labelled button, including on machines without a colour emoji font.
const homeIcon = (() => {
  const paths = {
    whatsapp: 'M21 11.5a9 9 0 0 1-13 8L3 21l1.5-5A9 9 0 1 1 21 11.5Z M8 9.5h8 M8 13.5h5',
    keyphone: 'M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z M11 18h2',
    bluetooth: 'm6 6 12 11-6 5V2l6 5L6 18',
    pc: 'M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z M12 17v4m-5 0h10',
    cloud: 'M7 19a5 5 0 0 1-1-9.9 7 7 0 0 1 13 1.6A4.25 4.25 0 0 1 18 19H7Z',
    arrow: 'M3 12h18m-6-6 6 6-6 6', next: 'm9 5 7 7-7 7',
    ok: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M7.5 12l3 3 6-6',
    warn: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M12 7v6m0 4v.1',
    settings: 'M4 7h4m4 0h8M4 17h8m4 0h4M12 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0 M16 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
    voice: 'M8 6a4 4 0 0 1 8 0v5a4 4 0 0 1-8 0V6Z M5 11a7 7 0 0 0 14 0 M12 18v4m-3 0h6',
    audio: 'M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4',
    document: 'M14 2H5v20h14V7l-5-5v5h5M9 12h6m-6 4h4',
    play: 'M8 5v14l11-7Z',
    gallery: 'M3 4h18v16H3V4Z M3 17l5-5 4 4 5-6 4 5 M9 8a1 1 0 1 1-2 0 1 1 0 1 1 2 0',
    gmail: 'M3 5h18v14H3V5Z M3 6l9 7 9-7',
    spark: 'M12 3Q12 12 3 12 12 12 12 21 12 12 21 12 12 12 12 3Z M19 2v5m-2.5-2.5h5',
  };
  return key => '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="' + paths[key] + '"/></svg>';
})();

/* ---------- Overview -------------------------------------------------------
   The archive has been read and grouped; this is the one screen that says so.
   Everything here is what the model actually produced — no counts are made up
   and nothing is shown that has not been sorted yet. */
const Overview = (function () {
  const statsEl = $('ov-stats');
  const projEl = $('ov-projects');
  const albEl = $('ov-albums');
  const projCount = $('ov-proj-count');
  const albCount = $('ov-alb-count');
  if (!statsEl) return { enter() {} };

  let chats = [];
  let projects = [];
  let albums = [];
  let topicsList = [];
  let topicsTotal = 0;      // all topics; only the newest few are fetched for Home
  let finalSets = [];
  let loading = null;       // the read in flight, shared by every caller
  let loadedOnce = false;   // until then the counts show a placeholder, not zeroes
  let failed = false;       // the last read missed something; what was there is kept

  // Sets with a suggestion, as cards that open the Finals view on that set.
  function renderFinals() {
    const el = $('ov-finals'), sec = $('ov-finals-sec'), count = $('ov-fin-count');
    if (!el) return;
    const sets = finalSets.filter((s) => s.status === 'suggested');
    if (sec) sec.classList.toggle('hidden', !sets.length);
    if (count) count.textContent = sets.length ? sets.length + ' to decide' : '';
    const nav = document.getElementById('nav-finals-count'); if (nav) nav.textContent = sets.length ? String(sets.length) : '';
    el.innerHTML = sets.slice(0, 6).map((s) => {
      const thumbs = s.members.slice(0, 5).map((m) => (m.kind === 'image' ? `<img src="/api/thumbnail/${encodeURIComponent(m.id)}" alt="" class="${m.id === s.suggestedId ? 'sug' : ''}">` : `<span>${m.kind === 'document' ? '📄' : '▶'}</span>`)).join('');
      return `<button class="ov-card" data-kind="final" data-id="${escapeHtml(s.id)}"><div class="ov-emoji">★</div><div class="ov-body"><div class="ov-name">${escapeHtml(s.chat || 'versions')} · ${s.members.length} versions</div><div class="ov-desc">${escapeHtml(s.reason || '')}</div><div class="ov-thumbs">${thumbs}</div></div><div class="ov-count">${Math.round((s.confidence || 0) * 100)}%</div></button>`;
    }).join('');
  }

  // The latest topics, as cards that open the conversation at that point.
  function renderTopics() {
    const el = $('ov-topics'), sec = $('ov-topics-sec'), count = $('ov-top-count');
    if (!el) return;
    if (sec) sec.classList.toggle('hidden', !topicsList.length);
    if (count) count.textContent = topicsTotal ? topicsTotal + ' found' : '';
    el.innerHTML = topicsList.slice(0, 8).map((t) => `<button class="ov-card" data-kind="topic" data-id="${escapeHtml(t.id)}"><div class="ov-emoji">${t.theme && t.theme.emoji ? escapeHtml(t.theme.emoji) : '💬'}</div><div class="ov-body"><div class="ov-name">${escapeHtml(t.title)}</div><div class="ov-desc">${escapeHtml(t.summary || '')}</div><div class="ov-foot">${escapeHtml(t.chatName || '')} · ${new Date(t.toTs).toLocaleDateString()}${t.decisions && t.decisions.length ? ' · ✓ ' + escapeHtml(t.decisions[0]) : ''}</div></div><div class="ov-count">${t.msgCount}</div></button>`).join('');
  }

  const card = (bits) =>
    '<button class="ov-card" data-kind="' + bits.kind + '" data-id="' + escapeHtml(bits.id) + '">'
    + '<div class="ov-emoji">' + (bits.emoji ? escapeHtml(bits.emoji) : '•') + '</div>'
    + '<div class="ov-body">'
    + '<div class="ov-name">' + escapeHtml(bits.name) + '</div>'
    + (bits.desc ? '<div class="ov-desc">' + escapeHtml(bits.desc) + '</div>' : '')
    + (bits.foot ? '<div class="ov-foot">' + bits.foot + '</div>' : '')
    + '</div>'
    + '<div class="ov-count">' + bits.count + '</div>'
    + '</button>';

  const backupEl = $('ov-backup');
  function renderBackup() {
    const st = Backup.status(), d = Backup.describe();
    backupEl.dataset.state = d?.state || 'none';
    if (!st || !d || d.unchecked) {
      backupEl.innerHTML = d?.unchecked ? '<span>Could not check your backup</span><button class="btn small" id="ov-recheck">Try again</button>' : 'Checking backup…';
      return;
    }
    const count = n => n.toLocaleString();
    const number = count(st.total) + (st.total === 1 ? ' file' : ' files');
    const copies = count(st.onCloud) + ' copied';
    const offline = st.configured && !st.available;
    const label = !st.configured ? 'Optional second copy' : offline ? 'Offline' : d.state === 'ok' ?
      'All files copied' : st.total ? copies + (st.unknown ? ' · ' + count(st.unknown) + ' unchecked' : '') : 'Ready';
    const note = !st.configured ? 'Choose a folder for media' : offline ?
      'Last check · ' + copies + (st.unknown ? ' · ' + count(st.unknown) + ' unchecked' : '') : st.root;
    const progress = st.configured && st.available && st.total && d.state !== 'ok' ?
      '<progress aria-label="Files copied to the cloud folder" value="' + st.onCloud + '" max="' + st.total + '"></progress>' : '';
    const show = st.configured && st.onlyHere > 0 ?
      '<button class="home-link" id="ov-local">' + count(st.onlyHere) + ' only on PC' + homeIcon('next') + '</button>' : '';
    const action = st.configured ? '<button class="btn small" id="ov-sweep">' + (offline ? 'Retry backup' : 'Back up now') + '</button>' :
      '<button class="btn small" id="ov-cloud-set">Choose folder</button>';
    backupEl.innerHTML =
      '<div class="home-place">' + homeIcon('pc') + '<span><b>This PC</b><small>' + number + '</small></span></div>' +
      '<span class="home-direction">' + homeIcon('arrow') + '</span>' +
      '<div class="home-place" role="group" aria-label="Media copy" title="' + escapeHtml(d.text) + '">' + homeIcon('cloud') +
      '<span><b>Cloud folder</b><span class="home-status" data-tone="' + d.state + '">' +
      (d.state === 'none' ? '' : homeIcon(d.state)) + escapeHtml(label) + '</span>' +
      '<small title="' + escapeHtml(st.root || '') + '">' + escapeHtml(note || '') + '</small>' + progress + '</span></div>' +
      '<div class="home-actions">' + show + action + '</div>';
  }
  backupEl.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.id === 'ov-local') Backup.showOnlyHere();
    if (button.id === 'ov-cloud-set') {
      openSettingsTab('storage');
      $('set-cloudRoot').focus();
      if (bridge) $('btn-browse-cloud').click();
    }
    if (button.id === 'ov-recheck') Backup.refresh();
    if (button.id === 'ov-sweep') {
      button.disabled = true;
      button.textContent = 'Working…';
      await Backup.sweep();
    }
  });
  let recentArchive = null, recent = [];
  function renderRecent(force = false) {
    if (!force && recentArchive === allItems) return;
    if (recentArchive !== allItems) recent = allItems.slice().sort(LibraryOrder.compare('new')).slice(0, 4);
    recentArchive = allItems;
    const list = $('home-recent-files');
    $('home-latest').hidden = recent.length === 0;
    const labels = { image: 'Photo', video: 'Video', ...KIND_LABEL, audio: 'Recording' };
    const sourceIcons = { whatsapp: 'whatsapp', keyphone: 'keyphone', gmail: 'gmail', googlephotos: 'gallery', chatgpt: 'spark', gemini: 'spark' };
    const markup = recent.map(item => {
      const kind = labels[item.kind] || 'File';
      const source = srcOf(item);
      const origin = source === 'keyphone' ? 'Phone' : SOURCES.find(s => s.id === source)?.label || 'Other';
      const chat = source === 'keyphone' || item.chat === origin ? '' : item.chat;
      // Generic archive titles already contain a date and the chat name.
      const fullTitle = libraryTitle(item) || kind;
      const title = fullTitle.startsWith(kind + ' - ') && /\d{4}-\d{2}-\d{2}$/.test(fullTitle) ? chat || kind : fullTitle;
      const details = [kind !== title && kind, chat && chat !== title && chat, DashPure.isKeyphonePreview(item) && 'Preview only'].filter(Boolean).join(' · ');
      const time = LibraryOrder.time(item);
      const date = time == null ? '' : new Date(time).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
      const clock = time == null ? '' : new Date(time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
      const picture = ['image','sticker','video'].includes(item.kind);
      const thumb = picture ? '<img loading="lazy" alt="" src="/api/thumbnail/' + encodeURIComponent(item.id) + '">' :
        homeIcon(item.kind === 'voice' || item.kind === 'audio' ? item.kind : 'document');
      const playable = ['video', 'voice', 'audio'].includes(item.kind);
      return '<button type="button" class="home-file" data-recent-id="' + escapeHtml(item.id) + '">' +
        '<span class="home-thumb">' + thumb + '</span><span class="home-file-name"><b dir="auto" title="' +
        escapeHtml(title) + '">' + escapeHtml(title) + '</b><small dir="auto">' + escapeHtml(details) + '</small></span>' +
        '<span class="home-origin">' + homeIcon(sourceIcons[source] || 'gallery') + escapeHtml(origin) + '</span>' +
        '<span class="home-date">' + date + '<small>' + clock + '</small></span>' +
        homeIcon(playable ? 'play' : 'next') + '</button>';
    }).join('');
    if (list.innerHTML !== markup) list.innerHTML = markup;
  }
  $('home-recent-files').addEventListener('click', event => {
    const button = event.target.closest('[data-recent-id]');
    const file = button && allItems.find(item => item.id === button.dataset.recentId);
    if (file) openLightbox(file);
  });
  $('home-library').addEventListener('click', () => {
    clearAll();
    setView('media');
  });
  $('ov-cleanup').addEventListener('click', () => setView('cleanup'));
  function stat(n, label) {
    return '<div class="ov-stat"><div class="ov-n">' + n + '</div><div class="ov-l">' + escapeHtml(label) + '</div></div>';
  }

  // Shown in place of Home's counts when its data could not be read.
  function renderLoadError() {
    let box = $('ov-load-error');
    if (!failed) { if (box) box.remove(); return; }
    if (!box) { box = document.createElement('div'); box.id = 'ov-load-error'; statsEl.after(box); }
    showLoadError(box, 'parts of Home', () => { enter(); });
  }

  async function render() {
    renderLoadError();
    const shown = allItems.filter((r) => !F.source || fromSource(r, F.source));
    const photos = shown.filter((r) => r.kind === 'image' || r.kind === 'sticker').length;
    const videos = shown.filter((r) => r.kind === 'video').length;

    const shownIds = new Set(shown.map((r) => r.id));
    const shownAlbums = albums.map((g) => ({ ...g, items: (g.items || []).filter((id) => shownIds.has(id)) })).filter((g) => g.items.length);
    const shownProjects = !F.source || F.source === 'whatsapp' ? projects : [];
    const docs = shown.filter((r) => r.kind === 'document').length;
    const voice = shown.filter((r) => r.kind === 'voice' || r.kind === 'audio').length;
    const kept = typeof Finals !== 'undefined' ? Finals.keptCount() : 0;
    // Before the library and Home's own data have arrived, a dash rather than
    // a row of zeroes that reads as an empty archive.
    if (!listLoaded || !loadedOnce) {
      statsEl.innerHTML = ['photos', 'videos', 'WhatsApp conversations', 'projects', 'albums'].map((l) => stat('–', l)).join('');
      renderRecent();
      renderBackup();
      return;
    }
    statsEl.innerHTML = stat(photos, photos === 1 ? 'photo' : 'photos')
      + stat(videos, videos === 1 ? 'video' : 'videos')
      + (docs ? stat(docs, docs === 1 ? 'document' : 'documents') : '')
      + (voice ? stat(voice, 'voice notes') : '')
      + stat(!F.source || F.source === 'whatsapp' ? chats.length : 0, 'WhatsApp conversations')
      + stat(shownProjects.length, 'projects')
      + stat(shownAlbums.length, 'albums')
      + (topicsTotal ? stat(topicsTotal, 'topics') : '')
      + (kept ? stat(kept, 'finals kept') : '');
    renderRecent();
    renderBackup();
    $('ov-projects-sec').hidden = !shownProjects.length;
    $('ov-albums-sec').hidden = !shownAlbums.length;
    renderFinals();
    renderTopics();

    // Projects, busiest first — a project with two chats in it is less of a
    // thing than one with thirty, and the eye should land on the thirty.
    const byName = new Map(chats.map((c) => [c.chatId, c]));
    const withCounts = shownProjects.map((g) => {
      const ids = (g.items || []).filter((id) => byName.has(id));
      const names = ids
        .map((id) => byName.get(id))
        .sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0))
        .slice(0, 3)
        .map((c) => c.chatName || c.chatId);
      return { g, n: (g.items || []).length, names };
    }).sort((a, b) => b.n - a.n);

    projCount.textContent = shownProjects.length ? shownProjects.length + ' found' : '';
    projEl.innerHTML = withCounts.length
      ? withCounts.map((x) => card({
          kind: 'project', id: x.g.id, emoji: x.g.emoji, name: x.g.name,
          desc: x.g.description, count: x.n,
          foot: x.names.length ? escapeHtml(x.names.join(' · ')) : '',
        })).join('')
      : '<p class="muted small">Projects organise your WhatsApp conversations. Set up AI sorting to create them.</p>';

    albCount.textContent = shownAlbums.length ? shownAlbums.length + ' found' : '';
    albEl.innerHTML = shownAlbums.length
      ? shownAlbums.slice().sort((a, b) => (b.items || []).length - (a.items || []).length).map((g) => card({
          kind: 'album', id: g.id, emoji: g.emoji, name: g.name,
          desc: g.description, count: (g.items || []).length, foot: '',
        })).join('')
      : '<p class="muted small">No albums for this source yet. Browse the Gallery, or set up AI sorting to group your pictures.</p>';
  }

  // Opening Home, the start-up and the window coming back can all ask at
  // once; they share one read instead of fetching the same lists two or
  // three times over.
  function enter() { return loading ||= load().finally(() => { loading = null; }); }
  async function load() {
    let missed = false;
    // A request that fails keeps what was there before rather than showing an empty Home.
    const keep = (promise, before) => promise.catch(() => { missed = true; return before; });
    const [c, p, t, f] = await Promise.all([
      keep(requestJson('/api/chats'), null),
      keep(requestJson('/api/ai/groups?kind=chat').then((r) => (r && r.groups) || []), null),
      keep(requestJson('/api/topics?limit=8'), null),
      keep(requestJson('/api/finals/sets'), null),
      // Albums come with the labels, which start-up reads anyway.
      typeof AI !== 'undefined' ? Promise.all([AI.ensureChatGroups().catch(() => {}), AI.loadLabels({ shared: true }).catch(() => {})]) : null,
    ]);
    if (Array.isArray(c)) chats = c;
    if (p) projects = p;
    if (t) { topicsList = t.topics || []; topicsTotal = Number.isInteger(t.total) ? t.total : topicsList.length; }
    if (f) finalSets = f.sets || [];
    if (typeof AI !== 'undefined') albums = AI.groups() || [];
    failed = missed;
    loadedOnce = true;
    render();
  }

  // A card is a way in, not an ornament: a project opens the conversations it
  // is made of, an album opens the pictures in it.
  const go = (e) => {
    const b = e.target.closest('.ov-card');
    if (!b) return;
    if (b.dataset.kind === 'final') { setView('finals'); if (typeof Finals !== 'undefined') Finals.showSet(b.dataset.id); return; }
    if (b.dataset.kind === 'topic') {
      const t = topicsList.find((x) => x.id === b.dataset.id);
      if (t) { setView('convo'); Convo.openAt(t.chatId, t.fromTs, t.chatName); }
      return;
    }
    if (b.dataset.kind === 'album') {
      const source = F.source; clearAll(); F.source = source; renderSourceBar();
      setView('media');
      if (typeof AI !== 'undefined' && AI.selectAlbum) AI.selectAlbum(b.dataset.id);
      return;
    }
    const g = projects.find((x) => x.id === b.dataset.id);
    setView('convo');
    const box = document.getElementById('convo-search');
    if (box) { box.value = ''; }
    Promise.resolve(typeof Convo !== 'undefined' && Convo.enter()).then(() => { if (g && typeof Convo !== 'undefined') Convo.setProject(g.id); });
  };
  projEl.addEventListener('click', go);
  albEl.addEventListener('click', go);
  const fe = $('ov-finals'); if (fe) fe.addEventListener('click', go);
  const te = $('ov-topics'); if (te) te.addEventListener('click', go);

  return { enter, render, renderBackup, renderRecent };
})();


/* ---------- Finals: versions of one thing, and which to keep ---------------
   The engine finds the sets and the AI suggests one; this is where the
   person decides. Keeping copies the file into the Finals folder and marks it;
   the mark shows on the tile and in the lightbox. Nothing is deleted. */
const Finals = (function () {
  const list = $('fn-list'), tabs = $('fn-tabs'), detect = $('fn-detect'), sub = $('fn-sub');
  let sets = [];
  let dirs = null;
  let marks = new Map();            // id -> mark
  let suggested = new Set();        // ids in a set with a live suggestion
  let tab = 'suggested';
  let pendingShow = null;
  let loaded = false, failed = false;   // a failed read keeps the sets already shown

  const isKept = (id) => marks.has(id);
  const isSuggested = (id) => suggested.has(id);
  const keptCount = () => marks.size;

  async function refreshMarks() {
    try {
      const [m, s] = await Promise.all([requestJson('/api/finals/marks'), requestJson('/api/finals/sets')]);
      marks = new Map((m || []).map((x) => [x.id, x]));
      sets = (s && s.sets) || []; dirs = s && s.dirs;
      suggested = new Set();
      for (const st of sets) if (st.status === 'suggested') for (const mm of st.members) suggested.add(mm.id);
      const nav = document.getElementById('nav-finals-count');
      if (nav) { const n = sets.filter((x) => x.status === 'suggested').length; nav.textContent = n ? String(n) : ''; }
      loaded = true; failed = false;
    } catch (_) { failed = true; }
  }

  async function toggleKeep(id) {
    const on = marks.has(id);
    try {
      await requestJson(on ? '/api/finals/unkeep' : '/api/finals/keep', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refId: id }) });
    } catch (e) { alert('Could not change that: ' + e.message); return on; }
    await refreshMarks();
    return !on;
  }

  const thumb = (m) => {
    const kind = m.kind === 'image' ? 'photo' : m.kind === 'video' ? 'video' : (KIND_LABEL[m.kind] || 'file').toLowerCase();
    const name = m.docName || String(m.caption || '').slice(0, 80) || kind + ' from ' + new Date(m.ts).toLocaleDateString();
    return `<button type="button" class="th-open" data-open="${escapeHtml(m.id)}" aria-label="Open ${escapeHtml(name)}">${m.kind === 'image' || m.kind === 'sticker'
      ? `<img class="th" loading="lazy" src="/api/thumbnail/${encodeURIComponent(m.id)}" alt="">`
      : `<span class="th file">${m.kind === 'video' ? '▶' : KIND_ICON[m.kind] || '📄'}</span>`}</button>`;
  };

  function setCard(s) {
    const el = document.createElement('section');
    el.className = 'fn-set';
    el.dataset.set = s.id;
    const conf = s.confidence ? `<span class="conf">${Math.round(s.confidence * 100)}% sure</span>` : '';
    // Keeping another member does not un-keep the first: say so on the button.
    const anyKept = s.members.some((m) => marks.has(m.id));
    el.innerHTML = `<div class="fn-set-head"><b>${escapeHtml(s.chat || 'Versions')}</b><span class="muted small">${s.members.length} versions · ${new Date(s.members[0].ts).toLocaleDateString()}</span>${conf}<span class="reason">${escapeHtml(s.reason || (s.status === 'pending' ? 'Being judged…' : ''))}</span></div>
      <div class="fn-members">${s.members.map((m) => {
        const kept = marks.has(m.id);
        const sug = m.id === s.suggestedId;
        return `<div class="fn-member${sug ? ' suggested' : ''}${kept ? ' kept' : ''}">${thumb(m)}
          ${kept ? '<span class="star">★ Kept</span>' : sug ? '<span class="star">✦ AI pick</span>' : ''}
          <div class="meta" title="${escapeHtml(m.docName || m.caption || '')}">${escapeHtml(new Date(m.ts).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }))}${m.docName ? ' · ' + escapeHtml(m.docName) : m.caption ? ' · ' + escapeHtml(m.caption) : ''}</div>
          <div class="act"><button class="btn small${sug && !kept ? ' primary' : ''}" data-keep="${escapeHtml(m.id)}">${kept ? 'Remove from Finals' : anyKept ? 'Keep this one too' : 'Keep this one'}</button></div></div>`;
      }).join('')}</div>
      <div class="fn-set-foot"><span class="muted small">${s.status === 'kept' ? 'Decided.' : s.status === 'dismissed' ? 'Dismissed — these stay as they are.' : 'Keeping one copies it into your Finals folder. The others are not touched.'}</span>
        ${s.status === 'suggested' || s.status === 'pending' ? `<button class="btn small ghost" data-dismiss="${escapeHtml(s.id)}">Dismiss set</button>` : `<button class="btn small ghost" data-reopen="${escapeHtml(s.id)}">Reopen</button>`}</div>`;
    return el;
  }

  function render() {
    if (!list) return;
    if (!loaded) { if (failed) showLoadError(list, 'your finals', enter); else showLoading(list, 'your finals'); return; }
    const byStatus = {
      suggested: sets.filter(s => s.status === 'suggested' || s.status === 'pending'),
      kept: sets.filter(s => s.status === 'kept'),
      dismissed: sets.filter(s => s.status === 'dismissed'),
    };
    const available = key => key === 'marks' ? marks.size : byStatus[key].length;
    const buttons = [...tabs.querySelectorAll('button')];
    for (const button of buttons) button.hidden = !available(button.dataset.status);
    const visible = buttons.filter(button => !button.hidden);
    tabs.hidden = visible.length < 2;
    if (!available(tab)) tab = visible[0]?.dataset.status || 'suggested';
    for (const button of buttons) {
      button.classList.toggle('active', button.dataset.status === tab);
      button.setAttribute('aria-pressed', String(button.dataset.status === tab));
    }
    if (dirs && byStatus[tab]?.length) sub.innerHTML = `Keep a copy in <span class="kbd">${escapeHtml(dirs.local)}</span>${dirs.cloud ? ' and <span class="kbd">' + escapeHtml(dirs.cloud) + '</span>' : ''}. Originals stay in the Library.`;
    else sub.textContent = tab === 'marks' ? 'Finals folder · Originals stay in the Library.' : 'Keep a copy in Finals. Originals stay in the Library.';
    list.innerHTML = '';
    if (tab === 'marks') {
      const rows = [...marks.values()].sort((a, b) => b.at - a.at);
      for (const m of rows) {
        const r = allItems.find((x) => x.id === m.id);
        const el = document.createElement('div');
        el.className = 'fn-mark';
        el.innerHTML = `${r ? thumb(r) : '<div class="th file">📄</div>'}
          <div class="body"><div>${r ? escapeHtml(r.chat) + ' · ' + new Date(r.ts).toLocaleDateString() + (r.docName ? ' · ' + escapeHtml(r.docName) : '') : escapeHtml(m.id)}</div><div class="p">${escapeHtml(m.localPath || '')}${m.cloudPath ? '<br>' + escapeHtml(m.cloudPath) : ''}</div></div>
          <button class="btn small" data-show="${escapeHtml(m.localPath || '')}">📁 Show</button>
          <button class="btn small ghost" data-keep="${escapeHtml(m.id)}">Remove from Finals</button>`;
        list.appendChild(el);
      }
      return;
    }
    const want = byStatus[tab];
    if (!want.length) {
      list.innerHTML = emptyStateHtml('No versions to compare', 'Choose “Keep as final” in a file preview or use AI sorting to group similar files.', [{text:'AI settings', attrs:'data-finals-settings'}]);
      return;
    }
    for (const s of want) list.appendChild(setCard(s));
    if (pendingShow) {
      const el = list.querySelector('.fn-set[data-set="' + CSS.escape(pendingShow) + '"]');
      if (el) { el.scrollIntoView({ block: 'center' }); el.style.outline = '2px solid var(--accent)'; setTimeout(() => { el.style.outline = ''; }, 3000); }
      pendingShow = null;
    }
  }

  async function enter() {
    if (!loaded) { failed = false; render(); }
    await refreshMarks(); render();
  }
  function showSet(id) {
    const s = sets.find((x) => x.id === id);
    tab = s && s.status === 'kept' ? 'kept' : s && s.status === 'dismissed' ? 'dismissed' : 'suggested';
    pendingShow = id;
    enter();
  }

  if (tabs) tabs.addEventListener('click', (e) => { const b = e.target.closest('button[data-status]'); if (!b) return; tab = b.dataset.status; render(); });
  if (list) list.addEventListener('click', async (e) => {
    if (e.target.closest('[data-finals-settings]')) return openSettingsTab('ai');
    const open = e.target.closest('[data-open]');
    if (open) { const r = allItems.find((x) => x.id === open.dataset.open); if (r) openLightbox(r); return; }
    const keep = e.target.closest('button[data-keep]');
    if (keep) {
      const set = e.target.closest('.fn-set');
      const id = keep.dataset.keep;
      keep.disabled = true;
      let kept = false;
      try {
        if (marks.has(id)) await requestJson('/api/finals/unkeep', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refId: id }) });
        else {
          await requestJson('/api/finals/keep', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refId: id, setId: set ? set.dataset.set : null }) });
          kept = true;
        }
      } catch (err) { alert('Could not do that: ' + err.message); }
      await refreshMarks();
      if (kept) {
        finalsToast('Kept - copied to your Finals folder.');
        // Stay on the sets still waiting; only when none is left, follow this
        // one to Decided rather than leave an empty screen behind.
        if (set && tab === 'suggested' && !sets.some((x) => x.status === 'suggested' || x.status === 'pending')) { tab = 'kept'; pendingShow = set.dataset.set; }
      }
      render();
      if (currentView === 'media') window.render(allItems);
      return;
    }
    const dis = e.target.closest('button[data-dismiss]');
    if (dis) { try { await requestJson('/api/finals/dismiss', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ setId: dis.dataset.dismiss }) }); } catch (err) { finalsToast('Could not set it aside: ' + err.message, true); } await refreshMarks(); render(); return; }
    const re = e.target.closest('button[data-reopen]');
    if (re) { try { await requestJson('/api/finals/reopen', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ setId: re.dataset.reopen }) }); } catch (err) { finalsToast('Could not reopen it: ' + err.message, true); } await refreshMarks(); render(); return; }
    const show = e.target.closest('button[data-show]');
    if (show && show.dataset.show) {
      if (bridge && bridge.showInFolder) { const ok = await bridge.showInFolder(show.dataset.show); if (ok) return; }
      try { await navigator.clipboard.writeText(show.dataset.show); show.textContent = 'Path copied'; } catch (_) {}
    }
  });
  if (detect) detect.addEventListener('click', async () => {
    detect.disabled = true; detect.textContent = 'Looking…';
    try {
      const r = await requestJson('/api/finals/detect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const found = typeof r.sets === 'number' ? r.sets : r.queued;
      detect.textContent = found ? `${found} to judge — refreshing…` : 'Nothing new';
      // Judging happens in the AI sorting run; when that is not running, the
      // sets wait for it, and the owner should know why nothing moves.
      if (found && r.running === false) finalsToast(`Found ${found} set${found === 1 ? '' : 's'}. They are judged when AI sorting runs.`);
      // The judging runs in the background; look again in a moment.
      setTimeout(async () => { await refreshMarks(); render(); detect.textContent = 'Look for new sets'; detect.disabled = false; }, r.queued ? 6000 : 1500);
    } catch (e) { detect.textContent = 'Look for new sets'; detect.disabled = false; alert(e.message); }
  });

  function finalsToast(msg, failed) {
    if (window.Workspace && typeof window.Workspace.toast === 'function') window.Workspace.toast(msg);
    else if (failed) alert(msg);
  }
  // Sets waiting for the AI are read again while Finals is on screen, so they
  // turn into suggestions without leaving and coming back.
  pollWhenVisible(async () => {
    if (currentView !== 'finals' || !sets.some((x) => x.status === 'pending')) return;
    await refreshMarks();
    if (currentView === 'finals') render();
  }, 5000);

  return { enter, refreshMarks, isKept, isSuggested, keptCount, toggleKeep, showSet };
})();


/* ---------- Topics: what the conversations were about ---------------------- */
const Topics = (function () {
  const list = $('tp-list'), themes = $('tp-themes'), search = $('tp-search'), chatSel = $('tp-chat');
  const filters = $('tp-filters'), clear = $('tp-clear');
  let data = { topics: [], themes: [] };
  let loaded = false, failed = false;   // a failed read keeps the topics already shown
  let theme = '', q = '', chat = '';
  const PAGE = 300;
  let shown = PAGE;                 // how many topics are drawn; more on request
  let chatKey = '';

  function render() {
    if (!list) return;
    filters.hidden = !data.topics.length;
    const ql = q.toLowerCase();
    let rows = data.topics.slice().sort((a, b) => b.toTs - a.toTs);
    if (theme) rows = rows.filter((t) => t.theme && t.theme.id === theme);
    if (chat) rows = rows.filter((t) => t.chatId === chat);
    if (ql) rows = rows.filter((t) => [t.title, t.summary, t.chatName, (t.keywords || []).join(' '), (t.decisions || []).join(' ')].join(' ').toLowerCase().includes(ql));
    if (themes) themes.innerHTML = data.topics.length && data.themes.length
      ? `<button class="chip${!theme ? ' active' : ''}" data-theme="">All</button>` + data.themes.map((g) => `<button class="chip${theme === g.id ? ' active' : ''}" data-theme="${escapeHtml(g.id)}" title="${escapeHtml(g.description || '')}">${escapeHtml((g.emoji ? g.emoji + ' ' : '') + g.name)}<span class="n">${g.members}</span></button>`).join('')
      : '';
    if (chatSel) {
      // Rebuilt whenever the chats with topics change, so a chat that got its
      // first topics during this session can be picked too.
      const names = new Map(); for (const t of data.topics) names.set(t.chatId, t.chatName);
      chatSel.hidden = names.size < 2;
      const entries = [...names.entries()].sort((a, b) => String(a[1]).localeCompare(String(b[1])));
      const key = entries.map(([id, n]) => id + '\u0001' + n).join('\u0002');
      if (key !== chatKey || chatSel.options.length <= 1) {
        chatKey = key;
        chatSel.innerHTML = '<option value="">Every chat</option>' + entries.map(([id, n]) => `<option value="${escapeHtml(id)}">${escapeHtml(n)}</option>`).join('');
        chatSel.value = names.has(chat) ? chat : '';
      }
    }
    if (!data.topics.length && failed) { showLoadError(list, 'topics', enter); return; }
    if (!data.topics.length && !loaded) { showLoading(list, 'topics'); return; }
    clear.hidden = !(q || theme || chat);
    $('tp-sub').textContent = rows.length.toLocaleString() + (rows.length === 1 ? ' topic' : ' topics');
    if (!rows.length) {
      list.innerHTML = data.topics.length
        ? emptyStateHtml('No topics match', 'Try another word, theme or chat.')
        : emptyStateHtml('No topics yet', 'AI sorting groups related messages in your conversations.', [{ text: 'Open AI settings', attrs: 'data-topics-setup' }]);
      list.querySelector('[data-topics-setup]')?.addEventListener('click', () => openSettingsTab('ai'));
      return;
    }
    list.innerHTML = rows.slice(0, shown).map((t) => `<button class="tp-card" data-id="${escapeHtml(t.id)}">
      <div class="t">${escapeHtml(t.title)}${t.theme ? `<span class="theme">${escapeHtml((t.theme.emoji ? t.theme.emoji + ' ' : '') + t.theme.name)}</span>` : ''}</div>
      <div class="m">${escapeHtml(t.chatName)} · ${new Date(t.fromTs).toLocaleDateString()}${t.toTs - t.fromTs > 86400000 ? ' – ' + new Date(t.toTs).toLocaleDateString() : ''} · ${t.msgCount} messages${t.people && t.people.length ? ' · ' + escapeHtml(t.people.slice(0, 3).join(', ')) : ''}</div>
      <div class="s">${escapeHtml(t.summary || '')}</div>
      ${(t.decisions || []).slice(0, 2).map((d) => `<div class="d">✓ ${escapeHtml(d)}</div>`).join('')}
      ${t.keywords && t.keywords.length ? `<div class="k">${t.keywords.slice(0, 6).map((k) => `<i>${escapeHtml(k)}</i>`).join('')}</div>` : ''}
    </button>`).join('');
    if (rows.length > shown) {
      const more = document.createElement('div');
      more.className = 'row tp-more';
      more.innerHTML = `<span class="muted small">Showing ${shown.toLocaleString()} of ${rows.length.toLocaleString()} topics, newest first.</span> <button class="btn small" type="button">Show ${Math.min(PAGE, rows.length - shown).toLocaleString()} more</button>`;
      more.querySelector('button').addEventListener('click', () => { shown += PAGE; render(); });
      list.appendChild(more);
    }
  }

  async function enter() {
    if (!loaded) { failed = false; render(); }
    try {
      data = await requestJson('/api/topics');
      if (chat && !data.topics.some(t => t.chatId === chat)) chat = '';
      if (theme && !data.themes.some(g => g.id === theme)) theme = '';
      loaded = true; failed = false;
    } catch (_) { failed = true; }
    render();
  }
  if (themes) themes.addEventListener('click', (e) => { const b = e.target.closest('button[data-theme]'); if (!b) return; theme = b.dataset.theme; shown = PAGE; render(); });
  if (search) search.addEventListener('input', () => { q = search.value.trim(); shown = PAGE; render(); });
  if (chatSel) chatSel.addEventListener('change', () => { chat = chatSel.value; shown = PAGE; render(); });
  if (list) list.addEventListener('click', (e) => {
    const b = e.target.closest('.tp-card'); if (!b) return;
    const t = data.topics.find((x) => x.id === b.dataset.id);
    if (!t) return;
    setView('convo');
    Convo.openAt(t.chatId, t.fromTs, t.chatName);
  });
  // One theme, opened from somewhere else. enter() draws with it once the topics are in.
  function openTheme(id) {
    q = search.value = '';
    chat = chatSel.value = '';
    theme = String(id || '');
    shown = PAGE;
    render();
  }
  clear.addEventListener('click', () => { openTheme(''); search.focus(); });
  return { enter, render, openTheme };
})();


/* ---------- Ask anything ---------------------------------------------------
   The screen itself is in find.js, which loads after this file. These are the
   names the rest of the dashboard has always called. */
const Search = {
  enter() { if (window.Find) window.Find.enter(); },
  // The words as typed, on this PC.
  run(text) { if (window.Find) window.Find.run(text); },
  // The AI reads the request too, and answers it when it is a question.
  ask(text) { if (window.Find) window.Find.ask(text); },
};


async function requestJson(url, { readHeaders, timeoutMs = 120000, ...options } = {}) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), ...options });
  let data;
  try { data = await response.json(); } catch (_) { throw new Error('The app returned an unreadable response. Try again.'); }
  if (!response.ok || data.ok === false) throw new Error(data.error || data.message || 'Request failed (' + response.status + ')');
  if (data.rejected && data.rejected.length) throw new Error('Some settings were not saved: ' + data.rejected.join(', '));
  if (readHeaders) readHeaders(response.headers);
  return data;
}

// The overview exposes connection state without starting imports or changing consent.
const SourceOverview = (() => {
  const root = $('ov-connections'), next = $('ov-next');
  const connections = $('home-connections');
  let running = false;
  const stamp = (at) => at ? new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
  // Avoid replacing focused buttons every time the capture status is polled.
  const rendered = new WeakMap();
  function update(el, html) {
    if (rendered.get(el) === html) return;
    const focused = el.contains(document.activeElement) && document.activeElement.dataset;
    el.innerHTML = html;
    rendered.set(el, html);
    // Several Home cards share an action. Restore the one the user chose.
    const key = focused?.sourceName ? 'sourceName' : 'sourceAction';
    if (focused?.[key]) [...el.querySelectorAll('[data-source-action]')]
      .find(button => button.dataset[key] === focused[key])?.focus({ preventScroll: true });
  }
  function card(name, text, detail, action, state = '') {
    const label = action === 'link' ? 'Show QR code' : action === 'app' ? 'App settings' :
      action === 'keyphone' && window.desktop?.keyphone ? 'Open Phone' : 'Manage ' + name;
    return '<article class="source-card"><div class="source-heading"><h3>' + escapeHtml(name) + '</h3><span class="tag ' + state + '">' + escapeHtml(text) + '</span></div><p>' + escapeHtml(detail) + '</p><button class="btn small" data-source-action="' + action + '" data-source-name="' + escapeHtml(name) + '">' + escapeHtml(label) + '</button></article>';
  }
  function source(name, s) {
    if (!s) return card(name, 'Unavailable', 'Could not read this source. Open Sources to retry.', 'connection', 'warn');
    let status = s.linked ? 'Connected' : 'Not connected';
    const noun = name === 'Google Photos' ? 'photos and videos' : 'images';
    let detail = s.linked ? 'Import ' + noun + ' to your Library.' : 'Sign in to import ' + noun + '.';
    let tone = s.linked ? 'ok' : '';
    if (s.status === 'error') { status = 'Needs attention'; detail = s.lastError || 'Open Sources to retry.'; tone = 'bad'; }
    else if (s.busy) {
      const p = s.progress || {};
      status = s.status === 'connecting' ? 'Sign-in window open' : 'Importing'; tone = 'warn';
      detail = s.status === 'connecting' ? 'Complete sign-in in the window that opened.' : p.of && p.conversations < p.of
        ? 'Reading chat ' + p.conversations + ' of ' + p.of + '. ' + (p.images || 0) + ' images found; downloads follow.'
        : 'Importing ' + noun + ': ' + (p.saved || 0) + ' saved of ' + (p.images || 0) + ' found. You can keep browsing.';
    } else if (s.lastRun) {
      detail = stamp(s.lastRun.at) + ' · ' + s.lastRun.saved + ' new, ' + s.lastRun.skipped + ' already saved.';
      if (s.lastRun.failed) { status = 'Import incomplete'; detail += ' ' + s.lastRun.failed + ' failed; open Sources for details and retry.'; tone = 'warn'; }
      else if (s.lastRun.cancelled) { status = 'Import stopped'; detail += ' Run Import now to continue.'; tone = 'warn'; }
    }
    if (s.linked && !s.busy) detail += s.enabled ? ' Scheduled every ' + s.scanHours + ' hours.' : ' Manual imports.';
    return card(name, status, detail, 'connection', tone);
  }
  function keyphoneCard(s) {
    if (!s) return card('Phone', 'Unavailable', 'Check your phone backup.', 'keyphone', 'warn');
    if (!s.available) return card('Phone', 'Windows app required', 'Use the Windows app to import phone photos.', 'keyphone');
    if (!s.enabled) return card('Phone', 'Photo import off', 'Add photos from USB and Bluetooth backups.', 'keyphone');
    if (s.running) return card('Phone', 'Importing', 'Adding photos to the Library.', 'keyphone');
    if (s.failed) return card('Phone', 'Import incomplete', 'Open Phone to try again.', 'keyphone', 'warn');
    return card('Phone', 'Auto import on', s.lastCheck ? 'Last checked ' + stamp(s.lastCheck) + '.' : 'New photos go into the Library.', 'keyphone', 'ok');
  }

  // One row per messaging source. A paired phone is not necessarily in range.
  const phone = $('ov-phone');
  let phoneReading = null;
  function row(el, { name, status, tone, detail, action, label, shortcut, icon }) {
    const source = el === phone ? 'keyphone' : 'whatsapp';
    const settings = source === 'keyphone' ? 'keyphone' : 'connection';
    const settingsLabel = name + ' settings';
    const link = shortcut ? '<button class="home-link" data-source-action="' + source + '-chat">' + shortcut + homeIcon('next') + '</button>' : '';
    const control = action ? '<button class="btn small" data-source-action="' + action + '">' + label + '</button>' :
      '<button class="home-settings" aria-label="' + settingsLabel + '" title="' + settingsLabel + '" data-source-action="' + settings + '">' + homeIcon('settings') + '</button>';
    update(el, '<h3>' + homeIcon(source) + name + '</h3><span class="home-status" data-tone="' + tone + '">' +
      (icon ? homeIcon(icon) : '') + escapeHtml(status) + '</span><span class="home-detail" dir="auto">' +
      escapeHtml(detail || '') + '</span><div class="home-actions">' + link + control + '</div>');
  }
  async function readPhone() {
    let s;
    try { s = await window.desktop.keyphone('state'); } catch (_) {}
    if (document.hidden || currentView !== 'overview') return;
    if (!s || s.error) {
      // Suppress empty desktop bridges on platforms without a phone service.
      if (!phone.hidden) row(phone, { name: 'Phone', status: 'Unavailable', tone: 'warn', icon: 'warn', action: 'keyphone', label: 'Check phone' });
      return;
    }
    phone.hidden = false;
    const count = Number(s.messages || 0);
    const last = ago(Date.parse(s.lastSync));
    const detail = [count ? count.toLocaleString() + (count === 1 ? ' text' : ' texts') : '',
      s.paired && s.automatic === false && !s.working ? 'Auto backup off' : last ? 'Checked ' + last : ''].filter(Boolean).join(' · ');
    const state = { name: 'Phone', shortcut: count || s.smsUpload ? 'Open SMS' : '', detail };
    if (s.working) row(phone, { ...state, status: 'Saving texts…', tone: 'ok', icon: 'bluetooth' });
    else if (s.failed) row(phone, { ...state, status: 'Backup failed', tone: 'warn', icon: 'warn', action: 'keyphone', label: 'Check phone' });
    else if (!s.paired) row(phone, { ...state, status: 'Not paired', tone: 'none', action: 'keyphone', label: 'Set up phone' });
    else row(phone, { ...state, status: 'Paired', tone: 'ok', icon: 'bluetooth', detail: detail || 'No texts saved yet' });
  }
  function refreshPhone() {
    if (document.hidden || currentView !== 'overview' || !window.desktop?.keyphone) return;
    return phoneReading ||= readPhone().finally(() => { phoneReading = null; });
  }
  pollWhenVisible(refreshPhone, 30000);
  async function refresh() {
    if (running || document.hidden || currentView !== 'overview' || !connections.open) return;
    running = true;
    try {
      const urls = ['/api/chatgpt/state', '/api/gemini/state', '/api/google-photos/state', '/api/gmail/state', '/api/keyphone/import'];
      const [wa, cg, gm, gp, mail, kp] = await Promise.all([stateReading || (stateFails ? null : lastStateSeen), ...urls.map((url) => requestJson(url).catch(() => null))]);
      const driveRows = await Promise.all([['pcloud','pCloud'],['googledrive','Google Drive'],['dropbox','Dropbox']].map(async ([key,name]) => [name, await requestJson('/api/drives/' + key + '/state').catch(() => null)]));
      const ready = wa && wa.status === 'ready';
      const broken = wa && wa.health && !wa.health.ok;
      update(root, card('WhatsApp', !wa ? 'Unavailable' : broken ? 'Needs attention' : ready ? 'Capturing' : wa.status === 'qr' ? 'Scan QR code' : 'Not connected',
        !wa ? 'Check the app and try again.' : broken ? 'Downloads are failing. Check your connection.' : ready ? 'Saves new messages and selected media while the app runs.' : 'Link your phone to start saving messages.',
        !wa ? 'app' : wa.status === 'qr' && !broken ? 'link' : 'connection', ready && !broken ? 'ok' : 'warn')
        + source('ChatGPT', cg) + source('Gemini', gm)
        + (gp ? card('Google Photos', gp.busy ? 'Importing' : gp.lastError ? 'Check timeline' : gp.enabled && gp.hasSavedSession ? 'Scheduled' : 'Photo import', gp.lastError ? 'Review the failed automatic import or watch a synced photo folder.' : 'Manage automatic timeline checks, the picker and exported files.', 'connection', gp.busy || gp.lastError ? 'warn' : '') : source('Google Photos', null))
        // A source that did not answer is shown as unavailable, not as one still to set up.
        + (mail ? card('Gmail', mail.needsReconnect ? 'Reconnect' : mail.lastError ? 'Import failed' : mail.connectionVerified ? 'Connected' : mail.linked ? 'Sign-in saved' : mail.configured ? 'Connect account' : 'Setup needed', mail.busy ? 'Importing attachments.' : mail.needsReconnect ? 'Sign in again to resume saving attachments.' : 'Save attachments with read-only Gmail access.', 'connection', mail.connectionVerified && !mail.lastError ? 'ok' : 'warn') : source('Gmail', null))
        + driveRows.map(([name,s]) => card(name, s?.busy ? 'Working' : s?.lastError ? 'Check import' : s?.enabled ? 'Scheduled' : s?.linked ? 'Manual' : 'Set up', s?.lastError ? 'Review the last import in Sources.' : 'Import photos, documents and other files.', 'connection', s?.lastError ? 'warn' : '')).join('')
        + keyphoneCard(kp));
    } finally { running = false; }
  }
  function noteState(wa) {
    if (currentView === 'convo') return Convo.noteState(wa);
    if (currentView !== 'overview') return;
    const state = { name: 'WhatsApp' };
    if (!wa) row(next, { ...state, status: 'Unavailable', tone: 'warn', icon: 'warn', detail: 'Restart capture in settings.', action: 'app', label: 'App settings' });
    else if (wa.health && !wa.health.ok) row(next, { ...state, status: 'Downloads failing', tone: 'warn', icon: 'warn', action: 'connection', label: 'Check connection' });
    else if (['starting', 'authenticated'].includes(wa.status)) row(next, { ...state, status: wa.status === 'starting' ? 'Connecting…' : 'Syncing…', tone: 'none', detail: 'Saved chats are available.', shortcut: 'Open chats' });
    else if (wa.status === 'qr') row(next, { ...state, status: 'Not linked', tone: 'none', detail: 'Scan the code in Linked devices.', action: 'link', label: 'Show QR code' });
    else if (wa.status !== 'ready') row(next, { ...state, status: 'Not linked', tone: 'none', action: 'connection', label: 'Link WhatsApp' });
    else {
      const saved = ago(wa.health?.lastCaptureAt);
      const active = { ...state, status: 'Connected', tone: 'ok', icon: 'ok', shortcut: 'Open chats',
        detail: [wa.me, saved && 'Saved ' + saved].filter(Boolean).join(' · ') };
      if (wa.backfill?.running) row(next, { ...active, detail: 'Importing ' + (wa.backfill.doneChats || 0) + ' of ' + (wa.backfill.totalChats || 0) + ' chats', action: 'history', label: 'View import' });
      else if (wa.sync?.running) row(next, { ...active, detail: 'Saving chats · ' + wa.sync.done + ' of ' + wa.sync.chats });
      else if (!wa.backfill?.lastImportAt) row(next, { ...active, action: 'history', label: 'Import older chats' });
      else row(next, active);
    }
  }
  document.addEventListener('click', (e) => {
    const button = e.target.closest('[data-source-action]'); if (!button) return;
    const action = button.dataset.sourceAction;
    if (action === 'whatsapp-chat') return Convo.showWhatsApp();
    if (action === 'keyphone-chat') return Convo.showSms();
    if (action === 'keyphone' && window.desktop?.keyphone) return setView('keyphone');
    if (action === 'gallery') return setView('media');
    if (action === 'link') return openLinkPanel();
    if (action === 'connection' || action === 'keyphone') {
      openSettingsTab('connection');
      const name = action === 'keyphone' ? 'Phone' : button.dataset.sourceName;
      if (name) window.Connections?.jumpTo(name);
      return;
    }
    openSettingsTab(action);
  });
  connections.addEventListener('toggle', refresh);
  pollWhenVisible(refresh, 10000);
  return { refresh() { refreshPhone(); return refresh(); }, noteState };
})();

/* Start-up, last: every module above is defined by this point, and a const
   that has not been reached yet cannot be tested for with typeof. */
// The library shows that it is loading rather than opening blank.
if (!listLoaded) { els.empty.classList.remove('hidden'); showLoading(els.empty, 'your library'); }
const dashboardLoaded = loadItems(true).then(async () => {
  if (typeof Finals !== 'undefined') await Finals.refreshMarks();
  await AI.loadLabels({ shared: true });
  await AI.loadChatGroups();
  renderSourceBar();
  // Not waited for: on a large archive the cloud check takes a while, and the
  // backup line and tile marks fill themselves in when it answers.
  Backup.refresh().catch(() => {});
  // The overview counts photos and videos out of the loaded library, so it is
  // drawn once that exists rather than showing zeroes for a moment.
  if (currentView === 'overview') Overview.render();
});
// Open on the view chosen under Appearance straight away. It is remembered on
// this PC, so the first paint is already the right view rather than Home
// followed by a switch once the settings have been read. This is also the
// first moment every module above exists to be called.
function savedStartView() {
  try {
    const v = JSON.parse(localStorage.getItem('whatsbackup-appearance') || '{}').uiStartView;
    return ['search', 'overview', 'media', 'convo'].includes(v) ? v : 'search';
  } catch (_) { return 'search'; }
}
setView(savedStartView());
loadState();

let readingArchiveLabels = false;
async function refreshArchiveLabels(revision) {
  if (readingArchiveLabels) return;
  readingArchiveLabels = true;
  try {
    await dashboardLoaded;
    if (document.hidden) return;
    lastLabelRefresh = Date.now();
    await Promise.all([AI.loadLabels(), AI.loadChatGroups()]);
    labelsRevision = revision;
    window.ContentSearch?.labelsChanged();
  } finally { readingArchiveLabels = false; }
}

// The desktop shell can discard a long-hidden dashboard once its safe view
// state has been copied into the shell's memory. Never persist this to disk.
window.DashboardResume = (() => {
  let restoring = false;
  const views = new Set(['overview', 'media', 'convo', 'status', 'cleanup', 'topics', 'finals', 'search', 'news']);
  if (window.desktop?.keyphone) views.add('keyphone');
  const filterFields = { contentScope: 'content-scope', fileType: 'document-type', exact: 'f-exact', dir: 'f-dir', album: 'f-album', project: 'f-project', tag: 'f-tag', backup: 'f-backup', final: 'f-final', from: 'f-from', to: 'f-to', sort: 'f-sort' };
  function snapshot() {
    if (restoring || document.querySelector('[aria-modal="true"]:not(.hidden):not(#lightbox):not(#reels), #cl-groups input:checked, #cl-quar-list input:checked') || window.Workspace?.hasSelection()) return { stayOpen: true };
    if ((currentView === 'convo' && Convo.hasSearch()) || currentView === 'status' || ['st-text', 'st-ai-prompt', 'find-q', 'tp-search'].some(id => $(id)?.value)) return { stayOpen: true };
    const scrollTop = window.scrollY;
    const state = { view: currentView, scrollTop };
    if (currentView === 'overview') state.connectionsOpen = $('home-connections').open;
    if (currentView === 'convo') state.conversation = Convo.snapshot();
    // Quick play does not keep the window alive: it is opened again at the same video.
    const playing = typeof Reels !== 'undefined' && Reels.currentId ? Reels.currentId() : null;
    if (playing) state.quickPlay = playing;
    if (!els.lightbox.classList.contains('hidden')) {
      // Media with playback controls keeps its position. Document reader pages
      // can be rebuilt cheaply when the window is next shown.
      if (!lbId || els.lbStage.querySelector('audio,video')) return { stayOpen: true };
      const pdf = els.lbStage.querySelector('.pdf-frame')?.contentDocument;
      if (pdf?.documentElement.dataset.protected === 'true') return { stayOpen: true };
      state.preview = { id: lbId, page: pdf?.getElementById('page')?.valueAsNumber || null };
    }
    if (currentView === 'media') {
      state.filters = { ...F };
      state.search = els.search.value;
      const anchor = galleryAnchor();
      if (anchor && anchor.id !== null) state.anchor = { id: anchor.id, top: anchor.top };
    }
    return state;
  }
  async function restore(state) {
    if (!state || !views.has(state.view)) return;
    restoring = true;
    // The view that was open is painted straight away; its data and place follow.
    if (state.view !== currentView) setView(state.view);
    const start = viewChanges;
    try {
      await Promise.all([dashboardLoaded, window.Workspace?.whenReady]);
      if (start !== viewChanges) return;
      if (state.view === 'media' && state.filters) {
        for (const key of Object.keys(F)) if (state.filters[key] !== undefined) F[key] = state.filters[key];
        els.search.value = typeof state.search === 'string' ? state.search : F.q;
        for (const [key, id] of Object.entries(filterFields)) if ($(id)) $(id).value = F[key];
        syncKindUi();
        renderSourceBar();
        if (window.ContentSearch && (F.q || els.search.value)) await window.ContentSearch.query(els.search.value);
        else render(allItems);
      }
      if (start !== viewChanges) return;
      // Opening the same view again would load its data a second time.
      if (currentView !== state.view) setView(state.view);
      if (state.view === 'overview') $('home-connections').open = !!state.connectionsOpen;
      const resumed = viewChanges;
      const jump = state.view === 'media' && state.anchor ? filteredCache.findIndex(item => item.id === state.anchor.id) : -1;
      for (let frame = 0; jump >= renderedCount && frame < 40; frame++) {
        await new Promise(requestAnimationFrame);
        if (viewChanges !== resumed || document.hidden) return;
        for (let n = 0; n < 3 && jump >= renderedCount; n++) appendChunk();
      }
      const tile = jump >= 0 && els.gallery.querySelector(`.tile[data-id="${CSS.escape(state.anchor.id)}"]`);
      const top = tile ? window.scrollY + tile.getBoundingClientRect().top - state.anchor.top : state.scrollTop;
      if (Number.isFinite(top) && top > 0) window.scrollTo({ top, behavior: 'instant' });
      if (state.view === 'convo' && state.conversation?.chatId) {
        const chat = state.conversation;
        if (chat.timestamp) Convo.openAt(chat.chatId, chat.timestamp, chat.chatName);
        else Convo.openChat(chat);
      }
      const preview = state.preview && allItems.find(item => item.id === state.preview.id);
      if (preview) openLightbox(preview, state.preview.page);
      if (state.quickPlay && filteredCache.some(item => item.id === state.quickPlay)) openQuickPlay(state.quickPlay);
    } finally { restoring = false; }
  }
  return { snapshot, restore, restoring: () => restoring };
})();

/* Ask anything: the opening screen.

   One box for everything the app holds: files by name and by what is in them,
   messages, topics, chats, albums and people. Typed or spoken, in any language.

   Typing shows what the words find, on this PC, as they are typed. Enter (or
   speaking) also sends the request to the AI: it reads what is meant, widens
   the search to other languages and to meaning, reads the best of what was
   found and, for a question, answers it from those. Each of those steps is
   drawn as soon as the app sends it. */
(function () {
  'use strict';
  const view = document.getElementById('view-search');
  if (!view) return;
  const el = (id) => document.getElementById(id);
  const form = el('find-form'), box = el('find-q'), clearButton = el('find-clear'), mic = el('find-mic');
  const aiWrap = el('find-ai-wrap'), aiBox = el('find-ai'), aiText = el('find-ai-text'), statusEl = el('find-status');
  const startEl = el('find-start'), outEl = el('find-out'), understoodEl = el('find-understood'), noticesEl = el('find-notices');
  const answerEl = el('find-answer'), tabsEl = el('find-tabs'), resultsEl = el('find-results');
  const listenEl = el('find-listen'), levelEl = el('find-level'), listenText = el('find-listen-text');
  // In All, each hit appears in either the ranked list or its category.
  const bestEl = document.createElement('div'), groupsEl = document.createElement('div');
  resultsEl.append(bestEl, groupsEl);

  // The kinds of thing that can be found, in the order they are shown.
  const TYPES = [
    { type: 'image', name: 'Photos', one: 'photo', many: 'photos', preview: 12, tiles: true },
    { type: 'video', name: 'Videos', one: 'video', many: 'videos', preview: 6, tiles: true },
    { type: 'document', name: 'Documents', one: 'document', many: 'documents', preview: 5 },
    { type: 'audio', name: 'Voice notes', one: 'voice note', many: 'voice notes', preview: 4 },
    { type: 'message', name: 'Messages', one: 'message', many: 'messages', preview: 6 },
    { type: 'topic', name: 'Topics', one: 'topic', many: 'topics', preview: 4 },
    { type: 'chat', name: 'Chats', one: 'chat', many: 'chats', preview: 4 },
    { type: 'album', name: 'Albums and projects', one: 'album', many: 'albums', preview: 4 },
    { type: 'contact', name: 'People', one: 'person', many: 'people', preview: 4 },
  ];
  const TYPE = new Map(TYPES.map((t) => [t.type, t]));
  const svg = (d) => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
  const ICON = {
    document: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>'),
    audio: svg('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>'),
    message: svg('<path d="M20 12a8 8 0 0 1-11.6 7.1L4 20l1-4.1A8 8 0 1 1 20 12z"/>'),
    topic: svg('<path d="M5 6h14M5 12h14M5 18h9"/>'),
    chat: svg('<path d="M4 5h16v11H10l-5 4v-4H4z"/>'),
    album: svg('<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M7 7V4h10v3"/>'),
    contact: svg('<circle cx="12" cy="8.5" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>'),
  };

  /* ---------- small helpers ---------- */
  const esc = (text) => escapeHtml(String(text == null ? '' : text));
  // The app marks the words it matched as [[word]].
  const marked = (text) => esc(text).replace(/\[\[([\s\S]+?)\]\]/g, '<mark>$1</mark>');
  const num = (n) => Number(n || 0).toLocaleString();
  const day = (ts) => (ts ? new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) : '');
  const clock = (seconds) => Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
  const counted = (n, t) => num(n) + ' ' + (n === 1 ? t.one : t.many);
  const listed = (parts) => (parts.length < 2 ? parts.join('') : parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1]);
  const money = (cost) => (cost < 0.01 ? (cost * 100).toFixed(cost < 0.001 ? 2 : 1) + '¢' : '$' + cost.toFixed(2));
  const post = (url, body, timeoutMs = 60000) => requestJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), timeoutMs });

  /* ---------- what is remembered on this PC ---------- */
  const PREFS = 'whatsbackup-find';
  const prefs = (() => {
    try {
      const saved = JSON.parse(localStorage.getItem(PREFS) || '{}');
      return { ai: saved.ai !== false, recent: Array.isArray(saved.recent) ? saved.recent.filter((x) => typeof x === 'string' && x).slice(0, 8) : [] };
    } catch (_) { return { ai: true, recent: [] }; }
  })();
  const savePrefs = () => { try { localStorage.setItem(PREFS, JSON.stringify(prefs)); } catch (_) { /* a full or blocked store loses nothing that matters */ } };
  function remember(query) {
    const lower = query.toLowerCase();
    prefs.recent = [query, ...prefs.recent.filter((x) => x.toLowerCase() !== lower)].slice(0, 8);
    savePrefs();
  }

  /* ---------- state ---------- */
  let info = null, infoAt = 0, infoLoading = null;   // what can be searched, and what the AI may do
  let state = null;                                  // the search on screen
  let tab = 'all';
  // Which pictures are shown under Photos: '' for all of them, or one origin.
  const ORIGINS = [['', 'All'], ['real', 'Real photos'], ['ai', 'AI images'], ['made', 'Screenshots and designs']];
  let origin = '';
  let order = '';                                    // an order picked on screen; '' is the order asked for
  let seq = 0, live = null, typing = 0;
  const items = new Map();                           // key -> everything on screen that can be opened
  // Keep the selection when switching between All and a category.
  const selected = new Map();
  let selectionQuery = null;
  const selection = el('find-selection'), copy = el('find-copy');
  const dragIds = id => selected.has(id) ? [...selected.keys()] : [id];
  const canAttach = it => it?.record?.id && !DashPure.isKeyphonePreview(it.record);
  function dragAttrs(it) {
    return bridge?.dragFiles && canAttach(it) ? ' draggable="true" data-file-drag="' + esc(it.record.id) + '" title="Drag to attach the original file"' : '';
  }
  function selectable(it, title, button) {
    if (!bridge?.copyFiles || !canAttach(it)) return button;
    return '<div class="find-file">' + button + '<label class="tile-select"><input type="checkbox" data-pick="' + esc(it.key)
      + '" aria-label="Select ' + esc(title) + '"' + (selected.has(it.record.id) ? ' checked' : '') + '></label>'
      + '<button type="button" class="tile-share" aria-haspopup="dialog" data-find-share="' + esc(it.key)
      + '" aria-label="Share ' + esc(title) + '" title="Share this file">' + homeIcon('share') + '<span>Share</span></button></div>';
  }
  function updateSelection() {
    selection.classList.toggle('hidden', !selected.size);
    resultsEl.classList.toggle('picking', !!selected.size);
    const outside = new Set(selected.keys());
    for (const check of resultsEl.querySelectorAll('[data-pick]')) {
      const id = items.get(check.dataset.pick)?.record?.id;
      const picked = selected.has(id);
      if (check.checked !== picked) check.checked = picked;
      check.closest('.find-file').classList.toggle('picked', picked);
      outside.delete(id);
    }
    el('find-selection-count').textContent = num(selected.size) + ' selected' + (outside.size ? ' (' + num(outside.size) + ' outside this view)' : '');
  }
  function toggleFile(it) {
    if (!selected.delete(it.record.id)) selected.set(it.record.id, it.record);
    updateSelection();
  }
  resultsEl.addEventListener('change', event => {
    const it = items.get(event.target.dataset.pick);
    if (canAttach(it)) toggleFile(it);
  });
  copy.addEventListener('click', () => window.FileActions.run('files', [...selected.values()], copy));
  el('find-share').addEventListener('click', () => window.FileActions.run('share', [...selected.values()]));
  el('find-selection-done').addEventListener('click', () => {
    const first = resultsEl.querySelector('[data-pick]:checked') || box;
    selected.clear();
    updateSelection();
    first.focus({ preventScroll: true });
  });

  const aiReady = () => !!(info && info.ai && info.ai.on);
  const aiWanted = () => prefs.ai && aiReady();
  function setStatus(text, bad) { statusEl.textContent = text || ''; statusEl.classList.toggle('is-bad', !!bad); }
  const busy = (on) => form.classList.toggle('is-busy', !!on);
  const desk=window.ArchiveDesk;
  function boxChanged() {
    box.placeholder='Search messages, photos and files…';
    clearButton.classList.toggle('hidden', !box.value);
    box.style.height='auto';
    box.style.height=Math.min(124,Math.max(44,box.scrollHeight))+'px';
  }
  function displayDesk(s) {
    if (s !== state) return;
    desk.show(s,{
      deep: offset=>search(s.query,{full:true,deep:true,offset}),
      more: offset=>compare(s.similar,offset),
      select: id=>{s.chosen=id;displayDesk(s);},
    });
  }
  async function compare(file,offset=0) {
    if (!file) return;
    if (file.size>10*1024*1024) { setStatus('Choose a picture smaller than 10 MB.',true); return; }
    clearTimeout(typing);
    if (hearing) stopHearing(false);
    live?.abort();
    const mine=++seq, stop=live=new AbortController();
    const before=offset?state:null;
    busy(true);
    setStatus('Comparing pictures on this PC…');
    if (!offset) {
      box.value=''; boxChanged(); clearButton.classList.remove('hidden');
      box.placeholder='Looking for pictures like '+file.name;
      tab='all'; origin=''; order=''; desk.reset();
      startEl.classList.add('hidden'); outEl.classList.add('hidden');
    }
    try {
      const res=await fetch('/api/find/similar?offset='+offset,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:file,signal:stop.signal});
      const page=await res.json();
      if (mine!==seq) return;
      if (!res.ok) throw Error(page.error||'Could not compare this picture.');
      const combined=new Map([...(before?.matches||[]),...page.items].map(it=>[it.id,it]));
      const matches=[...combined.values()].sort((a,b)=>b.similarity-a.similarity).slice(0,20);
      const checked=page.checked+(before?.coverage.checked||0), skipped=page.skipped+(before?.coverage.skipped||0);
      const groups={}, counts={};
      for (const it of matches) { (groups[it.type] ||= []).push(it); counts[it.type]=groups[it.type].length; }
      state={similar:file,query:file.name,groups,counts,total:matches.length,top:matches.map(it=>it.key),matches,coverage:{...page,checked,skipped},
        expanded:{},notices:[],done:true,full:false,plan:null};
      render(); displayDesk(state);
      setStatus(num(checked)+' pictures compared on this PC · '+num(matches.length)+' close matches');
    } catch (error) {
      if (mine!==seq) return;
      if (before) displayDesk(before);
      setStatus(error.message,true);
    } finally {
      if (mine===seq) { live=null;busy(false); }
    }
  }
  el('desk-image').addEventListener('click',()=>el('desk-upload').click());
  el('desk-upload').addEventListener('change',e=>{compare(e.target.files[0]);e.target.value='';});
  box.addEventListener('paste',e=>{
    const file=e.clipboardData?.files[0];
    if (file?.type.startsWith('image/')) { e.preventDefault();compare(file); }
  });

  /* ---------- searching ---------- */
  function foundText(s) {
    if (!s.total) return s.full && !s.done ? 'Looking…' : '';
    let text = num(s.total) + (s.total === 1 ? ' result' : ' results');
    if (s.submitted && s.done) {
      if (s.cost > 0) text += ' · AI cost ' + money(s.cost);
      if (s.verifying) text += ' · checking connections';
    } else if (!s.full && aiWanted()) text += ' · Enter to ask AI';
    return text;
  }

  function take(next, event) {
    if (event.type === 'results') {
      // The same things in the same order as are on screen (the AI read the
      // request and found nothing to add): only the words about them are drawn
      // again. Compared before anything is copied: a later step of one search
      // arrives in the object that is already on screen.
      const shape = shapeOf(event);
      const first = state !== next;
      const same = !!state && state.query === next.query && state.shape === shape &&
        !state.plan?.visual && !event.plan?.visual && !state.checked && !next.checked && !outEl.classList.contains('hidden');
      if (same) { next.expanded = state.expanded; next.picked = state.picked; } else next.picked = {};
      Object.assign(next, { shape, coverage:event.coverage, stage: event.stage, plan: event.plan, groups: event.groups || {}, counts: event.counts || {}, origins: event.origins || null, total: event.total || 0, top: event.top || [], loose: !!event.loose });
      state = next;
      if (tab !== 'all' && !next.counts[tab]) { tab = 'all'; origin = ''; }
      if (same) { index(); renderUnderstood(); renderNotices(); renderAnswer(); renderTabs(); renderBest(); } else render();
      if (!next.full) setStatus(foundText(next));
      // A connection answer can appear before search finishes. Later result
      // batches only change the gallery until the final picture is chosen.
      if (first && next.reply?.services?.length) displayDesk(next);
    } else if (event.type === 'status') {
      setStatus(event.step === 'visual' ? 'Checking '+num(event.count)+' picture previews…' : event.step === 'check' ? 'The AI is reading the best ' + (event.count === 1 ? 'result' : num(event.count) + ' results') + '…' : 'The AI is reading your request…');
    } else if (event.type === 'notice') {
      next.notices.push({ code: String(event.code || ''), text: String(event.text || '') });
      if (state === next) renderNotices();
    } else if (event.type === 'checked') {
      Object.assign(next, { best: Array.isArray(event.best) ? event.best : [], answer: String(event.answer || ''), sources: Array.isArray(event.sources) ? event.sources : [], read: event.read || 0, checked: true });
      if (state === next) render();
    } else if (event.type === 'done') {
      Object.assign(next, { cost: (event.cost || 0)+(next.reply?.cost||0), ai: event.ai || null });
      finished(next);
    } else if (event.type === 'error') {
      next.failed = true;
      setStatus(event.text || 'The search failed. Try again in a moment.', true);
    }
  }
  function finished(next) {
    if (next.done) return;
    next.done = true;
    if (state !== next) { state = next; render(); }
    else {
      renderAnswer();
      if (next.checked && !next.best.length) renderBest();
      if (!next.total) renderGroups();
    }
    if (next.submitted || next.reply?.services?.length) displayDesk(next);
    loadOrigin(next);
    if (!next.failed) setStatus(next.appOnly ? (next.verifying ? 'Checking current connections…' : 'Request complete') : foundText(next));
    if (next.submitted && (next.total || next.appOnly) && !next.notices.some(n => n.code === 'people')) remember(next.query);
  }

  // full: the AI reads the request and the results too (Enter, the button, speech).
  // keep: the same request shown another way; what the AI said of it stays.
  async function search(text, { full = false, keep = false, deep = false, offset = 0 } = {}) {
    const query = String(text || '').replace(/[^\S\n]+/g, ' ').trim().slice(0, 500);
    clearTimeout(typing);
    if (live) { live.abort(); live = null; }
    const mine = ++seq;
    desk.reset();
    // The same results may come back: what a tab or an origin hid is drawn again.
    if (!keep) { if (state && (tab !== 'all' || origin)) state.shape = ''; tab='all'; origin=''; }
    if (!query) { boxChanged(); state = null; tab = 'all'; origin = ''; busy(false); setStatus(''); showStart(); return; }
    const useAi = full && aiWanted();
    const stop = live = new AbortController();
    const next = { query, submitted:full, full: useAi, shape: '', stage: 'none', plan: null, groups: {}, counts: {}, total: 0, top: [], loose: false, best: null, answer: '', sources: [], read: 0, checked: false, notices: [], expanded: {}, picked: {}, origins: null, cost: 0, ai: null, done: false, failed: false };
    const before = keep && state && state.query === query ? state : null;
    if (before) Object.assign(next, { best: before.best, answer: before.answer, sources: before.sources, read: before.read, checked: before.checked });
    busy(true);
    if (full) setStatus('Checking your request…');
    try {
      if (full) {
        const oldReply=(before || (deep && state))?.reply;
        next.reply=oldReply || await desk.interpret(query,useAi,stop.signal);
        if (mine!==seq) return;
        next.archive=next.reply.archiveQuery;
        if (!oldReply && next.reply.services.length) {
          next.verifying=true;
          const actual=next.reply;
          next.reply={...actual,services:actual.services.map(s=>({...s,state:'busy',label:'Checking…',detail:'Checking the current connection.'}))};
          next.verify=desk.verify(actual,stop.signal).then(reply=>{
            if (mine!==seq) return;
            next.reply=reply;
          }).catch(()=>{
            next.reply.services=next.reply.services.map(s=>({...s,state:'unknown',label:'Unverified',detail:'Check your connection and try again.'}));
          }).finally(()=>{
            next.verifying=false;
            if (mine===seq && state===next) {
              displayDesk(next);
              if (next.appOnly) setStatus('Connection check finished');
              else if (next.done && !next.failed) setStatus(foundText(next));
            }
          });
        }
        if (!next.archive) {
          next.appOnly=true; next.cost=next.reply.cost||0;
          finished(next);
          await next.verify;
          return;
        }
      }
      const response = await fetch('/api/find', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: stop.signal,
        body: JSON.stringify({ q: next.archive||query, deep, offset, ai: useAi, check: useAi && !before, sort: order, stream: true }),
      });
      if (!response.ok || !response.body) {
        let data = {};
        try { data = await response.json(); } catch (_) { data = {}; }
        throw new Error(data.error || 'The search could not be run. Try again in a moment.');
      }
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (mine !== seq) return;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let at;
        while ((at = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, at).trim();
          buffer = buffer.slice(at + 1);
          if (!line) continue;
          let event = null;
          try { event = JSON.parse(line); } catch (_) { event = null; }
          if (event) take(next, event);
        }
      }
      finished(next);
      await next.verify;
    } catch (error) {
      if (stop.signal.aborted || mine !== seq) return;
      // Whatever is still on screen from an earlier search is not the answer to this one.
      next.failed = true;
      finished(next);
      setStatus(error && error.name === 'TypeError' ? 'The app did not answer. Try again in a moment.' : ((error && error.message) || 'The search failed. Try again in a moment.'), true);
    } finally {
      if (mine === seq) { live = null; busy(false); }
    }
  }

  // Everything of one kind, when the first screenful is not enough.
  async function expand(type, button) {
    const s = state;
    if (!s) return;
    button.disabled = true;
    button.textContent = 'Loading…';
    try {
      const data = await post('/api/find', { q: s.archive||s.query, ai: s.full, check: false, expand: type, sort: order });
      if (state !== s) return;
      s.expanded[type] = (data.groups && data.groups[type]) || [];
      render();
    } catch (error) {
      if (state !== s) return;
      button.disabled = false;
      button.textContent = 'Try again';
      setStatus(error.message || 'Could not load the rest.', true);
    }
  }

  // The pictures of the chosen origin that the first screenful does not hold.
  async function loadOrigin(s = state) {
    const pick = origin;
    // Not while the request is still being read: finished() asks again.
    if (!s || !s.done || !s.origins || !pick || s.picked[pick] || s.picking === pick || !s.origins[pick]) return;
    const here = s.expanded.image || s.groups.image || [];
    if (here.filter((it) => it.origin === pick).length >= s.origins[pick]) return;
    s.picking = pick; s.pickFailed = '';
    if (state === s) renderGroups();
    try {
      const data = await post('/api/find', { q: s.archive||s.query, ai: s.full, check: false, expand: 'image', origin: pick, sort: order });
      s.picked[pick] = (data.groups && data.groups.image) || [];
    } catch (error) {
      if (state === s) setStatus(error.message || 'Could not load the rest.', true);
      s.pickFailed = pick;
    } finally {
      if (s.picking === pick) s.picking = '';
      // Also for a later search that shares these pictures; and what was not drawn can still be opened.
      if (state && state.picked === s.picked) { if (origin === pick) render(); else index(); }
    }
  }

  /* ---------- what one result says ---------- */
  function describe(rec) {
    try {
      const row = typeof AI !== 'undefined' ? AI.labelFor(rec.id) : null;
      const label = row && row.label;
      return String((label && (label.summary || label.caption)) || rec.caption || '').replace(/\s+/g, ' ').slice(0, 170);
    } catch (_) { return String(rec.caption || ''); }
  }
  function titleOf(it) {
    if (it.record) {
      try { const title = typeof libraryTitle === 'function' ? libraryTitle(it.record) : ''; if (title) return title; } catch (_) { /* the plain name below */ }
      return it.record.docName || it.record.caption || it.record.filename || 'File';
    }
    if (it.type === 'message') return (it.fromMe ? 'You' : it.author || it.chat || 'Message') + (it.ts ? ', ' + day(it.ts) : '');
    return it.title || '';
  }
  function fileKind(rec) {
    const name = String(rec.docName || rec.filename || '');
    const ext = /\.([a-z0-9]{2,5})$/i.exec(name);
    return ext ? ext[1].toUpperCase() : 'Document';
  }
  // Why it was found: where the words are, and the words themselves.
  function lineOf(it) {
    const where = it.page != null ? 'page ' + it.page : it.seconds != null ? 'at ' + clock(it.seconds) : it.section ? it.section : '';
    const label = [it.evidence, where].filter(Boolean).join(' · ');
    const text = it.snippet ? marked(it.snippet) : it.record ? esc(describe(it.record)) : '';
    if (!label) return text;
    return '<b>' + esc(label) + '</b>' + (text ? ' ' + text : '');
  }
  const MEDIA_WORD = { image: 'Photo', video: 'Video', document: 'Document', voice: 'Voice note', audio: 'Audio', sticker: 'Sticker' };
  const thumb = (rec, type) => '<img class="th" src="/api/thumbnail/' + encodeURIComponent(rec.id) + '" alt="" loading="lazy" decoding="async" data-fallback="' + (type === 'video' ? '▶' : '🖼') + '">';
  // Marked only when some results have every word and others do not: when none has them all, one line above says so.
  const partialBadge = (it) => (it.partial && !(state && state.partialOnly) ? '<span class="find-badge is-quiet" title="Has some of your words, not all of them">Partial</span>' : '');

  function tileHtml(it) {
    const rec = it.record, video = it.type === 'video';
    const title = titleOf(it), line = lineOf(it);
    return selectable(it, title, '<button class="find-tile" type="button" data-key="' + esc(it.key) + '"' + dragAttrs(it) + '>'
      + thumb(rec, it.type)
      + (video ? '<span class="find-play" aria-hidden="true">▶</span>' : '')
      + (it.partial ? partialBadge(it) : '')
      + '<span class="find-tile-body"><span class="find-tile-t1"><bdi>' + esc(title) + '</bdi></span>'
      + '<span class="find-tile-t2">' + esc([rec.chat, day(rec.ts)].filter(Boolean).join(' · ')) + '</span>'
      + (line ? '<span class="find-tile-t3" dir="auto">' + line + '</span>' : '')
      + '</span></button>');
  }

  function rowHtml(it, why) {
    let icon, title, kind = '', line = '', meta = [];
    if (it.record) {
      const rec = it.record;
      icon = QuickPreview.visual(rec) ? thumb(rec, it.type) : ICON[it.type] || ICON.document;
      title = titleOf(it);
      kind = it.type === 'document' ? fileKind(rec) : MEDIA_WORD[rec.kind] || '';
      line = lineOf(it);
      meta = [rec.chat, day(rec.ts)];
    } else if (it.type === 'message') {
      icon = ICON.message;
      title = it.fromMe ? 'You' : it.author || it.chat || 'Message';
      kind = it.mediaKind ? 'with a ' + (MEDIA_WORD[it.mediaKind] || 'file').toLowerCase() : '';
      line = marked(it.snippet);
      meta = [it.chat, day(it.ts)];
    } else if (it.type === 'topic') {
      icon = ICON.topic; title = it.title; kind = 'Topic'; line = marked(it.snippet);
      meta = [it.chat, day(it.fromTs), it.count ? num(it.count) + (it.count === 1 ? ' message' : ' messages') : ''];
    } else if (it.type === 'chat') {
      icon = ICON.chat; title = it.title; kind = 'Chat'; line = marked(it.snippet);
      meta = [it.count ? num(it.count) + (it.count === 1 ? ' message' : ' messages') : ''];
    } else if (it.type === 'album') {
      icon = ICON.album; title = it.title; kind = it.label || 'Album'; line = marked(it.snippet);
      const unit = it.groupKind === 'chat' ? ['chat', 'chats'] : it.groupKind === 'topic' ? ['topic', 'topics'] : ['item', 'items'];
      meta = [it.count ? num(it.count) + ' ' + unit[it.count === 1 ? 0 : 1] : ''];
    } else {
      icon = ICON.contact; title = it.title; kind = it.isGroup ? 'Group' : 'Contact';
      line = esc(/^\d{6,}$/.test(String(it.number || '')) ? '+' + it.number : it.number || '');
      meta = [it.hasChat ? 'Open the chat' : 'No saved chat'];
    }
    const dead = it.type === 'contact' && !it.hasChat;
    return selectable(it, title, '<button class="find-row" type="button" data-key="' + esc(it.key) + '"' + (dead ? ' disabled' : '') + dragAttrs(it) + '>'
      + '<span class="find-ico">' + icon + '</span>'
      + '<span class="find-main"><span class="find-t1"><bdi>' + esc(title) + '</bdi>' + (kind ? '<span class="find-kind">' + esc(kind) + '</span>' : '') + partialBadge(it) + '</span>'
      + (line ? '<span class="find-t2" dir="auto">' + line + '</span>' : '')
      + (why ? '<span class="find-why" dir="auto">' + esc(why) + '</span>' : '')
      + '</span><span class="find-meta">' + meta.filter(Boolean).map((m) => '<span>' + esc(m) + '</span>').join('') + '</span></button>');
  }

  /* ---------- drawing a search ---------- */
  const KIND_TAG = { image: 'Photos', video: 'Videos', document: 'Documents', audio: 'Voice notes', message: 'Messages', topic: 'Topics', chat: 'Chats', album: 'Albums', contact: 'People' };
  function rangeText(from, to) {
    const long = (ts, options) => new Date(ts).toLocaleDateString([], options);
    if (from && to) {
      const a = new Date(from), b = new Date(to), last = new Date(to - 1);
      const midnight = (d) => d.getHours() === 0 && d.getMinutes() === 0;
      if (midnight(a) && midnight(b)) {
        if (a.getDate() === 1 && b.getDate() === 1 && a.getMonth() === 0 && b.getMonth() === 0 && b.getFullYear() === a.getFullYear() + 1) return String(a.getFullYear());
        if (a.getDate() === 1 && b.getDate() === 1 && (b.getFullYear() * 12 + b.getMonth()) - (a.getFullYear() * 12 + a.getMonth()) === 1) return long(from, { month: 'long', year: 'numeric' });
        if (to - from <= 90000000 && a.getDate() === last.getDate()) return long(from, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
      }
      return day(from) + ' – ' + day(to - 1);
    }
    return from ? 'Since ' + day(from) : 'Before ' + day(to);
  }
  function renderUnderstood() {
    const p = state && state.plan;
    if (!p) { understoodEl.replaceChildren(); return; }
    const tag = (text, kind) => '<span class="find-tag' + (kind ? ' ' + kind : '') + '"><bdi>' + esc(text) + '</bdi></span>';
    const tags = [];
    if (p.isolate) tags.push(tag('Isolate logo'));
    if (state.reply?.services?.length) tags.push(tag('Check connections'));
    for (const kind of p.kinds || []) tags.push(tag(KIND_TAG[kind] || kind));
    if (p.person) tags.push(tag((p.personKnown ? 'Chat: ' : 'Name: ') + p.person));
    if (p.dir) tags.push(tag(p.dir === 'out' ? 'Sent by you' : 'Received'));
    if (p.from || p.to) tags.push(tag(rangeText(p.from, p.to)));
    if (p.sort === 'newest' || p.sort === 'oldest') tags.push(tag(p.sort === 'newest' ? 'Newest first' : 'Oldest first'));
    if (p.docType) tags.push(tag(String(p.docType).replace(/_/g, ' '), 'is-word'));
    for (const text of p.exact || []) tags.push(tag('“' + text + '”', 'is-word'));
    // Only show concepts if the AI added something beyond the words in the box.
    if (p.ai) {
      const query = state.query.toLowerCase();
      for (const word of p.concepts || []) if (!query.includes(word.toLowerCase())) tags.push(tag(word, 'is-word'));
    }
    for (const word of p.exclude || []) tags.push(tag('Not ' + word, 'is-not'));
    understoodEl.innerHTML = tags.length ? '<span class="find-label">' + (p.ai ? 'Understood' : 'Looking for') + '</span>' + tags.join('') : '';
  }
  function renderNotices() {
    const s = state;
    if (!s) { noticesEl.replaceChildren(); return; }
    const notes = s.notices.map((n) => '<p class="find-note">' + esc(n.text) + (/^ai-(off|none)$/.test(n.code) ? ' <button class="find-link" type="button" data-act="settings">Open AI settings</button>' : '') + '</p>');
    if (s.loose && s.total) notes.push('<p class="find-note is-plain">' + (s.partialOnly ? 'No exact matches. These results contain some of your words.' : 'Partial matches contain some of your words.') + '</p>');
    noticesEl.innerHTML = notes.join('');
  }
  function renderAnswer() {
    const s = state;
    const question = !!(s && s.plan && s.plan.intent === 'question');
    let html = '';
    if (s && s.answer) {
      const sources = s.sources.map((key, i) => {
        const it = items.get(key);
        return it ? '<button class="find-source" type="button" data-key="' + esc(key) + '"' + dragAttrs(it) + '><b>' + (i + 1) + '</b><span><bdi>' + esc(titleOf(it)) + '</bdi></span></button>' : '';
      }).join('');
      html = '<h3>Answer <span class="find-badge">AI</span></h3><p class="find-answer-text" dir="auto">' + esc(s.answer) + '</p>'
        + (sources ? '<div class="find-sources" role="group" aria-label="What the answer rests on">' + sources + '</div>' : '')
        + '<p class="find-small">Written by the AI from ' + (s.read === 1 ? 'one saved item' : num(s.read) + ' of your saved items') + '. Open a source to check it.</p>';
    } else if (s && question && s.full && s.total && !s.done && !s.failed) {
      html = '<h3>Answer <span class="find-badge">AI</span></h3><p class="find-small">Reading what was found…</p>';
    } else if (s && question && s.checked && s.done) {
      html = '<h3>Answer <span class="find-badge">AI</span></h3><p class="find-answer-text">Nothing the AI read settles this. What comes closest is below.</p>';
    }
    answerEl.innerHTML = html;
    answerEl.classList.toggle('hidden', !html);
  }
  function renderTabs() {
    const s = state;
    const present = s ? TYPES.filter((t) => s.counts[t.type]) : [];
    if (!s || s.similar || s.total < 2) { tabsEl.replaceChildren(); return; }
    const button = (key, name, n) => '<button class="find-tab" type="button" data-tab="' + key + '" aria-pressed="' + (tab === key) + '">' + esc(name) + '<i>' + num(n) + '</i></button>';
    const chosen = order || (s.plan && (s.plan.sort === 'newest' || s.plan.sort === 'oldest') ? s.plan.sort : 'relevance');
    const option = (value, name) => '<option value="' + value + '"' + (chosen === value ? ' selected' : '') + '>' + name + '</option>';
    tabsEl.innerHTML = (present.length > 1 ? button('all', 'All', s.total) + present.map((t) => button(t.type, t.name, s.counts[t.type])).join('') : '')
      + '<label class="find-sort">Order <select id="find-order" class="txt">' + option('relevance', 'Best match') + option('newest', 'Newest first') + option('oldest', 'Oldest first') + '</select></label>'
      + (s.origins && s.counts.image && (everything() || tab === 'image') ? originsHtml(s, tab === 'image' ? origin : '') : '');
  }

  function bestHtml(s, featured) {
    const reasons = new Map();
    let keys, heading;
    if (s.checked && s.best) {
      if (!s.best.length) return s.done ? '<p class="find-note is-plain">The AI read the top ' + (s.read === 1 ? 'result' : num(s.read) + ' results') + ' and none clearly fits what you asked. Everything the search found is below.</p>' : '';
      keys = s.best.map((b) => b.key);
      for (const b of s.best) reasons.set(b.key, b.why);
      heading = 'Best matches <span class="find-badge">Checked by AI</span>';
    } else {
      // Before the AI has read anything: the best of each kind, when there is more than one kind.
      if (TYPES.filter((t) => s.counts[t.type]).length < 2 || s.top.length < 2) return '';
      keys = s.top;
      heading = 'Top results';
    }
    const list = keys.map((key) => items.get(key)).filter(Boolean);
    if (!list.length) return '';
    for (const it of list) featured.add(it.key);
    return '<section class="find-group find-best"><header><h3>' + heading + '</h3></header><div class="find-rows">' + list.map((it) => rowHtml(it, reasons.get(it.key))).join('') + '</div></section>';
  }
  // One click from everything to only real photos, or only what AI made.
  function originsHtml(s, pick) {
    const n = (key) => (key ? s.origins[key] : s.counts.image) || 0;
    if (n('') < 2 && !pick) return '';
    return '<div class="find-chips find-origins" role="group" aria-label="Which pictures to show">'
      + ORIGINS.filter(([key]) => key !== 'made' || n(key) || pick === key).map(([key, name]) => '<button class="find-chip" type="button" data-origin="' + (key || 'all') + '" aria-pressed="' + (pick === key) + '"'
        + (n(key) || pick === key ? '' : ' disabled') + '>' + name + '<i>' + num(n(key)) + '</i></button>').join('') + '</div>';
  }
  function groupHtml(s, t, whole) {
    const pick = whole && t.type === 'image' && s.origins ? origin : '';
    const about = pick === 'real' || pick === 'ai' ? '<p class="find-small find-about">AI images are the ones ChatGPT or Gemini made, copies of those, and files an AI maker named. An AI picture someone else sent you can still be under Real photos.</p>' : '';
    const loaded = (whole && s.expanded[t.type]) || s.groups[t.type] || [];
    const remaining = !whole && s.featured?.size ? loaded.filter(it => !s.featured.has(it.key)) : loaded;
    const all = pick ? s.picked[pick] || loaded.filter((it) => it.origin === pick) : remaining;
    const featured = loaded.length - remaining.length;
    const total = (pick ? s.origins[pick] : s.counts[t.type]) - featured;
    if (!total && featured) return '';
    const list = whole ? all : all.slice(0, t.preview);
    const body = t.tiles ? '<div class="find-grid">' + list.map(tileHtml).join('') + '</div>' : '<div class="find-rows">' + list.map((it) => rowHtml(it)).join('') + '</div>';
    const more = !whole && total > list.length ? '<button class="find-link" type="button" data-tab="' + t.type + '">Show all ' + num(s.counts[t.type]) + '</button>' : '';
    let foot = '';
    if (pick && total > all.length && !s.picked[pick]) {
      foot = s.pickFailed === pick ? '<button class="btn small" type="button" data-origin="' + pick + '">Show all ' + num(total) + '</button>' : '<p class="find-small">Loading the rest…</p>';
    } else if (whole && total > all.length) {
      foot = pick || s.expanded[t.type]
        ? '<p class="find-small">Showing the first ' + num(all.length) + ' of ' + num(total) + '. Add a word, a name or a date to narrow it down.</p>'
        : '<button class="btn small" type="button" data-expand="' + t.type + '">Show all ' + num(total) + '</button>';
    }
    const name = featured ? 'More ' + t.name.toLowerCase() : t.name;
    return '<section class="find-group" data-group="' + t.type + '"><header><h3>' + esc(name) + '<i>' + num(total) + '</i></h3>' + more + '</header>' + about + (list.length || !pick ? body : s.picking === pick || !s.done ? '' : '<p class="find-note is-plain">None of these pictures.</p>') + (foot ? '<footer>' + foot + '</footer>' : '') + '</section>';
  }
  function unreadText() {
    const u = (info && info.unread) || {};
    const parts = [];
    if (u.images) parts.push(counted(u.images, TYPE.get('image')));
    if (u.videos) parts.push(counted(u.videos, TYPE.get('video')));
    if (u.documents) parts.push(counted(u.documents, TYPE.get('document')));
    if (u.audio) parts.push(counted(u.audio, TYPE.get('audio')));
    return { text: listed(parts), n: (u.images || 0) + (u.videos || 0) + (u.documents || 0) + (u.audio || 0) };
  }
  function emptyHtml(s) {
    // The status line above says what went wrong.
    if (s.failed) return '<div class="find-empty"><h3>The search did not finish</h3><p>Your files and messages are not affected.</p><button type="button" class="btn" data-search-again>Try again</button></div>';
    if (s.full && !s.done) return '<div class="find-empty"><h3>Nothing with these exact words</h3><p>The AI is reading your request to look further.</p></div>';
    const p = s.plan;
    const filtered = p && (p.from || p.to || p.kinds?.length || p.person || p.dir || p.docType);
    const tip = filtered ? 'Try removing the date, name or file type.'
      : !s.full && aiWanted() ? 'Try fewer words or press Enter to ask AI.'
      : 'Try a name or a few words from the message.';
    return '<div class="find-empty"><div role="status"><h3>Nothing found</h3><p>' + tip + '</p></div><button type="button" class="btn" data-clear-query>Clear search</button></div>';
  }
  const everything = () => tab === 'all' || !TYPE.has(tab);
  function renderBest() {
    const s = state;
    if (s) s.featured = new Set();
    bestEl.innerHTML = s && !s.similar && !(s.submitted && s.plan?.visual) && s.total && everything() ? bestHtml(s, s.featured) : '';
  }
  function renderGroups() {
    const s = state;
    if (!s) { groupsEl.replaceChildren(); return; }
    if (s.appOnly || (s.similar && !s.total)) { groupsEl.replaceChildren(); return; }
    if (!s.total) { groupsEl.innerHTML = emptyHtml(s); return; }
    groupsEl.innerHTML = everything() ? TYPES.filter((t) => s.counts[t.type]).map((t) => groupHtml(s, t, false)).join('') : groupHtml(s, TYPE.get(tab), true);
  }
  // Everything on screen that can be opened, by its key.
  function index() {
    items.clear();
    if (!state) return;
    const query = state.similar || state.query;
    if (selectionQuery !== query) {
      selectionQuery = query;
      selected.clear();
      updateSelection();
    }
    const lists = Object.values(state.groups);
    state.partialOnly = !!state.loose && lists.length > 0 && lists.every((list) => list.every((it) => it.partial));
    for (const list of Object.values(state.groups)) for (const it of list) items.set(it.key, it);
    for (const list of [...Object.values(state.expanded), ...Object.values(state.picked || {})]) for (const it of list) items.set(it.key, it);
    if (selected.size) {
      const available = new Set([...items.values()].map(it => it.record?.id));
      for (const id of selected.keys()) if (!available.has(id)) selected.delete(id);
      updateSelection();
    }
  }
  // What was found and in what order, to tell a new answer from the same one again.
  const shapeOf = (s) => TYPES.map((t) => (s.groups?.[t.type] || []).map((it) => it.key + '|' + (it.snippet || '') + (it.partial ? '~' : '')).join(',')).join(';') + '#' + s.total + '#' + JSON.stringify(s.top || []);
  function render() {
    const s = state;
    if (!s) { showStart(); return; }
    // The result or the control in use keeps the focus across a redraw.
    const active = document.activeElement && view.contains(document.activeElement) ? document.activeElement : null;
    const hold = active && active !== box ? (active.dataset.key ? '[data-key="' + CSS.escape(active.dataset.key) + '"]' : active.dataset.tab ? '[data-tab="' + CSS.escape(active.dataset.tab) + '"]' : active.dataset.origin ? '[data-origin="' + CSS.escape(active.dataset.origin) + '"]' : active.id ? '#' + CSS.escape(active.id) : '') : '';
    const region = hold && active.closest('#find-answer, #find-tabs, #find-results');
    startEl.classList.add('hidden');
    outEl.classList.remove('hidden');
    index();
    renderUnderstood(); renderNotices(); renderAnswer(); renderTabs(); renderBest(); renderGroups();
    if (selected.size) updateSelection();
    if (hold && region && !view.contains(document.activeElement)) {
      const again = region.querySelector(hold) || outEl.querySelector(hold);
      if (again) again.focus({ preventScroll: true });
    }
  }

  /* ---------- before anything is asked ---------- */
  const chip = (text) => '<button class="find-chip" type="button" data-ask="' + esc(text) + '"><bdi>' + esc(text) + '</bdi></button>';
  function scopeHtml() {
    const c = info.counts || {};
    const parts = [];
    const add = (n, one, many) => { if (n) parts.push(num(n) + ' ' + (n === 1 ? one : many)); };
    add(c.messages, 'message', 'messages'); add(c.images, 'photo', 'photos'); add(c.videos, 'video', 'videos');
    add(c.documents, 'document', 'documents'); add(c.audio, 'voice note', 'voice notes'); add(c.chats, 'chat', 'chats'); add(c.topics, 'topic', 'topics');
    return '<p class="find-scope">' + (parts.length ? 'Searching ' + esc(listed(parts)) + '.' : 'Nothing has been saved yet. Once WhatsApp is linked, your messages and files can be searched here.') + '</p>';
  }
  function cardsHtml() {
    const cards = [];
    const card = (title, text, action) => '<div class="find-card"><h3>' + esc(title) + '</h3><p data-say>' + esc(text) + '</p>' + (action || '') + '</div>';
    const button = (act, text, off) => '<button class="btn small" type="button" data-act="' + act + '"' + (off ? ' disabled' : '') + '>' + esc(text) + '</button>';
    if (!info.ai.on) {
      const text = info.ai.why === 'budget'
        ? 'This month’s AI budget is used up, so the search uses the words as typed until next month. The budget can be raised in AI settings.'
        : 'Search still finds saved text, captions and names. Turn on AI for questions and picture analysis.';
      cards.push(card(info.ai.why === 'budget' ? 'The AI is paused' : 'The AI is switched off', text, button('settings', 'Open AI settings')));
      return cards.length ? '<div class="find-cards">' + cards.join('') + '</div>' : '';
    }
    const unread = unreadText();
    if (unread.n) {
      cards.push(card('Not read by the AI yet', unread.text + '. ' + (unread.n === 1 ? 'It is' : 'They are') + ' found by name, caption and chat only, not by what is in ' + (unread.n === 1 ? 'it' : 'them') + '.',
        info.running ? '<p class="find-small">The AI is working through your archive now.</p>' : button('price', 'See what reading them costs')));
    }
    if (info.canEmbed && info.vectorsTodo > 0) {
      const price = info.vectorsCost == null ? 'The price of this model is not listed; it is a small amount per item.' : info.vectorsCost < 0.01 ? 'It costs less than one cent.' : 'It costs about $' + info.vectorsCost.toFixed(2) + ', once.';
      const text = info.vectors
        ? num(info.vectorsTodo) + ' described ' + (info.vectorsTodo === 1 ? 'item is' : 'items are') + ' not in search by meaning yet. ' + price
        : 'Not built yet. It is what finds a photo of a lorry when you ask for a truck, in any language. Building it covers ' + num(info.vectorsTodo) + ' described ' + (info.vectorsTodo === 1 ? 'item' : 'items') + '. ' + price;
      cards.push(card('Search by meaning', text, info.running ? '<p class="find-small">It can be built once the AI has finished its current run.</p>' : button('meaning', info.vectors ? 'Add them now' : 'Build it now')));
    }
    return cards.length ? '<div class="find-cards">' + cards.join('') + '</div>' : '';
  }
  function showStart() {
    if (selected.size) { selected.clear(); updateSelection(); }
    desk.start(info);
    outEl.classList.add('hidden');
    startEl.classList.remove('hidden');
    const parts = [];
    const examples = (info && info.examples) || [];
    if (examples.length) parts.push('<div class="find-line"><span class="find-label">Try</span><div class="find-chips">' + examples.map(chip).join('') + '</div></div>');
    if (prefs.recent.length) parts.push('<div class="find-line"><span class="find-label">Recent</span><div class="find-chips">' + prefs.recent.map(chip).join('') + '<button class="find-link" type="button" data-forget>Clear</button></div></div>');
    if (info) parts.push(scopeHtml(), cardsHtml());
    const expanded = startEl.querySelector('details')?.open;
    startEl.innerHTML = parts.length ? '<details'+(expanded?' open':'')+'><summary>Search tips &amp; history</summary>'+parts.join('')+'</details>' : '';
  }
  function syncAi() {
    const ready = aiReady();
    el('find-go').querySelector('span').textContent = aiWanted() ? 'Ask AI' : 'Search';
    aiWrap.hidden = !ready;
    el('find-ai-settings').textContent = info?.ai?.why === 'budget' ? 'AI budget reached · Settings'
      : info?.ai?.why === 'off' ? 'Set up AI' : 'AI settings';
    mic.classList.toggle('hidden', !(canRecord && ready && info.voice));
    aiText.title='When enabled, your AI provider can receive your request, result excerpts and resized picture previews if photo analysis is on.';
    aiBox.disabled = !ready;
    aiBox.checked = ready && prefs.ai;
  }
  function loadInfo(force) {
    if (infoLoading) return infoLoading;
    if (!force && info && Date.now() - infoAt < 20000) return Promise.resolve(info);
    infoLoading = requestJson('/api/find/start', { timeoutMs: 30000 })
      .then((data) => { info = data; infoAt = Date.now(); syncAi(); if (!state) showStart(); return data; })
      .catch(() => info)
      .finally(() => { infoLoading = null; });
    return infoLoading;
  }

  // The two things on the opening screen that spend money say what they cost
  // first, and start only on a second, explicit click.
  async function act(button) {
    const what = button.dataset.act;
    if (what === 'settings') { if (typeof openSettingsTab === 'function') openSettingsTab('ai'); return; }
    const card = button.closest('.find-card');
    const say = card && card.querySelector('[data-say]');
    if (!say) return;
    button.disabled = true;
    try {
      if (what === 'price') {
        const estimate = await requestJson('/api/ai/estimate', { timeoutMs: 60000 });
        const total = (estimate.cost || 0) + (estimate.audioCost || 0);
        say.textContent = (estimate.costKnown
          ? 'The app estimates about $' + total.toFixed(2) + ' for everything that is waiting, usually less.'
          : 'The price of this model is not listed, so the cost cannot be estimated.')
          + ' Your monthly AI budget still caps what is spent.'
          + (estimate.transcribeAudio === false && unreadText().n && info.unread.audio ? ' Voice notes are left out: writing them out is switched off in AI settings.' : '');
        button.dataset.act = 'read';
        button.textContent = 'Start reading';
        button.disabled = false;
        return;
      }
      await post('/api/ai/run', what === 'read' ? { indexOnly: true } : { vectorsOnly: true });
      say.textContent = what === 'read'
        ? 'Reading has started. It runs in the background, and the search finds more as it goes.'
        : 'Building has started. It runs in the background; search by meaning works for whatever is already done.';
      button.remove();
      infoAt = 0;
    } catch (error) {
      say.textContent = (error && error.message) || 'That could not be started just now.';
      button.disabled = false;
    }
  }

  /* ---------- opening what was found ---------- */
  function seek(seconds) {
    const media = typeof els !== 'undefined' && els.lbStage ? els.lbStage.querySelector('video, audio') : null;
    if (!media) return;
    const go = () => { try { media.currentTime = seconds; } catch (_) { /* not seekable yet */ } };
    if (media.readyState) go(); else media.addEventListener('loadedmetadata', go, { once: true });
  }
  function openAlbum(it) {
    if (it.groupKind === 'chat') {
      setView('convo');
      const search = el('convo-search');
      if (search) search.value = '';
      Promise.resolve(Convo.enter()).then(() => Convo.setProject(it.id));
    } else if (it.groupKind === 'topic') {
      setView('topics');
      if (typeof Topics !== 'undefined' && Topics.openTheme) Topics.openTheme(it.id);
    } else {
      const source = F.source;
      clearAll();
      F.source = source;
      renderSourceBar();
      setView('media');
      if (typeof AI !== 'undefined' && AI.selectAlbum) AI.selectAlbum(it.id);
    }
  }
  function open(it) {
    if (!it) return;
    if (it.record) {
      // The Library's own copy of the record when it has one, so the viewer can step to its neighbours.
      const rec = (typeof allItems !== 'undefined' && allItems.find((x) => x.id === it.id)) || it.record;
      openLightbox(rec, it.type === 'document' && it.page ? it.page : undefined);
      if (it.seconds != null) seek(it.seconds);
    } else if (it.type === 'message') { setView('convo'); Convo.openAt(it.chatId, it.ts, it.chat, it.id); }
    else if (it.type === 'topic') { setView('convo'); Convo.openAt(it.chatId, it.fromTs, it.chat); }
    else if (it.type === 'chat') { setView('convo'); Convo.openChat({ chatId: it.chatId, chatName: it.title }); }
    else if (it.type === 'contact') { if (it.hasChat) { setView('convo'); Convo.openChat({ chatId: it.id, chatName: it.title }); } }
    else if (it.type === 'album') openAlbum(it);
  }

  // ChatGPT citations are local fragment links. Wait for the saved startup
  // view and the Library to settle, then use only a server-resolved target.
  // Never run the fragment as a search or pass it to an external opener.
  let citationRequest = 0;
  async function openCitation() {
    const ticket = ++citationRequest, hash = window.location.hash;
    if (!hash.startsWith('#archive=')) return;
    try {
      const id = decodeURIComponent(hash.slice('#archive='.length));
      await Promise.all([dashboardLoaded, window.Workspace?.whenReady]);
      if (ticket !== citationRequest) return;
      const item = await post('/api/find/citation', { id });
      if (ticket !== citationRequest || hash !== window.location.hash) return;
      if (item.type === 'media') {
        const record = allItems.find(r => r.id === item.id && !r.localPreview);
        if (!record || !/^\/media\/(images|videos|files)\/[^/\\?#]+$/.test(record.serve)) throw new Error();
        openLightbox(record);
        return;
      }
      if (!els.lightbox.classList.contains('hidden')) closeLightbox();
      if (item.type === 'contact' && !item.hasChat) {
        setView('search');
        run('');
        setStatus([item.title, item.number, 'No saved chat'].filter(Boolean).join(' · '));
        return;
      }
      if (item.type === 'album' && item.groupKind === 'media') F.source = '';
      open(item);
    } catch {
      if (ticket === citationRequest) window.Workspace?.toast('This archive item is unavailable. Check the link or search again.');
    }
  }

  /* ---------- speaking ---------- */
  const canRecord = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
  let hearing = null;   // the recording in progress
  let starting = null;  // the microphone has been asked for and has not answered yet
  let said = null;      // the recording that is being written out
  function micProblem(error) {
    const name = error && error.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') return 'The microphone is blocked for this app. Allow it under Windows Settings, Privacy & security, Microphone.';
    if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone was found on this PC.';
    if (name === 'NotReadableError') return 'The microphone is in use by another program.';
    return 'The microphone could not be started.';
  }
  function stopHearing(send) {
    const h = hearing;
    if (!h) return;
    hearing = null;
    h.send = send;
    if (send) said = h;
    clearInterval(h.timer);
    try { if (h.recorder.state !== 'inactive') h.recorder.stop(); else h.finish(); } catch (_) { h.finish(); }
  }
  // Another screen is open now: nothing there shows that the microphone is on,
  // and what was said is no longer waited for.
  function leave() {
    starting = null;
    stopHearing(false);
    if (said) { said.send = false; said.stop.abort(); said = null; }
  }
  async function hear() {
    if (hearing) { stopHearing(true); return; }
    if (starting) return;
    if (info && !info.voice) {
      setStatus(aiReady() ? 'No AI provider in your chain writes out speech. OpenAI and Groq do.' : 'Speaking needs the AI switched on: the speech model writes out what you say.', true);
      return;
    }
    let stream;
    const turn = starting = {};
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } }); }
    catch (error) { if (starting === turn) { starting = null; setStatus(micProblem(error), true); } return; }
    if (starting !== turn) { stream.getTracks().forEach((t) => t.stop()); return; }
    starting = null;
    const type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
    let recorder;
    try { recorder = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 32000 } : undefined); }
    catch (_) { stream.getTracks().forEach((t) => t.stop()); setStatus('This PC cannot record from the microphone here.', true); return; }
    const chunks = [];
    const h = hearing = { recorder, send: false, timer: 0, finish: null, stop: new AbortController() };
    // The sound level, for the meter and to stop by itself once you have finished speaking.
    let context = null, analyser = null, samples = null;
    try {
      context = new (window.AudioContext || window.webkitAudioContext)();
      analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      context.createMediaStreamSource(stream).connect(analyser);
      samples = new Uint8Array(analyser.fftSize);
    } catch (_) { context = null; analyser = null; }
    const started = Date.now();
    let spoke = 0, quietSince = 0;
    h.finish = async () => {
      if (h.closed) return;
      h.closed = true;
      clearInterval(h.timer);
      stream.getTracks().forEach((t) => t.stop());
      if (context) context.close().catch(() => {});
      listenEl.classList.add('hidden');
      mic.setAttribute('aria-pressed', 'false');
      if (!h.send) { setStatus(h.why || '', !!h.why); return; }
      const blob = new Blob(chunks, { type: (recorder.mimeType || type || 'audio/webm').split(';')[0] });
      if (blob.size < 800) { setStatus('That was too short to make out. Try again.', true); return; }
      const mine = ++seq;
      if (live) { live.abort(); live = null; }
      busy(true);
      setStatus('Writing out what you said…');
      try {
        const response = await fetch('/api/find/voice', { method: 'POST', headers: { 'Content-Type': blob.type }, body: blob, signal: AbortSignal.any([h.stop.signal, AbortSignal.timeout(60000)]) });
        let data = {};
        try { data = await response.json(); } catch (_) { data = {}; }
        h.stop.signal.throwIfAborted();
        if (!response.ok || !data.text) throw new Error(data.error || 'The recording could not be written out. Type the request instead.');
        if (mine !== seq) return;
        box.value = data.text;
        boxChanged();
        order = '';
        search(data.text, { full: true });
      } catch (error) {
        if (mine !== seq) return;
        busy(false);
        if (h.stop.signal.aborted) { setStatus(''); return; }
        setStatus(error && error.name === 'TimeoutError' ? 'Writing out the recording took too long. Type the request instead.' : ((error && error.message) || 'The recording could not be written out.'), true);
      } finally { if (said === h) said = null; }
    };
    recorder.ondataavailable = (event) => { if (event.data && event.data.size) chunks.push(event.data); };
    recorder.onstop = () => h.finish();
    recorder.onerror = () => { h.send = false; h.why = 'The recording stopped unexpectedly.'; h.finish(); };
    try { recorder.start(); } catch (_) { hearing = null; h.finish(); setStatus('The microphone could not be started.', true); return; }
    setStatus('');
    listenText.textContent = 'Listening. Say what you are looking for, in any language.';
    listenEl.classList.remove('hidden');
    mic.setAttribute('aria-pressed', 'true');
    h.timer = setInterval(() => {
      const now = Date.now();
      let loud = 0;
      if (analyser) {
        analyser.getByteTimeDomainData(samples);
        let sum = 0;
        for (let i = 0; i < samples.length; i++) { const v = (samples[i] - 128) / 128; sum += v * v; }
        loud = Math.sqrt(sum / samples.length);
        levelEl.style.width = Math.max(4, Math.min(100, Math.round(loud * 420))) + '%';
        if (loud > 0.035) { spoke++; quietSince = 0; }
        else if (spoke >= 3 && !quietSince) quietSince = now;
        // A pause after speaking ends the recording.
        if (spoke >= 3 && quietSince && now - quietSince > 1700) { stopHearing(true); return; }
        if (!spoke && now - started > 9000) { hearing = null; h.send = false; h.why = 'Nothing was heard. Check that the right microphone is selected in Windows.'; try { recorder.stop(); } catch (_) { h.finish(); } return; }
      }
      if (now - started > 45000) stopHearing(true);
    }, 90);
  }

  /* ---------- the controls ---------- */
  function focus(select) {
    setTimeout(() => {
      if (view.classList.contains('hidden') || document.querySelector('[aria-modal="true"]:not(.hidden)')) return;
      box.focus({ preventScroll: true });
      if (select) box.select();
    }, 30);
  }
  function ask(text) {
    box.value = String(text || '');
    boxChanged();
    order = '';
    search(box.value, { full: true });
    focus();
  }
  function run(text) {
    box.value = String(text || '');
    boxChanged();
    order = '';
    search(box.value);
    focus();
  }
  function enter() {
    loadInfo();
    if (!state) showStart();
    focus();
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (hearing) stopHearing(false);
    search(box.value, { full: true });
  });
  box.addEventListener('input', (event) => {
    boxChanged();
    clearTimeout(typing);
    // A request the AI is still reading is dropped the moment the words change.
    if (live) { live.abort(); live = null; seq++; busy(false); }
    order = '';
    desk.reset();
    if (event.isComposing) return;
    const text = box.value;
    if (!text.trim()) { search(''); return; }
    typing = setTimeout(() => search(text), 170);
  });
  // The engine lets go of the words after five idle minutes. Going back to the
  // box has them read again before anything is typed.
  box.addEventListener('focus', () => { if (info && Date.now() - infoAt > 4 * 60 * 1000) loadInfo(true); });
  box.addEventListener('compositionend', () => { clearTimeout(typing); const text = box.value; typing = setTimeout(() => search(text), 170); });
  box.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault();if (!event.repeat) form.requestSubmit();return; }
    if (event.key === 'Escape') {
      if (hearing) { event.preventDefault(); stopHearing(false); return; }
      if (box.value || state?.similar || box.placeholder.startsWith('Looking for pictures')) { event.preventDefault(); box.value = ''; boxChanged(); search(''); }
    } else if (event.key === 'ArrowDown') {
      const first = outEl.classList.contains('hidden') ? view.querySelector('#desk-empty:not([hidden]) button, .browse-types button:not([hidden]), #desk-strip button') : (answerEl.querySelector('[data-key]') || resultsEl.querySelector('[data-key]:not([disabled])'));
      if (first) { event.preventDefault(); first.focus(); }
    }
  });
  clearButton.addEventListener('click', () => { box.value = ''; boxChanged(); search(''); box.focus(); });
  aiBox.addEventListener('change', () => {
    prefs.ai = aiBox.checked;
    savePrefs();
    syncAi();
    // Changing the preference alone must never submit words to a provider.
    if (state && !state.similar && state.query) search(box.value);
  });
  if (canRecord) {
    mic.addEventListener('click', () => { hear(); });
    el('find-listen-stop').addEventListener('click', () => stopHearing(true));
    el('find-listen-cancel').addEventListener('click', () => stopHearing(false));
  }
  view.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button || !view.contains(button) || button.disabled) return;
    if (button.dataset.findShare) {
      const it = items.get(button.dataset.findShare);
      if (canAttach(it)) window.FileActions.run('share', [it.record]);
      return;
    }
    if (button.dataset.key) {
      const it = items.get(button.dataset.key);
      if (button.closest('.find-file') && canAttach(it) && (selected.size || event.ctrlKey || event.metaKey)) toggleFile(it);
      else open(it);
      return;
    }
    if (button.dataset.tab) {
      tab = button.dataset.tab;
      if (tab !== 'image') origin = '';
      renderTabs();
      renderBest();
      renderGroups();
      if (selected.size) updateSelection();
      const again = tabsEl.querySelector('[data-tab="' + CSS.escape(tab) + '"]');
      if (again) again.focus({ preventScroll: true });
      // "Show all" from far down the page lands at the top of the list it opens.
      const top = tabsEl.getBoundingClientRect().top;
      if (top < 0) window.scrollTo({ top: Math.max(0, window.scrollY + top - 96), behavior: 'instant' });
      return;
    }
    if (button.dataset.origin) {
      origin = button.dataset.origin === 'all' ? '' : button.dataset.origin;
      // Choosing one means these pictures and nothing else; "All" stays where it is.
      if (origin) tab = 'image';
      loadOrigin();
      renderTabs(); renderBest(); renderGroups();
      if (selected.size) updateSelection();
      const again = tabsEl.querySelector('[data-origin="' + (origin || 'all') + '"]');
      if (again) again.focus({ preventScroll: true });
      return;
    }
    if (button.dataset.expand) { expand(button.dataset.expand, button); return; }
    if (button.hasAttribute('data-clear-query')) { clearButton.click(); return; }
    if (button.hasAttribute('data-search-again')) { search(state.query, { full: state.submitted }); return; }
    if (button.dataset.ask) { ask(button.dataset.ask); return; }
    if ('forget' in button.dataset) { prefs.recent = []; savePrefs(); showStart(); return; }
    if (button.dataset.act) act(button);
  });
  tabsEl.addEventListener('change', (event) => {
    if (event.target.id !== 'find-order' || !state) return;
    order = event.target.value;
    search(state.query, { full: state.submitted, keep: true });
  });
  // "/" goes to the box from anywhere on this screen.
  document.addEventListener('keydown', (event) => {
    if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
    if (typeof currentView === 'undefined' || currentView !== 'search') return;
    const target = event.target;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    if (document.querySelector('[aria-modal="true"]:not(.hidden)')) return;
    event.preventDefault();
    focus(true);
  });

  window.addEventListener('resize',()=>{if (box.value && !view.classList.contains('hidden')) boxChanged();});
  window.Find = { enter, leave, ask, run, focus, dragIds, previewRecord: key => items.get(key)?.record, refresh: () => loadInfo(true) };
  syncAi();
  if (typeof currentView !== 'undefined' && currentView === 'search') enter();
  window.addEventListener('hashchange', openCitation);
  openCitation();
})();

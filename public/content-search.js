'use strict';
window.ContentSearch = (() => {
  const $ = id => document.getElementById(id);
  let term = '', hits = new Map(), sequence = 0, searching = false, lastRunning = false, statusBusy = false;
  let failed = false, interpreted = false, looks = 0;
  let indexingRecording = null;
  const panel = document.createElement('details');
  panel.className = 'library-search-options';
  panel.innerHTML = `<summary>Search options &amp; indexing</summary>
    <div class="content-search-tools"><label>Search in <select id="content-scope" class="txt"><option value="all">Contents + names</option><option value="content">Contents only</option><option value="names">Names + captions</option></select></label><button id="content-understand" class="btn" disabled>Interpret with AI</button><span class="muted small">Uses your AI budget</span><button class="btn small" data-settings-tab="ai">AI settings</button></div>
    <details class="content-index"><summary><span id="content-coverage">Checking search coverage…</span><span class="muted small">Manage index</span></summary><div class="index-coverage" id="index-coverage"></div><p id="content-index-state" role="status"></p><div class="row wrap"><button class="btn primary" id="content-index-run">Build content index</button><button class="btn" id="content-index-pause">Pause</button><button class="btn" id="content-index-issues">Show skipped &amp; failed</button></div><p class="muted small">Existing files stay searchable during indexing. Video search covers sampled frames; brief moments between frames and spoken words may be missed.</p><div id="content-issues" role="status"></div></details>`;
  const feedback = document.createElement('p');
  feedback.id = 'content-result-status';
  feedback.className = 'library-query-feedback';
  feedback.setAttribute('role', 'status');
  // Keep setup controls in Filters, but search progress visible even when closed.
  $('filters-done').before(panel);
  $('filterbar').after(feedback);
  panel.querySelector('[data-settings-tab]').onclick = () => openSettingsTab('ai');
  const localButton = document.createElement('button'); localButton.className = 'btn'; localButton.textContent = 'Read document text locally'; localButton.title = 'No AI account or budget needed. Scanned pages can be added with AI later.'; $('content-index-run').after(localButton);
  localButton.onclick = async () => { try { const result = await request('/api/content/read-documents', {}); if (!result.ok) Workspace.toast(result.message); else lastRunning = true; refresh(); } catch (e) { Workspace.toast(e.message); } };
  $('search').placeholder = 'Search files, chats or words inside…';
  $('search').setAttribute('aria-label', 'Search names and contents of saved files');
  const request = (url, body) => requestJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  async function query(value, understand = false) {
    const ticket = ++sequence;
    // The search box itself is left alone: this runs a moment after typing
    // stops, and writing the trimmed, lower-cased term back into it ate the
    // space before the next word and threw the caret to the end. Callers that
    // want different text in the box set it themselves.
    term = value.trim().toLowerCase(); F.q = term; F.contentScope = $('content-scope').value;
    hits = new Map(); searching = !!term; failed = interpreted = false;
    if (!term) { searching = false; $('content-understand').disabled = true; feedback.textContent = ''; render(allItems); return; }
    $('content-result-status').textContent = understand ? 'Interpreting your description…' : 'Searching your saved index…';
    if (listLoaded && !filteredCache.length) els.empty.classList.add('hidden');
    $('content-understand').disabled = true;
    try {
      const result = await request('/api/content/search', { query: term, understand, scope: $('content-scope').value });
      if (ticket !== sequence) return;
      hits = new Map(result.matches.map(hit => [hit.id, hit]));
      interpreted = !!result.understood;
      feedback.textContent = [result.understood ? 'AI searched for ' + result.concepts.join(', ') + '.' : '', result.notice || ''].filter(Boolean).join(' ');
    } catch (error) {
      if (ticket === sequence) {
        failed = true;
        feedback.textContent = 'Search failed. ' + error.message;
      }
    }
    finally { if (ticket === sequence) { searching = false; $('content-understand').disabled = false; render(allItems); } }
  }
  // More files have been read: look again behind what is on screen, which stays
  // until the answer is here. A search the AI interpreted is left as it is: a
  // plain one would throw its answer away, and asking again costs money.
  async function lookAgain() {
    if (searching || interpreted) return;
    const ticket = sequence, look = ++looks;
    try {
      const result = await request('/api/content/search', { query: term, understand: false, scope: $('content-scope').value });
      if (ticket !== sequence || look !== looks) return;
      hits = new Map(result.matches.map(hit => [hit.id, hit]));
      failed = false;
      feedback.textContent = result.notice || '';
      renderKeepingPlace(allItems);
    } catch (_) { /* the next change looks again */ }
  }
  $('content-understand').onclick = () => query($('search').value, true);
  $('search').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); clearTimeout(searchT); setView('media'); query($('search').value); } });
  $('content-scope').onchange = () => query($('search').value);
  $('performance-check').onclick = async () => {
    const button = $('performance-check'); button.disabled = true;
    try { const start = performance.now(), p = await requestJson('/api/performance'); $('performance-result').textContent = `Sample: ${Math.round(performance.now() - start)} ms · engine delay: ${p.loopP95Ms} ms (95th percentile) · capture engine: ${p.engineMemoryMB} MB · PC memory free: ${(p.pcFreeMemoryMB / 1024).toFixed(1)} / ${(p.pcTotalMemoryMB / 1024).toFixed(1)} GB. Engine memory excludes the app window and source browsers.`; }
    catch (e) { $('performance-result').textContent = 'Could not measure: ' + e.message; }
    finally { button.disabled = false; }
  };
  async function refresh() {
    if (statusBusy || document.hidden) return;
    statusBusy = true;
    try {
      const s = await requestJson('/api/ai/status');
      const local = s.localDocuments || {};
      const working = s.running || local.running;
      const groups = [['images', 'Photos'], ['videos', 'Videos'], ['documents', 'Documents']];
      const buckets = groups.map(([key, name]) => ({ name, ...(s.coverage?.[key] || { count: 0, labelled: 0, todo: 0 }) }));
      const total = buckets.reduce((n, b) => n + b.count, 0), done = buckets.reduce((n, b) => n + b.labelled, 0);
      $('content-coverage').textContent = `${done.toLocaleString()} / ${total.toLocaleString()} files have a detailed content index${working ? ' · indexing' : s.paused ? ' · paused' : ''}`;
      $('index-coverage').innerHTML = buckets.map(b => `<div><b>${b.labelled.toLocaleString()} <span>/ ${b.count.toLocaleString()}</span></b><span>${b.name}</span><progress value="${b.labelled}" max="${Math.max(1, b.count)}" aria-label="${b.name} indexed"></progress></div>`).join('');
      $('content-index-state').textContent = s.running && s.phase === 'waiting' ? `${s.message} Processed ${s.done} · ${s.jobs.queued} queued.` : s.running ? `Processed ${s.done} · ${s.jobs.queued} queued · ${s.failed} failed. ${s.message || ''}` : s.paused ? 'Paused. Your queue is saved. Resume when you are ready.' : s.error || s.message || (s.configured && s.enabled ? 'Ready. Indexing uses your existing AI provider and monthly budget.' : 'Choose a provider and enable AI in Settings to build the visual index.');
      if (local.running) $('content-index-state').textContent = `Reading documents on this PC: ${local.done} of ${local.total} · ${local.failed} failed.`;
      else if (!s.running && local.total) $('content-index-state').textContent += ' ' + local.message;
      $('content-index-run').disabled = working;
      localButton.disabled = working;
      $('content-index-run').textContent = s.paused ? 'Resume indexing' : 'Build content index';
      $('content-index-pause').disabled = !s.running && !s.jobs.queued;
      if (lastRunning && !working) {
        const updatedRecording = indexingRecording;
        indexingRecording = null;
        await AI.loadLabels({ shared: !updatedRecording });
        labelsChanged();
      }
      lastRunning = working;
    } catch (_) { $('content-coverage').textContent = 'Search index status unavailable · retrying'; }
    finally { statusBusy = false; }
  }
  function labelsChanged() {
    const open = lbId && (allItems.find(item => item.id === lbId) || lbRecord);
    if (open && FilePreviews.isRecording(open)) {
      els.lbMeta.querySelector('.content-viewer')?.remove();
      viewer(open);
    }
    if (term && currentView === 'media') lookAgain();
  }
  async function index(ids, asYiddish = false) {
    try {
      const r = await request('/api/ai/run', { indexOnly: true, ...(ids ? { ids } : {}), asYiddish });
      if (!r.ok) { Workspace.toast(r.message); return false; }
      lastRunning = true;
      panel.querySelector('details').open = true;
      await refresh();
      return true;
    } catch (e) { Workspace.toast('Could not start indexing: ' + e.message); return false; }
  }
  $('content-index-run').onclick = () => index();
  $('content-index-pause').onclick = async () => { try { await request('/api/ai/cancel', {}); refresh(); } catch (e) { Workspace.toast(e.message); } };
  $('content-index-issues').onclick = async () => {
    try {
      const rows = await requestJson('/api/content/issues');
      $('content-issues').innerHTML = rows.length ? rows.map(row => `<p><b>${escapeHtml(row.name)}</b> — ${escapeHtml(row.error || row.state)}</p>`).join('') : '<p>No skipped or failed jobs.</p>';
    } catch (e) { $('content-issues').textContent = e.message; }
  };
  function decorate(tile, rec) {
    if (!term || F.q !== term) return;
    const hit = hits.get(rec.id); if (!hit) return;
    const evidence = document.createElement('div'); evidence.className = 'search-evidence';
    const title = document.createElement('b'); title.textContent = hit.evidence + (hit.page ? ' · page ' + hit.page : hit.seconds != null ? ' · ' + formatTime(hit.seconds) : '');
    const snippet = document.createElement('span'); snippet.textContent = hit.reason || hit.excerpt;
    evidence.append(title, snippet); tile.append(evidence);
  }
  const formatTime = seconds => Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0');
  async function viewer(rec) {
    const hit = F.q === term ? hits.get(rec.id) : null;
    const box = document.createElement('div'); box.className = 'content-viewer'; els.lbMeta.append(box);
    const button = document.createElement('button'); button.className = 'btn small'; button.textContent = 'Index this file'; button.onclick = () => index([rec.id]);
    const spoken = rec.kind === 'voice' || rec.kind === 'audio';
    if (spoken) button.textContent = 'Transcribe this recording';
    if (['image', 'video', 'document'].includes(rec.kind) || spoken) box.append(button);
    try {
      const data = await requestJson('/api/content/item/' + encodeURIComponent(rec.id));
      if (lbId !== rec.id || !box.isConnected) return;
      const label = data.label;
      if (data.current) { button.textContent = 'Indexed · up to date'; button.disabled = true; }
      if (spoken) {
        FilePreviews.setTranscript(els.lbStage, label?.transcript, label);
        const reader = els.lbStage.querySelector('.recording-reader');
        const existing = reader?.querySelector('.recording-action');
        reader?.querySelector('.recording-note')?.remove();
        if (reader && label?.yiddishFallback) {
          const note = document.createElement('div');
          note.className = 'muted small recording-note';
          note.textContent = 'Yiddish Tools did not return a transcript.' + (label.transcript ? ' The original transcript is shown.' : '');
          reader.append(note);
        }
        const asYiddish = !!(data.canUseYiddish && label && label.transcriptionProvider !== 'yiddish-tools');
        if (reader && (asYiddish || (!data.current && !label?.transcript && !label?.yiddishFallback))) {
          // Keep the same button (and keyboard focus) when the index refreshes.
          const action = existing || document.createElement('button');
          action.className = 'btn small recording-action';
          const caption = !asYiddish ? 'Transcribe this recording' : data.canResumeYiddish ? 'Check Yiddish Tools transcript' : 'Transcribe as Yiddish';
          action.disabled = indexingRecording === rec.id;
          action.textContent = action.disabled ? 'Transcribing…' : caption;
          action.title = !asYiddish ? caption : data.canResumeYiddish ? 'Check the saved job without uploading again' : 'Send this voice note to Yiddish Tools using your team’s credits';
          action.onclick = async () => {
            indexingRecording = rec.id;
            action.disabled = true;
            action.textContent = 'Transcribing…';
            if (!await index([rec.id], asYiddish)) {
              indexingRecording = null;
              action.disabled = false;
              action.textContent = caption;
            }
          };
          if (!existing) reader.append(action);
          if (!asYiddish) button.remove();
        } else existing?.remove();
      }
      if (label && rec.kind !== 'document') {
        els.lbMeta.querySelector('.m-ai')?.remove();
        const description = document.createElement('p'); description.textContent = label.caption || label.summary || ''; box.append(description);
        if (label.details?.length || label.text_in_image) {
          const details = document.createElement('details');
          const summary = document.createElement('summary'); summary.textContent = 'Objects, details & visible text';
          const text = document.createElement('p'); text.style.whiteSpace = 'pre-wrap'; text.textContent = [...(label.details || []), label.text_in_image || ''].filter(Boolean).join('\n');
          details.append(summary, text); box.append(details);
        }
      }
      if (rec.kind === 'document') {
        if (hit?.excerpt) { const match = document.createElement('p'); match.textContent = `Search match${hit.page ? ' · page ' + hit.page : ''}: ${hit.excerpt}`; box.append(match); }
        if (label?.chunks?.some(chunk => chunk.text)) {
          const details = document.createElement('details');
          const summary = document.createElement('summary'); summary.textContent = 'Indexed text';
          details.append(summary);
          details.ontoggle = () => {
            if (!details.open || details.querySelector('p')) return;
            const text = document.createElement('p'); text.className = 'document-words'; text.dir = 'auto';
            text.textContent = label.chunks.map(c => (c.page ? `Page ${c.page}\n` : c.section ? c.section + '\n' : '') + c.text).join('\n\n');
            details.append(text);
          };
          box.append(details);
        }
        if (label?.truncated || label?.unreadPages) { const note = document.createElement('p'); note.textContent = 'Partial index. Raise the PDF page or scanned-page limits in AI settings to read more.'; box.append(note); }
      }
      if (label?.frames?.length) {
        const caption = document.createElement('p'); caption.textContent = 'Jump to an indexed scene'; box.append(caption);
        for (const frame of label.frames) {
          const jump = document.createElement('button'); jump.className = 'btn small scene-jump'; jump.textContent = formatTime(frame.seconds) + ' · ' + frame.description;
          jump.onclick = () => { const video = els.lbStage.querySelector('video'); if (video) { video.currentTime = frame.seconds; video.play().catch(() => {}); } }; box.append(jump);
        }
      }
      if (hit?.seconds != null) { const video = els.lbStage.querySelector('video'); if (video) { if (video.readyState) video.currentTime = hit.seconds; else video.addEventListener('loadedmetadata', () => { video.currentTime = hit.seconds; }, { once: true }); } }
    } catch (e) { const note = document.createElement('p'); note.textContent = 'Content details unavailable: ' + e.message; box.append(note); }
  }
  panel.addEventListener('toggle', () => { if (panel.open) refresh(); });
  pollWhenVisible(() => { if ((currentView === 'media' && panel.open && !panel.closest('.hidden')) || lastRunning) refresh(); }, 5000);
  function state(q) {
    if (!q || q !== term) return 'idle';
    return searching ? 'searching' : failed ? 'failed' : 'ready';
  }
  return { query, state, current: q => q === term && !!term, matches: id => hits.has(id), hitFor: id => F.q === term ? hits.get(id) : null, score: id => hits.get(id)?.score || 0, decorate, viewer, refresh, labelsChanged };
})();

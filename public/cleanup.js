'use strict';

// The review lists share one toolbar. Only the current page gets thumbnails,
// even when the user selects every match across several hundred files.
window.CleanupView = (() => {
  const el = name => document.getElementById('cl-' + name);
  const tabs = el('tabs'), list = el('import-list'), filter = el('import-filter'), search = el('search');
  const all = el('import-all'), matches = el('matches'), result = el('import-result'), summary = el('summary');
  const selected = new Set();
  const sources = { keyphone:'Phone', gmail:'Gmail', pcloud:'pCloud', googledrive:'Google Drive', googlephotos:'Google Photos',
    photofolder:'Photo folder', dropbox:'Dropbox', whatsapp:'WhatsApp', chatgpt:'ChatGPT', gemini:'Gemini' };
  const number = n => n.toLocaleString();
  const post = (url, body) => requestJson(url, { method:'POST', timeoutMs:600000, headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) });
  const heldGroup = g => ['import-uncertain', 'import-held'].includes(g.reason);
  const source = row => sources[row.source] || row.chat || 'Library';
  const nameOf = row => row.name || row.originalFilename || row.filename || row.chat || 'File';
  const sizeOf = row => row.physicalBytes || row.bytes || row.size || 0;
  const thumb = id => '/api/thumbnail/' + encodeURIComponent(id);
  let stage = 'before', requested, originalGroups = [], groups = [], rows = [], filtered = [], page = [];
  let offset = 0, total = 0, sequence = 0, saving = false, undo = [];
  const pageSize = () => stage === 'skipped' ? 40 : 36;
  const selectable = row => stage !== 'skipped' || row.local;
  const activeGroup = () => groups.find(g => g.reason === filter.value);
  const review = () => stage === 'before' || (stage === 'after' && activeGroup()?.review);
  function count(name, n) { el(name).textContent = n ? number(n) : ''; }
  function resetSelection() { selected.clear(); offset = 0; }
  function message(text, ids = []) {
    result.textContent = text;
    undo = ids;
    el('undo').hidden = !undo.length;
  }
  function top() {
    document.getElementById('view-cleanup').scrollIntoView({block:'start', behavior:'instant'});
  }
  function open(next, reason) {
    requested = { next, reason, reset:true };
    if (currentView !== 'cleanup') setView('cleanup');
    else enter();
  }
  function enter() {
    if (saving) return;
    const next = requested || {next:stage};
    requested = null;
    if (next.reset) {
      stage = next.next;
      resetSelection();
      search.value = ''; filter.replaceChildren(); el('local').checked = false;
      message(''); top();
    }
    for (const button of tabs.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.stage === stage));
    }
    for (const key of ['before','after','skipped','trash']) el(key === 'trash' ? 'quar' : key).hidden = stage !== key;
    if (stage === 'before') readSettings();
    load(next.reason);
  }
  tabs.onclick = e => {
    const next = e.target.closest('button')?.dataset.stage;
    if (next && next !== stage) open(next);
  };
  el('refresh').onclick = () => { if (!saving) { message(''); enter(); } };

  const screen = el('screen'), hold = el('hold'), extras = el('filter-extras');
  const switches = [[screen,'importScreening'], [hold,'gmailHoldJunk'], [extras,'filterImportExtras']];
  let settingBusy = false;
  function explain() {
    el('legacy-hold').hidden = screen.checked;
    el('hold-status').textContent = (screen.checked
      ? 'Review files here before they enter the Library or backup. Your AI provider may check image previews within your budget.'
      : 'Screening is off. Turning it on can send image previews to your AI provider within your budget.');
  }
  async function readSettings() {
    if (settingBusy) return;
    settingBusy = true;
    try {
      const {settings} = await requestJson('/api/settings');
      for (const [box, key] of switches) {
        box.checked = box === screen ? !!settings[key] : settings[key] !== false;
        box.disabled = false;
      }
      explain();
    } catch { el('hold-status').textContent = 'Could not read import settings. Choose Check again.'; }
    finally { settingBusy = false; }
  }
  el('options').onclick = () => {
    el('rules').hidden = !el('rules').hidden;
    el('options').setAttribute('aria-expanded', String(!el('rules').hidden));
  };
  for (const [box, key] of switches) box.onchange = async () => {
    settingBusy = true;
    for (const [input] of switches) input.disabled = true;
    try {
      const r = await post('/api/settings', {[key]:box.checked});
      if (r.settings?.[key] !== box.checked) throw Error('Could not save import settings.');
      if (stage === 'before') { selected.clear(); selection(); }
    } catch (e) { box.checked = !box.checked; message(e.message); }
    finally {
      settingBusy = false;
      for (const [input] of switches) input.disabled = false;
      explain();
    }
  };

  // Group by the existing review reasons only. Filtering never makes an
  // import decision or asks the AI provider for another classification.
  function configureGroups(data, preferred) {
    originalGroups = data.filter(g => stage === 'before' ? heldGroup(g) : !heldGroup(g));
    groups = originalGroups;
    const reviews = groups.filter(g => g.review);
    const options = [...groups];
    if (stage === 'after' && reviews.length > 1) {
      options.unshift({reason:'all', label:'Import suggestions', review:true, items:reviews.flatMap(g => g.items)});
    }
    if (stage === 'before') {
      const waiting = groups.find(g => g.reason === 'import-uncertain');
      const buckets = new Map();
      for (const row of waiting?.items || []) {
        const why = row.why || '';
        const label = /logo|signature|pixel/i.test(why) ? 'Logos and signatures'
          : /advertis|offer|promotion/i.test(why) ? 'Ads and offers'
          : /flyer|event/i.test(why) ? 'Flyers and events'
          : /newsletter|bulletin/i.test(why) ? 'Newsletters' : 'Other files';
        if (!buckets.has(label)) buckets.set(label, []);
        buckets.get(label).push(row);
      }
      if (buckets.size > 1) for (const [label, items] of buckets) {
        options.push({reason:label, label, review:true, items});
      }
    }
    count(stage + '-count', groups.reduce((n,g) => n + g.items.length, 0));
    groups = options;
    filter.replaceChildren(...groups.map(g => new Option(g.label + ' (' + number(g.items.length) + ')', g.reason)));
    if (groups.some(g => g.reason === preferred)) filter.value = preferred;
    else if (preferred) resetSelection();
    rows = activeGroup()?.items || [];
  }
  function skippedCount(data) {
    count('history-count', data.total);
    el('skipped-count').textContent = ' · ' + number(data.total) + ' total · ' + number(data.beforeDownload) + ' before download';
  }
  async function load(preferred = filter.value) {
    const seq = ++sequence;
    list.inert = true;
    if (!saving) {
      summary.textContent = 'Checking…';
      el('empty').hidden = el('import-actions').hidden = el('find').hidden = el('pages').hidden = true;
      list.replaceChildren();
    }
    try {
      if (stage === 'skipped') {
        const local = el('local').checked;
        const data = await requestJson('/api/cleanup/skipped-imports?offset=' + offset + (local ? '&local=1' : ''));
        if (seq !== sequence) return;
        if (offset && !data.items.length) {
          offset = Math.max(0, Math.ceil(data.total / 40) - 1) * 40;
          return load();
        }
        if (!local) skippedCount(data);
        rows = data.items; total = data.total;
      } else if (stage === 'trash') {
        const data = await requestJson('/api/cleanup/list');
        if (seq !== sequence) return;
        rows = data.items; count('quar-count', data.count);
      } else {
        const before = stage === 'before';
        const data = await requestJson('/api/cleanup/suggest' + (before ? '?held=1' : ''));
        if (seq !== sequence) return;
        // The Home shortcut includes both pending and already imported files.
        if (preferred === 'home' && !data.groups.length) return open('after');
        configureGroups(data.groups, preferred);
      }
      if (stage === 'before' || (stage === 'skipped' && el('local').checked) || stage === 'trash') {
        requestJson('/api/cleanup/skipped-imports?offset=0').then(d => {
          if (seq === sequence) skippedCount(d);
        }).catch(() => { if (seq === sequence) count('history-count', 0); });
      }
      applyFilter();
    } catch (e) {
      if (seq !== sequence) return;
      el('import-actions').hidden = el('find').hidden = el('pages').hidden = true;
      list.replaceChildren();
      summary.textContent = 'Could not load files. ' + e.message;
    } finally { if (seq === sequence) list.inert = false; }
  }
  function applyFilter() {
    const query = search.value.toLowerCase().trim();
    filtered = !query ? rows : rows.filter(r => [nameOf(r), source(r), r.chat, r.why].some(value => value?.toLowerCase().includes(query)));
    if (stage !== 'skipped') {
      total = filtered.length;
      if (offset >= total) offset = Math.max(0, Math.ceil(total / pageSize()) - 1) * pageSize();
    }
    const live = new Set(filtered.filter(selectable).map(row => row.id));
    for (const id of selected) if (!live.has(id)) selected.delete(id);
    render();
  }
  filter.onchange = () => {
    rows = activeGroup()?.items || [];
    search.value = ''; resetSelection(); applyFilter(); top();
  };
  search.oninput = () => { resetSelection(); applyFilter(); top(); };
  el('clear').onclick = () => { search.value = ''; search.oninput(); search.focus(); };
  el('local').onchange = () => { resetSelection(); load(); };
  function turn(direction) {
    offset += direction * pageSize();
    if (stage === 'skipped') { selected.clear(); load(); }
    else render();
    top();
  }
  el('next').onclick = () => turn(1);
  el('back').onclick = () => turn(-1);

  function selection() {
    const n = selected.size, visible = page.filter(selectable);
    const checked = visible.filter(r => selected.has(r.id)).length;
    all.checked = !!checked && checked === visible.length;
    all.indeterminate = !!checked && checked !== visible.length;
    el('select-label').textContent = total > pageSize() ? 'Select page' : 'Select all';
    matches.hidden = stage === 'skipped' || total <= pageSize();
    matches.textContent = n === total ? 'Clear selection' : 'Select all ' + number(total);
    el('reset').hidden = !n || n === total || matches.hidden;
    el('import-total').textContent = n ? number(n) + ' selected · ' + fmtBytes(filtered.reduce((sum,r) => sum + (selected.has(r.id) ? sizeOf(r) : 0),0)) : '';
    el('import-keep').hidden = !review();
    el('import-aside').hidden = stage !== 'before' || filter.value === 'import-held';
    el('restore').hidden = el('purge').hidden = stage !== 'trash';
    el('trash').hidden = stage === 'trash';
    for (const button of el('decide').querySelectorAll('button')) button.disabled = !n;
    for (const input of list.querySelectorAll('input')) input.checked = selected.has(input.value);
  }
  list.onchange = e => {
    if (e.target.type !== 'checkbox') return;
    if (e.target.checked) selected.add(e.target.value); else selected.delete(e.target.value);
    selection();
  };
  all.onchange = () => {
    for (const r of page.filter(selectable)) {
      if (all.checked) selected.add(r.id); else selected.delete(r.id);
    }
    selection();
  };
  el('reset').onclick = () => { selected.clear(); selection(); };
  matches.onclick = () => {
    if (selected.size === total) selected.clear();
    else for (const r of filtered.filter(selectable)) selected.add(r.id);
    selection();
  };

  function keeperLabel(row) {
    if (!row.keep) return '';
    const preview = ['image','sticker'].includes(row.kind)
      ? '<img loading="lazy" decoding="async" src="/api/thumbnail/' + encodeURIComponent(row.keep.id) + '" alt="">'
      : '<span>' + escapeHtml(row.keep.filename || 'Original') + '</span>';
    return '<span class="cl-keep">Keeping ' + preview + '</span>';
  }
  const trashIcon = '<svg viewBox="0 0 24 24" width="17" height="17" stroke="currentColor" stroke-width="1.7" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>';
  function rowHtml(row, index) {
    const name = nameOf(row), safeName = escapeHtml(name), control = 'cl-choose-' + index;
    const trash = stage === 'trash', history = stage === 'skipped';
    const isImage = ['image','sticker'].includes(row.kind);
    const canPreview = trash ? isImage : !history || row.local;
    const ext = name.match(/\.([a-z0-9]{1,6})$/i)?.[1]?.toUpperCase();
    const url = trash ? '/quarantine/' + encodeURIComponent(row.filename) : thumb(row.id);
    const picture = isImage || (!trash && ext === 'PDF')
      ? '<img class="cl-thumb" loading="lazy" decoding="async" alt="" src="' + url + '">'
      : '<span class="cl-thumb vid">' + escapeHtml(ext || 'File') + '</span>';
    const preview = canPreview
      ? '<button type="button" class="cl-import-preview" data-action="preview" aria-label="Preview ' + safeName + '">' + picture + '</button>'
      : picture;
    const evidence = row.evidence === 'ai' ? 'AI suggestion' : row.evidence === 'text' ? 'Document text' : '';
    const reason = trash ? (row.wasSkipped ? 'From Skipped' : row.wasHeld ? 'From Before import' : 'From Library')
      : history ? row.reason : row.why || activeGroup()?.label;
    const location = history ? row.local ? 'On this PC' : 'At source' : evidence;
    const info = [source(row), location, fmtBytes(sizeOf(row))].filter(Boolean).join(' · ');
    const recover = history ? '<button class="btn small" data-action="recover">' + (row.local ? 'Keep' : row.retry ? 'Cancel retry' : 'Import') + '</button>' : '';
    const action = trash ? '<button class="btn small" data-action="restore">Restore</button>' : selectable(row)
      ? '<button class="cl-delete" data-action="trash" title="Move to Trash" aria-label="Move ' + safeName + ' to Trash">' + trashIcon + '</button>' : '';
    return '<div class="cl-import-row" data-index="' + index + '">' +
      (selectable(row) ? '<input id="' + control + '" type="checkbox" value="' + escapeHtml(row.id) + '">' : '') +
      preview + '<label class="cl-import-info" for="' + control + '"><b dir="auto" title="' + safeName + '">' + safeName + '</b>' +
      '<span class="cl-import-why">' + escapeHtml(reason) + '</span><span class="muted small">' + escapeHtml(info) + '</span></label>' +
      keeperLabel(row) + recover + action + '</div>';
  }
  function render() {
    page = stage === 'skipped' ? rows : filtered.slice(offset, offset + pageSize());
    const start = offset + 1, end = offset + page.length;
    summary.textContent = total ? (total > pageSize() ? number(start) + '–' + number(end) + ' of ' : '') +
      number(total) + (total === 1 ? ' file' : ' files') : search.value ? 'No matches' :
      stage === 'trash' ? 'Trash is empty' : stage === 'skipped' ? 'No skipped files' : 'No suggestions';
    el('pages').hidden = total <= pageSize();
    el('back').disabled = !offset;
    el('next').disabled = end >= total;
    el('find').hidden = !rows.length || stage === 'skipped';
    filter.hidden = stage === 'trash' || groups.length < 2;
    el('clear').hidden = !search.value;
    el('import-actions').hidden = !page.some(selectable);
    el('empty').hidden = !!page.length;
    el('empty').textContent = search.value ? 'Try another name, source or reason.' : {
      before:'Nothing is waiting for a decision. Check After import for files already in your Library.',
      after:'No cleanup suggestions. You can also select files directly in the Library.',
      skipped:el('local').checked ? 'No skipped files on this PC.' : 'Files skipped during import will appear here.',
      trash:'Files you move to Trash will appear here until you restore or delete them.',
    }[stage];
    list.innerHTML = page.map(rowHtml).join('');
    selection();
  }
  async function preview(row) {
    if (stage === 'after') {
      openLightbox(allItems.find(item => item.id === row.id) || {...row, size:row.bytes, docName:row.originalFilename});
      return;
    }
    el('preview-title').textContent = nameOf(row);
    const body = el('preview-body');
    body.replaceChildren();
    el('preview').showModal();
    if (row.kind !== 'document' || /\.pdf$/i.test(nameOf(row))) {
      const img = document.createElement('img');
      img.id = 'cl-preview-img'; img.alt = 'Preview unavailable';
      img.src = stage === 'trash' ? '/quarantine/' + encodeURIComponent(row.filename) : thumb(row.id);
      body.append(img);
    }
    if (row.kind === 'document') {
      const text = document.createElement('pre'); text.textContent = 'Reading a local preview…'; body.append(text);
      try {
        const data = await requestJson('/api/media/' + encodeURIComponent(row.id) + '/document-preview?compact=1');
        text.textContent = data.chunks?.map(c => c.text).join(' ').slice(0,2000) || 'No readable text in the preview.';
      } catch { text.textContent = 'No text preview available.'; }
    }
  }
  const actions = {
    keep: ['keep-imports', 'Keeping', 'kept in your Library'],
    skip: ['skip-imports', 'Skipping', 'skipped. Find them in Skipped'],
    trash: ['quarantine', 'Moving to Trash', 'moved to Trash'],
    restore: ['restore', 'Restoring', 'restored'],
    purge: ['purge', 'Deleting', 'deleted permanently'],
    recover: ['recover-import', 'Updating', 'kept in your Library'],
  };
  async function act(action, row) {
    if (saving) return;
    const ids = action === 'undo' ? undo : row ? [row.id] : [...selected];
    if (!ids.length) return;
    if (action === 'undo') action = 'restore';
    const n = ids.length, files = number(n) + (n === 1 ? ' file' : ' files');
    if (action === 'purge') {
      const bytes = filtered.reduce((sum,r) => sum + (selected.has(r.id) ? sizeOf(r) : 0), 0);
      if (!confirm('Delete ' + files + ' forever (' + fmtBytes(bytes) + ')?\n\nThis permanently removes the selected files and their saved backup copies from Trash. You cannot undo this.')) return;
    } else if (!row && ['keep','skip','trash'].includes(action) && n > page.filter(r => selected.has(r.id)).length) {
      const verb = action === 'trash' ? 'Move ' + files + ' to Trash' : (action === 'keep' ? 'Keep ' : 'Skip ') + files;
      if (!confirm(verb + ' across multiple pages?')) return;
    }
    const [endpoint, progress, past] = actions[action];
    const reason = stage === 'skipped' ? 'import-skipped' : stage === 'before' ? 'import-staged' : review() ? 'import-review' : 'chosen';
    const body = action === 'recover' ? {id:row.id, cancel:!!row.retry} : {ids, reason};
    saving = true;
    ++sequence;
    const root = document.getElementById('view-cleanup');
    root.inert = true; root.setAttribute('aria-busy','true');
    message(progress + ' · ' + files + '…');
    try {
      const r = await post('/api/cleanup/' + endpoint, body);
      const failed = r.failed || [];
      const done = action === 'recover' ? 1 : r.kept ?? r.skipped ?? r.moved ?? r.restored ?? r.removed ?? 0;
      if (done + failed.length !== ids.length) throw Error('Some results are missing. Check Trash before trying again.');
      const failedIds = new Set(failed.map(item => item.id));
      for (const id of ids) if (!failedIds.has(id)) selected.delete(id);
      let status = number(done) + ' ' + past + '.';
      if (r.queued) status = 'Queued for the next check of this source.';
      if (row?.retry) status = 'Further retries cancelled. An import in progress can finish.';
      if (failed.length) status += ' ' + number(failed.length) + ' failed. ' + failed[0].error;
      message(status, action === 'trash' && done ? r.movedIds || ids.filter(id => !failedIds.has(id)) : []);
      if (action === 'trash' || action === 'restore') count('quar-count', 0);
      if (action === 'restore' || action === 'recover') count('before-count', 0);
      if (stage !== 'after') count('after-count', 0);
      if (action !== 'skip' && (stage !== 'before' || action === 'keep') && !r.queued) loadItems(true);
      if (stage === 'after' && (action === 'trash' || action === 'keep')) {
        // Already revalidated on the server. Drop only confirmed successes
        // instead of rescanning the full Library after every decision.
        const removed = new Set(ids.filter(id => !failedIds.has(id)));
        configureGroups(originalGroups.map(g => ({...g, items:g.items.filter(item => !removed.has(item.id))}))
          .filter(g => g.items.length), filter.value);
        applyFilter();
      } else await load();
    } catch (e) {
      message((e.message || 'Could not confirm the result.') + ' Check the list before trying again.');
      await load();
    } finally {
      root.inert = false; root.removeAttribute('aria-busy'); saving = false;
      if (requested) enter();
    }
  }
  list.onclick = e => {
    const button = e.target.closest('button[data-action]');
    if (!button || saving) return;
    const row = page[Number(button.closest('.cl-import-row').dataset.index)];
    if (button.dataset.action === 'preview') preview(row);
    else act(button.dataset.action, row);
  };
  el('import-keep').onclick = () => act('keep');
  el('import-aside').onclick = () => act('skip');
  for (const action of ['restore','purge','trash','undo']) el(action).onclick = () => act(action);
  return {enter, openTrash:() => open('trash'), openAfter:() => open('after','duplicate'),
    openReview:() => open('before','home'), hasSelection:() => saving || !!selected.size || el('preview').open};
})();

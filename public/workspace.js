'use strict';
// The top bar shows a hairline only once the page has scrolled.
(() => {
  let queued = false;
  const update = () => { queued = false; document.documentElement.classList.toggle('is-scrolled', window.scrollY > 4); };
  window.addEventListener('scroll', () => { if (!queued) { queued = true; requestAnimationFrame(update); } }, { passive:true });
  update();
})();
window.Workspace = (() => {
  const defaults = { uiTheme:'dark', uiLayout:'grid', uiDensity:'comfortable', uiStartView:'search', uiReduceMotion:false, uiVideoPreview:true, uiShowCaptions:true };
  let preferences = { ...defaults }, library = { favorites:[], views:[] }, favoriteIds = new Set(), selected = new Set();
  let selecting = false, toastTimer, dialogOpener = null, ready = false;
  const node = id => document.getElementById(id);
  const title = { overview:'Home', media:'Library', convo:'Conversations', keyphone:'Phone', search:'Search', contacts:'Contacts', favourites:'Favourites', topics:'Topics', finals:'Finals', status:'Status Studio', cleanup:'Clean up', news:'What’s new' };
  function toast(message) {
    const box = node('workspace-toast'); box.textContent = message; box.classList.remove('hidden');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => box.classList.add('hidden'), 5500);
  }
  function applyPreferences(values) {
    if (!values) return;
    for (const key of Object.keys(defaults)) if (values[key] !== undefined) preferences[key] = values[key];
    const light = preferences.uiTheme === 'light' || (preferences.uiTheme === 'system' && !matchMedia('(prefers-color-scheme: dark)').matches);
    const root = document.documentElement;
    root.dataset.theme = light ? 'light' : 'dark'; root.dataset.palette = preferences.uiTheme;
    root.dataset.layout = preferences.uiLayout; root.dataset.density = preferences.uiDensity;
    root.dataset.reduceMotion = String(preferences.uiReduceMotion); root.dataset.captions = String(preferences.uiShowCaptions);
    document.querySelectorAll('[data-layout]').forEach(button => {
      if (button === root) return;
      const active = button.dataset.layout === preferences.uiLayout;
      button.classList.toggle('active',active); button.setAttribute('aria-pressed',String(active));
    });
    for (const [key,value] of Object.entries(preferences)) {
      const input = node('set-'+key); if (!input) continue;
      if (input.type === 'checkbox') input.checked = !!value; else input.value = value;
    }
    if (!preferences.uiVideoPreview || preferences.uiReduceMotion) document.querySelectorAll('.tile-vid').forEach(video => video.pause());
    try { localStorage.setItem('whatsbackup-appearance',JSON.stringify(preferences)); } catch (_) {}
  }
  async function savePreferences(patch) {
    try {
      const result = await requestJson('/api/settings',{ method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(patch) });
      applyPreferences(result.settings); return true;
    } catch (error) { applyPreferences(preferences); toast('Could not save appearance: '+error.message); return false; }
  }
  function setLibrary(data) {
    library = { favorites:data.favorites || [], views:data.views || [] }; favoriteIds = new Set(library.favorites);
    renderSavedViews(); if(F.favorite)renderKeepingPlace(allItems);else onRender();
  }
  function renderSavedViews() {
    const box=node('saved-views'); box.replaceChildren();
    const hasViews = library.views.length > 0;
    box.hidden = !hasViews;
    document.querySelector('.saved-heading').hidden = !hasViews;
    if (!hasViews) return;
    library.views.forEach(view => {
      const row=document.createElement('div');row.className='saved-view-row';
      const open=document.createElement('button');open.type='button';open.textContent=view.name;open.title=view.name;
      open.addEventListener('click',()=>{
        openLibraryFilters(view.filters);
      });
      const remove=document.createElement('button');remove.type='button';remove.textContent='×';remove.setAttribute('aria-label','Remove saved view '+view.name);
      remove.addEventListener('click',async()=>{
        try { setLibrary(await requestJson('/api/library/views/delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:view.id})}));toast('Saved view removed. Your files are unchanged.'); }
        catch(error){toast('Could not remove view: '+error.message);}
      });row.append(open,remove);box.append(row);
    });
  }
  function openLibraryFilters(filters) {
    clearAll(); Object.assign(F,{sort:'new'},filters); els.search.value=F.q || '';
    if (F.exact === 'ptt') F.exact = 'voice';
    if(node('content-scope'))node('content-scope').value=['all','content','names'].includes(F.contentScope)?F.contentScope:'all';
    const ids={fileType:'document-type',exact:'f-exact',dir:'f-dir',album:'f-album',project:'f-project',tag:'f-tag',backup:'f-backup',final:'f-final',from:'f-from',to:'f-to',sort:'f-sort'};
    Object.entries(ids).forEach(([key,id])=>{if(node(id))node(id).value=F[key]||'';});
    syncKindUi();renderSourceBar();
    setView('media');
    if(window.ContentSearch && F.q)window.ContentSearch.query(F.q);else render(allItems);
  }
  const trail = createWorkspaceTrail();
  const back = node('workspace-back');
  function updateLocation() {
    const contacts = currentView === 'keyphone' && node('open-contact-list').getAttribute('aria-current') === 'page';
    const key = contacts ? 'contacts' : currentView === 'media' && F.favorite ? 'favourites' : currentView;
    const heading = title[key] || title.overview;
    if (node('workspace-title').textContent !== heading) node('workspace-title').textContent = heading;
    trail.visit(key, currentView === 'media' ? F : null);
    const previous = trail.previous();
    back.disabled = !previous;
    back.title = previous ? 'Back to ' + title[previous.key] + ' (Alt + Left)' : 'Back';
    back.setAttribute('aria-label', previous ? 'Back to ' + title[previous.key] : 'Back');
  }
  function goBack() {
    const entry = trail.back();
    if (!entry) return;
    // Reuse the gallery and its scroll anchor when only the page changed.
    if (entry.filters && Object.keys({...entry.filters, ...F}).every(k => entry.filters[k] === F[k])) setView('media');
    else if (entry.filters) openLibraryFilters(entry.filters);
    else if (entry.key === 'contacts') node('open-contact-list').click();
    else setView(entry.key);
    node('workspace-title').focus({ preventScroll:true });
  }
  back.addEventListener('click',goBack);
  document.addEventListener('keydown',event=>{
    if (!event.altKey || event.key !== 'ArrowLeft' || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return;
    if (document.querySelector('dialog[open], [aria-modal="true"]:not(.hidden), :popover-open') || event.target.closest('input,textarea,select,[contenteditable]')) return;
    event.preventDefault();
    goBack();
  });
  // Some controls update filters or open a Phone subpage in the same event.
  // Record the finished destination, without a phantom intermediate page.
  let scheduled = false;
  function scheduleLocation() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => { scheduled = false; updateLocation(); });
  }
  function onView(view) {
    const inFavourites = view === 'media' && F.favorite;
    scheduleLocation();
    node('document-type').classList.toggle('hidden', view !== 'media' || F.kind !== 'files');
    const mediaNav = document.querySelector('#viewtoggle [data-v="media"]');
    for (const [button, active] of [[mediaNav, view === 'media' && !inFavourites], [node('nav-favorites'), inFavourites]]) {
      button.classList.toggle('active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
  }
  let selectedOutsideView = 0;
  let movingToTrash = false;
  let lastChecked = null;
  const itemDate = new Intl.DateTimeFormat(undefined, {day:'numeric',month:'short',year:'numeric'});
  const dragIds = id => selected.has(id) ? [...selected] : [id];
  function syncTileSelection(tile) {
    const checkbox = tile.querySelector('.tile-select input');
    if (!checkbox) return;
    const active = selected.has(tile.dataset.id);
    tile.classList.toggle('selected', active);
    if (checkbox.checked !== active) checkbox.checked = active;
    const open = tile.querySelector('.tile-open');
    if (open.inert !== selecting) open.inert = selecting;
  }
  function updateSelection({ changedTile, tilesReady } = {}) {
    const modeChanged = document.body.classList.contains?.('selecting') !== selecting;
    document.body.classList.toggle('selecting',selecting);
    node('selection-bar').classList.toggle('hidden',!selecting);
    if (!selected.size) { selectedOutsideView = 0; lastChecked = null; }
    const counter = node('selection-count');
    const text = selected.size + ' selected' +
      (selectedOutsideView ? ' (' + selectedOutsideView + ' outside this view)' : '');
    if (counter.firstChild?.nodeType === 3) counter.firstChild.data = text;
    else counter.textContent = text;
    const disable = (button, value) => { if (button.disabled !== value) button.disabled = value; };
    if (node('selection-reset').hidden !== !selected.size) node('selection-reset').hidden = !selected.size;
    disable(node('selection-trash'), movingToTrash || !selected.size);
    disable(node('selection-location'), !selected.size);
    if (modeChanged) {
      node('select-mode').setAttribute('aria-pressed',String(selecting));
      node('select-mode').textContent=selecting?'Selecting files':'Select files';
    }
    disable(node('selection-export'), !selected.size);
    disable(node('selection-favorite'), !selected.size);
    document.querySelectorAll('[data-file-action]').forEach(button=>disable(button,button.dataset.fileBusy==='1'||(button.dataset.fileAction==='folder'?selected.size!==1:!selected.size)));
    // A single click leaves every other checkbox and focus target alone.
    if (!modeChanged && changedTile) syncTileSelection(changedTile);
    else if (modeChanged || !tilesReady) document.querySelectorAll('#gallery .tile[data-id]').forEach(syncTileSelection);
  }
  let countedItems, countedFavorites, favoriteCount = 0;
  function refreshTile(el) {
    const star = el.querySelector('.tile-favorite');
    if (!star) return; // local phone preview
    const id = el.dataset.id, active = favoriteIds.has(id);
    star.textContent=active?'★':'☆';star.setAttribute('aria-pressed',String(active));star.setAttribute('aria-label',(active?'Remove from':'Add to')+' favourites');
    syncTileSelection(el);
    el.querySelector('.tile-backup-state').hidden=!(typeof Backup!=='undefined' && Backup.canFilter() && Backup.onlyHere().has(id));
  }
  function onRender({ tilesReady = false } = {}) {
    window.ArchiveDesk?.pictures();
    const count = filteredCache.length.toLocaleString();
    const total = allItems.length.toLocaleString();
    const amount = filtersActive() ? count + ' of ' + total : count;
    const nextCount = amount + (allItems.length === 1 ? ' item' : ' items');
    if (node('library-count').textContent !== nextCount) node('library-count').textContent = nextCount;
    node('library-title').firstChild.textContent=F.favorite?'Your favourites ':'Your library ';
    node('nav-media-count').textContent=allItems.length.toLocaleString();
    if (countedItems !== allItems || countedFavorites !== favoriteIds) {
      countedItems = allItems;
      countedFavorites = favoriteIds;
      favoriteCount = 0;
      if (favoriteIds.size) for (const item of allItems) if (favoriteIds.has(item.id)) favoriteCount++;
      node('favorites-count').textContent = favoriteCount.toLocaleString();
    }
    const canSelect = filteredCache.some(item => !DashPure.isKeyphonePreview(item));
    node('export-matching').disabled=!canSelect;
    node('select-mode').disabled=!canSelect && !selecting;
    node('select-all').disabled=!canSelect;
    // Filters can hide selected files. Count them when the view changes, not
    // on each click. Only visible files can be added or unchecked individually.
    if (selected.size) {
      const outside = new Set(selected);
      for (const item of filteredCache) {
        outside.delete(item.id);
        if (!outside.size) break;
      }
      selectedOutsideView = 0;
      if (outside.size) {
        for (const item of allItems) {
          if (outside.delete(item.id)) selectedOutsideView++;
          if (!outside.size) break;
        }
        for (const missing of outside) selected.delete(missing);
      }
    }
    node('reels-open').disabled = !filteredCache.some(item => item.kind === 'video');
    // Newly built tiles already have their controls. A saved favourite or a
    // completed move only needs to refresh the tiles actually on the page.
    if (!tilesReady) document.querySelectorAll('#gallery .tile[data-id]').forEach(refreshTile);
    updateSelection({tilesReady:true});onView(currentView);
  }
  async function favorite(ids,enabled) {
    try {
      const data=await requestJson('/api/library/favorites',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids,favorite:enabled})});
      setLibrary(data);
      toast(enabled?'Added to favourites.':'Removed from favourites.');return true;
    } catch(error){toast('Could not save favourites: '+error.message);return false;}
  }
  function decorateTile(el,item) {
    if(el.dataset.workspaceReady!=='1') {
      el.dataset.workspaceReady='1';
      const existing=[...el.childNodes];const open=document.createElement('a');open.className='tile-open';open.href=item.serve;
      open.setAttribute('aria-label','Preview ' + libraryTitle(item));
      existing.forEach(child=>open.append(child));el.append(open);
      const copyState=document.createElement('span');copyState.className='tile-backup-state';copyState.textContent='PC only';copyState.title='On this PC only — not yet in your cloud folder';open.append(copyState);
      const info=document.createElement('div');info.className='tile-info';
      const name=document.createElement('b');
      name.textContent=libraryTitle(item);
      name.title = [name.textContent, LibraryOrder.filename(item)].filter(Boolean).join(' · ');
      info.append(name);
      const transcript = FilePreviews.isRecording(item) && AI.labelFor(item.id)?.label?.transcript;
      if (transcript) {
        const excerpt = document.createElement('p'); excerpt.className = 'list-transcript'; excerpt.dir = 'auto'; excerpt.textContent = transcript;
        info.append(excerpt);
      }
      const meta=document.createElement('span'),type=document.createElement('span'),date=document.createElement('time');
      type.className='tile-chat';type.textContent=(SOURCES.find(source=>source.id===srcOf(item))||SOURCES[0]).label+' · '+({image:'Photo',video:'Video',...KIND_LABEL}[item.kind]||item.kind);
      const timestamp = LibraryOrder.time(item);
      if (timestamp === null) date.textContent = 'Date unknown';
      else {
        const when = new Date(timestamp);
        date.dateTime = when.toISOString();
        date.textContent = itemDate.format(when);
      }
      if ((F.sort === 'big' || F.sort === 'small') && item.size != null) {
        const kb = item.size / 1024;
        type.textContent = (kb >= 1024 ? (kb / 1024).toLocaleString(undefined, {maximumFractionDigits: 1}) + ' MB' : Math.ceil(kb).toLocaleString() + ' KB') + ' · ' + type.textContent;
      }
      meta.append(type,date);info.append(meta);el.append(info);
      if (DashPure.isKeyphonePreview(item)) {
        copyState.hidden = true;
        return;
      }
      window.FileActions.enableDrag(el, item);
      const share=document.createElement('button');share.type='button';share.className='tile-share';
      share.title='Share this file';share.setAttribute('aria-label','Share ' + libraryTitle(item));
      share.setAttribute('aria-haspopup','dialog');share.innerHTML=homeIcon('share');
      share.addEventListener('click',event=>{event.stopPropagation();window.FileActions.run('share',[item]);});el.append(share);
      const star=document.createElement('button');star.type='button';star.className='tile-favorite';
      star.addEventListener('click',async(event)=>{event.stopPropagation();star.disabled=true;await favorite([item.id],!favoriteIds.has(item.id));star.disabled=false;});el.append(star);
      const label=document.createElement('label');label.className='tile-select';
      const check=document.createElement('input');check.type='checkbox';check.setAttribute('aria-label','Select ' + libraryTitle(item));
      label.append(check);label.addEventListener('click',event=>event.stopPropagation());
      el.addEventListener('click', event => {
        if (!event.shiftKey || !lastChecked || event.target.closest('.tile-favorite,.tile-share')) return;
        const a = filteredCache.findIndex(r => r.id === lastChecked);
        const b = filteredCache.findIndex(r => r.id === item.id);
        if (a < 0 || b < 0 || a === b) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
          const row = filteredCache[i];
          if (!DashPure.isKeyphonePreview(row)) selected.add(row.id);
        }
        // A cancelled native checkbox click restores its old value first.
        setTimeout(updateSelection, 0);
      }, true);
      check.addEventListener('change',()=>{
        selecting=true;
        if (check.checked) { selected.add(item.id); lastChecked=item.id; }
        else { selected.delete(item.id); if (lastChecked===item.id) lastChecked=null; }
        updateSelection({ changedTile: el });
      });el.append(label);
    }
    refreshTile(el);
  }
  function viewer(item) {
    const button=document.createElement('button');button.type='button';button.className='lb-favorite';
    button.textContent=favoriteIds.has(item.id)?'★ Favourite':'☆ Add to favourites';button.setAttribute('aria-pressed',String(favoriteIds.has(item.id)));
    button.addEventListener('click',async()=>{button.disabled=true;if(await favorite([item.id],!favoriteIds.has(item.id))){button.textContent=favoriteIds.has(item.id)?'★ Favourite':'☆ Add to favourites';button.setAttribute('aria-pressed',String(favoriteIds.has(item.id)));}button.disabled=false;});els.lbMeta.append(button);
  }
  async function exportItems(items,button) {
    const skipped = items.filter(DashPure.isKeyphonePreview).length;
    if (skipped) {
      items = items.filter(item => !DashPure.isKeyphonePreview(item));
      if (!items.length) toast('Import Phone previews to include them in a ZIP, or open a photo to download a copy.');
    }
    if(!items.length)return;
    if(items.length>10000){toast('Choose 10,000 files or fewer for one export.');return;}
    const original=button.textContent;button.disabled=true;button.textContent='Preparing…';
    try {
      const data=await requestJson('/api/export/prepare',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids:items.map(item=>item.id)})});
      const link=document.createElement('a');link.href='/api/export/media?ticket='+encodeURIComponent(data.ticket);link.download='';document.body.append(link);link.click();link.remove();
      const note = skipped ? ' Skipped ' + skipped + ' local Phone ' + (skipped === 1 ? 'preview' : 'previews') + '. Import these photos to include them.' : '';
      toast('Export prepared: '+items.length+' files. Your download is starting.' + note);
    }catch(error){toast('Could not export: '+error.message);}
    finally{button.textContent=original;button.disabled=false;}
  }
  function openSaveView(event) {
    dialogOpener = event.currentTarget.id === 'save-view' ? node('library-view') : event.currentTarget;
    setView('media');
    node('save-view-dialog').classList.remove('hidden');
    node('save-view-name').value='';
    node('save-view-error').textContent='';
    node('save-view-name').focus();
  }
  function closeSaveView() {
    const dialog = node('save-view-dialog'), opener = dialogOpener;
    dialogOpener = null;
    dialog.classList.add('hidden');
    requestAnimationFrame(() => {
      if (opener?.isConnected && (document.activeElement === document.body || dialog.contains(document.activeElement))) opener.focus();
    });
  }
  node('save-view').addEventListener('click',openSaveView);node('save-view-shortcut').addEventListener('click',openSaveView);
  node('save-view-cancel').addEventListener('click',closeSaveView);
  node('save-view-dialog').addEventListener('click',event=>{if(event.target===node('save-view-dialog'))closeSaveView();});
  node('save-view-form').addEventListener('submit',async event=>{
    event.preventDefault();const button=event.submitter || node('save-view-form').querySelector('[type="submit"]');button.disabled=true;
    try {setLibrary(await requestJson('/api/library/views',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:node('save-view-name').value,filters:{...F}})}));closeSaveView();toast('View saved in your sidebar.');}
    catch(error){node('save-view-error').textContent=error.message;}finally{button.disabled=false;}
  });
  node('save-view-dialog').addEventListener('keydown',event=>{
    if(event.key==='Escape'){event.preventDefault();closeSaveView();}
    if(event.key==='Tab'){
      const items=[...node('save-view-dialog').querySelectorAll('button,input')].filter(el=>!el.disabled);
      if(event.shiftKey && document.activeElement===items[0]){event.preventDefault();items.at(-1).focus();}
      else if(!event.shiftKey && document.activeElement===items.at(-1)){event.preventDefault();items[0].focus();}
    }
  });
  node('select-mode').addEventListener('click',()=>{selecting=!selecting;if(!selecting)selected.clear();updateSelection();});
  node('selection-reset').addEventListener('click',()=>{
    selected.clear();
    updateSelection();
    node(node('select-all').disabled ? 'selection-clear' : 'select-all').focus();
  });
  node('selection-clear').addEventListener('click',()=>{
    selecting=false;
    selected.clear();
    updateSelection();
    const button=node('select-mode');
    button.disabled=node('select-all').disabled;
    (button.disabled ? node('library-view') : button).focus();
  });
  node('select-all').addEventListener('click',()=>{
    if (filteredCache.some(DashPure.isKeyphonePreview)) toast('Import local Phone previews to include them in the selection.');
    filteredCache.forEach(item=>{ if (!DashPure.isKeyphonePreview(item)) selected.add(item.id); });
    updateSelection();
  });
  node('selection-favorite').addEventListener('click',async event=>{event.currentTarget.disabled=true;await favorite([...selected],true);updateSelection();});
  node('selection-export').addEventListener('click',event=>exportItems(allItems.filter(item=>selected.has(item.id)),event.currentTarget));
  const trashDialog = node('library-trash-dialog'), trashNotice = node('library-trash-notice');
  const trashResult = node('library-trash-result'), openTrash = node('library-trash-open');
  const countFiles = count => count.toLocaleString() + (count === 1 ? ' file' : ' files');
  node('library-trash-dismiss').onclick = () => { trashNotice.hidden = true; };
  openTrash.onclick = () => {
    trashNotice.hidden = true;
    window.CleanupView?.openTrash();
  };
  node('library-trash-cancel').onclick = () => trashDialog.close();
  node('selection-trash').onclick = () => {
    if (!selected.size || movingToTrash) return;
    const ids = [...selected];
    node('library-trash-title').textContent = 'Move ' + countFiles(ids.length) + ' to Trash?';
    node('library-trash-scope').textContent = selectedOutsideView
      ? 'Includes ' + selectedOutsideView.toLocaleString() + ' outside this view.' : '';
    node('library-trash-confirm').onclick = () => {
      if (!trashDialog.open || movingToTrash) return;
      trashDialog.close();
      moveToTrash(ids);
    };
    trashDialog.showModal();
  };
  async function moveToTrash(ids) {
    movingToTrash = true;
    updateSelection();
    trashNotice.hidden = false;
    openTrash.hidden = node('library-trash-dismiss').hidden = true;
    trashResult.textContent = 'Moving ' + countFiles(ids.length) + ' to Trash…';
    trashNotice.scrollIntoView({ block: 'nearest' });
    try {
      const { moved, failed } = await requestJson('/api/cleanup/quarantine', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, reason: 'chosen' }), timeoutMs: 600000,
      });
      const done = new Set(ids);
      for (const failure of failed) done.delete(failure.id);
      if (moved !== done.size || moved + failed.length !== ids.length) throw Error('Some results are missing.');
      for (const id of done) selected.delete(id);
      trashResult.textContent = failed.length
        ? moved.toLocaleString() + ' of ' + ids.length.toLocaleString() + ' moved to Trash. ' +
          failed.length.toLocaleString() + ' failed. ' + (failed[0].error || '')
        : countFiles(moved) + ' moved to Trash.';
    } catch (error) {
      trashResult.textContent = 'Could not confirm the move. ' + error.message + ' Check Trash before trying again.';
    } finally {
      movingToTrash = false;
      if (!selected.size) selecting = false;
      openTrash.hidden = node('library-trash-dismiss').hidden = false;
      onRender();
      loadItems(true);
    }
  }
  document.querySelectorAll('[data-file-action]').forEach(button=>button.addEventListener('click',()=>window.FileActions?.run(button.dataset.fileAction,allItems.filter(item=>selected.has(item.id)),button)));
  node('export-matching').addEventListener('click',event=>exportItems(filteredCache,event.currentTarget));
  node('nav-favorites').addEventListener('click',()=>{clearAll();F.favorite=true;setView('media');render(allItems);});
  document.querySelector('[data-home]').addEventListener('click',event=>{event.preventDefault();setView('overview');});
  document.querySelectorAll('[data-settings-tab]').forEach(button=>button.addEventListener('click',()=>openSettingsTab(button.dataset.settingsTab)));
  document.querySelectorAll('.workspace-nav button,.sidebar-links button').forEach(button=>{
    button.setAttribute('aria-label',button.querySelector('span')?.textContent || button.textContent.trim());
    button.title=button.getAttribute('aria-label');
  });
  document.querySelectorAll('.layout-switch [data-layout]').forEach(button=>button.addEventListener('click',()=>savePreferences({uiLayout:button.dataset.layout})));
  els.search.addEventListener('input',()=>{if(currentView!=='media')setView('media');});
  // The Library's field filters the Library. On every other screen its place
  // in the top bar is a way in to Ask anything.
  node('ask-door')?.addEventListener('click',()=>{setView('search');if(window.Find)window.Find.focus(true);});
  document.addEventListener('keydown',event=>{
    if(!node('wizard').classList.contains('hidden') || !node('reels').classList.contains('hidden'))return;
    if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){event.preventDefault();closeSaveView();if(closeSettings()===false)return;if(!els.lightbox.classList.contains('hidden'))closeLightbox();queueMicrotask(()=>{if(currentView!=='search')setView('search');if(window.Find)window.Find.focus(true);});}
    if((event.ctrlKey||event.metaKey)&&event.key===','){event.preventDefault();closeSaveView();if(!els.lightbox.classList.contains('hidden'))closeLightbox();openSettingsTab('appearance');}
  });
  // Settings tabs: screen readers hear which tab is open, and the arrow keys
  // move between tabs. Whichever code opens a tab marks it 'active'; this
  // follows that mark instead of opening tabs itself.
  const settabs=node('settabs');
  const settingsTitle = node('settings-title');
  function showSettingsTitle() {
    const current = settabs.querySelector('button.active');
    if (current) settingsTitle.textContent = 'Settings / ' + current.textContent.trim();
  }
  settabs.addEventListener('click', () => queueMicrotask(showSettingsTitle));
  showSettingsTitle();
  if(settabs){
    const tabs=()=>[...settabs.querySelectorAll('button[data-t]')];
    const syncTabs=()=>tabs().forEach(tab=>{const on=tab.classList.contains('active');tab.setAttribute('aria-selected',String(on));tab.tabIndex=on?0:-1;});
    new MutationObserver(syncTabs).observe(settabs,{subtree:true,attributes:true,attributeFilter:['class']});syncTabs();
    settabs.addEventListener('keydown',event=>{
      const list=tabs().filter(tab=>!tab.hidden && !tab.disabled),at=list.indexOf(document.activeElement);if(at<0)return;
      const next={ArrowDown:at+1,ArrowRight:at+1,ArrowUp:at-1,ArrowLeft:at-1,Home:0,End:list.length-1}[event.key];
      if(next===undefined)return;
      event.preventDefault();const tab=list[(next+list.length)%list.length];tab.focus();tab.click();
    });
  }
  const overlays=['settings','lightbox','save-view-dialog','wizard','reels'].map(node).filter(Boolean);
  const syncModal=()=>{
    const open=overlays.some(el=>!el.classList.contains('hidden'));
    node('workspace-content').inert=open;document.querySelector('.app-sidebar').inert=open;
    document.body.classList.toggle('workspace-modal-open',open);
  };
  const overlayObserver=new MutationObserver(syncModal);
  overlays.forEach(el=>overlayObserver.observe(el,{attributes:true,attributeFilter:['class']}));syncModal();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change',()=>applyPreferences(preferences));
  node('workspace-date').textContent=new Date().toLocaleDateString([],{weekday:'short',day:'numeric',month:'long'});
  try{applyPreferences({...defaults,...JSON.parse(localStorage.getItem('whatsbackup-appearance')||'{}')});}catch(_){applyPreferences(defaults);}
  // app.js has already opened the start view remembered on this PC.
  const viewsAtStart = viewChanges;
  onView(currentView);   // the title for that view, which app.js could not set before this module existed
  let retryTimer = null, tries = 0, loadFailed = false;
  async function init(){
    clearTimeout(retryTimer);
    try {
      const [settings,data]=await Promise.all([requestJson('/api/settings'),requestJson('/api/library')]);
      loadFailed=false;applyPreferences(settings.settings);setLibrary(data);ready=true;
      window.noteSettingsRestored?.(settings.settings.settingsRestoredAt);
      // Only when the saved choice differs from what is already showing, and
      // nobody has moved since: opening the same view again loads its data twice.
      if(!tries && viewChanges===viewsAtStart && currentView!==preferences.uiStartView && !window.DashboardResume?.restoring())setView(preferences.uiStartView);
    }catch(error){
      if(!tries)toast('Some workspace preferences could not load: '+error.message);
      loadFailed=true;if(F.favorite)renderKeepingPlace(allItems);
      retryTimer=setTimeout(init,Math.min(60000,3000*2**tries++));
    }
  }
  const whenReady = init();
  return {toast,setLibrary,scheduleLocation,openLibraryFilters,refreshFileActions:updateSelection,dragIds,applyPreferences,savePreferences,onRender,onView,decorateTile,viewer,isFavorite:id=>favoriteIds.has(id),videoPreview:()=>preferences.uiVideoPreview&&!preferences.uiReduceMotion,ready:()=>ready,whenReady,load:init,loadFailed:()=>loadFailed,hasSelection:()=>selecting||selected.size>0};
})();

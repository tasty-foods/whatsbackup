'use strict';
window.ArchiveTools=(()=>{
  const $=id=>document.getElementById(id),post=(url,body={})=>requestJson(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const toast=message=>Workspace.toast(message);
  function fileType(rec) {
    if (FilePreviews.isRecording(rec)) return 'audio';
    const format = PreviewFormat.of(rec);
    if (format === 'sheet') return 'sheets';
    if (format === 'file' && /\.doc$/i.test(LibraryOrder.filename(rec))) return 'text';
    return ['pdf', 'text', 'audio'].includes(format) ? format : 'other';
  }
  const files=document.createElement('section');files.id='document-file-tools';files.className='archive-tool-card hidden';files.setAttribute('aria-label','Document tools');
  files.innerHTML='<label>File type <select class="txt" id="document-type"><option value="">All files</option><option value="pdf">PDF</option><option value="sheets">Spreadsheets</option><option value="text">Text &amp; documents</option><option value="audio">Audio</option><option value="other">Other files</option></select></label><button class="btn small" id="documents-capture">Capture settings</button>';
  document.getElementById('media-toolbar').after(files);
  $('document-type').onchange = event => {
    F.fileType = event.target.value;
    if (incompatibleFileFilters()) F.exact = $('f-exact').value = '';
    render(allItems);
  };
  $('documents-capture').onclick=()=>openSettingsTab('capture');
  const gmailLink=document.createElement('button');gmailLink.className='btn small';gmailLink.textContent='Gmail attachments';gmailLink.onclick=()=>{openSettingsTab('connection');window.Connections?.jumpTo('Gmail');};files.append(gmailLink);

  const cloud = document.createElement('section');
  cloud.className = 'sec';
  cloud.id = 'cloud-layout-tools';
  cloud.innerHTML = `<h3 class="sec-title">Cloud folders and filenames</h3>
    <label>Save new cloud copies by <select class="txt" id="cloud-layout">
      <option value="content">Content and subject</option>
      <option value="source-date">Source, month and file type</option>
      <option value="flat">Images, Videos and Files</option>
    </select></label>
    <p class="muted small" id="cloud-layout-hint">Subject folders and filenames use saved descriptions, document text, transcripts and original names.</p>
    <div class="row wrap">
      <button class="btn" id="cloud-organize-preview">Preview existing files</button>
      <button class="btn primary hidden" id="cloud-organize-start">Apply these moves</button>
      <button class="btn hidden" id="cloud-organize-stop">Stop organizing</button>
      <button class="btn hidden" id="cloud-organize-undo">Undo folder changes</button>
    </div>
    <p id="cloud-organize-preview-result" class="muted small" role="status"></p>
    <div id="cloud-path-examples"></div>
    <p id="cloud-organize-status" class="muted small" role="status"></p>`;
  $('set-cloudRoot').closest('.sec').after(cloud);
  const layout = $('cloud-layout'), previewButton = $('cloud-organize-preview');
  const applyButton = $('cloud-organize-start'), resultText = $('cloud-organize-preview-result');
  let plan = null, preparing = false, acting = false, running = false;
  function updateControls() {
    previewButton.disabled = preparing || acting || running;
    applyButton.disabled = acting || running;
    layout.disabled = preparing || acting || running;
    $('cloud-layout-hint').hidden = layout.value !== 'content';
  }
  function clearPlan() {
    plan = null;
    applyButton.classList.add('hidden');
    resultText.textContent = '';
    $('cloud-path-examples').replaceChildren();
  }
  function showExamples(examples, root) {
    const rows = document.createElement('dl');
    rows.className = 'cloud-path-list';
    for (const example of examples) {
      for (const [label, file] of [['Current', example.from], ['Proposed', example.to]]) {
        const key = document.createElement('dt'), value = document.createElement('dd');
        key.textContent = label;
        const prefix = root && root.replace(/[\\/]+$/, '') + (file.includes('\\') ? '\\' : '/');
        value.textContent = prefix && file.toLowerCase().startsWith(prefix.toLowerCase()) ? file.slice(prefix.length) : file;
        value.title = file;
        rows.append(key, value);
      }
    }
    $('cloud-path-examples').replaceChildren(rows);
  }
  layout.onchange = async () => {
    clearPlan();
    acting = true;
    updateControls();
    try { await post('/api/settings', { cloudLayout: layout.value }); toast('Folder layout saved for new cloud copies.'); }
    catch (error) { toast(error.message); await loadCloudOptions(); }
    finally { acting = false; updateControls(); }
  };
  previewButton.onclick = async () => {
    clearPlan();
    preparing = true;
    resultText.textContent = 'Checking existing cloud copies…';
    updateControls();
    try {
      plan = await post('/api/backup/organize/preview', { layout: layout.value });
      const skipped = plan.conflicts ? ` · ${plan.conflicts} conflicting or shared paths skipped` : '';
      resultText.textContent = plan.count
        ? `${plan.count.toLocaleString()} file${plan.count === 1 ? '' : 's'} ready to move${skipped}. Completed moves can be undone.`
        : `No files to move${skipped}.`;
      if (plan.examples?.length) showExamples(plan.examples, plan.root);
      applyButton.classList.toggle('hidden', !plan.count);
    } catch (error) { clearPlan(); resultText.textContent = error.message; }
    finally { preparing = false; updateControls(); }
  };
  for (const action of ['start', 'stop', 'undo']) {
    $('cloud-organize-' + action).onclick = async () => {
      if (acting || (action === 'start' && !plan)) return;
      acting = true;
      updateControls();
      try {
        const body = action === 'start' ? { layout: layout.value, previewId: plan.previewId } : {};
        await post('/api/backup/organize/' + action, body);
        clearPlan();
        await refreshCloud();
      } catch (error) { clearPlan(); resultText.textContent = error.message; }
      finally { acting = false; updateControls(); }
    };
  }
  async function refreshCloud() {
    try {
      const status = await requestJson('/api/backup/organize/status');
      running = status.running;
      $('cloud-organize-status').textContent = running && status.total
        ? `${status.done} of ${status.total} files moved${status.failed ? ' · ' + status.failed + ' left in place' : ''}`
        : status.message;
      $('cloud-organize-stop').classList.toggle('hidden', !running);
      $('cloud-organize-undo').classList.toggle('hidden', !status.canUndo || running);
      updateControls();
    } catch (_) {}
  }

  const exact=document.createElement('section');exact.className='archive-tool-card';exact.setAttribute('aria-label','Exact duplicate finder');exact.innerHTML='<div><b>Find identical copies, including documents.</b><p>Compare complete file contents. One original stays; selected extra copies go to Set aside first, where they can be restored.</p></div><div class="row wrap"><button class="btn primary" id="duplicates-scan">Find exact duplicates</button><button class="btn hidden" id="duplicates-stop">Stop scan</button></div><p id="duplicates-progress" role="status" class="muted small">No full-content scan has run yet.</p>';
  document.querySelector('#view-cleanup .cl-head').after(exact);
  let wasScanning=false, lastFinish=0, lookedAt=0;
  $('duplicates-scan').onclick=async()=>{try{const r=await post('/api/cleanup/exact/scan');if(r.error)throw Error(r.error);await refreshDuplicates();}catch(e){toast(e.message);}};
  $('duplicates-stop').onclick=async()=>{try{await post('/api/cleanup/exact/stop');await refreshDuplicates();}catch(e){toast(e.message);}};
  async function refreshDuplicates(){lookedAt=Date.now();try{const s=await requestJson('/api/cleanup/exact');$('duplicates-scan').disabled=s.running;$('duplicates-stop').classList.toggle('hidden',!s.running);$('duplicates-progress').textContent=s.running?`Reading ${s.processed||0} of ${s.total||0} files…`:s.phase==='idle'?'Automatic scan pending. Start now to check sooner.':`Last scan: ${s.groups?.length||0} ${s.groups?.length===1?'group':'groups'} of identical files${s.cancelled?' · scan stopped':''}. Review extra copies below.`;if(!s.running && (wasScanning || (s.finishedAt && lastFinish!==s.finishedAt))){lastFinish=s.finishedAt;$('cl-refresh').click();}wasScanning=s.running;}catch(_) {lookedAt=0;}}
  const loadCloudOptions=async()=>{try{const s=await requestJson('/api/settings');if (layout.value !== s.settings.cloudLayout) clearPlan(); layout.value = s.settings.cloudLayout || 'content'; updateControls();}catch(_) {}};
  const storagePane = document.querySelector('[data-pane="storage"]');
  function storageVisible() { return !$('settings').classList.contains('hidden') && !storagePane.classList.contains('hidden'); }
  $('open-settings').addEventListener('click', () => { if (storageVisible()) { loadCloudOptions(); refreshCloud(); } });
  document.querySelector('#settabs [data-t="storage"]').addEventListener('click', () => { loadCloudOptions(); refreshCloud(); });
  // The answer holds every group found: ask often only while a scan runs.
  pollWhenVisible(() => { if(wasScanning||(currentView==='cleanup'&&Date.now()-lookedAt>=30000))refreshDuplicates();if(storageVisible())refreshCloud(); }, 2500);
  return {fileType};
})();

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
  const nav=document.createElement('button');nav.id='nav-documents';nav.dataset.v='documents';nav.innerHTML='<span aria-hidden="true">▤</span><span>Documents &amp; files</span>';nav.setAttribute('aria-label','Documents & files');
  document.querySelector('#viewtoggle [data-v="media"]').after(nav);
  const files=document.createElement('section');files.id='document-file-tools';files.className='archive-tool-card hidden';files.setAttribute('aria-label','Document tools');
  files.innerHTML='<label>File type <select class="txt" id="document-type"><option value="">All files</option><option value="pdf">PDF</option><option value="sheets">Spreadsheets</option><option value="text">Text &amp; documents</option><option value="audio">Audio</option><option value="other">Other files</option></select></label><button class="btn small" id="documents-capture">Capture settings</button>';
  document.getElementById('media-toolbar').after(files);
  $('document-type').onchange=event=>{F.fileType=event.target.value;render(allItems);};$('documents-capture').onclick=()=>openSettingsTab('capture');
  const gmailLink=document.createElement('button');gmailLink.className='btn small';gmailLink.textContent='Gmail attachments';gmailLink.onclick=()=>{openSettingsTab('connection');requestAnimationFrame(()=>$('gmail-sec')?.scrollIntoView({block:'start'}));};files.append(gmailLink);

  const cloud=document.createElement('section');cloud.className='sec';cloud.id='cloud-layout-tools';cloud.innerHTML='<div class="sec-title">Folders that make sense</div><p class="muted small">Group cloud copies by source, month and file type: Gmail / 2026-10 / Documents. Existing flat folders stay readable.</p><label>Save new cloud copies in <select class="txt" id="cloud-layout"><option value="source-date">Source → month → file type</option><option value="flat">Flat Images / Videos / Files folders</option></select></label><div class="row wrap"><button class="btn" id="cloud-organize-preview">Preview existing-file organization</button><button class="btn hidden" id="cloud-organize-start">Organize existing files</button><button class="btn hidden" id="cloud-organize-stop">Stop organizing</button><button class="btn hidden" id="cloud-organize-undo">Undo folder changes</button></div><p id="cloud-organize-preview-result" class="muted small" role="status"></p><p id="cloud-organize-status" class="muted small" role="status"></p>';
  document.querySelector('[data-pane="storage"]').prepend(cloud);
  $('cloud-layout').onchange=async event=>{try{await post('/api/settings',{cloudLayout:event.target.value});toast('Cloud folder layout saved.');}catch(e){toast(e.message);}};
  $('cloud-organize-preview').onclick=async()=>{const button=$('cloud-organize-preview');button.disabled=true;try{const p=await post('/api/backup/organize/preview');$('cloud-organize-preview-result').textContent=`${p.count} files can move into source/month/type folders. ${p.conflicts} conflicts or shared paths will be left in place. You can undo completed folder moves.`;$('cloud-organize-start').classList.toggle('hidden',!p.count);}catch(e){toast(e.message);}finally{button.disabled=false;}};
  for(const action of ['start','stop','undo'])$('cloud-organize-'+action).onclick=async()=>{try{const result=await post('/api/backup/organize/'+action);if(result.error)throw Error(result.error);$('cloud-organize-start').classList.add('hidden');await refreshCloud();}catch(e){toast(e.message);}};
  async function refreshCloud(){try{const s=await requestJson('/api/backup/organize/status');$('cloud-organize-status').textContent=s.running&&s.total?`${s.done} of ${s.total} files ${s.failed?' · '+s.failed+' left in place':''}`:s.message;$('cloud-organize-stop').classList.toggle('hidden',!s.running);$('cloud-organize-stop').title='Finishes the current verified file before stopping.';$('cloud-organize-undo').classList.toggle('hidden',!s.canUndo||s.running);$('cloud-organize-preview').disabled=s.running;}catch(_) {}}

  const exact=document.createElement('section');exact.className='archive-tool-card';exact.setAttribute('aria-label','Exact duplicate finder');exact.innerHTML='<div><b>Find identical copies, including documents.</b><p>Compare complete file contents. One original stays; selected extra copies go to Set aside first, where they can be restored.</p></div><div class="row wrap"><button class="btn primary" id="duplicates-scan">Find exact duplicates</button><button class="btn hidden" id="duplicates-stop">Stop scan</button></div><p id="duplicates-progress" role="status" class="muted small">No full-content scan has run yet.</p>';
  document.querySelector('#view-cleanup .cl-head').after(exact);
  let wasScanning=false;
  $('duplicates-scan').onclick=async()=>{try{const r=await post('/api/cleanup/exact/scan');if(r.error)throw Error(r.error);await refreshDuplicates();}catch(e){toast(e.message);}};
  $('duplicates-stop').onclick=async()=>{try{await post('/api/cleanup/exact/stop');await refreshDuplicates();}catch(e){toast(e.message);}};
  async function refreshDuplicates(){try{const s=await requestJson('/api/cleanup/exact');$('duplicates-scan').disabled=s.running;$('duplicates-stop').classList.toggle('hidden',!s.running);$('duplicates-progress').textContent=s.running?`Reading ${s.processed||0} of ${s.total||0} files…`:s.phase==='idle'?'Choose Find exact duplicates to compare complete files.':`Last scan: ${s.groups?.length||0} ${s.groups?.length===1?'group':'groups'} of identical files${s.cancelled?' · scan stopped':''}. Review extra copies below.`;if(wasScanning&&!s.running)$('cl-refresh').click();wasScanning=s.running;}catch(_) {}}
  const loadCloudOptions=async()=>{try{const s=await requestJson('/api/settings');$('cloud-layout').value=s.settings.cloudLayout||'source-date';}catch(_) {}};
  const storagePane = document.querySelector('[data-pane="storage"]');
  function storageVisible() { return !$('settings').classList.contains('hidden') && !storagePane.classList.contains('hidden'); }
  $('open-settings').addEventListener('click', () => { if (storageVisible()) { loadCloudOptions(); refreshCloud(); } });
  document.querySelector('#settabs [data-t="storage"]').addEventListener('click', () => { loadCloudOptions(); refreshCloud(); });
  pollWhenVisible(() => { if(currentView==='cleanup'||wasScanning)refreshDuplicates();if(storageVisible())refreshCloud(); }, 2500);
  return {fileType};
})();

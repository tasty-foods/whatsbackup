/* Search • Desktop status, source evidence, and local image tools. */
window.ArchiveDesk = (() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const esc = x => escapeHtml(String(x ?? ''));
  const num = n => Number(n).toLocaleString();
  const date = ts => ts ? new Date(ts).toLocaleDateString([], {month:'short',day:'numeric',year:'numeric'}) : '';
  const time = ts => ts ? new Date(ts).toLocaleString([], {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}) : '';
  // The menu and Settings share the saved option list and one writer.
  const palettes=$('desk-palettes');
  for (const option of $('set-uiTheme').options) {
    const choice=document.createElement('button');
    choice.type='button';choice.dataset.mode=option.value;choice.textContent=option.text;
    choice.onclick=()=>{
      palettes.hidePopover();
      Workspace.savePreferences({uiTheme:option.value});
    };
    palettes.append(choice);
  }
  palettes.addEventListener('beforetoggle',event=>{
    if (event.newState!=='open') return;
    for (const el of palettes.querySelectorAll('button')) el.setAttribute('aria-pressed',String(el.dataset.mode===document.documentElement.dataset.palette));
  });
  const icons = {
    google:'<g stroke="none"><path fill="#ffcb45" d="M12 12H2a5 5 0 0 1 10 0"/><path fill="#f7665d" d="M12 12V2a5 5 0 0 1 0 10"/><path fill="#5795fb" d="M12 12h10a5 5 0 0 1-10 0"/><path fill="#47ce8c" d="M12 12v10a5 5 0 0 1 0-10"/></g>',
    gmail:'<rect x="2" y="4" width="20" height="16" rx="3"/><path d="m3 6 9 7 9-7"/>',
    pcloudsource:'<path d="M7 19a5 5 0 0 1-1-10 6 6 0 0 1 11.9 1A4.5 4.5 0 0 1 18 19Z"/><path d="M12 9v7m-3-3 3 3 3-3"/>',
    photofolder:'<path d="M2 5h8l2 3h10v12H2Z"/><circle cx="12" cy="14" r="3"/>',
    googledrive:'<path d="M9 3h6l7 12-3 6H5l-3-6zM5 21l7-13m-3-5 7 12m-14 0h20"/>',
    dropbox:'<path d="m2 7 5-3 5 3-5 3zm10 0 5-3 5 3-5 3zM2 13l5-3 5 3-5 3zm10 0 5-3 5 3-5 3zm-5 5 5-3 5 3-5 3z"/>',
    pcloud:'<path d="M7 19a5 5 0 0 1-1-10 6 6 0 0 1 11.9 1A4.5 4.5 0 0 1 18 19Z"/><path d="m10 15 5-5m-4 0h4v4"/>',
    local:'<path d="M3 13 6 5h12l3 8"/><rect x="3" y="13" width="18" height="6" rx="1.5"/><path d="M6 16h.1M9 16h.1"/>',
    backup:'<path d="M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v6l4 2"/>',
    photo:'<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="9" r="1.6"/><path d="m4 17 4-4 4 4 5-6 4 4"/>',
    video:'<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m10 9 5 3-5 3z"/>',
    open:'<path d="M13 4h7v7m0-7L9 15m1-10H5v14h14v-5"/>',
    chat:'<path d="M5 18a9 8 0 1 1 5 2l-7 1zM8 10h8m-8 4h5"/>',
    voice:'<path d="M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4"/>',
    scan:'<path d="M3 9V4h5m8 0h5v5M3 15v5h5m8 0h5v-5M2 12h20"/>',
    download:'<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>',
    copy:'<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M5 16H3V3h13v2"/>',
    crop:'<path d="M6 2v16h16M2 6h16v16"/>',
    vector:'<path d="m3 3 13 4 3 9-3 3-9-3zM3 3l7 7m10 5-5 5"/><circle cx="11" cy="11" r="1.5"/>',
    go:'<path d="M4 12h16m-6-6 6 6-6 6"/>',
    layers:'<path d="m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5"/>'
  };
  const icon = k => '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+icons[k]+'</svg>';
  const heading = (key, text) => '<h3>'+icon(key)+esc(text)+'</h3>';
  const btn = (cmd,label,i,extra='') => '<button type="button" class="btn small" data-desk="'+cmd+'" '+extra+'>'+(i?icon(i):'')+esc(label)+'</button>';
  const settings = (tab, source) => {
    openSettingsTab(tab);
    if (tab === 'connection' && source) window.Connections?.jumpTo(source);
  };
  const intro = $('desk-intro'), result = $('desk-answer'), services = $('desk-services');
  let facts, revision, lastCheck=0, flight, identityName='', recent=[], actions=[], active=null, blobUrl, job;
  const ago = ts => {
    if (!ts) return 'No backup yet';
    const mins=Math.max(0,Math.floor((Date.now()-ts)/60000));
    return mins < 1 ? 'Just now' : mins<60 ? mins+' min ago' : mins<1440 ? Math.floor(mins/60)+' h ago' : date(ts);
  };
  function identity(s) {
    if (s.conversations && s.conversations.messages !== messageCount) {
      messageCount = s.conversations.messages;
      pictures();
    }
    const name=s.me || 'My archive';
    if (identityName !== name) {
      identityName=name;
      const button=$('desk-profile');
      button.hidden=!s.me;
      button.querySelector('b').textContent=s.me ? name.split(/\s+/).slice(0,2).map(w=>w[0]).join('').toUpperCase() : 'WB';
      button.querySelector('span').textContent=name;
      button.title=name+' · Connections';
    }
    if (revision!==s.catalogRevision || Date.now()-lastCheck>60000) {
      revision=s.catalogRevision;
      refresh();
    }
  }
  function service(s, detail=false) {
    const count=s.count!=null && s.count>0 ? num(s.count)+' '+s.unit : '';
    return '<button type="button" class="desk-service '+esc(s.state)+'" data-service="'+esc(s.tab)+'" data-provider="'+esc(s.name)+'" title="'+esc(s.detail+' '+count)+'">'+icon(s.id)
      +'<span><b>'+esc(s.name)+'</b><small>'+esc(s.label)+(count?'<em> · '+esc(count)+'</em>':'')+'</small>'
      +(detail?'<span>'+esc(s.detail)+'</span>':'')+'</span></button>';
  }
  async function pcloud(list, verify) {
    const cloud=list?.find(s=>s.id==='pcloud');
    if (!cloud || !window.desktop?.pcloudLinks) return;
    const account=await window.desktop.pcloudLinks(verify?'check':'state').catch(()=>null);
    const ok=account?.verified && account.connected;
    const missing=account?.connected===false && !account.error;
    const label=ok?'Connected':missing?'Not connected':account?.connected?'Sign-in saved':'Unverified';
    cloud.detail += ' Sharing links · ' + label + '.';
  }
  function header() {
    const backup=facts.backup;
    const activity=backup.archiveRunning?'Copying…':backup.archiveFailed?'Check backup':ago(facts.lastBackupAt);
    services.innerHTML=facts.services.map(s=>service(s)).join('')
      +'<button type="button" class="desk-service last-backup" data-service="storage" title="Conversation and index backup · '+esc(time(facts.lastBackupAt)||'No completed copy')+'">'+icon('backup')+'<span><b>Last backup</b><small>'+esc(activity)+'</small></span></button>';
  }
  function refresh() {
    if (flight || document.hidden) return;
    lastCheck=Date.now();
    flight=requestJson('/api/find/connections',{timeoutMs:12000}).then(async data=>{
      await pcloud(data.services,false);
      facts=data;
      header();
      if (!intro.hidden) pictures();
    }).catch(()=>{facts=null;services.innerHTML='<button type="button" class="btn small" data-retry>Retry connection status</button>';})
      .finally(()=>{flight=null;});
  }
  $('connection-list').addEventListener('toggle', event => {
    if (event.newState === 'open') refresh();
  });
  $('connection-list').addEventListener('click',event=>{
    if (event.target.closest('[data-service],[data-settings-tab]')) {
      $('connection-list').hidePopover();
      $('connection-button').focus({preventScroll:true});
    }
  },true);
  services.addEventListener('click',e=>{
    const button=e.target.closest('button');
    if (button?.dataset.service) settings(button.dataset.service, button.dataset.provider);
    if (button?.hasAttribute('data-retry')) refresh();
  });
  document.addEventListener('visibilitychange',()=>{if (!document.hidden) refresh();});
  window.desktop?.onNotification?.(target=>Promise.resolve(window.Workspace?.whenReady).then(()=>{
    if (['media','convo','status'].includes(target)) setView(target);
    else if (['storage','connection','ai'].includes(target)) settings(target);
  }));

  function bar(a,b) {
    return '<div class="desk-track"><i style="width:'+Math.max(0,Math.min(100,b?100*a/b:0))+'%"></i></div>';
  }
  function activityChart() {
    const points=facts?.activity || [];
    const max=Math.max(0,...points.map(p=>Math.max(p.photos,p.copies)));
    if (!max) return '';
    const sum=k=>points.reduce((n,p)=>n+p[k],0);
    // Join hourly readings without overshoot. Each dot is an observed count.
    const line=(key,colour)=>{
      const pts=points.map((p,i)=>[4+i*212/(points.length-1),53-47*p[key]/max]);
      let path='M'+pts[0];
      for(let i=1;i<pts.length;i++){
        const [x,y]=pts[i], [prevX,prevY]=pts[i-1], mid=(prevX+x)/2;
        path+=' C'+mid+','+prevY+' '+mid+','+y+' '+x+','+y;
      }
      return '<g fill="'+colour+'"><path opacity=".09" d="'+path+' V55 H4 Z"/><path fill="none" stroke="'+colour+'" stroke-width="2" d="'+path+'"/>'
        +pts.map(([x,y])=>'<circle r="2.4" cx="'+x+'" cy="'+y+'"/>').join('')+'</g>';
    };
    const title=points.map(p=>time(p.at)+' · '+p.photos+' imported, '+p.copies+' copied').join('\n');
    return '<div class="desk-chart" title="'+esc(title)+'">'+(points.length>1?'<svg viewBox="0 0 220 58" aria-hidden="true">'+line('photos','var(--src-gemini)')+line('copies','var(--accent)')+'</svg>':'')
      +'<small>Since '+esc(time(points[0].at))+'</small><span>Google Photos · '+num(sum('photos'))+' imported</span><span>Backup folder · '+num(sum('copies'))+' copied</span></div>';
  }
  function copies() {
    const b=facts?.backup;
    if (!b) return '<p>Open storage to check your copies.</p>';
    const done=b.running?b.done:b.copied;
    const text=b.running?num(done)+' of '+num(b.total)+' checked':b.lastSweepAt?num(done)+' copied · '+num(b.failed)+' failed':'No media check this session';
    return (activityChart() || '<div class="desk-route" aria-hidden="true">'+icon('local')+'<i></i>'+icon('backup')+'<i></i>'+icon('pcloud')+'</div>')+'<p>'+esc(text)+'</p>'+(b.total && (b.running || done || b.failed) ? bar(done,b.running?b.total:done+b.failed):'')
      +'<small>'+esc(b.running?'Copying media…':b.lastSweepAt?'Media check · '+time(b.lastSweepAt):'Archive backup · '+ago(facts.lastBackupAt))+'</small>';
  }
  const shortcuts = [['image','photo','Photos'],['video','video','Videos'],['document','layers','Documents'],['voice','voice','Voice notes'],['audio','voice','Audio']];
  let messageCount, lastItems;
  function pictures(force=false) {
    const strip = $('desk-strip');
    if (intro.hidden || !strip) return;
    // File and message counts arrive separately. Only offer a destination
    // when its contents are available, including after the first import.
    let rows = recent;
    if (lastItems !== allItems) {
      lastItems = allItems;
      rows = [];
      const kinds = new Set();
      for (const r of allItems) {
        if (r.purged || DashPure.isKeyphonePreview(r)) continue;
        kinds.add(r.kind);
        if (rows.length < 5) rows.push(r);
      }
      for (const button of intro.querySelectorAll('[data-browse]')) {
        button.hidden = !kinds.has(button.dataset.browse);
      }
    }
    $('desk-empty').hidden = !listLoaded || rows.length > 0 || messageCount !== 0;
    intro.querySelector('[data-desk="conversations"]').hidden = !!rows.length || !messageCount;
    if (!force && rows.length===recent.length && rows.every((r,i)=>recent[i]===r)) return;
    recent=rows;
    strip.innerHTML=rows.map((r,i)=>{
      const title=esc(r.caption || libraryTitle(r) || r.filename || r.kind);
      const visual=QuickPreview.visual(r);
      const image=visual ? '<img loading="lazy" decoding="async" src="/api/thumbnail/'+encodeURIComponent(r.id)+'" alt="">' : '';
      const mark=visual?'photo':['audio','voice'].includes(r.kind)?'voice':'layers';
      return '<button type="button" data-recent="'+i+'" data-preview-id="'+esc(r.id)+'" title="'+title+'"><span class="recent-art">'+icon(mark)+image+'</span><strong>'+title+'</strong><small>'+esc(r.chat || date(r.ts))+'</small></button>';
    }).join('');
    strip.querySelectorAll('[data-recent]').forEach(button=>window.FileActions.enableDrag(button, rows[button.dataset.recent]));
    strip.closest('section').hidden=!rows.length;
  }
  intro.addEventListener('error',e=>{ if (e.target.matches('#desk-strip img')) e.target.remove(); },true);
  intro.addEventListener('click',e=>{
    const d=e.target.closest('button')?.dataset;
    if (d?.recent!=null && recent[d.recent]) openLightbox(recent[d.recent]);
    if (d?.desk==='sources') settings('connection');
    if (d?.desk==='conversations') setView('convo');
    if (d?.desk==='library') Workspace.openLibraryFilters({});
    if (d?.browse) Workspace.openLibraryFilters({exact:d.browse});
  });
  function start(info) {
    reset();
    intro.hidden=false;
    messageCount = lastStateSeen?.conversations?.messages ?? info?.counts?.messages;
    intro.innerHTML='<div id="desk-empty" hidden>'+icon('layers')+'<h3>Add your first messages or files</h3>'+btn('sources','Choose a source','go')+'</div>'
      +'<div class="browse-types">'+shortcuts.map(([kind,key,label])=>'<button type="button" data-browse="'+kind+'">'+icon(key)+label+'</button>').join('')+btn('conversations','Open conversations','chat')+'</div>'
      +'<section class="desk-recent"><header><h3>Recently saved</h3>'+btn('library','Open Library','go')+'</header><div id="desk-strip"></div></section>';
    pictures(true);
  }
  function clearImage() {
    job?.abort(); job=null;
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    blobUrl=null; active=null;
  }
  function reset() {
    clearImage();
    intro.hidden=true;
    lastItems=null;
    result.onclick=null;
    result.replaceChildren();
    actions=[];
  }
  async function interpret(q,ai,signal) {
    const response=await fetch('/api/find/assistant',{method:'POST',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({q,ai})});
    if (!response.ok) throw Error('Could not check this request. Please try again.');
    const answer=await response.json();
    return answer;
  }
  async function verify(answer,signal) {
    const ids=answer.services.map(s=>s.id);
    const [other]=await Promise.all([
      ids.some(id=>id!=='pcloud') ? fetch('/api/find/verify',{method:'POST',signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({ids})}).then(r=>r.json()) : null,
      pcloud(answer.services,true),
    ]);
    if (other) answer.services=answer.services.map(item=>item.id==='pcloud'?item:other.services?.find(s=>s.id===item.id)||{...item,state:'unknown',label:'Unverified',detail:'The connection check did not finish. Try again.'});
    if (!signal.aborted && answer.services?.length && facts) {
      facts.services=facts.services.map(s=>answer.services.find(a=>a.id===s.id)||s);
      header();
    }
    return answer;
  }
  function commandPanel(reply) {
    actions=reply?.actions || [];
    if (!reply || !(reply.answer || reply.services?.length || actions.length)) return '';
    return '<section class="desk-panel desk-reply">'+heading(reply.services?.length?'pcloud':'chat',reply.services?.length?'Connection status':'WhatsBackUp')
      +(reply.answer?'<p dir="auto">'+esc(reply.answer)+'</p>':'')
      + (reply.services||[]).map(s=>service(s,true)).join('')
      +'<div class="desk-actions">'+actions.map((a,i)=>btn('action',a.label, ['setting','view'].includes(a.type)?null:'open','data-index="'+i+'"')).join('')+'</div>'
      +'<div class="desk-feedback" role="status"></div></section>';
  }
  async function runAction(button) {
    const a=actions[button.dataset.index];
    if (!a) return;
    if (a.type==='settings') return settings(a.tab);
    if (a.type==='open') return setView(a.view);
    if (!['setting','view'].includes(a.type)) return;
    const note=button.closest('section').querySelector('.desk-feedback');
    const text=a.type==='view'?'Save “'+a.name+'” in your Library?':a.label+'?';
    if (!window.confirm(text)) return;
    button.disabled=true;
    const post=(url,data)=>requestJson(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
    try {
      if (a.type==='view') {
        const data=await post('/api/library/views',{name:a.name,filters:a.filters});
        Workspace.setLibrary(data);
        note.textContent='Saved “'+a.name+'” in the sidebar.';
      } else {
        const current=await requestJson('/api/settings');
        if (current.settings[a.key]!==a.current) throw Error('That setting changed. Ask again to review it.');
        const data=await post('/api/settings',{[a.key]:a.value});
        if (data.settings?.[a.key]!==a.value || data.rejected?.length) throw Error('Could not save this setting.');
        Workspace.applyPreferences(data.settings);
        note.textContent=data.restartRequired?'Saved. Restart WhatsBackUp to apply it.':'Saved.';
      }
      button.textContent='Saved';
    } catch (error) { note.textContent=error.message; button.disabled=false; }
  }

  const thumb = id => '/api/thumbnail/'+encodeURIComponent(id);
  const visual = it => it?.picture ?? (it?.type==='image' || (it?.type==='document' && /^image\//.test(it.record?.mimetype)));
  function detail(it) {
    return [it.record?.chat||it.chat, date(it.ts||it.record?.ts)].filter(Boolean).join(' · ');
  }
  // The display grid frames the real image. It is never baked into an export.
  const prism=(()=>{
    const edges=[];
    for (let i=1;i<7;i++) {
      const x=135*i/7, y=39*i/7;
      edges.push('M'+(15+x)+' '+(46-y)+'v154l135 39 M'+(285-x)+' '+(46-y)+'v154l-135 39');
    }
    return '<svg class="desk-prism" viewBox="0 0 300 246" fill="none" stroke="currentColor" aria-hidden="true"><path opacity=".24" d="'+edges.join(' ')+'"/><path opacity=".6" d="M15 46 150 7 285 46V200L150 239 15 200ZM15 200 150 161 285 200M150 7V161M15 46 150 85 285 46M150 85V239"/></svg>';
  })();
  const threads=Array.from({length:22},(_,i)=>'<path d="M-5 '+(6+i*2.3)+' C 52 '+(i*4.6)+' 75 '+(85-i*4)+' 124 38 S 185 '+(9+i*3)+' 249 '+(8+i*2)+'" opacity="'+(0.17+Math.cos(i)*.08)+'"/>').join('');
  const scanField='<svg aria-hidden="true" class="desk-field" viewBox="0 0 240 66" fill="none" stroke="currentColor">'+threads+'<circle cx="124" cy="38" r="3" fill="currentColor"/></svg>';
  function mediaCard(it,s,reply) {
    const original=it.record;
    const title=it.verified?(s.plan?.visual==='logo'?'Logo found':'Verified picture'):s.similar?'Closest picture':s.plan?.visual==='logo'?'Logo preview':'Best picture';
    const controls=btn('download','Download PNG','download')+btn('copy','Copy image','copy')+btn('svg','Trace SVG','vector','title="Trace simple flat colours. Complex artwork may need the PNG instead."');
    return '<section class="desk-panel desk-hero"><header>'+heading('photo',title)+'<small>'+esc(detail(it))+'</small></header>'
      +reply+'<div class="desk-canvas'+(s.plan?.visual==='logo'?' logo-stage':'')+'">'+prism+'<img id="desk-preview" alt="'+esc(original.docName||original.caption||original.filename)+'" src="'+thumb(it.id)+'"><div id="desk-region" hidden></div></div>'
      +'<div class="desk-caption"><bdi>'+esc(original.docName||original.caption||original.filename)+'</bdi><span id="desk-dimensions"></span></div>'
      +'<p role="status" id="desk-note">Loading image…</p>'
      +'<div class="desk-actions"><div class="desk-downloads">'+controls+'</div>'+btn('cut','Isolate logo','scan')+btn('crop','Crop','crop')+btn('reset','Original')+btn('view','Open file','open')+'</div>'
      +'<div id="desk-adjust" hidden><p>Drag over the part to keep, or enter percentages.</p><div class="desk-actions">'+['Left','Top','Width','Height'].map((label,i)=>'<label>'+label+' %<input type="number" min="'+(i<2?0:1)+'" max="100" value="'+(i<2?0:100)+'" step="any" aria-label="'+label+' percent"></label>').join('')+btn('apply','Crop & isolate')+btn('keep','Crop only')+btn('cancel','Cancel')+'</div></div></section>';
  }
  function context(it,s) {
    const msg=it.context || (s.groups.message||[]).find(m=>m.chatId && m.chatId===it.source?.chatId);
    return '<section class="desk-panel">'+heading('chat','Where it was found')
      +'<div class="desk-origin"><img src="'+thumb(it.id)+'" alt=""><div><bdi>'+esc(it.source?.chat||it.record.chat||it.record.source||'Library')+'</bdi><small>'+esc(time(it.source?.ts||it.record.ts))+'</small></div></div>'
      +(msg?.snippet?'<blockquote dir="auto">'+esc(msg.snippet.replace(/\[\[|\]\]/g,''))+'</blockquote>':'')
      +'<p>'+esc(it.indexed===false?'Unindexed attachment':it.evidence||'Saved attachment')+'</p>'
      +(it.source?.chatId?btn('message','Show original message','open'):btn('view','Open original file','open'))+'</section>';
  }
  function voice(s) {
    const hit=s.groups.audio?.[0];
    if (!hit) return '';
    const rec=hit.record;
    const player=/^\/media\/files\/[^/]+$/.test(rec?.serve||'') ? '<canvas class="desk-wave" width="320" height="65" aria-hidden="true" hidden></canvas><audio controls preload="none" src="'+esc(rec.serve)+'"></audio>':'';
    return '<section class="desk-panel">'+heading('voice','Voice notes')+'<small>'+esc(detail(hit))+'</small>'+player
      +(hit.snippet?'<blockquote dir="auto">'+esc(hit.snippet.replace(/\[\[|\]\]/g,''))+'</blockquote>':'')
      +'<button type="button" class="find-link" data-key="'+esc(hit.key)+'">Open recording &amp; transcript</button></section>';
  }
  function coverage(s) {
    const c=s.coverage;
    if (s.similar) return '<section class="desk-panel">'+heading('scan','Picture comparison')+'<p>'+num(c.checked)+' compared · '+num(c.skipped)+' unavailable</p>'+bar(c.checked+c.skipped,c.total)
      +'<small>'+num(c.total)+' eligible pictures · on this PC</small>'+(c.nextOffset!=null?btn('more','Compare more','scan'):'')+'</section>';
    if (!c || !s.plan?.visual || !s.done) return '';
    const total=c.indexed+c.unindexed;
    return '<section class="desk-panel">'+heading('scan','Archive coverage')+scanField
      +'<p>'+num(c.indexed)+' indexed · '+num(c.unindexed)+' unindexed</p>'+bar(c.indexed,total)
      +'<small>'+num(c.checked||0)+(c.checked===1?' picture':' pictures')+' checked visually · '+num(c.unindexedChecked||0)+' unindexed'+(c.skipped?' · '+num(c.skipped)+' unavailable':'')+'</small>'
      +(c.remaining>0 && s.full && s.done?btn('deep','Check more pictures','scan','title="Send the next batch of up to 8 previews to your AI provider"')+'<small>Up to 8 previews per batch. AI charges may apply.</small>':'')+'</section>';
  }
  function show(s,{deep,more,select}) {
    if (!s) return;
    const all=[...(s.groups.image||[]),...(s.groups.document||[])].filter(visual);
    const hit=all.find(i=>i.id===s.chosen)||all.find(i=>i.verified && i.key===(s.best?.[0]?.key||s.top?.[0]))||all.find(i=>i.verified)||all[0];
    const hero=s.done && hit && (s.plan?.visual||s.similar);
    const reply=commandPanel(s.reply);
    // Reselecting this picture or finishing a cloud check must not start
    // another export, reset a crop, or interrupt a playing voice note.
    if (hero && active?.search===s && active.it===hit) {
      if (reply!==active.reply) {
        const panel=result.querySelector('.desk-reply');
        if (panel) panel.outerHTML=reply;
        active.reply=reply;
      }
      return;
    }
    const cards=[];
    if (hero) {
      cards.push(context(hit,s));
      cards.push('<details class="desk-panel"><summary>Backup activity</summary>'+copies()+btn('storage','Storage & copies','open')+'</details>');
      cards.push(voice(s));
    }
    cards.push(coverage(s));
    const alternatives=hero && all.length>1 ? '<div class="desk-options">'+all.slice(0,12).map((it,i)=>'<button type="button" data-desk="choose" data-item="'+i+'" aria-label="Preview picture '+(i+1)+'" aria-pressed="'+(it===hit)+'"><img alt="" src="'+thumb(it.id)+'"></button>').join('')+'</div>' : '';
    clearImage();
    result.innerHTML=(hero?'<div class="desk-grid"><div><h2>Direct answer</h2>'+mediaCard(hit,s,reply)+alternatives+'</div><div><h2>Related details</h2><div class="desk-evidence">'+cards.join('')+'</div></div></div>':reply+cards.join(''));
    result.onclick=e=>{
      const button=e.target.closest('button');
      if (!button || button.disabled) return;
      const d=button.dataset;
      if (d.service) return settings(d.service, d.provider);
      switch (d.desk) {
        case 'action': return runAction(button);
        case 'storage': return settings('storage');
        case 'message': setView('convo'); Convo.openAt(hit.source.chatId,hit.source.ts,hit.source.chat,hit.source.id); break;
        case 'view': openLightbox(hit.record); break;
        case 'deep': button.disabled=true; return deep(s.coverage.nextOffset||0);
        case 'more': button.disabled=true; return more(s.coverage.nextOffset).finally(()=>{button.disabled=false;});
        case 'choose': return select(all[d.item].id);
        case 'download': case 'copy': case 'svg': return exportImage(d.desk);
        case 'cut': return loadImage(false,active.crop);
        case 'reset': return loadImage(true,null);
        case 'crop': return adjust();
        case 'apply': case 'keep': {
          const [left,top,width,height]=values();
          if (!(left>=0 && top>=0 && width>0 && height>0 && left+width<=1.00001 && top+height<=1.00001)) return note('Keep the selection within the picture.');
          return loadImage(d.desk==='keep',{left,top,width:Math.min(1-left,width),height:Math.min(1-top,height)});
        }
        case 'cancel': return loadImage(active.saved.original,active.saved.crop);
      }
    };
    if (hero) {
      result.querySelectorAll('[data-desk="choose"]').forEach(button=>window.FileActions.enableDrag(button, all[button.dataset.item].record));
      window.FileActions.enableDrag(result.querySelector('.desk-origin img'), hit.record);
      active={it:hit,search:s,reply};
      const isolate=s.plan?.isolate || s.plan?.visual==='logo';
      loadImage(!isolate,isolate?hit.crop:null);
    }
  }
  // Draw the actual audio only during playback, without loading the recording twice.
  let audioContext;
  result.addEventListener('play',event=>{
    const player=event.target;
    const canvas=player.previousElementSibling;
    if (!(player instanceof HTMLAudioElement) || !canvas?.matches('.desk-wave') || !window.AudioContext) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.reduceMotion==='true') return;
    try {
      audioContext ||= new AudioContext();
      if (!player.meter) {
        const analyser=audioContext.createAnalyser();
        const source=audioContext.createMediaElementSource(player);
        source.connect(audioContext.destination);
        source.connect(analyser);
        player.meter=analyser;
      }
      audioContext.resume().catch(()=>{});
      const data=new Uint8Array(player.meter.fftSize);
      canvas.hidden=false;
      const ctx=canvas.getContext('2d');
      function frame() {
        if (!player.isConnected || player.paused) return;
        player.meter.getByteTimeDomainData(data);
        ctx.clearRect(0,0,320,65); ctx.fillStyle=getComputedStyle(canvas).color;
        for (let i=0;i<64;i++) {
          let h=2;
          for (let j=0;j<32;j++) h=Math.max(h,Math.abs(data[32*i+j]-128)*0.5);
          ctx.fillRect(i*5,32-h/2,3,h);
        }
        requestAnimationFrame(frame);
      }
      frame();
    } catch { canvas.hidden=true; }
  },true);
  const note=text=>{if ($('desk-note')) $('desk-note').textContent=text;};
  let nextPreviewAt=0;
  async function fetchAsset({it,original,crop},format,signal) {
    const body=JSON.stringify({id:it.id,format,original,crop:crop||undefined});
    // Show the thumbnail immediately. For rapid picture changes only send
    // the latest request once the previous worker has had time to stop.
    const delays=[format==='png'?nextPreviewAt-performance.now():0,120,260,500,900];
    let response;
    for (const [attempt,ms] of delays.entries()) {
      if (ms>0) await new Promise(resolve=>setTimeout(resolve,ms));
      signal.throwIfAborted();
      if (format==='png') nextPreviewAt=performance.now()+90;
      response=await fetch('/api/find/extract',{method:'POST',signal,headers:{'Content-Type':'application/json'},body});
      // Aborting fetch can return before the server releases its worker.
      // Only a capacity refusal is safe to retry. Never rerun a failed job.
      if (response.status!==429 || attempt===delays.length-1) break;
      await response.body?.cancel();
    }
    signal.throwIfAborted();
    if (!response.ok) throw Error((await response.json().catch(()=>({}))).error || 'This picture could not be opened.');
    return {blob:await response.blob(),note:decodeURIComponent(response.headers.get('X-Asset-Note')||''),size:response.headers.get('X-Asset-Size')};
  }
  async function loadImage(original,crop,editing=false) {
    const assetKey=JSON.stringify([original,crop]);
    const key=assetKey+editing;
    if (active.request===key) return;
    active.request=key;
    job?.abort();
    const task=job=new AbortController(), state=active;
    $('desk-adjust').hidden=true;
    $('desk-region').hidden=true;
    const preview=$('desk-preview'), canvas=preview.parentNode;
    // Never attach the full source while showing a crop or an isolated logo.
    if (bridge?.dragFiles) {
      preview.draggable=false;
      delete preview.dataset.fileDrag;
      preview.removeAttribute('title');
    }
    canvas.classList.remove('editing');
    const controls=result.querySelectorAll('.desk-downloads button, [data-desk="crop"], [data-desk="cut"]');
    controls.forEach(b=>b.disabled=true);
    note('Preparing picture…');
    try {
      // Opening or closing the crop controls can use the same full picture.
      // Reuse is limited to the active result, never across searches.
      const out=state.assetKey===assetKey ? state.asset : await fetchAsset({it:state.it,original,crop},'png',task.signal);
      if (task.signal.aborted) return;
      if (state.asset!==out) {
        if (blobUrl) URL.revokeObjectURL(blobUrl);
        blobUrl=URL.createObjectURL(out.blob);
        const img=$('desk-preview');
        img.src=blobUrl;
        state.assetKey=null;
        await img.decode();
      }
      if (task.signal.aborted) return;
      Object.assign(state,{assetKey,asset:out,original,crop});
      if (original && !crop && !editing) window.FileActions.enableDrag(preview,state.it.record);
      $('desk-dimensions').textContent=out.size;
      note(out.note || (original?'Saved picture':'Review the isolated picture before exporting.'));
      controls.forEach(b=>b.disabled=editing);
      if (editing) {
        $('desk-adjust').hidden=false;
        canvas.classList.add('editing');
        setRegion(state.saved.crop || {left:0,top:0,width:1,height:1});
      }
    } catch (err) {
      if (!task.signal.aborted) {
        state.request=null;
        note(err.message+' Try Original or open the saved file.');
      }
    }
  }
  function download(blob,name) {
    const url=URL.createObjectURL(blob), a=document.createElement('a');
    a.href=url; a.download=name; document.body.append(a); a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),60000);
  }
  async function exportImage(kind) {
    const source=active, task=job;
    if (!source?.asset) return;
    const trace=kind==='svg' && result.querySelector('[data-desk="svg"]');
    if (trace) trace.disabled=true;
    const name=(source.it.record.docName||source.it.record.filename||'picture').replace(/\.[^.]+$/,'').replace(/[^\p{L}\p{N} _-]/gu,'_').slice(0,80);
    try {
      if (kind==='copy') {
        await navigator.clipboard.write([new ClipboardItem({'image/png':source.asset.blob})]);
        if (active===source && job===task) note('Picture copied to the clipboard.');
      } else if (kind==='svg') {
        note('Tracing flat colours…');
        const out=await fetchAsset(source,'svg',task.signal);
        if (active!==source || task.signal.aborted) return;
        download(out.blob,name+'-trace.svg');
        note(out.note||'SVG trace prepared.');
      } else download(source.asset.blob,name+'-export.png');
    } catch (err) { if (active===source && job===task && err.name!=='AbortError') note(err.message); }
    finally { if (trace && job===task) trace.disabled=false; }
  }
  const inputs=()=>[...$('desk-adjust').querySelectorAll('input')];
  const values=()=>inputs().map(input=>Number(input.value)/100);
  function setRegion({left,top,width,height}) {
    const rect=[left,top,width,height];
    inputs().forEach((input,i)=>input.value=(rect[i]*100).toFixed(2));
    const img=$('desk-preview');
    const region=$('desk-region');
    region.hidden=false;
    Object.assign(region.style,{left:img.offsetLeft+left*img.clientWidth+'px',top:img.offsetTop+top*img.clientHeight+'px',width:width*img.clientWidth+'px',height:height*img.clientHeight+'px'});
  }
  function adjust() {
    active.saved={original:active.original,crop:active.crop};
    loadImage(true,null,true);
  }
  let drag;
  result.addEventListener('input',e=>{
    if (!e.target.closest('#desk-adjust')) return;
    const [left,top,width,height]=values(), img=$('desk-preview');
    Object.assign($('desk-region').style,{left:img.offsetLeft+left*img.clientWidth+'px',top:img.offsetTop+top*img.clientHeight+'px',width:width*img.clientWidth+'px',height:height*img.clientHeight+'px'});
  });
  const point=e=>{
    const r=$('desk-preview').getBoundingClientRect();
    const clamp=x=>Math.max(0,Math.min(1,x));
    return [clamp((e.clientX-r.left)/r.width),clamp((e.clientY-r.top)/r.height)];
  };
  result.addEventListener('pointerdown',e=>{
    if (!e.target.closest('.editing #desk-preview')) return;
    e.preventDefault(); drag=point(e); e.target.setPointerCapture(e.pointerId);
  });
  result.addEventListener('pointermove',e=>{
    if (!drag || !e.target.closest('.editing #desk-preview')) return;
    const [x,y]=drag,[a,b]=point(e);
    setRegion({left:Math.min(x,a),top:Math.min(y,b),width:Math.abs(x-a),height:Math.abs(y-b)});
  });
  result.addEventListener('lostpointercapture',()=>{drag=null;});
  refresh();
  return {start,pictures,identity,reset,show,interpret,verify,refresh};
})();

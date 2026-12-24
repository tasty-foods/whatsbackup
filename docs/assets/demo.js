/* Fictional, browser-only archive. No connection to the installed app or AI. */
(function (root) {
  'use strict';
  const files = [
    { id:'booking', name:'Lake house booking.pdf', kind:'document', source:'WhatsApp', person:'Nina', date:'18 June', title:'A few days by the lake', text:'Lake house booking confirmed for 12–15 July. Check-in is after 15:00. Collect the keys at the little café beside the pier.', quote:'Here’s our booking. The keys will be at the café by the pier.', keywords:'booking reservation holiday lake house cottage keys confirmation pdf', icon:'file' },
    { id:'lake', name:'The view from the cottage.jpg', kind:'photo', source:'WhatsApp', person:'Nina', date:'18 June', title:'The view from the cottage', text:'A cottage beside the lake, with a wooden jetty and mountains beyond it.', quote:'This is the place! Imagine breakfast with this view.', keywords:'photo picture lake cottage mountain jetty holiday view', icon:'image' },
    { id:'voice', name:'Where to find the keys.m4a', kind:'voice', source:'WhatsApp', person:'Nina', date:'19 June', title:'Where to find the keys', text:'When you get there, go to the little café next to the pier. Ask for the lake house keys. We can check in any time after three. I’ll meet you there.', quote:'When you get there, go to the little café next to the pier. Ask for the lake house keys.', keywords:'voice recording note transcript keys café check in three audio', icon:'mic' },
    { id:'logo', name:'WhatsBackUp logo.svg', kind:'document', source:'Gmail', person:'Alex', date:'20 June', title:'The original logo', text:'The WhatsBackUp logo, attached to the design email.', quote:'Here’s the original logo for the website. Use this version.', keywords:'logo wb design original branding vector svg', icon:'file' },
    { id:'timetable', name:'Ferry timetable.pdf', kind:'document', source:'Phone', person:'Nina', date:'20 June', title:'Across the lake', text:'Summer ferry timetable. Morning sailings at 09:00 and 11:30. Meet at the pier ten minutes before departure.', quote:'Let’s catch the morning ferry. I saved the timetable.', keywords:'ferry timetable schedule lake boat morning pdf', icon:'file' },
    { id:'invite', name:'Saturday lunch.txt', kind:'document', source:'Gmail', person:'Alex', date:'21 June', title:'Saturday lunch', text:'Lunch in the garden on Saturday at 13:00. Bring something to share. Let Alex know if you can come.', quote:'Saturday at one? I’ll put the table in the garden.', keywords:'lunch invitation saturday alex garden text', icon:'file' },
    { id:'invite-copy', copyOf:'invite', name:'Saturday lunch (copy).txt', kind:'document', source:'Gmail', person:'Alex', date:'21 June', title:'Saturday lunch', text:'Lunch in the garden on Saturday at 13:00. Bring something to share. Let Alex know if you can come.', quote:'Saturday at one? I’ll put the table in the garden.', keywords:'lunch invitation saturday alex garden text copy', icon:'file' }
  ];
  const chats = [
    {id:'nina',name:'Nina',initials:'N',subtitle:'The lake house',messages:[
      {text:'I found us a little place by the lake.',channel:'WhatsApp',time:'09:12'},
      {text:'This is the place! Imagine breakfast with this view.',file:'lake',channel:'WhatsApp',time:'09:13'},
      {text:'Here’s our booking. The keys will be at the café by the pier.',file:'booking',channel:'WhatsApp',time:'09:14'},
      {text:'That looks perfect. Where do we meet?',out:true,channel:'SMS',time:'09:17'},
      {text:'A voice note about the keys.',file:'voice',channel:'WhatsApp',time:'09:18'},
      {text:'At the pier. See you there at three!',channel:'SMS',time:'09:19'}]},
    {id:'alex',name:'Alex',initials:'A',subtitle:'Saturday lunch',messages:[
      {text:'Saturday at one? I’ll put the table in the garden.',channel:'WhatsApp',time:'11:04'},
      {text:'We’ll be there. Shall we bring a salad?',out:true,channel:'SMS',time:'11:06'},
      {text:'Perfect. See you Saturday!',channel:'WhatsApp',time:'11:09'}]},
    {id:'design',name:'Design notes',initials:'D',subtitle:'The original logo',messages:[
      {text:'Here’s the original logo for the website. Use this version.',file:'logo',channel:'WhatsApp',time:'15:24'},
      {text:'Thanks. I’ll keep this as the final version.',channel:'WhatsApp',time:'15:26'}]}
  ];
  const pageNames = {search:'Search',favourites:'Favourites',home:'Home',library:'Library',conversations:'Conversations',contacts:'Contacts',phone:'Phone',topics:'Topics',finals:'Finals',status:'Status Studio',cleanup:'Clean up',sources:'Sources & imports',storage:'Storage & copies',settings:'Settings',news:'What’s new',preview:'File preview',original:'Original source'};
  const paths = {
    search:'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm5 12 6 6',
    home:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
    image:'M3 3h18v18H3zM3 16l6-6 6 6 3-3 3 3M7 7h.01',
    chat:'M21 11a9 9 0 0 1-13 8l-5 2 1-5A9 9 0 1 1 21 11ZM8 9h8M8 13h5',
    people:'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM2 21v-2a7 7 0 0 1 14 0v2M17 3a4 4 0 0 1 0 8M19 15a5 5 0 0 1 3 5',
    phone:'M6 2h12v20H6zM9 5h6v7H9zM9 16h.01M12 16h.01M15 16h.01M9 19h.01M12 19h.01M15 19h.01',
    file:'M5 2h9l5 5v15H5zM14 2v6h5M9 12h6M9 16h4',
    mic:'M9 4a3 3 0 0 1 6 0v8a3 3 0 0 1-6 0ZM5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8',
    star:'m12 3 2.8 5.7 6.3.9-4.6 4.4 1.1 6.3-5.6-3-5.6 3 1.1-6.3L3 9.6l6.2-.9Z',
    clock:'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM12 7v5l3 2',
    cloud:'M7 18H6a4 4 0 0 1-1-8 7 7 0 0 1 13-1 4.5 4.5 0 0 1 0 9h-1M12 21V11m-3 3 3-3 3 3',
    settings:'M9 3h6l1 3 3 1 2 5-2 3-1 4-5 2-3-2-4-1-2-5 2-3 1-4 3-1ZM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
    layers:'M3 7l9-5 9 5-9 5ZM3 12l9 5 9-5M3 17l9 5 9-5',
    check:'m4 12 5 5L20 6',
    back:'m10 5-7 7 7 7M3 12h18',
    arrow:'M4 12h16m-6-6 6 6-6 6',
    refresh:'M20 4v6h-6M4 20v-6h6M5 8a8 8 0 0 1 13-3l2 5M4 14l2 5a8 8 0 0 0 13-3',
    clean:'m15 3 6 6-9 9-6-6ZM6 12l-3 7 2 2 7-3M3 21h18',
    grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
    list:'M8 5h13M8 12h13M8 19h13M3 5h.01M3 12h.01M3 19h.01',
    link:'m10 13 4-4M8 16l-2 2a4 4 0 0 1-6-6l5-5a4 4 0 0 1 6 0M16 8l2-2a4 4 0 0 1 6 6l-5 5a4 4 0 0 1-6 0',
    bell:'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9ZM10 21h4'
  };
  function esc(value){return String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
  function icon(name){return '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="'+(paths[name]||paths.file)+'"/></svg>';}
  function searchArchive(query, source='all',hidden=[]){
    const words=String(query).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').match(/[a-z0-9]+/g)||[];
    const ignored=new Set(['the','a','an','is','it','my','me','i','our','to','of','for','where','find','show','please','did','what','say','s','from','in','and','about','that','there','you','us']);
    const terms=words.filter(w=>!ignored.has(w)).map(w=>w.length>4?w.replace(/s$/, ''):w);
    if(!terms.length)return [];
    return files.filter(f=>!hidden.includes(f.id)&&(source==='all'||f.source===source)).map(f=>{
      const corpus=([f.name,f.title,f.text,f.quote,f.keywords,f.person,f.source].join(' ')).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');
      const tokens=corpus.match(/[a-z0-9]+/g)||[];
      return {file:f,score:terms.reduce((score,term)=>score+(tokens.some(token=>token===term||(term.length>3&&token.startsWith(term)))?1:0),0)};
    }).filter(r=>r.score>0).sort((a,b)=>b.score-a.score).map(r=>r.file);
  }
  function searchMessages(query){
    const words=query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if(!words.length)return [];
    return chats.flatMap(chat=>chat.messages.flatMap((message,index)=>{
      const text=(message.text+' '+chat.name).toLowerCase();
      if(message.file||!words.every(w=>text.includes(w)))return [];
      return [{chat,message,index}];
    }));
  }
  function filterFiles({kind='all',source='all',favourites=false,favs=[],hidden=[]}={}){
    return files.filter(f=>!hidden.includes(f.id)&&(kind==='all'||f.kind===kind)&&(source==='all'||source===f.source)&&(!favourites||favs.includes(f.id)));
  }
  if(typeof module!=='undefined'&&module.exports){module.exports={files,chats,searchArchive,searchMessages,filterFiles,esc,pageNames};return;}
  const mount=document.getElementById('demo-workspace');
  if(!mount)return;
  let state;
  let toastTimer;
  const demo=document.getElementById('product-demo');
  const defaults=()=>({
    page:'search',query:'',kind:'all',source:'all',favs:[],finals:[],hidden:[],
    chat:'nina',channel:'all',theme:'emerald',layout:'grid',file:'booking',
    target:'',settingsTab:'appearance',alerts:{arrivals:true,messages:true,backups:true,problems:true},queue:[],transcription:false
  });
  state=defaults();
  const button=(label,action,value='',cls='')=>'<button type="button" data-action="'+action+'" data-value="'+esc(value)+'" class="'+cls+'">'+label+'</button>';
  const title=document.getElementById('demo-title');
  const back=document.getElementById('demo-back');
  const menu=document.getElementById('demo-menu');
  const sidebar=document.getElementById('demo-navigation');
  const orbit=document.getElementById('desk-orbit');
  const small=matchMedia('(max-width:760px)');
  function showMenu(open){
    menu.setAttribute('aria-expanded',String(open));
    demo.classList.toggle('menu-open',open);
    sidebar.inert=small.matches && !open;
    if(open)(sidebar.querySelector('[aria-current=page]')||sidebar.querySelector('[data-page=search]'))?.focus({preventScroll:true});
  }
  menu.onclick=()=>showMenu(menu.getAttribute('aria-expanded')!=='true');
  small.addEventListener('change',()=>showMenu(false));
  demo.addEventListener('keydown',event=>{
    if(event.key==='Escape' && demo.classList.contains('menu-open')){showMenu(false);menu.focus();}
  });
  function toast(message){
    const el=document.getElementById('demo-toast');
    el.textContent=message;el.hidden=false;clearTimeout(toastTimer);
    toastTimer=setTimeout(()=>{el.hidden=true;},3000);
  }
  function focusHeading(){title.focus({preventScroll:true});}
  // Only store a position in browser history. The user's text stays in memory.
  // Going back restores navigation and filters, without undoing favourite/cleanup changes.
  const trail=[];
  let position=0;
  // Keep the site's own in-page links out of the demo's Back trail.
  for(const link of document.querySelectorAll('.topbar a[href^="#"]')){
    link.addEventListener('click',event=>{
      const section=document.getElementById(link.hash.slice(1));
      if(!section||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
      event.preventDefault();
      section.scrollIntoView({block:'start'});
      const destination=link.hash==='#solutions'?title:section;
      destination.tabIndex=-1;
      destination.focus({preventScroll:true});
    });
  }
  const remember=()=>{
    const {page,query,kind,source,file,chat,channel,settingsTab,target}=state;
    trail[position]={page,query,kind,source,file,chat,channel,settingsTab,target,scroll:mount.scrollTop};
  };
  function go(page,patch={}){
    if(!Object.hasOwn(pageNames,page))return;
    remember();
    const current=trail[position];
    Object.assign(state,{page,target:''},patch);
    if(Object.keys(current).some(k=>k!=='scroll' && current[k]!==state[k])){
      trail.length=++position;
      if(history.state?.demo!==position-1)history.replaceState({demo:position-1},'');
      history.pushState({demo:position},'','#demo/'+page);
    }
    showMenu(false);
    render(0);
    focusHeading();
    if(demo.getBoundingClientRect().top < -5) demo.scrollIntoView({block:'start',behavior:'instant'});
    remember();
  }
  function setQuery(query){go('search',{query});}
  function browse(page){
    if(['library','favourites','finals'].includes(page))go(page,{kind:'all',source:'all'});
    else if(page==='conversations')go(page,{channel:'all'});
    else if(page==='search')setQuery('');
    else go(page);
  }
  function waveform(){return '<div class="waveform" aria-hidden="true">'+[14,24,35,20,43,31,49,27,19,39,47,24,32,17,41,29,14,24].map(h=>'<i style="height:'+h+'px"></i>').join('')+'</div>';}
  function art(f){
    if(f.id==='lake')return '<div class="preview-art"><img src="assets/sample-lake.webp" width="1536" height="1024" alt="Fictional sample: a timber cottage by an alpine lake" loading="lazy"></div>';
    if(f.id==='logo')return '<div class="preview-art"><img class="logo-art" src="assets/wb-monogram.svg" width="78" height="78" alt="WhatsBackUp logo"></div>';
    if(f.kind==='voice')return '<div class="preview-art">'+waveform()+'</div>';
    if(f.id.startsWith('invite'))return '<div class="preview-art"><div class="note-tile">'+icon('file')+'<span>Saturday at one?</span></div></div>';
    return '<div class="preview-art"><div class="document-art"><small>'+ (f.id==='booking'?'LAKE HOUSE / RESERVATION':'SUMMER / FERRY SERVICE')+'</small><h3>'+esc(f.title)+'</h3><hr><p>'+(f.id==='booking'?'12 — 15 July<br>Check-in after 15:00<br>Keys at the café by the pier':'09:00 &nbsp; Morning crossing<br>11:30 &nbsp; Late-morning crossing<br>Meet ten minutes before')+'</p></div></div>';
  }
  function fileCard(f){return '<article class="file-card">'+button(art(f)+'<div class="file-copy"><strong>'+esc(f.name)+'</strong><small>'+esc(f.source)+' · '+esc(f.person)+' · '+f.date+'</small></div>','open',f.id,'file-open')+'<button type="button" class="star" data-action="favourite" data-value="'+f.id+'" aria-label="'+(state.favs.includes(f.id)?'Remove '+esc(f.name)+' from':'Add '+esc(f.name)+' to')+' favourites" aria-pressed="'+state.favs.includes(f.id)+'">'+icon('star')+'</button></article>';}
  function head(title,desc){return '<div class="space-head"><div><h2>'+title+'</h2>'+(desc?'<p>'+desc+'</p>':'')+'</div></div>';}
  function filters(){
    const kinds=[['all','All files'],['photo','Photos'],['document','Documents'],['voice','Voice notes']];
    return '<div class="filters" aria-label="Filter sample files">'+kinds.map(([v,l])=>'<button type="button" data-action="kind" data-value="'+v+'" aria-pressed="'+(state.kind===v)+'">'+l+'</button>').join('')
      +'<select aria-label="File source" data-control="source"><option value="all">All sources</option>'+['WhatsApp','Gmail','Phone'].map(s=>'<option'+(state.source===s?' selected':'')+'>'+s+'</option>').join('')+'</select></div>';
  }
  function searchView(){
    const q=state.query;
    const form='<form id="archive-search" class="search-box" role="search">'+icon('search')
      +'<input type="search" id="archive-query" name="query" aria-label="Search the sample archive" value="'+esc(q)+'" placeholder="Search messages, photos and files…" autocomplete="off" maxlength="200">'
      +'<button class="primary" type="submit">Search</button></form>';
    if(!q){
      const picks=[['lake','Lake house photo'],['booking','Booking confirmation'],['voice','Voice note'],['logo','Original logo']];
      const shortcuts=[['photo','image','Photos'],['document','file','Documents'],['voice','mic','Voice notes']];
      return '<div class="search-view"><div class="search-stage"><h2>Find in your archive</h2>'+form+'</div>'
        +'<div class="browse-types">'+shortcuts.map(([kind,i,text])=>button(icon(i)+text,'browse',kind)).join('')+'</div>'
        +'<div class="pick-head"><h3>Open a sample file</h3>'+button('Open Library '+icon('arrow'),'page','library')+'</div>'
        +'<div class="sample-picks">'+picks.map(([id,label])=>{
          const f=files.find(item=>item.id===id);
          return button(art(f)+'<strong>'+label+'</strong><small>'+f.person+' · '+f.source+'</small>','open',f.id);
        }).join('')+'</div></div>';
    }
    const found=searchArchive(q,'all',state.hidden);
    const matches=searchMessages(q);
    const count=found.length+matches.length;
    const messages=matches.map(({chat,message,index})=>button(icon('chat')+'<span>'+esc(message.text)+'<small>'+chat.name+' · '+message.channel+'</small></span>','message',chat.id+'-'+index,'message-result')).join('');
    return '<div class="search-view">'+form+'<div class="search-label"><strong>'+count+(count===1?' result':' results')+'</strong>'+button('Clear search','query')+'</div>'
      +(count?'<div class="library-grid">'+found.map(fileCard).join('')+'</div>'+messages:'<div class="empty"><h3>No matches</h3><p>Try “lake”, “keys” or “ferry”.</p>'+button('Open Library','page','library','primary')+'</div>')+'</div>';
  }
  function libraryView(){
    const finals=state.page==='finals', favs=state.page==='favourites';
    let list=filterFiles({...state,favourites:favs});
    if(finals)list=list.filter(f=>state.finals.includes(f.id));
    const filtered=state.source!=='all'||state.kind!=='all';
    const empty=filtered?'No files match these filters':finals?'No final versions yet':favs?'No favourites yet':'No files yet';
    const help=filtered?'Try another type or source.':finals?'Open a file and choose Keep as final.':'Select the star on a file to save it here.';
    return '<div class="file-toolbar">'+filters()+button(icon(state.layout==='grid'?'list':'grid')+(state.layout==='grid'?' List':' Grid'),'layout')+'</div>'
      +(!list.length?'<div class="empty"><h3>'+empty+'</h3><p>'+help+'</p>'+button(filtered?'Clear filters':'Open Library',filtered?'reset-filters':'page','library','primary')+'</div>':'<div class="library-'+state.layout+'">'+list.map(fileCard).join('')+'</div>');
  }
  function conversationView(){
    const chat=chats.find(c=>c.id===state.chat)||chats[0];
    const messages=chat.messages.map((m,i)=>{
      if(state.channel!=='all'&&m.channel!==state.channel)return '';
      const f=files.find(item=>item.id===m.file);
      const highlight=state.target===chat.id+'-'+i;
      return '<article class="bubble'+(m.out?' out':'')+(highlight?' highlighted':'')+'">'+(highlight?'<strong>Original message</strong>':'')+'<p>'+esc(m.text)+'</p>'
        +(f?button(icon(f.icon)+' '+esc(f.name),'open',f.id):'')
        +(m.file==='voice'?'<details><summary>Read transcript</summary><p>'+esc(f.text)+'</p></details>':'')
        +'<small>'+m.channel+' · '+m.time+(m.out?' · Sent':'')+'</small></article>';
    }).join('');
    return '<div class="thread-layout"><nav class="chat-list" aria-label="Sample conversations">'+chats.map(c=>'<button type="button" data-action="chat" data-value="'+c.id+'" aria-pressed="'+(c.id===chat.id)+'"><span class="avatar">'+c.initials+'</span><span><strong>'+c.name+'</strong><small>'+c.subtitle+'</small></span></button>').join('')
      +'</nav><div class="thread"><div class="thread-head"><strong>'+chat.name+'</strong><div class="filters" aria-label="Message source">'+[['all','All'],['WhatsApp','WhatsApp'],['SMS','SMS']].map(([v,l])=>'<button type="button" data-action="channel" data-value="'+v+'" aria-pressed="'+(state.channel===v)+'">'+l+'</button>').join('')+'</div></div>'
      +'<div class="messages">'+(messages||'<p>No messages on this channel.</p>'+button('Show all messages','channel','all'))+'</div></div></div><p class="readonly-note">Sample chat · read only</p>';
  }
  function homeView(){return head('Archive overview','')+'<div class="overview-grid"><section class="status-block"><h3>'+icon('chat')+' Conversations</h3><div class="status-number">3</div><p>Sample chats with Nina, Alex and Design notes.</p>'+button('Open conversations','page','conversations')+'</section><section class="status-block"><h3>'+icon('cloud')+' Last sample backup</h3><div class="status-number">Today, 09:42</div><p>Archive copied to the example backup folder.</p>'+button('See what was copied','page','storage')+'</section></div><div class="space-head" style="margin-top:26px;margin-bottom:12px"><h3>Recently saved</h3>'+button('Open Library','page','library','inline-link')+'</div><div class="row-list">'+files.slice(0,3).map(f=>'<div class="row">'+icon(f.icon)+'<div class="row-copy"><strong>'+esc(f.name)+'</strong><p>'+f.source+' · '+f.person+'</p></div>'+button('Open','open',f.id)+'</div>').join('')+'</div>';}
  function contactsView(){return head('All contacts','WhatsApp, Google and Phone')+'<div class="row-list">'+[['Nina','N','WhatsApp + Phone','nina'],['Alex','A','Google + WhatsApp','alex'],['Design notes','D','WhatsApp','design']].map(([name,initials,source,id])=>'<div class="row"><span class="avatar">'+initials+'</span><div class="row-copy"><strong>'+name+'</strong><p>'+source+'</p></div>'+button('Open conversation','chat',id)+'</div>').join('')+'</div><p class="setting-note">In Windows, review duplicates before copying contacts.</p>';}
  function phoneView(){return head('Phone backup','Bluetooth for texts · USB for files')+'<div class="status-block"><h3>'+icon('phone')+' Example Bluetooth phone</h3><p>3 texts in 2 conversations. No phone connected.</p><div class="result-actions">'+button('Browse SMS','sms','','primary')+button('Browse phone files','phone-files')+'</div></div><div class="row-list" style="margin-top:20px"><div class="row"><div class="row-copy"><strong>Text messages</strong><p>Bluetooth message access, when supported by the phone.</p></div><span class="tag">Sample</span></div><div class="row"><div class="row-copy"><strong>Photos & files</strong><p>USB file backup, plus optional photo import into the Library.</p></div>'+button('View sources','page','sources')+'</div></div><p class="setting-note">Phone capabilities vary. <a href="faq.html#phone-backup">Check supported connections</a> before installing.</p>';}
  function topicsView(){return head('Related files','Choose a topic to search for it.')+'<div class="topic-list">'+[['lake','A few days by the lake','Booking, photo, voice note and ferry times'],['logo','Design files','The original logo and its source'],['lunch','Friends & plans','The details for Saturday lunch']].map(([q,title,sub])=>button('<strong>'+title+'</strong><small>'+sub+'</small>','query',q)).join('')+'</div><p class="setting-note">Topic grouping in the installed app uses your chosen AI provider when enabled. These sample groups are prepared examples.</p>';}
  function sourcesView(){return head('Where your files come from','Sample sources only. No accounts connected.')+'<div class="row-list">'+[['chat','WhatsApp','Save messages and available media from a linked device.','conversations'],['phone','Phone','Back up supported Bluetooth texts and USB files.','phone'],['file','Gmail','Collect attachments and embedded images on a schedule.','gmail'],['layers','pCloud, Google Drive & Dropbox','Import files from a drive and skip identical copies.','drive-import'],['image','Google Photos','Choose photos, watch a folder, import Takeout or try a scheduled timeline scan.','google-photos'],['layers','ChatGPT & Gemini','Bring saved and generated conversation images into the Library.','ai-images']].map(([i,title,desc,v])=>'<div class="row">'+icon(i)+'<div class="row-copy"><strong>'+title+'</strong><p>'+desc+'</p></div>'+(pageNames[v]?button('Explore','page',v):'<a class="inline-link" href="faq.html#'+v+'">How it works</a>')+'</div>').join('')+'</div>';}
  function storageView(){return head('Backup locations','')+'<div class="overview-grid"><section class="status-block"><h3>'+icon('home')+' On this PC</h3><p>Saved messages, searchable text and available file previews.</p><div class="result-actions">'+button('Browse saved files','page','library')+'</div></section><section class="status-block"><h3>'+icon('cloud')+' Second copy</h3><p>Example destination: Archive backup.<br>Last sample copy: today at 09:42.</p><div class="result-actions">'+button('Check sample backup','backup','','primary')+'</div></section></div><table class="backup-log"><caption>Illustrative backup history — no files were copied</caption><thead><tr><th>When</th><th>What</th><th>Result</th></tr></thead><tbody><tr><td>Today, 09:42</td><td>Archive & index</td><td>Sample completed</td></tr><tr><td>Yesterday, 09:42</td><td>Archive & index</td><td>Sample completed</td></tr><tr><td>18 June, 09:42</td><td>Available media</td><td>Sample completed</td></tr></tbody></table><p class="setting-note">A folder on your PC and an upload to a cloud service are different checks. The app reports them separately. <a href="faq.html#cloud">Read about copies</a>.</p>';}
  function cleanupView(){
    const removed=state.hidden.includes('invite-copy');
    const protectedCopy=state.favs.includes('invite-copy')||state.finals.includes('invite-copy');
    const title=removed?'Extra copy set aside':protectedCopy?'This copy is protected':'An extra copy to review';
    const action=removed?button('Restore sample copy','restore','invite-copy','primary'):protectedCopy?button('Review extra copy','open','invite-copy','primary'):button('Set aside sample copy','cleanup','invite-copy','primary');
    return head('Duplicate files','You can restore copies you set aside.')+'<div class="status-block"><h3>'+icon('clean')+' '+title+'</h3><p>'+(removed?'Saturday lunch (copy).txt is set aside. The original Saturday lunch.txt remains in the Library.':protectedCopy?'Remove the favourite or final mark before setting this extra copy aside.':'Saturday lunch (copy).txt is identical to Saturday lunch.txt. Only the extra copy will be set aside.')+'</p><div class="result-actions">'+action+button('View the original','open','invite')+'</div></div><p class="setting-note">The installed app checks identical files and protects favourites, finals and queued Status items. Here, only the demonstration changes.</p>';
  }
  function statusView(){return head('Plan a status','')+'<form id="status-form"><label class="form-field">Sample status<textarea name="text" maxlength="200" placeholder="A few quiet days by the lake…" required></textarea></label><button type="submit" class="primary">Add to sample dry run</button></form><p class="readonly-note">Dry run only. Nothing is posted to WhatsApp.</p>'+(state.queue.length?'<div class="row-list" style="margin-top:20px">'+state.queue.map((text,i)=>'<div class="row"><div class="row-copy"><strong>'+esc(text)+'</strong><p>Sample dry run · ready to preview</p></div>'+button('Remove','remove-status',String(i))+'</div>').join('')+'</div>':'<p class="setting-note">Your sample queue is empty. Add a line above to try the planner.</p>');}
  function settingsView(){const tab=state.settingsTab;return head('Demo settings','Changes stay in this tab.')+'<div class="setting-tabs" aria-label="Sample settings sections">'+[['appearance','Appearance'],['alerts','Notifications'],['ai','AI & search']].map(([v,l])=>'<button type="button" data-action="settings-tab" data-value="'+v+'" aria-pressed="'+(tab===v)+'">'+l+'</button>').join('')+'</div>'+(tab==='appearance'?'<h3>Colour mode</h3><div class="theme-options" aria-label="Demo colour mode">'+[['emerald','Emerald','#65e0b5'],['cobalt','Cobalt','#8bc4ff'],['amethyst','Amethyst','#d4adff'],['copper','Copper','#f0ba89'],['light','Light','#ffffff']].map(([v,l,c])=>'<button type="button" data-action="theme" data-value="'+v+'" aria-pressed="'+(state.theme===v)+'" style="--swatch:'+c+'">'+l+'</button>').join('')+'</div><p class="settings-copy">The same colour choices are available in the Windows app. Text, controls and panels change together.</p>':tab==='alerts'?'<h3>While the app is in the tray</h3><div class="row-list">'+[['arrivals','New files saved'],['messages','New messages'],['backups','Backup completed'],['problems','Something needs attention']].map(([v,l])=>'<div class="row"><div class="row-copy"><strong>'+l+'</strong></div><button type="button" role="switch" aria-label="'+l+'" aria-checked="'+state.alerts[v]+'" data-action="alert" data-value="'+v+'" class="toggle"></button></div>').join('')+'</div><p class="setting-note">Actual Windows alerts omit contact names, file names and message text. This website never asks for notification permission.</p>':'<h3>You choose the provider and the limits</h3><p class="settings-copy" style="margin-top:12px">Ordinary archive search stays on your PC. Optional AI can read selected content, describe images and transcribe voice notes using the provider you configure.</p><div class="row"><div class="row-copy"><strong>Sample automatic transcription</strong><p>Try the control. No recording leaves this page.</p></div><button type="button" role="switch" aria-label="Sample automatic transcription" aria-checked="'+state.transcription+'" data-action="transcription" class="toggle"></button></div><p class="setting-note">This demo uses prepared search results, not a live AI service. Provider fees and data use in the app depend on your settings. <a href="privacy.html#ai-data">Read the data notice</a>.</p>');}
  function newsView(){return head('WhatsBackUp 2.15.0','In the Windows app, turn on Check before importing in Clean up → Review imports. Review uncertain files and recover skipped items there.')+'<div class="row-list">'+[['sources','Connect your drives','See how to bring files from pCloud, Google Drive and Dropbox into one Library.'],['cleanup','Review extra copies','Set aside a sample duplicate or restore it.'],['search','Search your files','Find a picture or text in a saved document.'],['library','Browse your Library','Choose a file type or source. Back keeps your filters.'],['appearance','Choose your colour','Five colour modes across the app.'],['alerts','Keep up from the tray','Choose which Windows activity alerts you receive.'],['contacts','One contact list','Compare saved WhatsApp, Google and phone contacts.']].map(([page,title,desc])=>'<div class="row"><div class="row-copy"><strong>'+title+'</strong><p>'+desc+'</p></div>'+button('Try it',page==='appearance'||page==='alerts'?'open-settings':'page',page)+'</div>').join('')+'</div><p class="setting-note"><a href="https://github.com/tasty-foods/whatsbackup/releases/latest">Read the actual release notes</a></p>';}
  function previewView(){
    const f=files.find(f=>f.id===state.file)||files[0];
    if(state.hidden.includes(f.id))return '<div class="empty"><h2>Copy set aside</h2>'+button('Review in Clean up','page','cleanup','primary')+'</div>';
    const source=f.source==='WhatsApp'?'Show original message':f.source==='Gmail'?'Show original email':'Show phone file';
    return '<div class="preview-view split-preview">'+art(f)+'<div class="preview-meta"><h2>'+esc(f.name)+'</h2><p>'+f.source+' · '+f.person+' · '+f.date+'</p>'
      +(f.kind==='voice'?'<blockquote><strong>Transcript</strong><br>'+esc(f.text)+'</blockquote>':'<p class="preview-description">'+esc(f.text)+'</p>')
      +'<div class="result-actions">'+button(source,'source',f.id,'primary')+button(state.favs.includes(f.id)?'Remove favourite':'Add to favourites','favourite',f.id)+button(state.finals.includes(f.id)?'Remove final mark':'Keep as final','final',f.id)+'</div></div></div>';
  }
  function originalView(){
    const f=files.find(item=>item.id===state.file)||files[0];
    return '<div class="preview-view">'+head(f.source==='Gmail'?'Email from '+f.person:'Phone file backup',f.date+' · '+f.source)
      +'<p>'+esc(f.source==='Gmail'?'Subject: '+f.title:'Saved file: '+f.name)+'</p><blockquote>'+esc(f.quote)+'</blockquote>'+button(icon(f.icon)+' '+esc(f.name),'open',f.id,'primary')+'</div>';
  }
  function render(scroll=mount.scrollTop){
    const views={search:searchView,home:homeView,library:libraryView,favourites:libraryView,conversations:conversationView,contacts:contactsView,phone:phoneView,topics:topicsView,finals:libraryView,sources:sourcesView,storage:storageView,cleanup:cleanupView,status:statusView,settings:settingsView,news:newsView,preview:previewView,original:originalView};
    demo.dataset.theme=state.theme;
    title.textContent=pageNames[state.page];
    const prev=trail[position-1];
    back.disabled=!prev;
    back.title=prev?'Back to '+pageNames[prev.page]:'Back';
    back.setAttribute('aria-label',back.title);
    const parent = trail.slice(0,position).reverse().find(place=>!['preview','original'].includes(place.page));
    const current=['preview','original'].includes(state.page)?parent?.page||'library':state.page;
    for(const el of sidebar.querySelectorAll('[data-page]')){
      if(el.dataset.page===current)el.setAttribute('aria-current','page');
      else el.removeAttribute('aria-current');
    }
    const more=sidebar.querySelector('details');
    more.open=!!more.querySelector('[aria-current]');
    mount.innerHTML=views[state.page]();
    const stage=mount.querySelector('.search-stage');
    if(stage){stage.prepend(orbit);orbit.hidden=false;}
    mount.scrollTop=scroll;
    const original=mount.querySelector('.highlighted');
    if(original && !scroll){
      const space=mount.getBoundingClientRect(),row=original.getBoundingClientRect();
      if(row.bottom>space.bottom-10)mount.scrollTop+=row.top-space.top-70;
    }
  }
  demo.addEventListener('click',event=>{
    const nav=event.target.closest('[data-page]');
    if(nav){browse(nav.dataset.page);return;}
    const el=event.target.closest('[data-action]');
    if(!el)return;
    const {value,action}=el.dataset;
    if(action==='back'){if(position>0)history.back();return;}
    if(action==='page'){browse(value);return;}
    if(action==='open-settings'){go('settings',{settingsTab:value});return;}
    if(action==='query'){setQuery(value);return;}
    if(action==='open'){go('preview',{file:value});return;}
    if(action==='source'){
      const file=files.find(item=>item.id===value);
      if(file.source!=='WhatsApp'){go('original',{file:value});return;}
      const chat=chats.find(c=>c.messages.some(m=>m.file===value));
      go('conversations',{chat:chat.id,channel:'all',target:chat.id+'-'+chat.messages.findIndex(m=>m.file===value)});return;
    }
    if(action==='message'){go('conversations',{chat:value.split('-')[0],channel:'all',target:value});return;}
    if(action==='chat'){go('conversations',{chat:value,channel:'all'});return;}
    if(action==='sms'){go('conversations',{channel:'SMS',chat:'nina'});return;}
    if(action==='phone-files'){go('library',{source:'Phone',kind:'all'});return;}
    if(action==='browse'){go('library',{source:'all',kind:value});return;}
    if(action==='channel'){state.channel=value;state.target='';}
    if(action==='kind')state.kind=value;
    if(action==='layout')state.layout=state.layout==='grid'?'list':'grid';
    if(action==='favourite'||action==='final'){
      const collection=action==='final'?state.finals:state.favs;
      const at=collection.indexOf(value);
      if(at<0)collection.push(value);else collection.splice(at,1);
      toast((at<0?'Added to ':'Removed from ')+(action==='final'?'Finals.':'Favourites.'));
    }
    if(action==='reset-filters'){state.kind='all';state.source='all';}
    if(action==='theme')state.theme=value;
    if(action==='settings-tab')state.settingsTab=value;
    if(action==='alert')state.alerts[value]=!state.alerts[value];
    if(action==='transcription')state.transcription=!state.transcription;
    if(action==='cleanup'){
      if(value!=='invite-copy'||state.favs.includes(value)||state.finals.includes(value)){toast('This copy is protected. Remove its favourite or final mark first.');return;}
      if(!state.hidden.includes(value))state.hidden.push(value);
      toast('Copy set aside. Original kept.');
    }
    if(action==='restore'){state.hidden=state.hidden.filter(id=>id!==value);toast('Sample copy restored.');}
    if(action==='remove-status')state.queue.splice(Number(value),1);
    if(action==='backup'){toast('Sample backup complete. No real files checked.');return;}
    if(action==='reset'){
      state=defaults();position=0;trail.length=0;showMenu(false);
      history.replaceState({demo:0},'','#demo/search');
      render(0);remember();focusHeading();toast('Sample archive reset.');return;
    }
    render();remember();
    const replacement=Array.from(mount.querySelectorAll('[data-action]')).find(item=>item.dataset.action===action&&item.dataset.value===value);
    if(replacement)replacement.focus({preventScroll:true});else focusHeading();
  });
  mount.addEventListener('change',event=>{
    if(event.target.dataset.control==='source'){
      state.source=event.target.value;render();remember();
      mount.querySelector('[data-control=source]').focus({preventScroll:true});
    }
  });
  mount.addEventListener('submit',event=>{
    event.preventDefault();
    if(event.target.id==='archive-search'){
      setQuery(new FormData(event.target).get('query').trim().slice(0,200));
      const result=mount.querySelector('.search-label');
      if(result){result.tabIndex=-1;result.focus({preventScroll:true});}
      else mount.querySelector('#archive-query').focus();
    }
    if(event.target.id==='status-form'){
      const text=String(new FormData(event.target).get('text')||'').trim().slice(0,200);
      if(text){state.queue.push(text);render();mount.querySelector('[name=text]').focus({preventScroll:true});toast('Added to sample queue. Nothing will be posted.');}
    }
  });
  function hashPage(){
    if (location.hash==='#conversations')return 'conversations';
    const page=location.hash.replace(/^#demo\//,'');
    return Object.hasOwn(pageNames,page)?page:null;
  }
  window.addEventListener('popstate',event=>{
    const dest=event.state?.demo;
    if(Number.isInteger(dest)&&trail[dest]){
      remember();position=dest;
      const {scroll,...route}=trail[dest];
      Object.assign(state,route);showMenu(false);render(scroll);focusHeading();
    }else if(hashPage()){
      state.page=hashPage();showMenu(false);render(0);focusHeading();
    }
  });
  state.page=hashPage()||'search';
  const example=new URLSearchParams(location.search).get('example');
  if(['photo','voice','logo','booking'].includes(example)&&!hashPage()){state.query=example;state.page='search';}
  history.replaceState({demo:0},'');
  document.getElementById('demo-fallback').hidden=true;
  demo.hidden=false;showMenu(false);render(0);remember();
  if (location.hash==='#conversations')demo.scrollIntoView({block:'start',behavior:'instant'});
})(typeof window!=='undefined'?window:globalThis);

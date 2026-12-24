const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const release = require('../package.json').version;
const script = fs.readFileSync('docs/assets/site.js','utf8');
const base = 'https://github.com/tasty-foods/whatsbackup/releases/';
function run(release, opts={}) {
  const panels = Array.from({length:4},(_,i)=>({hidden:i!==0}));
  const tabs = panels.map((_,i)=>({tabIndex:i? -1:0,attrs:{'aria-controls':String(i),'aria-selected':String(i===0)},listeners:{},setAttribute(k,v){this.attrs[k]=v;},getAttribute(k){return this.attrs[k];},addEventListener(k,fn){this.listeners[k]=fn;},focus(){this.focused=true;}}));
  const tablist = {hidden:true,querySelectorAll(){return tabs;},getAttribute(){return 'vertical';}};
  const published = opts.published || '1.4.1';
  const download = {href:base+'download/v'+published+'/WhatsBackUp-Setup-'+published+'.exe'};
  const version = {textContent:published},size={textContent:'',hidden:true},notes={href:base+'tag/v'+published};
  const nodes = {'[data-download]':[download],'[data-version]':[version],'[data-size]':[size],'[data-release]':[notes]};
  if (opts.home) {
    nodes['[data-download]'] = [];
    nodes['[data-release]'] = [];
    nodes['[data-size]'] = [];
  }
  const document = {querySelector(){return opts.noTour?null:tablist;},querySelectorAll(q){return nodes[q];},getElementById(id){return panels[Number(id)];}};
  const fetch = opts.fail ? ()=>Promise.reject(new Error('offline')) : async()=>({ok:true,json:async()=>release});
  vm.runInNewContext(script,{document,window:{fetch:opts.noFetch?undefined:fetch},fetch});
  return {panels,tabs,tablist,download,version,size,notes};
}
const flush = ()=>new Promise(resolve=>setImmediate(resolve));
test('website shows the same published release and installer without JavaScript',()=>{
  const home = fs.readFileSync('docs/index.html','utf8');
  const download = fs.readFileSync('docs/download.html','utf8');
  const guide = fs.readFileSync('docs/llms.txt','utf8');
  const versions = [...home.matchAll(/<span data-version>([^<]+)</g)].map(m=>m[1]);
  assert.ok(versions.length, 'The home page needs a version without JavaScript');
  for (const version of versions) assert.equal(version,release);
  assert.ok(download.includes('<span data-version>'+release+'</span>'));
  assert.ok(download.includes('<h2>In version '+release+'</h2>'));
  assert.ok(download.includes('data-download href="'+base+'download/v'+release+'/WhatsBackUp-Setup-'+release+'.exe"'));
  assert.ok(download.includes('data-release href="'+base+'tag/v'+release+'"'));
  assert.ok(guide.includes('Version covered here: '+release));
  const demo = fs.readFileSync('docs/assets/demo.js','utf8');
  assert.ok(demo.includes("head('WhatsBackUp "+release+"'"), 'Demo release notes must match the installer');
  for (const topic of ['drive-import','review-imports']) assert.ok(download.includes('href="/faq.html#'+topic+'"'));
});
test('the download page links to archive search help and Windows alert controls',()=>{
  const download = fs.readFileSync('docs/download.html','utf8');
  const faq = fs.readFileSync('docs/faq.html','utf8');
  const privacy = fs.readFileSync('docs/privacy.html','utf8');
  for (const topic of ['ask-ai','themes','notifications']) {
    assert.ok(download.includes('href="/faq.html#'+topic+'"'));
    assert.ok(faq.includes('<details id="'+topic+'">'));
  }
  assert.match(download,/src="\/assets\/desktop-search\.webp" width="1440" height="900" alt="[^"]+"/);
  assert.match(faq,/Check more pictures/);
  assert.match(faq,/Trace SVG/);
  assert.match(privacy,/up to eight resized previews per batch/);
  assert.match(privacy,/512 pixels/);
});
test('a stale GitHub response cannot downgrade the published installer',async()=>{
  const old = 'WhatsBackUp-Setup-2.10.0.exe';
  const x = run({tag_name:'v2.10.0',assets:[{name:old,browser_download_url:base+'download/v2.10.0/'+old,size:1048576}]},{published:release});
  await flush();
  assert.equal(x.version.textContent,release);
  assert.equal(x.download.href,base+'download/v'+release+'/WhatsBackUp-Setup-'+release+'.exe');
  assert.equal(x.notes.href,base+'tag/v'+release);
  assert.equal(x.size.hidden,true);
});
test('site links open existing pages and help topics',()=>{
  const origin = 'https://whatsbackup.cc';
  const pages = new Map(fs.readdirSync('docs').filter(name=>name.endsWith('.html'))
    .map(name=>['/'+name,fs.readFileSync('docs/'+name,'utf8')]));
  for (const [source,html] of pages) {
    for (const [,href] of html.matchAll(/<a\s[^>]*?href="([^"]+)"/g)) {
      const link = new URL(href,origin+source);
      if (link.origin !== origin) continue;
      const target = link.pathname === '/' ? '/index.html' : link.pathname;
      assert.ok(pages.has(target) || fs.existsSync('docs'+target),source+' → '+href);
      if (link.hash && pages.has(target)) {
        assert.ok(pages.get(target).includes('id="'+link.hash.slice(1)+'"'),source+' → '+href);
      }
    }
  }
});
test('tour changes one panel at a time and supports keyboard navigation',()=>{
  const x=run(null,{noFetch:true});
  assert.equal(x.tablist.hidden,false);
  x.tabs[2].listeners.click();
  assert.deepEqual(x.panels.map(p=>p.hidden),[true,true,false,true]);
  assert.equal(x.tabs[2].attrs['aria-selected'],'true');
  let prevented=false;
  x.tabs[2].listeners.keydown({key:'End',preventDefault(){prevented=true;}});
  assert.ok(prevented && x.tabs[3].focused);
  assert.equal(x.tabs[3].tabIndex,0);
  x.tabs[3].listeners.keydown({key:'ArrowRight',preventDefault(){}});
  assert.equal(x.panels[0].hidden,false);
  x.tabs[0].listeners.keydown({key:'ArrowLeft',preventDefault(){}});
  assert.equal(x.panels[3].hidden,false);
  x.tabs[3].listeners.keydown({key:'Home',preventDefault(){}});
  assert.equal(x.panels[0].hidden,false);
  x.tabs[0].listeners.keydown({key:'ArrowDown',preventDefault(){}});
  assert.equal(x.panels[1].hidden,false);
  x.tabs[1].listeners.keydown({key:'ArrowUp',preventDefault(){}});
  assert.equal(x.panels[0].hidden,false);
});
test('offline release lookup retains the working published installer',async()=>{
  const x=run(null,{fail:true,noTour:true}); await flush();
  assert.equal(x.version.textContent,'1.4.1');
  assert.equal(x.size.hidden,true);
  assert.match(x.download.href,/v1\.4\.1\/WhatsBackUp-Setup-1\.4\.1\.exe$/);
});
test('new stable release updates installer, label, size and notes together',async()=>{
  const url=base+'download/v1.4.2/WhatsBackUp-Setup-1.4.2.exe';
  const x=run({tag_name:'v1.4.2',assets:[{name:'WhatsBackUp-Setup-1.4.2.exe',browser_download_url:url,size:250*1048576}]}); await flush();
  assert.equal(x.download.href,url); assert.equal(x.version.textContent,'1.4.2'); assert.equal(x.size.textContent,'250 MB'); assert.equal(x.notes.href,base+'tag/v1.4.2');
  assert.equal(x.size.hidden,false);
});
test('home shows the matching release without a direct installer button',async()=>{
  const url=base+'download/v1.4.2/WhatsBackUp-Setup-1.4.2.exe';
  const x=run({tag_name:'v1.4.2',assets:[{name:'WhatsBackUp-Setup-1.4.2.exe',browser_download_url:url}]},{home:true,noTour:true});
  await flush();
  assert.equal(x.version.textContent,'1.4.2');
});
test('untrusted installer URLs, prereleases and missing assets retain the fallback',async()=>{
  for(const rel of [{tag_name:'v1.4.2',assets:[{name:'WhatsBackUp-Setup-1.4.2.exe',browser_download_url:'https://example.com/fake.exe'}]},{tag_name:'v1.4.2',prerelease:true,assets:[]},{tag_name:'v1.4.2',assets:[]}]) {
    const x=run(rel);await flush(); assert.equal(x.version.textContent,'1.4.1'); assert.match(x.download.href,/v1\.4\.1\//);
  }
});

test('the interactive website offers the same colour choices as the desktop',()=>{
  const app = fs.readFileSync('public/index.html','utf8');
  const home = fs.readFileSync('docs/index.html','utf8');
  const demo = fs.readFileSync('docs/assets/demo.js','utf8');
  const styles = fs.readFileSync('docs/assets/demo.css','utf8');
  const options = app.match(/<select[^>]*id="set-uiTheme"[^>]*>([\s\S]*?)<\/select>/)[1];
  for(const [colour,label] of [['emerald','Emerald'],['cobalt','Cobalt'],['amethyst','Amethyst'],['copper','Copper'],['light','Light']]){
    assert.ok(options.includes('>'+label+'</option>'),label);
    assert.ok(demo.includes("['"+colour+"','"+label+"'"),label);
    assert.ok(colour==='emerald'||styles.includes('[data-theme='+colour+']'),colour);
  }
  assert.match(home,/Interactive WhatsBackUp demonstration/);
  assert.match(home,/Fictional messages and files/);
});

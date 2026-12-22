const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {files,chats,searchArchive,searchMessages,filterFiles,esc} = require('../docs/assets/demo.js');

test('a natural-language booking query finds the document and its source',()=>{
  const results=searchArchive('Where is the lake house booking?');
  assert.equal(results[0].id,'booking');
  assert.equal(results[0].person,'Nina');
  assert.ok(chats[0].messages.some(m=>m.file===results[0].id&&m.text===results[0].quote));
});
test('an unrelated query is empty; small substrings cannot fabricate a match',()=>{
  assert.deepEqual(searchArchive('zzz-no-match'),[]);
  assert.deepEqual(searchArchive('zzzzzz'),[]);
  assert.deepEqual(searchArchive('the'),[]);
  assert.deepEqual(searchArchive(''),[]);
});
test('source filters are applied before search results are returned',()=>{
  assert.equal(searchArchive('logo','Gmail')[0].id,'logo');
  assert.deepEqual(searchArchive('logo','WhatsApp'),[]);
});
test('voice and plural photo queries find the corresponding sample types',()=>{
  assert.equal(searchArchive('voice note')[0].kind,'voice');
  assert.equal(searchArchive('photos')[0].kind,'photo');
});
test('library filtering composes source, kind, favourites and removed copies',()=>{
  assert.deepEqual(filterFiles({source:'Phone'}).map(f=>f.id),['timetable']);
  assert.deepEqual(filterFiles({kind:'photo'}).map(f=>f.id),['lake']);
  assert.deepEqual(filterFiles({favourites:true,favs:['booking','lake'],hidden:['lake']}).map(f=>f.id),['booking']);
  assert.equal(filterFiles({hidden:['invite']}).length,files.length-1);
  assert.equal(filterFiles().length,files.length);
});
test('setting aside the extra copy preserves its original and can be restored',()=>{
  const copy=files.find(f=>f.id==='invite-copy');
  const original=files.find(f=>f.id===copy.copyOf);
  assert.ok(original);
  assert.equal(copy.text,original.text);
  const after=filterFiles({hidden:[copy.id]});
  assert.ok(after.some(f=>f.id===original.id));
  assert.ok(!after.some(f=>f.id===copy.id));
  assert.ok(filterFiles().some(f=>f.id===copy.id));
});
test('sample text is escaped before entering HTML',()=>{
  assert.equal(esc('<img src=x onerror="bad()"> &'), '&lt;img src=x onerror=&quot;bad()&quot;&gt; &amp;');
});
test('the illustrative stories cannot be presented to search engines as ratings',()=>{
  const html=fs.readFileSync('docs/index.html','utf8');
  assert.match(html,/Illustrative experiences, not customer reviews/);
  assert.equal((html.match(/Illustrative use case/g)||[]).length,3);
  assert.doesNotMatch(html,/aggregateRating|ratingValue|reviewRating|"@type"\s*:\s*"Review"/);
});

test('find a caption or a text message and keep the exact source',()=>{
  assert.equal(searchArchive('breakfast')[0].id,'lake');
  assert.deepEqual(searchArchive('breakfast','all',['lake']),[]);
  const [hit]=searchMessages('bring a salad');
  assert.equal(hit.chat.id,'alex');
  assert.equal(hit.message.channel,'SMS');
  assert.equal(hit.chat.messages[hit.index],hit.message);
  assert.deepEqual(searchMessages('   '),[]);
  assert.deepEqual(searchMessages('no such message'),[]);
});

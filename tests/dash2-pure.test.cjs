'use strict';
// Page-free helpers in public/app.js used by conversations, Quick play and the
// AI settings, loaded from between their markers.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

function loadPure() {
  const start = APP.indexOf('/* dash2-pure:start');
  const end = APP.indexOf('/* dash2-pure:end */');
  assert.ok(start >= 0 && end > start, 'dash2-pure markers present in public/app.js');
  return vm.runInNewContext(APP.slice(start, end) + '\nDash2Pure;', {});
}
const P = loadPure();

test('empty conversations offer only the next available action', () => {
  for (const channel of ['all', 'whatsapp']) {
    for (const status of [null, 'starting', 'authenticated', 'disconnected']) {
      assert.equal(P.conversationStart(channel, status).action, 'connection');
    }
    assert.equal(P.conversationStart(channel, 'qr').action, 'link');
    assert.equal(P.conversationStart(channel, 'ready').action, 'history');
  }
  for (const status of [null, 'qr', 'ready']) {
    assert.equal(P.conversationStart('sms', status).action, 'keyphone');
  }
});

test('snippetToHtml escapes markup and turns the markers into <mark>', () => {
  assert.equal(P.snippetToHtml('send the [[invoice]] <b>now</b>'), 'send the <mark>invoice</mark> &lt;b&gt;now&lt;/b&gt;');
  assert.equal(P.snippetToHtml('[[<img src=x>]]'), '<mark>&lt;img src=x&gt;</mark>');
  assert.equal(P.snippetToHtml('half [[open'), 'half open');
  assert.equal(P.snippetToHtml(null), '');
});

test('indexForScroll ignores the positions of a glide under way', () => {
  assert.equal(P.indexForScroll(0, 800, null), 0);
  assert.equal(P.indexForScroll(1210, 800, null), 2);
  // Gliding from slide 3 to slide 4: half way still rounds to 3, but means nothing.
  assert.equal(P.indexForScroll(2500, 800, 4), null);
  assert.equal(P.indexForScroll(3199, 800, 4), 4);
  assert.equal(P.indexForScroll(3200, 800, 4), 4);
  assert.equal(P.indexForScroll(100, 0, null), null);
});

test('parseMoney keeps cents, leaves a blank box alone and refuses junk', () => {
  assert.equal(P.parseMoney(''), null);
  assert.equal(P.parseMoney('   '), null);
  assert.equal(P.parseMoney('0.5'), 0.5);
  assert.equal(P.parseMoney('0,5'), 0.5);
  assert.equal(P.parseMoney('12.345'), 12.35);
  assert.equal(P.parseMoney('0'), 0);
  assert.ok(Number.isNaN(P.parseMoney('five')));
  assert.ok(Number.isNaN(P.parseMoney('-1')));
});

test('syncRefusal gives full sentences for the known refusals', () => {
  assert.match(P.syncRefusal('Sync already running'), /already running/);
  assert.match(P.syncRefusal('WhatsApp not linked'), /not connected/);
  assert.match(P.syncRefusal('history import is running'), /history import/);
  assert.match(P.syncRefusal('The operation was aborted due to timeout'), /background/);
  assert.equal(P.syncRefusal(''), 'Could not sync this chat.');
});

// Checks on the page script itself, for fixes that need a browser to run.
test('Status Studio rows escape what a stored schedule says (sec-06)', () => {
  assert.ok(!APP.includes('<span class="when">${slotWhen(s)}</span>'), 'slot time is escaped');
  assert.ok(!APP.includes('${SRC[s.source] || s.source}'), 'slot source is escaped');
  assert.ok(APP.includes('${escapeHtml(String(item.type))}'), 'queue item type is escaped');
});

test('deleting AI labels says spending still counts and checks the reply (C15)', () => {
  const at = APP.indexOf("('btn-ai-wipe')");
  assert.ok(at > 0);
  const block = APP.slice(at, at + 1400);
  assert.match(block, /still counts towards your monthly limit/);
  assert.match(block, /requestJson\('\/api\/ai\/wipe'/);
});

test('Forget removes the key of the provider on screen (dash2-05)', () => {
  assert.ok(APP.includes("bridge.setAiKey('', who)"));
  assert.ok(!APP.includes("bridge.setAiKey('')"));
});

test("Home's 'on this PC only' button filters through the gallery's render (dash3-04)", () => {
  assert.ok(APP.includes("if (button.id === 'ov-local') Backup.showOnlyHere()"));
});

test('Quick play no longer keeps a hidden window alive (dash2-08)', () => {
  assert.ok(!APP.includes('#reels:not(.hidden), #cl-groups'));
  assert.match(APP, /state\.quickPlay = playing/);
});

'use strict';
// Checks on the dashboard markup that need no browser: the page stays
// well-formed, ids are unique, and the controls other parts of the app rely on
// are present with the wording the owner was promised.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const PUBLIC = path.join(__dirname, '..', 'public');
const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

function tags(source) {
  const text = source.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  return [...text.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g)].map((m) => ({ raw: m[0], tag: m[1].toLowerCase(), attrs: m[2] || '', closing: m[0][1] === '/' }));
}
const all = tags(html);
const byId = (id) => all.find((t) => !t.closing && new RegExp('\\bid="' + id + '"').test(t.attrs));

test('index.html opens and closes every element in order', () => {
  const stack = [], problems = [];
  for (const t of all) {
    if (VOID.has(t.tag) || t.raw.endsWith('/>')) continue;
    if (!t.closing) { stack.push(t.tag); continue; }
    if (stack[stack.length - 1] === t.tag) stack.pop();
    else { problems.push(`</${t.tag}> while <${stack[stack.length - 1]}> is open`); const at = stack.lastIndexOf(t.tag); if (at >= 0) stack.length = at; }
  }
  assert.deepStrictEqual(problems, []);
  assert.deepStrictEqual(stack, [], 'elements left open');
});

test('index.html uses every id once and has one main landmark', () => {
  const seen = new Map(), dupes = [];
  for (const t of all) {
    const m = !t.closing && /\bid="([^"]+)"/.exec(t.attrs);
    if (!m) continue;
    if (seen.has(m[1])) dupes.push(m[1]); else seen.set(m[1], true);
  }
  assert.deepStrictEqual(dupes, []);
  assert.strictEqual(all.filter((t) => t.tag === 'main' && !t.closing).length, 1);
});

test('the offline release history starts with the packaged version', () => {
  const history = html.match(/<section id="view-news"[^>]*>([\s\S]*?)<\/section>/)?.[1];
  assert.ok(history, 'release history ships in the dashboard');
  const versions = [...history.matchAll(/class="release-version">Version ([\d.]+)</g)].map(match => match[1]);
  assert.equal(versions[0], require('../package.json').version);
  assert.ok(versions.length > 1);
  assert.equal(new Set(versions).size, versions.length);
});

test('the AI tab has the document-text switch, off by default, with plain wording', () => {
  const box = byId('ai-send-document-text');
  assert.ok(box, '#ai-send-document-text exists');
  assert.match(box.attrs, /type="checkbox"/);
  assert.doesNotMatch(box.attrs, /\bchecked\b/);
  const pane = html.slice(html.indexOf('data-pane="ai"'));
  assert.ok(pane.indexOf('id="ai-send-document-text"') > 0, 'switch sits in the AI pane');
  assert.ok(html.includes('Also send the text of documents to the AI service for sorting'));
  assert.ok(html.includes('ChatGPT can read indexed text even when AI sorting is off.'));
  assert.ok(!/keep document processing entirely local/i.test(html), 'old promise is gone');
});

test('skipped chats are described as not saved at all', () => {
  assert.ok(html.includes('Skipped chats are not saved at all - no files, no text.'));
});

test('ChatGPT, Gemini and the history import each have a Stop button', () => {
  for (const id of ['cgpt-stop', 'gem-stop', 'btn-backfill-stop']) {
    const el = byId(id);
    assert.ok(el, '#' + id + ' exists');
    assert.strictEqual(el.tag, 'button');
    assert.match(el.attrs, /class="[^"]*\bhidden\b/, '#' + id + ' starts hidden');
  }
});

test('the hidden download-everything link is gone', () => {
  assert.ok(!byId('zip'));
  assert.ok(!html.includes('/api/zip'));
});

test('settings tabs and panels point at each other', () => {
  const tabs = all.filter((t) => !t.closing && /role="tab"/.test(t.attrs));
  assert.ok(tabs.length >= 8);
  assert.strictEqual(tabs.filter((t) => /aria-selected="true"/.test(t.attrs)).length, 1);
  for (const tab of tabs) {
    const id = /\bid="([^"]+)"/.exec(tab.attrs)[1];
    const panelId = /aria-controls="([^"]+)"/.exec(tab.attrs)[1];
    const panel = byId(panelId);
    assert.ok(panel, panelId + ' exists');
    assert.match(panel.attrs, /role="tabpanel"/);
    assert.match(panel.attrs, new RegExp('aria-labelledby="' + id + '"'));
  }
});

test('every element the dashboard scripts look up by id exists', () => {
  const scripts = fs.readdirSync(PUBLIC).filter((f) => f.endsWith('.js'));
  const source = scripts.map((f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8')).join('\n');
  // Built at runtime, or looked up inside the PDF viewer frame.
  const dynamic = new Set(['page', 'zip']);
  const missing = [];
  for (const m of source.matchAll(/(?:getElementById|\$\$?)\(\s*['"]([\w-]+)['"]\s*\)/g)) {
    const id = m[1];
    if (dynamic.has(id) || byId(id)) continue;
    if (new RegExp(`id\\s*=\\s*['"]${id}['"]|\\.id\\s*=\\s*['"]${id}['"]|id=\\\\?"${id}`).test(source)) continue;
    missing.push(id);
  }
  assert.deepStrictEqual([...new Set(missing)], []);
});

test('Gmail and Google Photos ask before disconnecting', () => {
  const js = fs.readFileSync(path.join(PUBLIC, 'connections.js'), 'utf8');
  for (const id of ['gmail-disconnect', 'gp-picker-disconnect']) {
    const at = js.indexOf(`$('${id}').onclick`);
    assert.ok(at > 0, id + ' handler found');
    assert.match(js.slice(at, at + 400), /confirm\(/, id + ' asks first');
  }
});

test('Gmail offers to retry the emails it set aside', () => {
  const js = fs.readFileSync(path.join(PUBLIC, 'connections.js'), 'utf8');
  assert.match(js, /id="gmail-retry-skipped" class="btn hidden"/, 'button starts hidden');
  const at = js.indexOf("$('gmail-retry-skipped').onclick");
  assert.ok(at > 0, 'retry handler found');
  assert.match(js.slice(at, at + 200), /\/api\/gmail\/retry-skipped/);
  assert.match(js, /state\.skippedEmails/, 'shown only from the state count');
});

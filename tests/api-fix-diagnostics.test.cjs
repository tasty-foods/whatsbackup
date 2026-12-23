'use strict';
// The support report is made to be pasted into an email: no name of a person
// or a chat may be in it, in any script, and it must stay readable.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

function moduleLoad(file, overrides, globals) {
  const context = {
    module: { exports: {} }, console, process, Buffer, URL, setTimeout, clearTimeout, setImmediate, ...globals,
    require: (name) => (name in overrides ? overrides[name] : name.startsWith('./') ? {} : require(name)),
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src', file), 'utf8'), context);
  return context.module.exports;
}

async function answer(t, log, { chats = [], chatList = [], people = [], records = [], state = {}, globals } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-api-diagnostics-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'log'), log);
  const dir = (name) => path.join(root, name);
  const createApp = moduleLoad('web.js', {
    './config': { PUBLIC_DIR: path.resolve(__dirname, '../public'), DATA_DIR: root, IMAGES_DIR: dir('images'), VIDEO_DIR: dir('videos'), LOCAL_VIDEO_DIR: dir('videos'), FILES_DIR: dir('files'), CLOUD_ROOT: '', APP_HOME: root, MEDIA_ROOT: root },
    './paths': { DATA_DIR: root }, './settings': moduleLoad('settings.js', { './paths': { DATA_DIR: root } }), './logger': { FILE: path.join(root, 'log') },
    './store': { listRecords: () => records, everyRecord: () => records, get: () => null, hiddenIds: () => new Set() },
    './messages': { listChats: () => chats, allChats: () => chatList, allContacts: () => people },
    './whatsapp': { getState: () => Object.defineProperties({ status: 'ready' }, Object.getOwnPropertyDescriptors(state)), getHealth: () => ({}) },
    './ai': { store: {} }, './cleanup': { QUARANTINE_DIR: dir('quarantine') }, './media-export': { register() {} },
  }, globals);
  const server = await new Promise((resolve) => { const s = createApp().listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/diagnostics`);
  return { status: res.status, text: await res.text() };
}
const report = async (...args) => JSON.parse((await answer(...args)).text);

test('names known only from saved files and contacts are taken out, in every script', async (t) => {
  const out = await report(t, [
    '[capture] 23-12-2026 10:00:00  IMAGE ←recv  משפחת ווייס  (12 KB)',
    '[capture] could not open the picture of Zoë Müller, asked for by Ярослав and by 李明',
    '[history] skip chat "רבקה" (timeout)',
    '[store] רבקהלע is another word',
  ].join('\n') + '\n', {
    records: [{ id: 'a', chat: 'משפחת ווייס' }, { id: 'b', chat: 'Zoë Müller' }],
    people: [{ name: 'רבקה', pushname: 'Ярослав', short_name: '李明', number: '32470000001' }],
  });
  assert.equal(out.logTail, [
    '[capture] 23-12-2026 10:00:00  IMAGE ←recv  [chat]  (12 KB)',
    '[capture] could not open the picture of [chat], asked for by [chat] and by [chat]',
    '[history] skip chat "[chat]" (timeout)',
    '[store] רבקהלע is another word',
  ].join('\n') + '\n');
});

test('a two-letter name goes as a whole word and never out of the middle of one', async (t) => {
  const out = await report(t, [
    '[capture] 23/12/2026  IMAGE →sent  Al  (3 KB)',
    '[history] Import done. All 120 items from Al, 4 skipped at 10:12.',
    '[capture] a file of מא was saved, not of מאמא',
    '[sync] 1 chats checked, a batch of 12',
  ].join('\n') + '\n', { chats: [{ chatName: 'Al' }, { chatName: '1' }, { chatName: 'a' }, { chatName: '12' }], records: [{ id: 'a', chat: 'מא' }] });
  assert.equal(out.logTail, [
    '[capture] 23/12/2026  IMAGE →sent  [chat]  (3 KB)',
    '[history] Import done. All 120 items from [chat], 4 skipped at 10:12.',
    '[capture] a file of [chat] was saved, not of מאמא',
    '[sync] 1 chats checked, a batch of 12',
  ].join('\n') + '\n');
});

test('the old name of a renamed chat goes too, although nothing is called that any more', async (t) => {
  const out = await report(t, [
    '[capture] 23/12/2026  VIDEO ←recv  Old Club (2)  (900 KB)',
    '[sync] "Old Club (2)" has more new messages than one catch-up reads - older ones are missing',
    '[history] skip chat "Старый "клуб"" (timeout)',
    "[backup] ENOENT: open 'D:\\media\\images\\20261223-100000__in__Old Club _2___AB12CD34EF.jpg'",
    '[backup] not copied for Old Garden: the drive is away',
    '[link] Ready. Linked as Dovid W. Capturing images & videos now.',
    '[history] 32470000001@c.us and 120363-99@g.us were skipped',
  ].join('\n') + '\n', { chats: [{ chatName: 'New Club' }], records: [{ id: 'a', chat: 'New Garden', filename: '20250101-090000__out__Old Garden__XY.jpg' }] });
  assert.equal(out.logTail, [
    '[capture] 23/12/2026  VIDEO ←recv  [chat]  (900 KB)',
    '[sync] "[chat]" has more new messages than one catch-up reads - older ones are missing',
    '[history] skip chat "[chat]" (timeout)',
    "[backup] ENOENT: open 'D:\\media\\images\\20261223-100000__in__[chat]__AB12CD34EF.jpg'",
    '[backup] not copied for [chat]: the drive is away',
    '[link] Ready. Linked as [chat]. Capturing images & videos now.',
    '[history] [chat] and [chat] were skipped',
  ].join('\n') + '\n');
});

test('words the owner wrote for a status, and the album it came from, stay out', async (t) => {
  const out = await report(t, '[status] Posted card: “Mazel tov ”to”\nall of you”\n[status] Posted image from album: Bar mitzvah\n[status] Slot 3: nothing to post (album is empty)\n');
  assert.equal(out.logTail, '[status] Posted card: “[text]”\n[status] Posted image from album: [chat]\n[status] Slot 3: nothing to post (album is empty)\n');
});

test('the app\'s own words stay readable when a chat or a contact is called the same', async (t) => {
  const line = '[link] the WhatsApp page did not answer; Gemini, ChatGPT and Google Photos are fine [chat] %HOME%\n';
  const names = ['WhatsApp', 'Gemini', 'ChatGPT', 'Google Photos', 'chat', 'HOME'];
  assert.equal((await report(t, line, { records: names.map((chat, i) => ({ id: String(i), chat })) })).logTail, line);
});

test('names in the last error are taken out as well', async (t) => {
  const out = await report(t, '', { people: [{ name: 'רבקה' }], state: { lastError: 'No file from רבקה', health: { ok: false, consecutiveFailures: 2, lastError: "EPERM: 'D:\\media\\images\\20261223-100000__in__Old Club__AB12.jpg'" } } });
  assert.equal(out.state.lastError, 'No file from [chat]');
  assert.deepEqual(out.state.health, { ok: false, consecutiveFailures: 2, lastError: "EPERM: 'D:\\media\\images\\20261223-100000__in__[chat]__AB12.jpg'" });
});

test('any sign may stand inside a name', async (t) => {
  const signs = [...Array.from({ length: 0x7f - 0x21 }, (_, i) => String.fromCharCode(0x21 + i)).filter((c) => /[^A-Za-z0-9]/.test(c)), '\u05f4', '\u2019', '\u2013', '\u00a0', '\u200f', '\t', '\\d', '\\p{L}', '(?:', '\u{1f382}', '\ud83d'];
  const names = signs.flatMap((c) => ['Anne' + c + 'Marie', c + 'Zed' + c + 'Q' + c]).map((n) => n.trim());
  const out = await answer(t, names.map((n, i) => '[x] item ' + i + ' of ' + n + ' lost').join('\n') + '\n', { people: names.map((name) => ({ name })) });
  assert.equal(out.status, 200);
  assert.equal(JSON.parse(out.text).logTail, names.map((n, i) => '[x] item ' + i + ' of [chat] lost').join('\n') + '\n');
});

// A pattern that cannot be made: what the hyphen did, kept possible for the test.
class Fussy extends RegExp { constructor(source, flags) { if (/Zelda/.test(source)) throw new SyntaxError('Invalid regular expression: /' + source + '/'); super(source, flags); } }

test('when the names cannot be taken out one by one, the lines that hold one are left out', async (t) => {
  const out = await answer(t, '[a] starts\n[b] nothing from Zelda today\n[c] ends\n', { people: [{ name: 'Zelda' }], globals: { RegExp: Fussy }, state: { lastError: 'No file from Zelda' } });
  assert.equal(out.status, 200);
  assert.ok(!out.text.includes('Zelda'));
  const body = JSON.parse(out.text);
  assert.equal(body.logTail, '[a] starts\n[left out]\n[c] ends\n');
  assert.equal(body.state.lastError, '[left out]');
});

test('a report that cannot be made says so without a name, in the answer and in the log', async (t) => {
  const logged = [];
  const out = await answer(t, '', { state: { get lastError() { throw new Error('no idea who Zelda is'); } }, globals: { console: { ...console, error: (...a) => logged.push(a.join(' ')) } } });
  assert.equal(out.status, 500);
  assert.deepEqual(JSON.parse(out.text), { ok: false, error: 'The diagnostic report could not be made. Open the logs folder instead.' });
  assert.equal(logged.length, 1);
  assert.ok(!logged[0].includes('Zelda'), logged[0]);
});

test('only the end of a long log is read, and it never starts halfway a name', async (t) => {
  const lines = Array.from({ length: 40000 }, (_, i) => `[capture] 23/12/2026  IMAGE ←recv  משפחת ווייס  (${i} KB)`);
  const read = [], original = fs.readFileSync;
  fs.readFileSync = function (file, ...rest) { if (path.basename(String(file)) === 'log') read.push(file); return original.call(this, file, ...rest); };
  t.after(() => { fs.readFileSync = original; });
  const out = await report(t, lines.join('\n') + '\n', {});
  assert.deepEqual(read, []);
  const kept = out.logTail.trimEnd().split('\n');
  assert.ok(out.logTail.length <= 8000 && kept.length > 100, 'about as much as before: ' + kept.length);
  assert.equal(kept.at(-1), '[capture] 23/12/2026  IMAGE ←recv  [chat]  (39999 KB)');
  for (const line of kept) assert.match(line, /^\[capture\] .* \[chat\]  \(\d+ KB\)$/);
});

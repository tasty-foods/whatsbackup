const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

// src/web.js loaded with fake neighbours, the same way tests/workspace-api.test.cjs does it.
function moduleLoad(file, overrides) {
  const context = {
    module: { exports: {} }, console, process, Buffer, URL, setTimeout, clearTimeout, setImmediate,
    require: (name) => (name in overrides ? overrides[name] : name.startsWith('./') ? {} : require(name)),
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src', file), 'utf8'), context);
  return context.module.exports;
}

function request(base, route, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + route, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function startApp(t, { chats = [], overrides = {}, records = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whatsbackup-web-guards-'));
  const images = path.join(root, 'images'), videos = path.join(root, 'videos'), files = path.join(root, 'files');
  for (const dir of [images, videos, files]) fs.mkdirSync(dir);
  const cfg = { PUBLIC_DIR: path.resolve(__dirname, '../public'), DATA_DIR: root, IMAGES_DIR: images, VIDEO_DIR: videos, LOCAL_VIDEO_DIR: videos, FILES_DIR: files, CLOUD_ROOT: '', APP_HOME: root, MEDIA_ROOT: root };
  const settings = moduleLoad('settings.js', { './paths': { DATA_DIR: root } });
  const counts = { labels: 0, embed: 0 };
  const revs = { labels: 1, groups: 1 };
  const ai = {
    store: {
      revision: () => revs.labels,
      groupsRevision: () => revs.groups,
      labelsWithGroups: () => { counts.labels++; return [{ kind: 'image', refId: 'a', label: { caption: 'beach' } }]; },
      listGroups: () => [], membersOf: () => [],
    },
    embedConfig: () => { counts.embed++; return { provider: 'gemini', embedModel: 'text-embedding' }; },
    remainingBudget: () => 5,
  };
  const store = {
    get: (id) => records[id] || null, listRecords: () => [], hiddenIds: () => new Set(),
    catalogRevision: () => 's1:5',
    addedSince: (token) => (token === 's1:4' ? { token: 's1:5', added: [{ id: 'n1', kind: 'image' }, { id: 'n2', kind: 'video' }] } : null),
  };
  const searchCalls = [];
  const createApp = moduleLoad('web.js', {
    './config': cfg, './paths': { DATA_DIR: root }, './settings': settings, './store': store, './ai': ai,
    './logger': { FILE: path.join(root, 'log') }, './messages': { listChats: () => chats },
    './whatsapp': { getState: () => ({ status: 'ready' }), getHealth: () => ({ needsRelink: false, health: { ok: true } }) },
    './search': { searchAll: async (q, options) => { searchCalls.push(options); return { query: q, media: [], messages: [] }; }, parseQuery: () => ({}) },
    './cleanup': { QUARANTINE_DIR: path.join(root, 'quarantine') }, './media-export': { register() {} },
    // A route that fails on purpose, to see how a failure is answered.
    './chatgpt': { getState: () => { throw new Error('forced failure for this test'); } },
    ...overrides,
  });
  const server = await new Promise((resolve) => { const s = createApp().listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { base: 'http://127.0.0.1:' + server.address().port, root, images, videos, settings, counts, revs, searchCalls, createApp };
}

test('Keyphone source control requires explicit local opt-in and reports its own storage totals', async t => {
  const choices = [];
  const source = { status: () => ({ available: true, enabled: !!choices.at(-1) }),
    configure(value) { choices.push(value); return this.status(); } };
  const app = await startApp(t, { overrides: {
    './keyphone-import': source,
    './store': { hiddenIds: () => new Set(), listRecords: () => [
      { id:'1', source:'keyphone', size:120 }, { id:'2', size:10 }, { id:'3', source:'keyphone', sample:true, size:100 },
    ] },
  } });
  const endpoint = '/api/keyphone/import';
  assert.equal((await request(app.base, endpoint)).json.enabled, false);
  for (const body of [{}, {enabled:'true'}, {enabled:1}]) {
    assert.equal((await request(app.base, endpoint, { method:'POST', body })).status, 400);
  }
  assert.equal((await request(app.base, endpoint, { method:'POST', headers:{Origin:'https://example.org'}, body:{enabled:true} })).status, 403);
  assert.deepEqual(choices, []);
  for (const enabled of [true, false]) {
    assert.equal((await request(app.base, endpoint, { method:'POST', body:{enabled} })).json.enabled, enabled);
  }
  const summary = (await request(app.base, '/api/sources/summary')).json;
  assert.deepEqual(summary.keyphone, {count:1, bytes:120});
  assert.deepEqual(summary.whatsapp, {count:1, bytes:10});
});

test('Keyphone local previews are private, opt-in, read-only and independent from the writable archive', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-keyphone-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const phone = path.join(root, 'KeyphoneDesk'), usb = path.join(phone, 'USB', 'Phone', 'DCIM');
  const marker = path.join(phone, 'whatsbackup-photos'), bt = path.join(phone, 'Received');
  const app = await startApp(t, { overrides: { './keyphone': require('../src/keyphone').createPhotos(phone) } });
  const photos = app.base + '/api/keyphone/photos';
  const list = async (query = '') => (await fetch(photos + query)).json();
  const picture = color => require('sharp')({ create: { width: 550, height: 400, channels: 3, background: color } }).jpeg().toBuffer();
  const original = await picture('red'), changed = await picture('green');
  for (const dir of [usb, bt, path.join(usb, '.thumbnails'), path.join(usb, 'cache'), path.join(bt, 'nested'), path.join(root, 'elsewhere')]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'photo.jpg'), dir === usb || dir === bt ? original : changed);
  }
  fs.writeFileSync(path.join(phone, 'sms.dat'), changed);
  fs.writeFileSync(path.join(usb, 'data.jpg'), 'not a photo');
  fs.writeFileSync(path.join(usb, 'backup.txt'), changed);
  fs.linkSync(path.join(phone, 'sms.dat'), path.join(usb, 'linked.jpg'));
  fs.symlinkSync(path.join(root, 'elsewhere'), path.join(usb, 'linked'), 'junction');
  assert.deepEqual((await list()).items, []);
  fs.writeFileSync(marker, 'enabled');
  const { revision, items } = await list();
  assert.equal(items.length, 1);
  const row = items[0];
  assert.equal(row.source, 'keyphone');
  assert.equal(row.filename, 'photo.jpg');
  assert.equal(JSON.stringify(items).includes('DCIM'), false);
  assert.equal(JSON.stringify(items).includes('KeyphoneDesk'), false);
  assert.deepEqual(await list('?after=' + revision), { revision });
  assert.deepEqual((await request(app.base, '/api/list')).json, []);
  const full = app.base + row.serve, thumb = app.base + '/api/thumbnail/' + row.id;
  const response = await fetch(full);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.equal(response.headers.get('content-security-policy'), 'sandbox');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), original);
  const preview = await require('sharp')(Buffer.from(await (await fetch(thumb)).arrayBuffer())).metadata();
  assert.equal(preview.width, 420);
  for (const url of [photos, full, thumb]) {
    assert.equal((await fetch(url, { headers:{ Origin:'https://example.org' } })).status, 403);
    assert.equal((await fetch(url, { method:'DELETE' })).status, 404);
  }
  assert.equal((await fetch(photos + '/sms.dat')).status, 404);
  assert.equal((await fetch(photos + '/..%2Fsms.dat')).status, 404);
  fs.writeFileSync(path.join(usb, 'photo.jpg'), changed);
  assert.equal((await fetch(full)).status, 404, 'changed content must not answer under the previous id');
  const update = await list('?after=' + revision);
  assert.equal(update.items.length, 2);
  assert.notEqual(update.revision, revision);
  assert.deepEqual(fs.readFileSync(path.join(usb, 'photo.jpg')), changed);
  fs.rmSync(marker);
  assert.equal((await fetch(full)).status, 404);
  assert.equal((await fetch(thumb)).status, 404);
  assert.deepEqual((await list()).items, []);
});

test('file names, folders and AI addresses are checked before they are used', () => {
  const web = moduleLoad('web.js', {});
  // Inside the program folder or not, without regard to case or a trailing slash.
  assert.equal(web.isInside('D:\\WhatsBackUp', 'd:\\whatsbackup\\Media\\'), true);
  assert.equal(web.isInside('D:\\WhatsBackUp', 'D:\\WhatsBackUp'), true);
  assert.equal(web.isInside('D:\\WhatsBackUp', 'D:\\WhatsBackUp Media'), false);
  assert.equal(web.isInside('D:\\WhatsBackUp', 'E:\\Photos'), false);
  // Two dots in a row are fine; folders, drives and alternate streams are not.
  assert.equal(web.safeName('Mom...jpg'), 'Mom...jpg');
  assert.equal(web.safeName('v2..final.pdf'), 'v2..final.pdf');
  for (const bad of ['..', '.', 'a/b.jpg', 'a\\b.jpg', 'a.txt:stream', 'C:x', '', null, 5]) assert.equal(web.safeName(bad), null, String(bad));
  // Folders: a drive letter or nothing; never a network share.
  const dir = web.SETTING_SPEC.mediaRoot;
  assert.equal(web.coerce(dir, 'D:\\Media'), 'D:\\Media');
  assert.equal(web.coerce(dir, ''), '');
  assert.equal(web.coerce(dir, '\\\\server\\share'), undefined);
  assert.equal(web.coerce(dir, 'relative\\folder'), undefined);
  // AI address: https, or http on this PC only, never with a password inside.
  const url = web.SETTING_SPEC.aiBaseUrl;
  assert.equal(web.coerce(url, 'https://api.example.com/v1'), 'https://api.example.com/v1');
  assert.equal(web.coerce(url, 'http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1');
  assert.equal(web.coerce(url, 'http://evil.example/v1'), undefined);
  assert.equal(web.coerce(url, 'https://user:pw@api.example.com'), undefined);
  // Budget: cents are kept, nonsense refused.
  assert.equal(web.coerce(web.SETTING_SPEC.aiMonthlyBudget, '0.5'), 0.5);
  assert.equal(web.coerce(web.SETTING_SPEC.aiMonthlyBudget, ''), undefined);
  assert.equal(web.coerce(web.SETTING_SPEC.aiMonthlyBudget, -1), undefined);
});

test('media that is not a picture, video or sound is sent as a sandboxed download', async (t) => {
  const app = await startApp(t);
  fs.writeFileSync(path.join(app.images, 'offer.html'), '<script>fetch("/api/chats")</script>');
  fs.writeFileSync(path.join(app.images, 'photo.png'), 'png');
  fs.writeFileSync(path.join(app.videos, 'clip.html'), '<script>1</script>');
  fs.writeFileSync(path.join(app.videos, 'clip.mp4'), 'mp4');
  for (const route of ['/media/images/offer.html', '/media/videos/clip.html']) {
    const res = await request(app.base, route);
    assert.equal(res.status, 200, route);
    assert.equal(res.headers['content-type'], 'application/octet-stream', route);
    assert.match(res.headers['content-disposition'], /^attachment;/, route);
    assert.equal(res.headers['x-content-type-options'], 'nosniff', route);
    assert.match(res.headers['content-security-policy'], /sandbox/, route);
  }
  const png = await request(app.base, '/media/images/photo.png');
  assert.match(png.headers['content-type'], /^image\/png/);
  assert.equal(png.headers['content-disposition'], undefined);
  assert.match(png.headers['content-security-policy'], /sandbox/);
  const mp4 = await request(app.base, '/media/videos/clip.mp4');
  assert.match(mp4.headers['content-type'], /^video\/mp4/);
  // Status files: only the cards and copies the app wrote itself.
  assert.equal((await request(app.base, '/media/status/notes.txt')).status, 404);
});

test('the API refuses other sites and other ports, and lets the shell and the dashboard in', async (t) => {
  const app = await startApp(t);
  const port = new URL(app.base).port;
  assert.equal((await request(app.base, '/api/settings')).status, 200);
  assert.equal((await request(app.base, '/api/settings', { headers: { 'Sec-Fetch-Site': 'same-origin', Origin: app.base } })).status, 200);
  assert.equal((await request(app.base, '/api/settings', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await request(app.base, '/api/settings', { headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403);
  assert.equal((await request(app.base, '/api/settings', { headers: { Origin: 'http://127.0.0.1:' + (Number(port) + 1) } })).status, 403);
  assert.equal((await request(app.base, '/api/settings', { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await request(app.base, '/thumb/x', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  // 0.0.0.0 is not a name for this PC.
  assert.equal((await request(app.base, '/api/settings', { headers: { Host: '0.0.0.0:' + port } })).status, 403);
  // The old zip route is gone.
  assert.notEqual((await request(app.base, '/api/zip')).status, 200);
  // A route that fails answers JSON, not a page with a stack trace.
  const failed = await request(app.base, '/api/chatgpt/state');
  assert.equal(failed.status, 500);
  assert.equal(failed.json && failed.json.ok, false);
  assert.doesNotMatch(failed.text, /<html|at Object\./i);
  // Every answer carries nosniff; dashboard pages carry the enforced script policy.
  const page = await request(app.base, '/index.html');
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.match(page.headers['content-security-policy'] || '', /default-src 'none'/);
});

test('a media or cloud folder inside the program folder is refused and nothing is saved', async (t) => {
  const app = await startApp(t);
  const before = process.env.WB_INSTALL_DIR;
  const program = path.join(app.root, 'Program', 'WhatsBackUp');
  process.env.WB_INSTALL_DIR = program;
  t.after(() => { if (before === undefined) delete process.env.WB_INSTALL_DIR; else process.env.WB_INSTALL_DIR = before; });
  const saved = JSON.stringify(app.settings.read());
  for (const key of ['mediaRoot', 'cloudRoot']) {
    const res = await request(app.base, '/api/settings', { method: 'POST', headers: { Origin: app.base }, body: { [key]: path.join(program.toUpperCase(), 'Media') } });
    assert.equal(res.status, 400, key);
    assert.match(res.json.error, /outside the WhatsBackUp program folder/);
  }
  assert.equal(JSON.stringify(app.settings.read()), saved);
  const outside = await request(app.base, '/api/settings', { method: 'POST', headers: { Origin: app.base }, body: { mediaRoot: path.join(app.root, 'Program', 'WhatsBackUp Media') } });
  assert.equal(outside.status, 200);
  assert.equal(outside.json.restartRequired, true);
});

test('a new address for a self-chosen AI service drops the key saved for the old one', async (t) => {
  const app = await startApp(t);
  app.settings.write({ aiProvider: 'custom', aiBaseUrl: 'https://one.example/v1', aiKeyEnc: 'cipher-custom', aiKeysEnc: { custom: 'cipher-custom', openai: 'cipher-openai' } });
  const same = await request(app.base, '/api/settings', { method: 'POST', headers: { Origin: app.base }, body: { aiBaseUrl: 'https://one.example/v1' } });
  assert.deepEqual(same.json.rejected, []);
  assert.equal(app.settings.read().aiKeyEnc, 'cipher-custom', 'an unchanged address keeps the key');
  const refused = await request(app.base, '/api/settings', { method: 'POST', headers: { Origin: app.base }, body: { aiBaseUrl: 'http://evil.example/v1' } });
  assert.deepEqual(refused.json.rejected, ['aiBaseUrl']);
  assert.equal(app.settings.read().aiBaseUrl, 'https://one.example/v1');
  await request(app.base, '/api/settings', { method: 'POST', headers: { Origin: app.base }, body: { aiBaseUrl: 'https://two.example/v1' } });
  const now = app.settings.read();
  assert.equal(now.aiKeyEnc, '');
  assert.equal(now.aiKeysEnc.custom, undefined);
  assert.equal(now.aiKeysEnc.openai, 'cipher-openai');
});

test('the library list sends only what was added when the store can vouch for it', async (t) => {
  const app = await startApp(t);
  const delta = await request(app.base, '/api/list?after=s1:4');
  assert.deepEqual(delta.json, { added: [{ id: 'n1', kind: 'image' }, { id: 'n2', kind: 'video' }], token: 's1:5' });
  assert.equal(delta.headers['x-archive-revision'], 's1:5');
  const filtered = await request(app.base, '/api/list?after=s1:4&kind=video');
  assert.deepEqual(filtered.json.added.map((r) => r.id), ['n2']);
  const full = await request(app.base, '/api/list?after=other:1');
  assert.ok(Array.isArray(full.json));
  assert.ok(Array.isArray((await request(app.base, '/api/list')).json));
});

test('an unchanged label list is answered "not modified" without reading the labels', async (t) => {
  const app = await startApp(t);
  const first = await request(app.base, '/api/ai/labels?kind=media');
  assert.equal(first.status, 200);
  assert.ok(first.headers.etag);
  assert.equal(app.counts.labels, 1);
  const again = await request(app.base, '/api/ai/labels?kind=media', { headers: { 'If-None-Match': first.headers.etag } });
  assert.equal(again.status, 304);
  assert.equal(app.counts.labels, 1);
  app.revs.groups++;   // an item moved to another album
  const moved = await request(app.base, '/api/ai/labels?kind=media', { headers: { 'If-None-Match': first.headers.etag } });
  assert.equal(moved.status, 200);
  assert.equal(app.counts.labels, 2);
  app.revs.labels++;
  assert.equal((await request(app.base, '/api/ai/labels?kind=media', { headers: { 'If-None-Match': moved.headers.etag } })).status, 200);
  const groups = await request(app.base, '/api/ai/groups?kind=media');
  assert.equal((await request(app.base, '/api/ai/groups?kind=media', { headers: { 'If-None-Match': groups.headers.etag } })).status, 304);
  assert.equal((await request(app.base, '/api/state')).json.groupsRevision, app.revs.groups);
});

test('search stays on this PC unless AI is on and its notice was accepted', async (t) => {
  const app = await startApp(t);
  app.settings.write({ aiEnabled: false, aiConsent: true });
  const off = await request(app.base, '/api/search/all?q=beach%20photos');
  assert.equal(off.json.semanticOff, true);
  assert.equal(app.counts.embed, 0);
  assert.equal(app.searchCalls.at(-1).semanticCfg, null);
  app.settings.write({ aiEnabled: true, aiConsent: false });
  await request(app.base, '/api/search/all?q=beach%20photos');
  assert.equal(app.counts.embed, 0);
  app.settings.write({ aiEnabled: true, aiConsent: true, aiEmbeddings: true });
  const on = await request(app.base, '/api/search/all?q=beach%20photos');
  assert.equal(app.counts.embed, 1);
  assert.equal(on.json.semanticOff, undefined);
  assert.equal(app.searchCalls.at(-1).semanticCfg.provider, 'gemini');
});

test('the support report leaves out chat names, the user folder and typed words', async (t) => {
  const app = await startApp(t, { chats: [{ chatId: 'g1@g.us', chatName: 'Family Group' }, { chatId: 'x', chatName: 'Al' }] });
  fs.writeFileSync(path.join(app.root, 'log'), `saved photo from Family Group to ${path.join(app.root, 'images', 'a.jpg')}\n`);
  app.settings.write({ excludedChats: ['Secret Club'], gmailQuery: 'from:doctor', statusAiPrompt: 'about my holiday', mediaRoot: path.join(app.root, 'Media') });
  const report = (await request(app.base, '/api/diagnostics')).json;
  assert.match(report.logTail, /saved photo from \[chat\] to %HOME%/);
  assert.doesNotMatch(report.logTail, /Family Group/);
  assert.equal(report.app.home, '%HOME%');
  assert.equal(report.settings.excludedChats, undefined);
  assert.equal(report.settings.gmailQuery, undefined);
  assert.equal(report.settings.statusAiPrompt, undefined);
  assert.equal(report.settings.mediaRoot, path.join('%HOME%', 'Media'));
  assert.equal(report.files.log.size > 0, true);
  assert.notEqual((await request(app.base, '/api/diag')).status, 200);
});

test('only a provider the app knows can be saved', () => {
  const web = moduleLoad('web.js', { './ai/presets': { PRESETS: { openai: {}, custom: {}, ollama: {} } } });
  const spec = web.SETTING_SPEC.aiProvider;
  assert.equal(web.coerce(spec, 'openai'), 'openai');
  assert.equal(web.coerce(spec, ' custom '), 'custom');
  assert.equal(web.coerce(spec, 'evil'), undefined);
  assert.equal(web.coerce(spec, ''), undefined);
  assert.equal(web.coerce(spec, 'constructor'), undefined);
});

test('a status item that failed before is tried again when queued again, a waiting one is not doubled', async (t) => {
  const rows = [];
  let enqueued = 0;
  const statusStore = {
    listQueue: () => rows,
    enqueue: (item) => { enqueued++; const same = rows.find((r) => r.record_id === item.recordId); if (same) { same.failed_at = null; return same.id; } rows.push({ id: rows.length + 1, type: item.type, body: item.body, record_id: item.recordId, failed_at: null }); return rows.length; },
  };
  const records = { p1: { id: 'p1', kind: 'image', filename: 'p1.jpg' } };
  const app = await startApp(t, { records, overrides: { './status/store': statusStore, './backup': { localPathFor: async () => 'D:\\media\\p1.jpg' } } });
  const post = () => request(app.base, '/api/status/queue', { method: 'POST', headers: { Origin: app.base }, body: { recordId: 'p1' } });
  const first = await post();
  assert.equal(first.json.ok, true);
  assert.equal(enqueued, 1);
  const twice = await post();
  assert.equal(twice.json.already, true);
  assert.equal(enqueued, 1);
  rows[0].failed_at = Date.now();          // the post failed and the item was set aside
  const again = await post();
  assert.equal(again.json.ok, true);
  assert.equal(again.json.already, undefined);
  assert.equal(enqueued, 2);
  assert.equal(rows[0].failed_at, null);
});

test('a thumbnail of a deleted item is not found, a poster that failed lately is not retried', async (t) => {
  let looked = 0;
  const records = {
    gone: { id: 'gone', kind: 'image', filename: 'gone.jpg', purged: 1 },
    clip: { id: 'clip', kind: 'video', filename: 'clip.mp4' },
  };
  const app = await startApp(t, { records, overrides: {
    './content/files': { thumbnail: async () => null },
    './imaging': { cachedThumbnail: () => null, thumbnailFailed: (id) => id === 'clip', thumbnail: async () => null },
    './backup': { localPathFor: async () => { looked++; return null; } },
  } });
  assert.equal((await request(app.base, '/thumb/gone')).status, 404);
  const poster = await request(app.base, '/thumb/clip');
  assert.equal(poster.status, 200);
  assert.match(poster.headers['content-type'], /svg/);
  assert.match(poster.headers['cache-control'], /max-age=600/);
  assert.equal(looked, 0);
});

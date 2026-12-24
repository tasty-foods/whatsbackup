'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const sharp = require('sharp');
const { createConnector } = require('../src/gmail');
const { attachments, recordId } = require('../src/gmail/mime');

const png = (width, height, background = '#1974b1') =>
  sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
const part = (partId, filename, data, disposition = 'inline', mimeType = 'image/png') => ({
  partId, filename, mimeType, body: { size: data.length, data: data.toString('base64url') },
  headers: [{ name: 'Content-Disposition', value: disposition }, { name: 'Content-ID', value: '<private@example.test>' }],
});
const account = 'owner@example.test';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-gmail-junk-'));
  const cfg = { IMAGES_DIR: path.join(root, 'pictures'), FILES_DIR: path.join(root, 'files') };
  fs.mkdirSync(cfg.IMAGES_DIR);
  const journal = path.join(root, 'gmail-attachments.ndjson');
  const records = [], messages = {}, indexed = [], backups = [], changes = [], requests = [], cloudChecks = [];
  const prefs = { gmailClientId: 'fixture.apps.googleusercontent.com' };
  const store = {
    get: id => records.find(r => r.id === id), everyRecord: () => records,
    addRecord(rec) { if (store.get(rec.id)) return false; records.push(rec); return true; },
    setField(id, key, value) { changes.push({ id, key }); store.get(id)[key] = value; },
  };
  const api = createConnector({
    settings: { read: () => prefs }, cfg, paths: { DATA_DIR: root }, store,
    history: { read() {}, write() {} },
    noteNewMedia: rec => indexed.push(rec.id), nudgeBackup: rec => backups.push(rec.id),
    cloudPathsFor(rec) { cloudChecks.push(rec.id); return []; },
    fetchImpl: async input => {
      const url = new URL(input); requests.push(url.pathname);
      const id = url.pathname.split('/').at(-1);
      const data = id === 'profile' ? { emailAddress: account } :
        id === 'messages' ? { messages: Object.keys(messages).map(id => ({ id })) } :
          { id, payload: { mimeType: 'multipart/mixed', parts: messages[id] } };
      return new Response(JSON.stringify(data));
    },
  });
  api.setVault({ load: async () => ({ clientId: prefs.gmailClientId, account, accessToken: 'fixture', expiresAt: Date.now() + 3600000 }), save() {}, clear() {} });
  t.after(async () => {
    await api.shutdown();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('wb-gmail-junk-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { api, records, messages, indexed, backups, changes, requests, cloudChecks, prefs, cfg, journal };
}

test('Gmail distinguishes inline images from explicit attachments without saving CID or HTML', () => {
  const icon = { mimeType: 'image/png', filename: 'logo.png', body: { attachmentId: 'a' } };
  const found = attachments({ mimeType: 'multipart/related', parts: [
    { mimeType: 'text/html', body: { data: Buffer.from('<img src="https://example.test/private">').toString('base64url') } },
    icon, part('x', 'logo.png', Buffer.from('a'), 'attachment'),
    { mimeType: 'multipart/mixed', parts: [
      { ...icon, headers: [{ name: 'Content-ID', value: 'private-content-id' }] }, icon,
    ] },
  ] });
  assert.deepEqual(found.map(p => p.inline), [true, false, true, false]);
  assert.doesNotMatch(JSON.stringify(found), /private|example\.test/);
});

test('Gmail holds only obvious new pixels and small inline logos, saves their bytes and excludes them from automatic work', async t => {
  const f = fixture(t);
  const pixel = await png(1, 1), logo = await png(180, 54);
  f.messages.first = [
    part('a', 'untitled.png', pixel), part('b', 'business-logo.png', logo),
    part('c', 'logo.png', await png(240, 80), 'attachment'),
    part('d', 'logo.png', await png(1920, 1080)),
    part('e', 'family.png', await png(40, 40)),
    part('f', 'logo.png', Buffer.from('not an image')),
    part('g', 'signature.pdf', Buffer.from('%PDF-1.4'), 'inline', 'application/pdf'),
  ];
  const run = await f.api.sync();
  assert.equal(run.failed, 0); assert.equal(run.saved, 7); assert.equal(run.held, 2);
  assert.equal(f.records[0].gmailAsset.reason, 'pixel'); assert.equal(f.records[0].gmailAsset.held, true);
  assert.equal(f.records[1].gmailAsset.reason, 'logo'); assert.equal(f.records[1].gmailAsset.held, true);
  assert.deepEqual(fs.readFileSync(path.join(f.cfg.IMAGES_DIR, f.records[0].filename)), pixel);
  assert.deepEqual(fs.readFileSync(path.join(f.cfg.IMAGES_DIR, f.records[1].filename)), logo);
  assert.ok(f.records.slice(2).every(r => !r.gmailAsset?.reason && !r.gmailAsset?.held));
  assert.deepEqual(f.indexed, f.records.slice(2).map(r => r.id)); assert.deepEqual(f.backups, f.indexed);
  assert.doesNotMatch(fs.readFileSync(f.journal, 'utf8'), /private@example.test|data:image/);
});

test('Gmail counts matching bytes once per distinct message across scans; repetitions alone cannot hide an existing record', async t => {
  const f = fixture(t), icon = await png(30, 30), photo = await png(320, 210);
  const parts = [part('1', 'image001.png', icon), part('2', 'image002.png', icon), part('3', 'image003.png', photo)];
  f.messages.first = parts;
  await f.api.sync();
  const [first, second] = f.records;
  assert.equal(first.gmailAsset.messages, 1); assert.equal(first.gmailAsset.reason, null);
  f.messages.second = parts; f.messages.third = parts;
  const next = await f.api.sync();
  assert.equal(next.failed, 0);
  assert.deepEqual(first.gmailAsset, { messages: 3, inlineMessages: 3, width: 30, height: 30, reason: 'signature', held: false });
  assert.equal(second.gmailAsset.messages, 3); assert.equal(second.gmailAsset.reason, null);
  assert.equal(f.records.length, 2); assert.equal(fs.readdirSync(f.cfg.IMAGES_DIR).length, 2);
  assert.equal(f.indexed.length, 2); assert.equal(f.backups.length, 2);
  const before = f.changes.length; await f.api.sync();
  assert.equal(f.changes.length, before);
});

test('Gmail hold setting and an explicit keep survive duplicate sightings and journal replay', async t => {
  const f = fixture(t);
  f.prefs.gmailHoldJunk = false;
  f.messages.one = [part('1', 'logo.png', await png(210, 50))];
  assert.equal((await f.api.sync()).held, 0);
  assert.equal(f.indexed.length, 1); assert.equal(f.backups.length, 1);
  f.prefs.gmailHoldJunk = true;
  f.messages.two = [part('1', 'pixel.png', await png(1, 1)), ...f.messages.one.map(p => ({ ...p, partId: '2' }))];
  assert.equal((await f.api.sync()).held, 1);
  f.records[1].importKept = true;
  f.messages.three = f.messages.two;
  await f.api.sync(); await f.api.init();
  assert.equal(f.records[0].gmailAsset.held, false);
  assert.equal(f.records[1].gmailAsset.held, true);
  assert.equal(f.records[1].importKept, true);
  assert.equal(f.records[1].gmailAsset.messages, 2);
  assert.deepEqual(f.changes.map(c => c.key).filter(key => key !== 'gmailAsset'), []);
});

test('legacy Gmail journal replays by hash, including old record IDs, with no network or retroactive holds', async t => {
  const f = fixture(t);
  const data = await png(240, 48), hash = crypto.createHash('sha256').update(data).digest('hex');
  const rec = { id: 'new-record', source: 'gmail', kind: 'image', hash, filename: 'legacy.png', size: data.length, docName: 'image001.png', gmailAccount: account, gmailMessageId: 'A' };
  f.records.push(rec);
  fs.writeFileSync(path.join(f.cfg.IMAGES_DIR, rec.filename), data);
  const lines = ['A', 'B', 'B', 'C'].map(id => JSON.stringify({
    id: recordId(account, id, '1'), recordId: 'old-record', hash, size: data.length,
    provenance: { gmailMessageId: id, gmailAccount: account, originalFilename: 'image001.png', mimetype: 'image/png' },
  }));
  fs.writeFileSync(f.journal, lines.join('\n') + '\n{bad');
  await f.api.init();
  assert.deepEqual(rec.gmailAsset, { messages: 3, inlineMessages: 0, width: 240, height: 48, reason: 'signature', held: false });
  assert.equal(f.changes.length, 1);
  await f.api.init();
  assert.equal(f.changes.length, 1);
  assert.deepEqual(f.requests, []); assert.deepEqual(f.cloudChecks, []);
  assert.deepEqual(f.indexed, []); assert.deepEqual(f.backups, []);
});

test('new inline evidence combines with older journal sightings while the original stays visible', async t => {
  const f = fixture(t), data = await png(196, 50), hash = crypto.createHash('sha256').update(data).digest('hex');
  const rec = { id: 'original', source: 'gmail', kind: 'image', filename: 'old.png', hash, size: data.length,
    docName: 'image001.png', gmailMessageId: 'A', gmailAccount: account };
  f.records.push(rec);
  fs.writeFileSync(path.join(f.cfg.IMAGES_DIR, rec.filename), data);
  const rows = ['A', 'B'].map(id => JSON.stringify({
    id: recordId(account, id, '1'), recordId: rec.id, hash, size: data.length,
    provenance: { gmailAccount: account, gmailMessageId: id, originalFilename: rec.docName, mimetype: 'image/png' },
  }));
  fs.writeFileSync(f.journal, rows.join('\n') + '\n');
  await f.api.init();
  assert.equal(rec.gmailAsset.reason, null);
  f.messages.C = [part('1', 'image099.png', data)];
  const run = await f.api.sync();
  assert.equal(run.duplicates, 1); assert.equal(run.saved, 0);
  assert.equal(rec.gmailAsset.reason, 'signature');
  assert.equal(rec.gmailAsset.messages, 3); assert.equal(rec.gmailAsset.inlineMessages, 1);
  assert.equal(rec.gmailAsset.held, false); assert.equal(f.records.length, 1);
});

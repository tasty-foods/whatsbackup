'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { releaseCopy } = require('../electron/pcloud-space');
const { createLinks } = require('../electron/pcloud-links');

function setup(t, folder = 'images') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-space-'));
  t.after(() => fs.rmSync(base, { force: true, recursive: true }));
  const home = path.join(base, 'home'), cloudRoot = path.join(base, 'drive');
  const local = path.join(home, 'media', folder, 'photo 1.jpg');
  const cloud = path.join(cloudRoot, '2026', 'photo archive.jpg');
  const config = { mediaRoot: '', cloudRoot };
  const item = { ok: true, local, cloud, bytes: 5 };
  const proof = { local, cloud };
  const events = [];
  for (const file of [local, cloud]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'hello');
  }
  const options = {
    id: 'test/#1', home,
    settings: { read: () => ({ ...config }) },
    get: async route => { events.push(route); return { ...item }; },
    links: { verify: async id => { events.push(id); return { ...proof }; } },
    // Deliberately never invoke a real Recycle Bin action.
    trashItem: async file => { events.push({ trash: file }); },
  };
  return { base, config, item, proof, options, events, local, cloud };
}
async function skip(f, code) {
  const reply = await releaseCopy(f.options);
  assert.equal(reply.ok, false);
  assert.equal(reply.code, code);
  assert.ok(reply.error && !reply.error.includes(f.base));
  assert.ok(!f.events.some(event => event.trash));
}

test('space release checks engine eligibility before and after the checksum and only recycles the managed PC path', async t => {
  for (const folder of ['images', 'videos', 'files']) {
    const f = setup(t, folder);
    if (folder === 'files') f.config.mediaRoot = path.join(f.options.home, 'media');
    assert.deepEqual(await releaseCopy(f.options), { ok: true, bytes: 5 });
    const route = '/api/pcloud-cache/test%2F%231';
    assert.deepEqual(f.events, [route, f.options.id, route, { trash: f.local }]);
    assert.equal(fs.readFileSync(f.cloud, 'utf8'), 'hello');
  }
});

test('space release refuses missing, disallowed, custom, overlapping and stale locations', async t => {
  const f = setup(t);
  for (const change of [{ ok: false }, { local: null }, { cloud: null }, { local: f.cloud }, { cloud: f.local },
    { bytes: 0 }, { bytes: 4 }, { local: path.dirname(f.local) }, { local: path.join(f.base, 'missing') }]) {
    const current = { ...f.item, ...change };
    f.options.get = async () => current;
    await skip(f, 'ineligible');
  }
  assert.deepEqual(f.events, []);
  const custom = setup(t);
  custom.config.mediaRoot = path.join(custom.base, 'custom');
  await skip(custom, 'ineligible');
  const overlap = setup(t);
  overlap.config.cloudRoot = overlap.base;
  await skip(overlap, 'ineligible');
  await skip(setup(t, 'unknown'), 'ineligible');
  await skip(setup(t, path.join('images', 'nested')), 'ineligible');
  const unavailable = setup(t);
  unavailable.options.get = async () => ({ error: unavailable.base });
  await skip(unavailable, 'ineligible');
});

test('space release refuses hard links and directory junctions for either copy', async t => {
  for (const key of ['local', 'cloud']) {
    const hard = setup(t);
    fs.linkSync(hard[key], path.join(hard.base, 'another-copy'));
    await skip(hard, 'ineligible');
    const indirect = setup(t);
    const dir = path.dirname(indirect[key]);
    const outside = path.join(indirect.base, 'outside');
    fs.renameSync(dir, outside);
    fs.symlinkSync(outside, dir, 'junction');
    await skip(indirect, 'ineligible');
  }
});

test('zero inode is accepted only for a stable pCloud copy on a distinct volume', async t => {
  const real = fs.promises.lstat;
  const f = setup(t);
  let target = f.cloud, volumeOffset = 0n;
  t.mock.method(fs.promises, 'lstat', async (file, opts) => {
    const stat = await real(file, opts);
    if (file === target && opts?.bigint) {
      stat.ino = 0n;
      stat.dev += volumeOffset;
    }
    return stat;
  });
  await skip(f, 'ineligible');
  target = f.local;
  volumeOffset = 1n;
  await skip(f, 'ineligible');
  target = f.cloud;
  assert.deepEqual(await releaseCopy(f.options), { ok: true, bytes: 5 });
  assert.deepEqual(f.events.at(-1), { trash: f.local });
});

test('space release rechecks both file identities, size, dates, engine status and settings after verification', async t => {
  for (const change of [
    f => fs.writeFileSync(f.local, 'more bytes'),
    f => fs.utimesSync(f.local, new Date(1), new Date(1)),
    f => fs.renameSync(f.cloud, f.cloud + '.moved'),
    f => { fs.renameSync(f.cloud, f.cloud + '.old'); fs.writeFileSync(f.cloud, 'hello'); },
    f => fs.linkSync(f.local, path.join(f.base, 'alias')),
    f => { f.proof.local = f.cloud; },
    f => { f.proof.cloud = null; },
    f => { f.item.ok = false; },
    f => { f.item.bytes++; },
    f => { f.config.cloudRoot = f.base; },
  ]) {
    const f = setup(t);
    f.options.links.verify = async () => { change(f); return f.proof; };
    await skip(f, 'changed');
  }
});

test('space release stops on a server checksum mismatch even if both files are the expected size', async t => {
  const f = setup(t);
  const calls = [];
  fs.writeFileSync(path.join(f.options.home, 'pcloud-links.bin'), 'fixture');
  f.options.links = createLinks({
    ...f.options,
    safeStorage: { decryptString: () => JSON.stringify({ hostname: 'eapi.pcloud.com', token: 'fixture', clientId: 'test' }) },
    get: async () => f.proof,
    fetchImpl: async url => {
      calls.push(url);
      return Response.json({ result: 0, metadata: { fileid: 7, size: 5 },
        sha256: createHash('sha256').update('other').digest('hex') });
    },
  });
  await skip(f, 'verification');
  assert.deepEqual(calls, ['https://eapi.pcloud.com/checksumfile']);
  assert.equal(fs.readFileSync(f.local, 'utf8'), 'hello');
});

test('space release sanitizes provider and Recycle Bin failures and never retries with deletion', async t => {
  const f = setup(t);
  f.options.links.verify = async () => { throw Error(f.base); };
  await skip(f, 'verification');
  const refused = setup(t);
  refused.options.trashItem = async () => { throw Error(refused.base); };
  await skip(refused, 'trash');
  refused.options.trashItem = async () => false;
  await skip(refused, 'trash');
  for (const file of [f.local, f.cloud, refused.local, refused.cloud]) assert.equal(fs.readFileSync(file, 'utf8'), 'hello');
});

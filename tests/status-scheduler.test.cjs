'use strict';
// Status Studio's scheduler and its store, run against an in-memory database,
// a fake WhatsApp and a clock the test moves by hand. Nothing here touches
// the real archive, a browser or the network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { builtinModules } = require('node:module');
const { DatabaseSync } = require('node:sqlite');

function load(file, deps, globals) {
  const context = { module: { exports: {} }, ...globals, require: (name) => {
    if (name in deps) return deps[name];
    if (builtinModules.includes(name.replace(/^node:/, ''))) return require(name);
    assert.fail(`Unexpected dependency: ${name}`);
  } };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8'), context, { filename: file });
  return context.module.exports;
}
const plain = (x) => JSON.parse(JSON.stringify(x));
const MIN = 60000, HOUR = 3600000;
const temps = [];
const tempDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-status-')); temps.push(d); return d; };
test.after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });

function harness(opts = {}) {
  const tmp = tempDir();
  const clock = { now: opts.now || new Date(2026, 5, 10, 12, 0, 0).getTime() };
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(clock.now); }
    static now() { return clock.now; }
  }
  const log = [], print = (...a) => { log.push(a.join(' ')); };
  const quiet = { log: print, error: print, warn: print };
  const globals = { Date: FakeDate, console: quiet, setTimeout, clearTimeout, setInterval, clearInterval, process: { parentPort: {} } };
  const db = new DatabaseSync(':memory:');
  const store = load('src/status/store.js', { '../messages': { handle: () => db } }, globals);
  const prefs = {
    statusEnabled: true, statusConsent: true, statusPaused: false, statusDryRun: false,
    statusMaxPerDay: 3, statusMinGapMin: 120, statusCatchupMin: 120, statusQuietFrom: '', statusQuietTo: '',
    statusFolder: path.join(tmp, 'inbox'), statusFooter: '', ...opts.prefs,
  };
  const sent = [], alerts = [];
  const wa = {
    state: 'ready', fail: null,
    getState: () => ({ status: wa.state }),
    // `notSent` is how the real one says that WhatsApp was never asked.
    sendStatus: async (content) => { if (wa.fail) throw Object.assign(new Error(wa.fail), wa.notSent ? { notSent: true } : {}); sent.push(content); return { id: 'wa-' + sent.length }; },
  };
  const calls = { render: 0, ai: 0, keep: 0 };
  const renderer = {
    TEMPLATE_NAMES: ['gradient', 'night', 'paper', 'bold'], STATUS_DIR: tmp,
    renderCard: async () => { calls.render++; await new Promise((r) => setTimeout(r, opts.renderMs || 0)); return path.join(tmp, `card-${calls.render}.jpg`); },
    keepForHistory: () => { calls.keep++; return null; },
  };
  const records = new Map();
  const album = [];
  const scheduler = load('src/status/scheduler.js', {
    '../desktop-events': { report: (...data) => alerts.push(data) },
    '../config': { APP_HOME: tmp, CLOUD_ROOT: opts.cloudRoot || '' },
    '../settings': { read: () => prefs },
    '../whatsapp': wa, './store': store, './renderer': renderer,
    './probe': { probeVideo: async (f) => (opts.probe ? opts.probe(f) : { ok: true, duration: 5, width: 320, height: 240 }) },
    './ai': { composeStatus: async () => { calls.ai++; return { text: 'A line from the writer.' }; } },
    '../store': { get: (id) => records.get(id) || null, everyRecord: () => [...records.values()] },
    '../backup': { localPathFor: async (rec) => (rec.file && fs.existsSync(rec.file) ? rec.file : null), available: async () => opts.cloudUp !== false },
    '../ai/store': { membersOf: () => album },
  }, globals);
  const due = (id) => store.updateSlot(id, { nextRunAt: clock.now - 1000 });
  const slot = (def) => { const id = store.addSlot(def); due(id); return id; };
  return { tmp, db, clock, store, prefs, wa, sent, alerts, log, calls, records, album, scheduler, due, slot,
    rows: () => plain(store.listHistory(1000)), queue: () => plain(store.listQueue()), get: (id) => plain(store.getSlot(id)) };
}
const QUEUE = { kind: 'daily', at: '12:00', source: 'queue' };

test('only real Status Studio outcomes reach the tray, without message text, names or error details', async () => {
  const h = harness({ prefs: { statusDryRun: true } });
  h.store.enqueue({ type: 'text', body: 'Private queued message', template: 'native' });
  await h.scheduler.preview({ source: 'queue' });
  await h.scheduler.postNow({ source: 'queue' });
  assert.deepEqual(h.alerts, []);
  h.prefs.statusDryRun = false;
  await h.scheduler.postNow({ source: 'queue' });
  assert.deepEqual(h.alerts, [['status']]);
  h.wa.fail = 'timeout: Private error';
  await h.scheduler.postNow({ direct: { type: 'text', text: 'Secret', template: 'native' } });
  assert.deepEqual(h.alerts, [['status'], ['issueStatus']]);
  const id = h.slot(QUEUE);
  h.store.updateSlot(id, { nextRunAt: h.clock.now - 4 * HOUR });
  await h.scheduler.tick();
  assert.deepEqual(h.alerts, [['status'], ['issueStatus'], ['statusSkipped']]);
  assert.equal(h.sent.length, 1);
});

test('a second Post now while the first is still going out is turned away, and nothing is posted twice', async () => {
  const h = harness({ renderMs: 50 });
  const ask = () => h.scheduler.postNow({ direct: { type: 'text', text: 'Open on Sunday', template: 'gradient' } });
  const [first, second] = await Promise.all([ask(), ask()]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, false); assert.equal(second.error, 'A status is already being sent.');
  assert.equal(h.sent.length, 1); assert.equal(h.rows().length, 1);
  assert.equal((await ask()).ok, true, 'the door opens again once the first post is done');

  const dry = harness({ renderMs: 50, prefs: { statusDryRun: true } });
  const both = await Promise.all([1, 2].map(() => dry.scheduler.postNow({ direct: { type: 'text', text: 'Hello', template: 'night' } })));
  assert.deepEqual(both.map((r) => r.ok), [true, false]); assert.equal(both[0].dry, true);
  assert.equal(dry.rows().length, 1); assert.equal(dry.sent.length, 0);
});

test('Post now takes typed text or a known source and never a file named by the caller', async () => {
  const h = harness({ prefs: { statusDryRun: true } });
  const secret = path.join(h.tmp, 'private.txt'); fs.writeFileSync(secret, 'private');
  const refused = [
    { direct: { type: 'image', filePath: secret } }, { direct: { type: 'video', filePath: secret } },
    { direct: { type: 'text', text: 'x', template: '<b>' } }, { direct: { type: 'text', text: 42 } },
    { direct: 'text' }, { source: 'disk' }, { source: ['queue'] },
  ];
  for (const input of refused) await assert.rejects(h.scheduler.postNow(input), /Unsupported status/);
  await assert.rejects(h.scheduler.postNow({ direct: { type: 'text', text: '   ' } }), /Write something first/);
  await assert.rejects(h.scheduler.postNow({ direct: { type: 'text', text: 'x'.repeat(701) } }), /too long/);
  assert.equal(h.rows().length, 0); assert.equal(h.calls.keep, 0); assert.equal(h.calls.render, 0);
  assert.deepEqual(fs.readdirSync(h.tmp).filter((n) => n.startsWith('hist-')), []);

  const card = await h.scheduler.postNow({ direct: { type: 'text', text: 'A dry card', template: 'paper' } });
  assert.equal(card.ok, true); assert.equal(card.dry, true); assert.equal(h.calls.render, 1);
  const native = await h.scheduler.postNow({ direct: { type: 'text', text: 'Plain words', template: 'native' } });
  assert.equal(native.dry, true); assert.equal(h.rows().length, 2);
  assert.equal((await h.scheduler.postNow({ source: 'queue' })).error, 'Nothing to post from that source.');
});

test('a failed send leaves the queue and the folder as they were, and the item goes out on the next run', async () => {
  const h = harness();
  h.store.enqueue({ type: 'text', body: 'First', template: 'native' });
  h.store.enqueue({ type: 'text', body: 'Second', template: 'native' });
  const id = h.slot(QUEUE);
  h.wa.fail = 'Not linked — status reconnecting'; h.wa.notSent = true;
  await h.scheduler.tick();
  assert.equal(h.queue().length, 2); assert.equal(h.sent.length, 0);
  assert.equal(h.rows()[0].ok, 0); assert.equal(h.rows()[0].error, 'Not linked — status reconnecting');

  h.wa.fail = null; h.due(id);
  await h.scheduler.tick();
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0].text, 'First');
  assert.deepEqual(h.queue().map((q) => q.body), ['Second']);

  const f = harness();
  fs.mkdirSync(f.prefs.statusFolder); const pic = path.join(f.prefs.statusFolder, 'pic.jpg'); fs.writeFileSync(pic, 'jpg');
  const fid = f.slot({ kind: 'daily', at: '12:00', source: 'folder' });
  f.wa.fail = 'Not linked — status reconnecting'; f.wa.notSent = true;
  await f.scheduler.tick();
  assert.equal(f.store.seenFile(pic), null);
  f.wa.fail = null; f.due(fid);
  await f.scheduler.tick();
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].filePath, pic); assert.ok(f.store.seenFile(pic));
  f.clock.now += 3 * HOUR; f.due(fid);
  await f.scheduler.tick();
  assert.equal(f.sent.length, 1, 'a posted file is not posted again');
});

test('an item WhatsApp will not take three times in a row is set aside instead of blocking the queue', async () => {
  const h = harness();
  h.store.enqueue({ type: 'text', body: 'Refused', template: 'native' });
  h.store.enqueue({ type: 'text', body: 'Fine', template: 'native' });
  const id = h.slot(QUEUE);
  h.wa.fail = 'WhatsApp refused this status type'; h.wa.notSent = true;
  for (let i = 0; i < 3; i++) { h.due(id); await h.scheduler.tick(); }
  assert.ok(h.queue()[0].failed_at); assert.match(h.queue()[0].fail_reason, /after 3 tries/);
  h.wa.fail = null; h.due(id);
  await h.scheduler.tick();
  assert.equal(h.sent[0].text, 'Fine');
});

test('a dry run uses nothing up', async () => {
  const h = harness({ prefs: { statusDryRun: true } });
  h.store.enqueue({ type: 'text', body: 'First', template: 'native' });
  h.store.enqueue({ type: 'text', body: 'Second', template: 'native' });
  const id = h.slot(QUEUE);
  await h.scheduler.tick(); h.due(id); await h.scheduler.tick();
  assert.equal(h.queue().length, 2); assert.equal(h.sent.length, 0);
  assert.deepEqual(h.rows().map((r) => [r.ok, r.dry, r.body]), [[1, 1, 'First'], [1, 1, 'First']]);
});

test('a folder video that cannot be posted is skipped, so the file behind it goes out on the next run', async () => {
  const h = harness({ probe: async (f) => (f.endsWith('long.mp4') ? { ok: true, duration: 200, width: 1, height: 1 } : { ok: true, duration: 5 }) });
  const dir = h.prefs.statusFolder; fs.mkdirSync(dir);
  const long = path.join(dir, 'long.mp4'), pic = path.join(dir, 'pic.jpg');
  fs.writeFileSync(long, 'video'); fs.writeFileSync(pic, 'jpg');
  fs.utimesSync(long, new Date(2026, 0, 1), new Date(2026, 0, 1)); fs.utimesSync(pic, new Date(2026, 0, 2), new Date(2026, 0, 2));
  const id = h.slot({ kind: 'daily', at: '12:00', source: 'folder' });
  await h.scheduler.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.rows()[0].type, 'error'); assert.match(h.rows()[0].error, /^long\.mp4 - This video is 200 seconds long/);
  h.due(id);
  await h.scheduler.tick();
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0].filePath, pic);
});

test('a queued file that is gone is set aside with a reason, and the next item is offered', async () => {
  const h = harness();
  h.store.enqueue({ type: 'video', body: path.join(h.tmp, 'Videos', 'gone.mp4') });
  h.store.enqueue({ type: 'text', body: 'Next', template: 'native' });
  const id = h.slot(QUEUE);
  await h.scheduler.tick();
  assert.equal(h.sent.length, 0);
  assert.equal(h.rows()[0].error, 'gone.mp4 - The file is missing.');
  assert.ok(h.queue()[0].failed_at); assert.equal(h.queue()[0].fail_reason, 'gone.mp4 - The file is missing.');
  h.due(id);
  await h.scheduler.tick();
  assert.equal(h.sent[0].text, 'Next'); assert.equal(h.queue().length, 1, 'the unusable item stays visible until removed');

  // Away is not gone: with the cloud drive unplugged the item waits in place.
  const away = harness({ cloudRoot: 'P:\\WhatsBackUp', cloudUp: false });
  away.store.enqueue({ type: 'image', body: 'P:\\WhatsBackUp\\WhatsApp\\2026-06\\Images\\a.jpg' });
  away.slot(QUEUE);
  await away.scheduler.tick();
  assert.equal(away.queue()[0].failed_at, null); assert.match(away.rows()[0].error, /not connected right now/);
});

test('a queued gallery item is found where it is now, not where it was when it was queued', async () => {
  const h = harness();
  const real = path.join(h.tmp, 'cloud', 'WhatsApp', '2026-06', 'Videos'); fs.mkdirSync(real, { recursive: true });
  const clip = path.join(real, 'clip #1 %.mp4'), photo = path.join(real, 'photo.jpg');
  fs.writeFileSync(clip, 'video'); fs.writeFileSync(photo, 'jpg');
  h.records.set('rec-1', { id: 'rec-1', kind: 'video', filename: 'clip #1 %.mp4', file: clip });
  h.records.set('rec-2', { id: 'rec-2', kind: 'image', filename: 'photo.jpg', file: photo });
  h.store.enqueue({ type: 'video', body: path.join(h.tmp, 'cloud', 'Videos', 'clip #1 %.mp4'), recordId: 'rec-1' });
  h.store.enqueue({ type: 'image', body: path.join(h.tmp, 'media', 'images', 'photo.jpg') });   // queued by an older version: path only
  const id = h.slot(QUEUE);
  await h.scheduler.tick();
  assert.equal(h.sent[0].filePath, clip);
  h.clock.now += 3 * HOUR; h.due(id);
  await h.scheduler.tick();
  assert.equal(h.sent[1].filePath, photo); assert.equal(h.queue().length, 0);
});

test('an album moves past a picture whose file is gone', async () => {
  const h = harness();
  const ok = path.join(h.tmp, 'kept.jpg'); fs.writeFileSync(ok, 'jpg');
  h.records.set('a', { id: 'a', kind: 'image', filename: 'deleted.jpg', chat: 'Family', file: path.join(h.tmp, 'deleted.jpg') });
  h.records.set('b', { id: 'b', kind: 'image', filename: 'kept.jpg', chat: 'Family', file: ok });
  h.album.push({ ref_id: 'a' }, { ref_id: 'b' });
  const id = h.slot({ kind: 'daily', at: '12:00', source: 'album', config: { albumId: '7' } });
  await h.scheduler.tick();
  assert.equal(h.sent.length, 0); assert.equal(h.rows()[0].source_ref, 'a'); assert.match(h.rows()[0].error, /deleted\.jpg - The file is missing/);
  h.clock.now += MIN; h.due(id);
  await h.scheduler.tick();
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0].filePath, ok);
});

test('with WhatsApp not connected nothing is composed, the slot waits, and one line explains a missed slot', async () => {
  const h = harness();
  const id = h.slot({ kind: 'daily', at: '12:00', source: 'ai', config: { template: 'native' } });
  const dueAt = h.get(id).next_run_at;
  h.wa.state = 'disconnected';
  for (let i = 0; i < 5; i++) { await h.scheduler.tick(); h.clock.now += MIN; }
  assert.equal(h.calls.ai, 0); assert.equal(h.rows().length, 0); assert.equal(h.get(id).next_run_at, dueAt);

  h.wa.state = 'ready';
  await h.scheduler.tick();
  assert.equal(h.calls.ai, 1); assert.equal(h.sent.length, 1, 'back in time: the slot still runs inside its catch-up window');

  const late = harness();
  const lid = late.slot(QUEUE);
  late.wa.state = 'disconnected';
  await late.scheduler.tick();
  late.clock.now += 121 * MIN;
  for (let i = 0; i < 5; i++) { await late.scheduler.tick(); late.clock.now += MIN; }
  const rows = late.rows();
  assert.equal(rows.length, 1); assert.equal(rows[0].type, 'skip');
  assert.equal(rows[0].error, 'skipped: missed by more than 120 min - WhatsApp was not connected');
  assert.ok(late.get(lid).next_run_at > late.clock.now);
});

test('an overdue "every N hours" slot writes one skipped line and gets a time in the future', async () => {
  const h = harness();
  const id = h.store.addSlot({ kind: 'interval', everyHours: 6, source: 'queue' });
  h.store.enqueue({ type: 'text', body: 'Waiting', template: 'native' });
  h.store.updateSlot(id, { lastRunAt: h.clock.now - 20 * HOUR, nextRunAt: h.clock.now - 14 * HOUR });
  for (let i = 0; i < 10; i++) { await h.scheduler.tick(); h.clock.now += MIN; }
  assert.equal(h.rows().filter((r) => r.type === 'skip').length, 1);
  assert.ok(h.get(id).next_run_at > h.clock.now); assert.equal(h.sent.length, 0);

  // Saving or switching the slot back on clears its next time: it must come back in the future too.
  h.store.updateSlot(id, { nextRunAt: null });
  await h.scheduler.tick();
  assert.ok(h.get(id).next_run_at > h.clock.now); assert.equal(h.rows().length, 1);
});

test('daily and weekly status times follow the local calendar when clocks change', () => {
  const original = process.env.TZ;
  try {
    process.env.TZ = 'Europe/Brussels';
    const { scheduler } = harness();
    const check = (slot, from, expected) => {
      const next = scheduler.computeNextRun(slot, from.getTime());
      assert.ok(next >= expected.getTime() && next < expected.getTime() + 3 * MIN,
        'Expected ' + expected + ' within 3 minutes, got ' + new Date(next));
    };
    // Adding 24 hours to midnight on this Sunday still lands on Sunday.
    check({ kind:'weekly', weekday:0, at:'00:00' },
      new Date(2026, 9, 25, 12), new Date(2026, 10, 1, 0));
    check({ kind:'daily', at:'09:00' },
      new Date(2026, 9, 24, 17), new Date(2026, 9, 25, 9));
    check({ kind:'daily', at:'09:00' },
      new Date(2026, 2, 28, 17), new Date(2026, 2, 29, 9));
    check({ kind:'weekly', weekday:0, at:'23:30' },
      new Date(2026, 2, 28, 22), new Date(2026, 2, 29, 23, 30));
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

test('the next run is always later than now, for any slot and any history', () => {
  const h = harness();
  for (let i = 0; i < 1000; i++) {
    const from = h.clock.now + Math.floor(Math.random() * 400 * 24 * HOUR);
    const every = 1 + Math.floor(Math.random() * 168);
    const last = i % 7 === 0 ? null : from - Math.floor(Math.random() * 60 * 24 * HOUR);
    const next = h.scheduler.computeNextRun({ kind: 'interval', every_hours: every, last_run_at: last }, from);
    assert.ok(next > from, `interval every ${every} h, last run ${last}`);
    if (last) assert.ok((next - last) % (every * HOUR) < 180000, 'the rhythm is kept');
    const at = `${String(i % 24).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`;
    assert.ok(h.scheduler.computeNextRun({ kind: 'daily', at }, from) > from);
    assert.ok(h.scheduler.computeNextRun({ kind: 'weekly', at, weekday: i % 7 }, from) > from);
  }
});

test('the daily cap writes one skipped line and the slot waits for its next regular time', async () => {
  const h = harness({ now: new Date(2026, 5, 10, 19, 0, 0).getTime(), prefs: { statusMaxPerDay: 1 } });
  h.store.addHistory({ at: h.clock.now - 2 * HOUR, source: 'manual', type: 'text', body: 'Earlier today', ok: 1 });
  h.store.enqueue({ type: 'text', body: 'Evening', template: 'native' });
  const id = h.store.addSlot({ kind: 'daily', at: '20:00', source: 'queue' });
  await h.scheduler.tick();                                       // sets today 20:00
  h.clock.now = new Date(2026, 5, 10, 20, 4, 0).getTime();
  await h.scheduler.tick();
  const tomorrow = new Date(2026, 5, 11, 20, 0, 0).getTime();
  assert.equal(h.rows().filter((r) => r.type === 'skip').length, 1);
  assert.ok(h.get(id).next_run_at >= tomorrow);
  while (h.clock.now < tomorrow - 30 * MIN) { h.clock.now += 30 * MIN; await h.scheduler.tick(); }
  assert.equal(h.sent.length, 0, 'nothing just after midnight');
  assert.equal(h.rows().filter((r) => r.type === 'skip').length, 1);
  h.clock.now = tomorrow + 4 * MIN;
  await h.scheduler.tick();
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0].text, 'Evening');
});

test('a slot held back by the minimum gap waits quietly and posts when the gap has passed', async () => {
  const h = harness();
  h.store.addHistory({ at: h.clock.now - 30 * MIN, source: 'manual', type: 'text', body: 'Just posted', ok: 1 });
  h.store.enqueue({ type: 'text', body: 'Later', template: 'native' });
  const id = h.slot(QUEUE);
  const dueAt = h.get(id).next_run_at;
  for (let i = 0; i < 89; i++) { await h.scheduler.tick(); h.clock.now += MIN; }
  assert.equal(h.sent.length, 0); assert.equal(h.rows().length, 1); assert.equal(h.get(id).next_run_at, dueAt);
  h.clock.now += 2 * MIN;
  await h.scheduler.tick();
  assert.equal(h.sent.length, 1); assert.equal(h.queue().length, 0);
});

test('old skipped lines and runs of the same skipped line are cleared, real posts stay', () => {
  const h = harness();
  const now = h.clock.now, add = (x) => h.store.addHistory({ source: 'queue', ok: 0, ...x });
  for (let i = 100; i >= 1; i--) add({ at: now - i * MIN, slotId: 1, type: 'skip', error: 'skipped: missed by more than 120 min' });
  for (let i = 10; i >= 1; i--) add({ at: now - i * 30 * MIN, slotId: 2, type: 'skip', error: 'skipped: daily cap (3) reached' });
  add({ at: now - 50 * MIN, slotId: 1, type: 'text', body: 'A real post', ok: 1 });
  add({ at: now - 40 * 86400000, slotId: 3, type: 'skip', error: 'skipped: long ago' });
  add({ at: now - 5 * HOUR, slotId: 3, type: 'skip', error: 'skipped: on its own' });
  add({ at: now - 3 * HOUR, slotId: 3, type: 'error', error: 'a failure' });
  assert.equal(h.store.pruneHistory(), 99 + 9 + 1);
  const left = h.rows().map((r) => [r.slot_id, r.type, r.at]);
  assert.deepEqual(left.filter((r) => r[1] === 'skip').map((r) => [r[0], r[2]]).sort((a, b) => a[0] - b[0]),
    [[1, now - MIN], [2, now - 30 * MIN], [3, now - 5 * HOUR]]);
  assert.equal(left.filter((r) => r[1] !== 'skip').length, 2);
  assert.equal(h.store.pruneHistory(), 0);
});

test('a schedule holds only checked values, and the scheduler can still update a row saved unchecked', () => {
  const h = harness();
  const bad = [
    { kind: 'daily', at: '<img src=x onerror=desktop.quit()>', source: 'queue' }, { kind: 'daily', at: '25:00', source: 'queue' },
    { kind: 'hourly', at: '09:00', source: 'queue' }, { kind: 'daily', at: '09:00', source: '<b>x' },
    { kind: 'weekly', at: '09:00', weekday: 9, source: 'queue' }, { kind: 'interval', everyHours: 500, source: 'queue' },
    { kind: 'interval', everyHours: '<i>', source: 'ai' }, null,
  ];
  for (const s of bad) assert.throws(() => h.store.addSlot(s), /not valid/);
  assert.equal(h.store.listSlots().length, 0);

  const id = h.store.addSlot({ kind: 'daily', at: '09:00', weekday: null, everyHours: null, source: 'album',
    config: { albumId: 12, albumName: 'x'.repeat(200), template: 'night', prompt: '', evil: '<script>', caption: { a: 1 } } });
  const saved = h.get(id);
  assert.deepEqual(saved.config, { albumId: '12', albumName: 'x'.repeat(80), template: 'night' });
  assert.equal(h.store.updateSlot(id, { ...saved, enabled: false, nextRunAt: null }), true);   // what the on/off switch sends
  assert.equal(h.get(id).enabled, 0); assert.equal(h.get(id).at, '09:00');
  assert.throws(() => h.store.updateSlot(id, { ...saved, at: '<b>x' }), /not valid/);
  assert.equal(h.get(id).at, '09:00');

  const every = h.store.addSlot({ kind: 'interval', at: 'whenever', everyHours: 6, source: 'folder' });
  assert.equal(h.get(every).at, null);
  assert.equal(h.store.updateSlot(every, { ...h.get(every), enabled: true, nextRunAt: null }), true);
  assert.equal(h.get(every).every_hours, 6);

  // A row from before the checks existed: bookkeeping still works, a change to it is refused.
  const old = Number(h.db.prepare("INSERT INTO status_slots(kind, at, source, enabled, created_at) VALUES ('daily', '<b>x', 'queue', 1, 1)").run().lastInsertRowid);
  assert.equal(h.store.updateSlot(old, { lastRunAt: 5, nextRunAt: 123 }), true);
  assert.equal(h.get(old).next_run_at, 123); assert.equal(h.get(old).at, '<b>x');
  assert.throws(() => h.store.updateSlot(old, { ...h.get(old), enabled: false, nextRunAt: null }), /not valid/);
  h.store.deleteSlot(old);
  assert.equal(h.store.getSlot(old), null);
});

test('the same photo is queued once, text can repeat, and queueing again retries an item that was set aside', () => {
  const h = harness();
  const a = h.store.enqueue({ type: 'image', body: 'C:\\media\\images\\a.jpg', recordId: 'rec-a' });
  assert.equal(h.store.enqueue({ type: 'image', body: 'D:\\cloud\\moved\\a.jpg', recordId: 'rec-a' }), a, 'same gallery item');
  assert.equal(h.store.enqueue({ type: 'image', body: 'C:\\media\\images\\a.jpg' }), a, 'same file');
  const b = h.store.enqueue({ type: 'image', body: '', recordId: 'rec-b' });
  assert.notEqual(h.store.enqueue({ type: 'image', body: '', recordId: 'rec-c' }), b, 'an empty path never matches another item');
  assert.equal(h.queue().length, 3);
  assert.equal(h.store.findQueued({ type: 'image', recordId: 'rec-a' }).id, a);
  assert.equal(h.store.findQueued({ type: 'video', recordId: 'rec-a' }), null);
  assert.notEqual(h.store.enqueue({ type: 'text', body: 'Sale today' }), h.store.enqueue({ type: 'text', body: 'Sale today' }));

  h.store.failQueued(a, 'a.jpg - The file is missing.');
  assert.equal(plain(h.store.dequeue()).id, b, 'an item that was set aside is skipped');
  assert.equal(h.store.enqueue({ type: 'image', body: 'C:\\media\\images\\a.jpg', recordId: 'rec-a' }), a);
  assert.equal(plain(h.store.dequeue()).id, a); assert.equal(h.queue()[0].fail_reason, null);
  h.store.failQueued(a, 'again'); h.store.retryQueued(a);
  assert.equal(h.queue()[0].failed_at, null);
});

test('a send WhatsApp did not confirm in time is not sent again by itself, so it cannot go out twice', async () => {
  const h = harness();
  h.store.enqueue({ type: 'text', body: 'Maybe sent', template: 'native' });
  h.store.enqueue({ type: 'text', body: 'Next', template: 'native' });
  const id = h.slot(QUEUE);
  h.wa.fail = 'timeout: status post';
  await h.scheduler.tick();
  assert.equal(h.rows()[0].ok, 0); assert.match(h.rows()[0].error, /did not confirm this post in time/);
  assert.ok(h.queue()[0].failed_at, 'set aside, still listed'); assert.equal(h.queue().length, 2);
  h.wa.fail = null; h.clock.now += 3 * HOUR; h.due(id);
  await h.scheduler.tick();
  assert.deepEqual(h.sent.map((x) => x.text), ['Next']);

  const f = harness();
  fs.mkdirSync(f.prefs.statusFolder); const pic = path.join(f.prefs.statusFolder, 'pic.jpg'); fs.writeFileSync(pic, 'jpg');
  const fid = f.slot({ kind: 'daily', at: '12:00', source: 'folder' });
  f.wa.fail = 'timeout: status post';
  await f.scheduler.tick();
  f.wa.fail = null; f.clock.now += 3 * HOUR; f.due(fid);
  await f.scheduler.tick();
  assert.equal(f.sent.length, 0, 'the folder file is not posted a second time');
});

test('a video that could not be checked (no ffmpeg, slow drive) stays in place instead of being set aside', async () => {
  const h = harness({ probe: async () => ({ ok: false, unavailable: true }) });
  const clip = path.join(h.tmp, 'clip.mp4'); fs.writeFileSync(clip, 'video');
  h.store.enqueue({ type: 'video', body: clip });
  h.slot(QUEUE);
  await h.scheduler.tick();
  assert.equal(h.sent.length, 0); assert.equal(h.queue()[0].failed_at, null);
  assert.match(h.rows()[0].error, /could not be checked right now/);
});

test('a database that cannot be written never lets a schedule post, and never lets it post twice', async () => {
  // Unwritable from the start: nothing goes out, and no AI call is paid for either.
  const h = harness();
  h.store.enqueue({ type: 'text', body: 'Open on Sunday', template: 'native' });
  h.slot(QUEUE); h.slot({ kind: 'daily', at: '12:00', source: 'ai', config: { template: 'native' } });
  h.db.exec('PRAGMA query_only=ON');
  for (let i = 0; i < 30; i++) { await h.scheduler.tick(); h.clock.now += MIN; }
  assert.equal(h.sent.length, 0); assert.equal(h.calls.ai, 0);
  await assert.rejects(h.scheduler.postNow({ source: 'queue' }), /Nothing was posted/);
  h.db.exec('PRAGMA query_only=OFF');
  await h.scheduler.tick();
  assert.equal(h.sent.length, 1, 'back in time: it goes out once'); assert.equal(h.queue().length, 0);

  // The disk fills up while the post is on its way: it went out, so it must not go out again.
  const pics = harness();
  fs.mkdirSync(pics.prefs.statusFolder); fs.writeFileSync(path.join(pics.prefs.statusFolder, 'pic.jpg'), 'jpg');
  for (const [f, source] of [[harness(), 'queue'], [pics, 'folder']]) {
    if (source === 'queue') f.store.enqueue({ type: 'text', body: 'Once', template: 'native' });
    const id = f.slot({ ...QUEUE, source });
    const send = f.wa.sendStatus;
    f.wa.sendStatus = async (c) => { const r = await send(c); f.db.exec('PRAGMA query_only=ON'); return r; };
    await f.scheduler.tick();
    for (let i = 0; i < 5; i++) { f.clock.now += MIN; await f.scheduler.tick(); }
    f.db.exec('PRAGMA query_only=OFF'); f.wa.sendStatus = send;
    for (let i = 0; i < 3; i++) { f.clock.now += 24 * HOUR; f.due(id); await f.scheduler.tick(); }
    assert.equal(f.sent.length, 1, source);
    assert.match(f.rows().at(-1).error, /may have gone out/, 'the history does not claim it failed for certain');
  }
});

test('a post that was on its way when the app stopped is listed for the user, not sent again', async () => {
  const h = harness();
  h.store.enqueue({ type: 'text', body: 'Cut off', template: 'native' });
  const id = h.slot(QUEUE);
  let during;
  h.wa.sendStatus = () => { during = { slot: h.get(id), queue: h.queue(), rows: h.rows() }; return new Promise(() => {}); };
  h.scheduler.tick(); await new Promise((r) => setTimeout(r, 20));
  // What the database holds at that moment is what the next start finds.
  assert.ok(during.slot.next_run_at > h.clock.now, 'the slot has moved on');
  assert.ok(during.queue[0].failed_at); assert.match(during.queue[0].fail_reason, /may have gone out/);
  assert.equal(during.rows.length, 1); assert.match(during.rows[0].error, /may have gone out/);
});

test('a failed post is sent again by itself only when it is certain that WhatsApp was never asked', async () => {
  const unsure = ['Protocol error (Runtime.callFunctionOn): Target closed', 'Protocol error (Runtime.callFunctionOn): Target crashed',
    'Protocol error (Runtime.callFunctionOn): Internal error', 'findLinks is not a function', 'r', 'something nobody has seen yet'];
  for (const message of [...unsure, 'Not linked — status disconnected']) {
    const h = harness(), sure = !unsure.includes(message);
    h.store.enqueue({ type: 'text', body: 'Hello', template: 'native' });
    const id = h.slot(QUEUE);
    h.wa.fail = message; h.wa.notSent = sure;
    await h.scheduler.tick();
    h.wa.fail = null; h.clock.now += 24 * HOUR; h.due(id);
    await h.scheduler.tick();
    assert.equal(h.sent.length, sure ? 1 : 0, message);
    if (sure) { assert.equal(h.rows().at(-1).error, message); continue; }
    assert.match(h.queue()[0].fail_reason, /may have gone out/); assert.match(h.rows().at(-1).error, /may have gone out/);
    assert.ok(h.log.some((l) => l.includes(message)), 'the log says why');
  }
  // A library that throws nothing at all, or a bare text, is no proof either.
  for (const thrown of [undefined, 'ready timeout']) {
    const h = harness(); let asked = 0;
    h.store.enqueue({ type: 'text', body: 'Hello', template: 'native' });
    const id = h.slot(QUEUE);
    h.wa.sendStatus = async () => { asked++; throw thrown; };
    await h.scheduler.tick(); h.clock.now += 24 * HOUR; h.due(id); await h.scheduler.tick();
    assert.equal(asked, 1); assert.match(h.queue()[0].fail_reason, /may have gone out/);
  }
});

test('a post WhatsApp did not confirm counts for the minimum gap and the daily cap', async () => {
  const h = harness({ prefs: { statusMaxPerDay: 1 } });
  for (const body of ['Maybe sent', 'Next']) h.store.enqueue({ type: 'text', body, template: 'native' });
  const id = h.slot(QUEUE);
  h.wa.fail = 'timeout: status post';
  await h.scheduler.tick();
  h.wa.fail = null; h.clock.now += MIN; h.due(id);
  assert.match(h.scheduler.capBlocked(h.clock.now), /daily cap/);
  h.prefs.statusMaxPerDay = 3;
  assert.match(h.scheduler.capBlocked(h.clock.now), /minimum gap/);
  await h.scheduler.tick();
  assert.equal(h.sent.length, 0);
  h.clock.now += 2 * HOUR; h.due(id);
  await h.scheduler.tick();
  assert.equal(h.sent.length, 1, 'and it goes out once the gap has passed');

  const refused = harness({ prefs: { statusMaxPerDay: 1 } });
  refused.wa.fail = 'WhatsApp refused this status type'; refused.wa.notSent = true;
  await refused.scheduler.postNow({ direct: { type: 'text', text: 'x', template: 'native' } });
  assert.equal(refused.scheduler.capBlocked(refused.clock.now), null, 'a refused post still counts for nothing');
});

test('a PC clock that was wrong for a while does not stop the schedules once it is right again', async () => {
  const wrong = new Date(2031, 0, 1, 11, 0, 0).getTime(), right = new Date(2026, 5, 10, 11, 0, 0).getTime();
  for (const def of [QUEUE, { ...QUEUE, kind: 'weekly', weekday: 5 }, { kind: 'interval', everyHours: 6, source: 'queue' }]) {
    const h = harness({ now: wrong });
    h.store.enqueue({ type: 'text', body: 'Back on time', template: 'native' });
    const id = h.store.addSlot(def);
    h.store.updateSlot(id, { lastRunAt: wrong - HOUR });
    await h.scheduler.tick();                                        // sets a time in 2031
    h.clock.now = right;
    for (let i = 0; i < 8 * 24 * 12 && !h.sent.length; i++) { await h.scheduler.tick(); h.clock.now += 5 * MIN; }
    assert.equal(h.sent.length, 1, def.kind + ' runs within its own period');
  }

  // Posts written down with the wrong date hold up neither the gap nor the cap...
  const h = harness();
  for (let i = 0; i < 3; i++) h.store.addHistory({ ok: 1, at: wrong + i * HOUR, source: 'queue', type: 'text' });
  assert.equal(h.scheduler.capBlocked(h.clock.now), null);
  // ...while a clock put back by a few minutes does not cut the gap short.
  h.store.addHistory({ ok: 1, at: h.clock.now + 5 * MIN, source: 'queue', type: 'text' });
  assert.match(h.scheduler.capBlocked(h.clock.now), /minimum gap/);
  h.clock.now += 126 * MIN;
  assert.equal(h.scheduler.capBlocked(h.clock.now), null);
});

test('a next time is never thrown away while the clock is right', () => {
  const h = harness();
  for (const [slot, from] of [[{ kind: 'daily', at: '12:00' }, h.clock.now], [{ kind: 'weekly', at: '12:00', weekday: 3 }, h.clock.now],
    [{ kind: 'interval', every_hours: 168 }, h.clock.now], [{ kind: 'daily', at: '23:59' }, new Date(2026, 9, 24, 23, 59, 30).getTime()]]) {
    for (let i = 0; i < 50; i++) assert.equal(h.scheduler.tooFarAhead({ ...slot, next_run_at: h.scheduler.computeNextRun(slot, from) }, from), false);
  }
});

test('the log, which ends up in the problem report, says what kind of status went out and not what is in it', async () => {
  const h = harness();
  const file = path.join(h.tmp, 'משפחת ווייס.jpg'); fs.writeFileSync(file, 'x');
  h.records.set('r1', { id: 'r1', kind: 'image', chat: 'משפחת ווייס', file, filename: path.basename(file) });
  h.album.push({ ref_id: 'r1' });
  const album = { source: 'album', config: { albumId: '7' } };
  assert.match((await h.scheduler.preview(album)).describe, /ווייס/, 'the preview on the screen does say it');
  h.prefs.statusDryRun = true; await h.scheduler.postNow(album); h.prefs.statusDryRun = false;
  h.wa.fail = `ENOENT: no such file or directory, open '${file}'`; h.wa.notSent = true; await h.scheduler.postNow(album); h.wa.fail = null;
  await h.scheduler.postNow(album);
  h.store.enqueue({ type: 'text', body: 'Sorry we are closed', template: 'native' }); await h.scheduler.postNow({ source: 'queue' });
  await h.scheduler.postNow({ direct: { type: 'text', text: 'Sorry again', template: 'night' } });
  assert.deepEqual(h.log, [
    '[status] DRY RUN — would post image (album)',
    '[status] Post failed: ENOENT: no such file or directory, open (1 in a row)',
    '[status] Posted image (album)', '[status] Posted text (queue)', '[status] Posted image (manual)']);
  assert.ok(h.rows().some((r) => /ווייס/.test(r.error || '')), 'the history on the screen keeps the whole reason');
});

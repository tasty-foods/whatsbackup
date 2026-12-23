// Vectors that were billed and came back unusable are on the ledger, once.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const presets = require('../src/ai/presets');

const reply = (payload, status = 200) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => typeof payload === 'string' ? payload : JSON.stringify(payload) });
function fixture(handler, { free = false, cost = 0.01 } = {}) {
  const calls = [], usage = [], successes = [];
  const limits = { pace: async () => {}, slower() {}, faster() {}, noteSuccess: (p, m) => successes.push(p + '|' + m), noteHeaders() {}, onFreePlan: () => free, readRefusal: () => ({}) };
  const pricing = { ...presets, costOf: () => cost, capCostOf: () => cost, audioCostOf: () => cost, audioCapCostOf: () => cost };
  const sandbox = { module: { exports: {} }, console, URL, Buffer, AbortController, FormData, Blob, setTimeout, clearTimeout,
    fetch: async (url, options) => { calls.push({ url, options }); return handler({ url, options }, calls.length); },
    require: (name) => name === './presets' ? pricing : name === './limits' ? limits : require(name) };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../src/ai/provider.js'), 'utf8'), sandbox);
  const cfg = { provider: 'groq', apiKey: 'fixture-only-key', model: 'chat-fixture', audioModel: 'whisper-fixture', embedModel: 'embed-fixture', baseUrl: 'https://api.groq.com/openai/v1', onUsage: (r) => usage.push(r) };
  return { calls, usage, successes, cfg, api: sandbox.module.exports };
}
const request = { system: 'Return JSON.', user: 'Return ok.', maxTokens: 200 };

test('I12: a billed reply with the wrong number of vectors is booked and not bought again', async () => {
  const short = { data: [{ index: 0, embedding: [1, 2] }], usage: { prompt_tokens: 900, total_tokens: 900 } };
  const f = fixture(() => reply(short));
  await assert.rejects(f.api.embed(f.cfg, ['a', 'b', 'c']), (e) => { assert.equal(e.kind, 'schema'); assert.equal(e.usageCharged, true); assert.equal(e.retryable, false); assert.equal(e.endpoint, 'embed'); return true; });
  assert.equal(f.usage.length, 1);
  assert.equal(f.usage[0].usage.in, 900); assert.equal(f.usage[0].costCap, 0.01);
  // Free of charge it is on the record at nothing, and keeps its tries.
  const free = fixture(() => reply(short), { free: true });
  await assert.rejects(free.api.embed(free.cfg, ['a', 'b', 'c']), (e) => { assert.ok(!e.usageCharged); assert.equal(e.retryable, true); return true; });
  assert.equal(free.usage[0].costCap, 0);
  // No figure in the reply: nothing is made up.
  const silent = fixture(() => reply({ data: [] }));
  await assert.rejects(silent.api.embed(silent.cfg, ['a']), (e) => { assert.ok(!e.usageCharged); assert.equal(e.retryable, true); return true; });
  assert.equal(silent.usage.length, 0);
  const page = fixture(() => reply('<html>busy</html>'));
  await assert.rejects(page.api.embed(page.cfg, ['a']), (e) => !e.usageCharged);
  assert.equal(page.usage.length, 0);
});

test('I2: a connection cut off half way is a lost connection, not a missing local AI', async () => {
  const cut = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
  const f = fixture(() => { throw cut; });
  await assert.rejects(f.api.complete(f.cfg, request), (e) => { assert.equal(e.kind, 'network'); assert.equal(e.status, 0); assert.equal(e.retryable, true); assert.match(e.message, /^Could not reach /); return true; });
});

test('I11: the runner is told what a request may cost, and is waited for', async () => {
  const f = fixture(({ url }) => reply(/embeddings/.test(url) ? { data: [{ index: 0, embedding: [1] }], usage: { prompt_tokens: 5 } } : /transcriptions/.test(url) ? { text: 'hello', duration: 60 } : { choices: [{ message: { content: '{"ok":true}' } }], usage: {} }));
  const told = [];
  let go; const cfg = { ...f.cfg, beforeCall: (most) => { told.push(most); return new Promise((r) => { go = r; }); } };
  for (const ask of [() => f.api.complete(cfg, request), () => f.api.embed(cfg, ['a']), () => f.api.transcribe(cfg, { bytes: Buffer.from('x'), seconds: 60 })]) {
    const before = f.calls.length, answer = ask();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(f.calls.length, before, 'nothing is sent before the runner agrees');
    go(); await answer;
    assert.equal(f.calls.length, before + 1);
  }
  assert.deepEqual(told, [0.01, 0.01, 0.01]);
  const free = fixture(() => reply({ data: [{ index: 0, embedding: [1] }] }), { free: true });
  await free.api.embed({ ...free.cfg, beforeCall: (most) => { assert.equal(most, 0); } }, ['a']);
});

test('review 5: whether a provider is there at all is asked without the key, and any answer counts', async (t) => {
  const { reachable } = require('../src/ai/provider'), real = globalThis.fetch, asked = [];
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (url, init) => { asked.push([String(url), init]); return new Response(null, { status: 404 }); };
  assert.equal(await reachable({ baseUrl: 'https://api.openai.com/v1', apiKey: 'fake-secret' }), true);
  assert.equal(asked[0][0], 'https://api.openai.com');
  assert.equal(asked[0][1].method, 'HEAD');
  assert.ok(!JSON.stringify(asked).includes('fake-secret') && !asked[0][1].headers && !asked[0][1].body);
  assert.equal(await reachable({ provider: 'anthropic' }), true, 'its address is not in the settings');
  assert.equal(asked[1][0], 'https://api.anthropic.com');
  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  assert.equal(await reachable({ baseUrl: 'https://api.openai.com/v1' }), false);
  assert.equal(await reachable({ baseUrl: '' }), false);
});

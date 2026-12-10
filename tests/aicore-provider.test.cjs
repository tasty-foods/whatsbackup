// The provider client and the rest rules: a dropped connection is told apart
// from a slow one however deep the SDK buries the reason, errors say which
// model and endpoint refused, a free plan is not billed for speech or
// vectors, and a paid reply that fails after it arrived is booked once and
// never bought again - while a free one keeps its retries.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const presets = require('../src/ai/presets');
const limitsLib = require('../src/ai/limits');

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
const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
const request = { system: 'Return JSON.', user: 'Return ok.', schema, schemaName: 'fixture', maxTokens: 200 };

test('aicore-01: a dropped connection, a refused one and a slow one are told apart, however deep the reason sits', async () => {
  const nested = (code) => { const inner = new Error('connect failed'); inner.code = code; const mid = new TypeError('fetch failed'); mid.cause = inner; const outer = new Error('Connection error.'); outer.cause = mid; return outer; };
  class APIConnectionTimeoutError extends Error {}
  const cases = [
    [nested('ECONNREFUSED'), 'down'],
    [nested('UND_ERR_CONNECT_TIMEOUT'), 'timeout'],
    [nested('ETIMEDOUT'), 'timeout'],
    [new APIConnectionTimeoutError('Request timed out.'), 'timeout'],
    [nested('ENETUNREACH'), 'network'],
  ];
  for (const [thrown, kind] of cases) {
    const f = fixture(() => { throw thrown; });
    await assert.rejects(f.api.complete(f.cfg, request), (e) => { assert.equal(e.kind, kind, String(thrown.cause ? thrown.cause.cause.code : thrown.message)); return true; });
  }
});

test('aicore-01: a lost connection rests the whole provider and doubles; a server error rests only that model', () => {
  const limits = limitsLib.create({ file: null });
  const cfg = { provider: 'p', model: 'm' };
  const first = limits.restAfter({ kind: 'network', status: 0 }, cfg);
  assert.ok(first && first.wide, 'the whole provider steps aside');
  limits.clearWide('p');
  const second = limits.restAfter({ kind: 'network', status: 0 }, cfg);
  assert.ok(second.ms > first.ms, 'a second failure in a row rests longer');
  limits.noteSuccess('p', 'm');
  limits.clearWide('p');
  const after = limits.restAfter({ kind: 'network', status: 0 }, cfg);
  assert.equal(after.ms, first.ms, 'a success starts the count again');
  const server = limits.restAfter({ kind: 'network', status: 502 }, { provider: 'q', model: 'm' });
  assert.ok(server && !server.wide, 'a server error rests that model only');
});

test('aicore-02: one cut-off answer is that item; two different items in a row rest the model for an hour', () => {
  const limits = limitsLib.create({ file: null });
  const cfg = (item) => ({ provider: 'p', model: 'm', item });
  assert.equal(limits.restAfter({ kind: 'length' }, cfg('a')), null);
  assert.equal(limits.restAfter({ kind: 'length' }, cfg('a')), null, 'the same item again does not count twice');
  const r = limits.restAfter({ kind: 'length' }, cfg('b'));
  assert.ok(r && r.ms <= 60 * 60 * 1000 && r.ms > 30 * 60 * 1000);
});

test('aicore-04/06/08: speech on a free plan costs nothing; its refusals name the endpoint and the model', async () => {
  const ok = fixture(() => reply({ text: 'hello', duration: 30 }), { free: true });
  const out = await ok.api.transcribe(ok.cfg, { bytes: Buffer.from('x'), mimetype: 'audio/ogg', filename: 'a.ogg' });
  assert.equal(out.cost, 0); assert.equal(out.costCap, 0);
  assert.equal(ok.usage.length, 1);
  assert.deepEqual(ok.successes, ['groq|whisper-fixture']);

  const paid = fixture(() => reply({ text: 'hello', duration: 30 }));
  assert.equal((await paid.api.transcribe(paid.cfg, { bytes: Buffer.from('x') })).cost, 0.01);

  const bad = fixture(() => reply({ error: { message: 'audio too short' } }, 400));
  await assert.rejects(bad.api.transcribe(bad.cfg, { bytes: Buffer.from('x') }), (e) => e.endpoint === 'audio' && e.model === 'whisper-fixture' && e.askedProvider === 'groq');
  const vec = fixture(() => reply({ error: { message: 'input too long' } }, 400));
  await assert.rejects(vec.api.embed(vec.cfg, ['a']), (e) => e.endpoint === 'embed' && e.model === 'embed-fixture');
  const chat = fixture(() => reply({ error: { message: 'slow down' } }, 429));
  await assert.rejects(chat.api.complete(chat.cfg, request), (e) => e.model === 'chat-fixture' && e.askedProvider === 'groq' && e.endpoint == null);

  const freeVec = fixture(() => reply({ data: [{ index: 0, embedding: [0.1, 0.2] }], usage: { prompt_tokens: 5 } }), { free: true });
  assert.equal((await freeVec.api.embed(freeVec.cfg, ['a'])).cost, 0);
});

test('aicore-06: a paid reply that is cut off or malformed is booked once and not asked for again', async () => {
  for (const [payload, kind] of [
    [{ choices: [{ finish_reason: 'length', message: { content: '{"ok":' } }], usage: { prompt_tokens: 50, completion_tokens: 200 } }, 'length'],
    [{ choices: [{ finish_reason: 'stop', message: { content: 'not json at all' } }], usage: { prompt_tokens: 50, completion_tokens: 20 } }, 'schema'],
  ]) {
    const f = fixture(() => reply(payload));
    await assert.rejects(f.api.complete(f.cfg, request), (e) => e.kind === kind && e.usageCharged === true && e.retryable === false);
    assert.equal(f.calls.length, 1); assert.equal(f.usage.length, 1, 'booked once');
    assert.equal(f.usage[0].usage.in, 50);
  }
});

test('aicore-06: the same malformed reply on a free plan is booked at $0 and keeps its retries', async () => {
  const f = fixture(() => reply({ choices: [{ finish_reason: 'stop', message: { content: 'not json' } }], usage: { prompt_tokens: 5, completion_tokens: 5 } }), { free: true });
  await assert.rejects(f.api.complete(f.cfg, request), (e) => e.kind === 'schema' && !e.usageCharged && e.retryable === true);
  assert.equal(f.usage.length, 1); assert.equal(f.usage[0].cost, 0);
});

test('aicore-11: once the cap is reached no request goes out, for text, speech or vectors', async () => {
  const f = fixture(() => reply({ text: 'x' }));
  const stop = () => { const e = new Error('The monthly budget cap was reached.'); e.kind = 'budget'; throw e; };
  const cfg = { ...f.cfg, beforeCall: stop };
  await assert.rejects(f.api.complete(cfg, request), (e) => e.kind === 'budget');
  await assert.rejects(f.api.transcribe(cfg, { bytes: Buffer.from('x') }), (e) => e.kind === 'budget');
  await assert.rejects(f.api.embed(cfg, ['a']), (e) => e.kind === 'budget');
  assert.equal(f.calls.length, 0);
});

test('aicore-12: a refusal naming a paid quota withdraws the free-plan proof; a free one keeps it', () => {
  const limits = limitsLib.create({ file: null });
  limits.noteFreePlan('gemini');
  const freeRefusal = limitsLib.readRefusal(429, '{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel-FreeTier"}', {});
  limits.restAfter({ kind: 'rate', status: 429, refusal: freeRefusal }, { provider: 'gemini', model: 'm' });
  assert.equal(limits.onFreePlan('gemini'), true);
  const bare = limitsLib.readRefusal(429, 'Too many requests', {});
  limits.restAfter({ kind: 'rate', status: 429, refusal: bare }, { provider: 'gemini', model: 'm' });
  assert.equal(limits.onFreePlan('gemini'), true, 'a bare 429 says nothing about the plan');
  const paid = limitsLib.readRefusal(429, '{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel"}', {});
  limits.restAfter({ kind: 'rate', status: 429, refusal: paid }, { provider: 'gemini', model: 'm' });
  assert.equal(limits.onFreePlan('gemini'), false);
});

test('aicore-09: a search can give the vectors request a short time limit, and it is really stopped', async () => {
  const f = fixture(({ options }) => new Promise((resolve, reject) => { options.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); }); }));
  const started = Date.now();
  await assert.rejects(f.api.embed(f.cfg, ['find the invoice'], { inputType: 'query', timeoutMs: 50 }), (e) => e.kind === 'timeout');
  assert.ok(Date.now() - started < 2000);
});

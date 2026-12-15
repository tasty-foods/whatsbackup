'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { transcribeYiddish, verifyYiddishTools } = require('../src/ai/yiddish-tools');

const api = 'https://yiddish.tools/api/v1';
const apiKey = 'fixture-only-key';
const note = { apiKey, bytes: Buffer.from('OggS...'), mimetype: 'audio/ogg; codecs=opus', filename: 'private-sender.ogg' };
const response = (data, status = 200) => Response.json({ data }, { status });
const pending = () => response({ id: 'gen_1', status: 'pending' }, 202);
const done = (status = 200) => response({
  id: 'gen_1', tool: 'transcription', status: 'completed', output: { text: '  אַ גוטן  ' }, duration_seconds: '9.2', credits_used: 2,
}, status);

// No network, real recordings, billing or wall-clock waits.
function fake(...responses) {
  let clock = 0;
  const calls = [], waits = [];
  return {
    calls, waits, now: () => clock,
    sleep: async ms => { waits.push(ms); clock += ms; },
    fetch: async (url, options) => {
      calls.push({ url, ...options });
      const next = responses.shift();
      if (!next || next instanceof Error) throw next || new Error('Unexpected request');
      return next;
    },
  };
}

test('sends a neutral Yiddish multipart upload and checkpoints the job before polling', async () => {
  const client = fake(pending(), response({ id: 'gen_1', status: 'processing' }), done());
  const progress = [];
  let saved, checks = 0;
  const result = await transcribeYiddish({
    ...note, baseUrl: 'https://invalid.example',
    beforeSend() { if (checks++) assert.equal(saved, 'gen_1'); },
    async onJob(id) { await Promise.resolve(); saved = id; },
    onProgress({ status }) { progress.push(status); },
  }, client);
  assert.equal(checks, 3);
  assert.deepEqual(progress, ['pending', 'processing', 'completed']);
  assert.deepEqual(client.calls.map(c => c.method + ' ' + c.url), [
    'POST ' + api + '/transcriptions', 'GET ' + api + '/generations/gen_1', 'GET ' + api + '/generations/gen_1',
  ]);
  for (const call of client.calls) {
    assert.equal(call.redirect, 'error');
    assert.equal(call.headers.Authorization, 'Bearer ' + apiKey);
    assert.ok(call.signal instanceof AbortSignal);
  }
  const form = client.calls[0].body;
  assert.equal(form.get('title'), 'WhatsBackUp recording');
  assert.equal(form.get('language'), 'yi');
  assert.equal(form.get('audio').type, 'audio/ogg');
  assert.equal(form.get('audio').name, 'voice.ogg');
  assert.deepEqual(Buffer.from(await form.get('audio').arrayBuffer()), note.bytes);
  assert.deepEqual(client.waits, [2000, 3000]);
  assert.deepEqual(result, { text: 'אַ גוטן', language: 'yi', seconds: 9.2, credits: 2, jobId: 'gen_1' });
});

test('accepts a completed upload without a second request, and preserves zero credits for silence', async () => {
  const client = fake(response({ id: 'gen_1', status: 'completed', output: { text: ' ' }, credits_used: 0 }, 201));
  const result = await transcribeYiddish(note, client);
  assert.deepEqual(result, { text: '', language: 'yi', seconds: null, credits: 0, jobId: 'gen_1' });
  assert.equal(client.calls.length, 1);
});

test('a deadline leaves a resumable job, and polling tolerates throttling and outages without resending audio', async () => {
  const first = fake(pending());
  await assert.rejects(transcribeYiddish({ ...note, maxWaitMs: 1200 }, first), { kind: 'timeout', jobId: 'gen_1', retryable: true, terminal: false });
  assert.equal(first.calls.length, 1);
  const resumed = fake(
    Response.json({}, { status: 429, headers: { 'Retry-After': '7' } }), new Error('offline'), response(null, 503), done(),
  );
  const result = await transcribeYiddish({ apiKey, jobId: 'gen_1' }, resumed);
  assert.equal(result.text, 'אַ גוטן');
  assert.deepEqual(resumed.waits, [7000, 3000, 3000]);
  assert.ok(resumed.calls.every(c => c.method === 'GET' && !c.body));
});

test('abort and local consent checks prevent subsequent requests', async () => {
  const controller = new AbortController();
  const client = fake(pending());
  await assert.rejects(transcribeYiddish({ ...note, signal: controller.signal, onJob() { controller.abort(); } }, client),
    { kind: 'cancelled', jobId: 'gen_1', terminal: false });
  await assert.rejects(transcribeYiddish({ ...note, signal: controller.signal }, client), { kind: 'cancelled', jobId: null });
  await assert.rejects(transcribeYiddish({ ...note, beforeSend() { throw new Error('Paused'); } }, client), /Paused/);
  assert.equal(client.calls.length, 1);
});

test('malformed and mismatched jobs never become transcripts or new uploads', async () => {
  const client = fake(response({ id: '../unsafe' }), done(), response({ id: 'gen_2', status: 'completed' }));
  await assert.rejects(transcribeYiddish({ ...note, jobId: '../unsafe' }, client), { kind: 'schema' });
  await assert.rejects(transcribeYiddish(note, client), { kind: 'schema', jobId: null });
  await assert.rejects(transcribeYiddish({ ...note, jobId: 'gen_2' }, client), { kind: 'schema', jobId: 'gen_2' });
  await assert.rejects(transcribeYiddish({ ...note, jobId: 'gen_2' }, client), { kind: 'schema', jobId: 'gen_2' });
  assert.deepEqual(client.calls.map(c => c.method), ['POST', 'GET', 'GET']);
});

test('an expired job is terminal and never triggers a replacement upload', async () => {
  const client = fake(response(null, 404));
  await assert.rejects(transcribeYiddish({ ...note, jobId: 'gen_1' }, client), {
    status: 404, terminal: true, jobId: 'gen_1', retryable: false,
  });
  assert.deepEqual(client.calls.map(c => c.method), ['GET']);
});

test('an ambiguous upload or failed transcription is never retried, and raw service errors stay private', async () => {
  const client = fake(new Error(apiKey), response(null, 503), response({ id: 'gen_1', status: 'failed', error: apiKey }));
  for (const [jobId, terminal] of [[null, false], [null, false], ['gen_1', true]]) {
    await assert.rejects(transcribeYiddish({ ...note, jobId }, client), err => {
      assert.equal(err.terminal, terminal);
      assert.equal(err.retryable, false);
      assert.equal(err.jobId, jobId);
      assert.ok(!err.message.includes(apiKey));
      return true;
    });
  }
  assert.equal(client.calls.length, 3);
});

test('verifying a key reads only the account and distinguishes access, credit and rate failures', async () => {
  const client = fake(response({ team: { name: 'Test' }, plan: { name: 'Plan' }, credits: '42', rates: { transcription: '10 credits per minute' } }));
  await assert.rejects(verifyYiddishTools({ apiKey: ' ' }, client), { kind: 'auth' });
  assert.deepEqual(await verifyYiddishTools({ apiKey }, client), {
    team: 'Test', plan: 'Plan', credits: 42, transcriptionRate: '10 credits per minute', creditsPerMinute: 10,
  });
  assert.deepEqual(client.calls.map(c => c.method + ' ' + c.url), ['GET ' + api + '/me']);
  for (const [status, kind] of [[401, 'auth'], [403, 'auth'], [402, 'billing'], [429, 'rate']]) {
    const refused = fake(Response.json({ error: { message: apiKey } }, { status }));
    await assert.rejects(verifyYiddishTools({ apiKey }, refused), err => err.kind === kind && err.status === status && !err.message.includes(apiKey));
  }
});

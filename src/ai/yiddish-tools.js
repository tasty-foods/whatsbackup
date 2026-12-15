'use strict';
const { setTimeout: delay } = require('node:timers/promises');
const { AiError } = require('./provider');

// Upload directly to the user's team. Never publish a file URL, follow a
// redirect with the key or use a polling URL supplied by a remote response.
const API = 'https://yiddish.tools/api/v1';
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(id);
const generation = id => '/generations/' + encodeURIComponent(id);

function number(value) {
  if (typeof value === 'string' && value.trim()) value = Number(value);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function checkStopped(signal) {
  if (signal?.aborted) throw new AiError('Yiddish Tools transcription stopped.', { kind: 'cancelled' });
}

// Never copy provider messages or network exception text into logs. They may
// contain request details, credentials or private text from the recording.
function refusal(status, code, retryAfter, method) {
  const fail = (kind, message, retryable = false) => new AiError(message, { status, kind, retryable });
  if (status === 401 || status === 403) return fail('auth', 'Yiddish Tools did not accept this API key. Check the key and team access.');
  if (status === 402) return fail('billing', code === 'not_in_plan'
    ? 'Transcription is not included in this Yiddish Tools plan.' : 'The Yiddish Tools team needs more credits.');
  if (status === 429 && code === 'allowance_used') return fail('billing', 'The Yiddish Tools plan has reached its allowance.');
  if (status === 429 || status >= 500) {
    const err = fail(status === 429 ? 'rate' : 'busy', 'Yiddish Tools is busy. Try again later.', status === 429 || method !== 'POST');
    err.retryAfterMs = (number(retryAfter) || 0) * 1000;
    return err;
  }
  if (status === 404) return fail('error', 'Yiddish Tools could not find this transcription.');
  if (status === 413 || status === 422) return fail('error', 'Yiddish Tools could not accept this recording. Check its size and format.');
  return fail('error', 'Yiddish Tools returned HTTP ' + status + '.');
}

async function request({ apiKey, signal, beforeSend }, path, { method = 'GET', body, timeout = 15000 }, doFetch = fetch) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key || /\s/.test(key)) throw new AiError('Enter a valid Yiddish Tools API key.', { kind: 'auth' });
  checkStopped(signal);
  await beforeSend?.();
  checkStopped(signal);
  const timer = AbortSignal.timeout(timeout);
  try {
    const res = await doFetch(API + path, {
      method, redirect: 'error', body,
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
      signal: signal ? AbortSignal.any([signal, timer]) : timer,
    });
    const json = await res.json().catch(err => {
      if (timer.aborted || signal?.aborted) throw err;
      return null;
    });
    if (!res.ok) throw refusal(res.status, json?.error?.code, res.headers.get('retry-after'), method);
    if (!json?.data || typeof json.data !== 'object' || Array.isArray(json.data)) {
      throw new AiError('Yiddish Tools returned an invalid response.', { kind: 'schema' });
    }
    return json.data;
  } catch (err) {
    if (err instanceof AiError) throw err;
    checkStopped(signal);
    // A lost POST response can still mean a billable job started. Only a
    // status check can safely be repeated without a new upload.
    if (timer.aborted) throw new AiError('Yiddish Tools took too long to reply.', { kind: 'timeout', retryable: method !== 'POST' });
    throw new AiError('Could not reach Yiddish Tools.', { kind: 'network', retryable: method !== 'POST' });
  }
}

function audioForm({ bytes, mimetype, filename }) {
  if (!bytes?.byteLength) throw new AiError('No recording was supplied to Yiddish Tools.');
  const type = String(mimetype || '').split(';')[0].trim().toLowerCase();
  const ext = /\.(ogg|oga|opus|mp3|m4a|mp4|wav|webm|aac|flac|amr)$/i.exec(filename || '')?.[1].toLowerCase();
  const formats = { 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/wav': 'wav', 'audio/webm': 'webm' };
  const form = new FormData();
  // Filenames in the archive can include a sender's phone number or name.
  form.append('audio', new Blob([bytes], { type: type || 'application/octet-stream' }), 'voice.' + (ext || formats[type] || 'ogg'));
  form.append('title', 'WhatsBackUp recording');
  form.append('language', 'yi');
  return form;
}

// A saved jobId always resumes by GET, even when audio is also supplied.
// The caller persists the ID before polling and clears it after saving text.
async function transcribeYiddish(args, { fetch: doFetch, now = Date.now, sleep = delay } = {}) {
  const { signal, onJob, onProgress, maxWaitMs = 90000 } = args;
  let { jobId } = args;
  if (jobId != null && !validId(jobId)) throw new AiError('Invalid Yiddish Tools job ID.', { kind: 'schema' });
  let data;
  try {
    checkStopped(signal);
    if (!jobId) {
      data = await request(args, '/transcriptions', { method: 'POST', body: audioForm(args), timeout: 60000 }, doFetch);
      if (!validId(data.id)) throw new AiError('Yiddish Tools did not return a valid job ID.', { kind: 'schema' });
      jobId = data.id;
      await onJob?.(jobId);
    }
    const deadline = now() + maxWaitMs;
    let wait = data ? 2000 : 0;
    for (;;) {
      checkStopped(signal);
      if (data) {
        if (data.id !== jobId || (data.tool && data.tool !== 'transcription')) {
          throw new AiError('Yiddish Tools returned a different job.', { kind: 'schema' });
        }
        onProgress?.({ jobId, status: data.status });
        if (data.status === 'failed') {
          throw Object.assign(new AiError('Yiddish Tools could not transcribe this recording.'), { terminal: true });
        }
        if (data.status === 'completed') {
          if (typeof data.output?.text !== 'string') throw new AiError('Yiddish Tools returned no transcript.', { kind: 'schema' });
          return { text: data.output.text.trim(), language: 'yi', seconds: number(data.duration_seconds), credits: number(data.credits_used), jobId };
        }
      }
      if (wait) await sleep(Math.min(wait, Math.max(0, deadline - now())), undefined, { signal });
      checkStopped(signal);
      const remaining = deadline - now();
      if (remaining <= 0) throw new AiError('Yiddish Tools is still transcribing this recording.', { kind: 'timeout', retryable: true });
      wait = 3000;
      try {
        data = await request(args, generation(jobId), { timeout: Math.min(15000, remaining) }, doFetch);
      } catch (err) {
        if (err.status === 404) err.terminal = true;
        if (!err.retryable || !['rate', 'busy', 'network', 'timeout'].includes(err.kind)) throw err;
        data = null;
        wait = Math.max(wait, err.retryAfterMs || 0);
        if (wait >= deadline - now()) throw err;
      }
    }
  } catch (err) {
    if (signal?.aborted) err = new AiError('Yiddish Tools transcription stopped.', { kind: 'cancelled' });
    err.jobId = jobId || null;
    err.terminal = !!err.terminal;
    throw err;
  }
}

// /me checks the key and team without uploading a recording or spending credits.
async function verifyYiddishTools(args, deps = {}) {
  const data = await request(args, '/me', {}, deps.fetch);
  const transcriptionRate = typeof data.rates?.transcription === 'string' ? data.rates.transcription : null;
  return {
    team: typeof data.team?.name === 'string' ? data.team.name : null,
    plan: typeof data.plan?.name === 'string' ? data.plan.name : null,
    credits: number(data.credits), transcriptionRate,
    creditsPerMinute: number(/^(\d+(?:\.\d+)?) credits? per minute$/i.exec(transcriptionRate)?.[1]),
  };
}

module.exports = { transcribeYiddish, verifyYiddishTools };

'use strict';
const { readJson } = require('./auth');
const { idleDeadline } = require('./idle-deadline');
const API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me/';
function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    const aborted = () => { clearTimeout(timer); reject(signal.reason || new Error('Import stopped.')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', aborted); resolve(); }, ms);
    signal?.addEventListener('abort', aborted, { once: true });
    if (signal?.aborted) aborted();
  });
}
// Seconds of silence, not total time: a 20 MB attachment on a slow line needs
// minutes, and it is only given up when no data has arrived for this long.
const IDLE_MS = 45000;
function createApi({ getAccessToken, refreshToken, fetchImpl = fetch, delay = wait, idleMs = IDLE_MS }) {
  async function get(resource, query = {}, { signal, limit = 1024 * 1024, token } = {}) {
    const url = new URL(resource, API_BASE);
    if (url.origin !== 'https://gmail.googleapis.com' || !url.href.startsWith(API_BASE)) throw new Error('Invalid Gmail resource.');
    url.search = new URLSearchParams(query).toString();
    let retriedAuthorization = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      signal?.throwIfAborted();
      const access = token || await getAccessToken(signal);
      const idle = idleDeadline(idleMs);
      let response, reason;
      try {
        response = await fetchImpl(url.href, { method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer ' + access }, signal: signal ? AbortSignal.any([signal, idle.signal]) : idle.signal });
        // The answer is read here, under the same deadline, which every arriving piece pushes back.
        if (response.ok) return await readJson(response, limit, idle.touch);
        if (response.status === 403) {
          // Only use Google's reason code. Never log a response body or message data.
          const denied = await readJson(response, 32768, idle.touch).catch(() => null);
          reason = denied?.error?.errors?.[0]?.reason || denied?.error?.details?.[0]?.reason;
        }
      } finally { idle.clear(); }
      if (response.status === 401 && !token && !retriedAuthorization) {
        await response.body?.cancel(); retriedAuthorization = true; await refreshToken(signal); continue;
      }
      const throttled = ['userRateLimitExceeded', 'rateLimitExceeded', 'RATE_LIMIT_EXCEEDED'].includes(reason);
      if ((response.status === 429 || response.status >= 500 || throttled) && attempt < 3) {
        if (!response.bodyUsed) await response.body?.cancel();
        const after = Number(response.headers?.get('retry-after')) || (throttled ? 5 : 1) * 2 ** attempt;
        if (after <= 60) { await delay(Math.max(100, after * 1000), signal); continue; }
      }
      if (!response.bodyUsed) await response.body?.cancel();
      if (throttled || response.status === 429) throw Object.assign(new Error('Gmail rate limit reached. The next import will resume from the saved position.'), { status: 429 });
      if (reason === 'domainPolicy') throw Object.assign(new Error('Your Google Workspace policy blocks access to Gmail.'), { status: 403 });
      if (reason === 'dailyLimitExceeded') throw Object.assign(new Error('Gmail’s daily limit was reached. Your progress is saved.'), { status: 403 });
      const error = new Error(response.status === 401 ? 'Gmail authorization is no longer valid. Connect Gmail again.' : response.status === 403 ? 'Gmail denied this request. Enable the Gmail API in your Google project and check the read-only permission or quota.' : response.status === 404 ? 'This Gmail message or attachment is no longer available.' : response.status === 400 ? 'Gmail could not continue this search. Check the query or restart the scan.' : 'Gmail is temporarily unavailable. Retry the import later.');
      error.status = response.status; error.reconnect = response.status === 401; throw error;
    }
    throw new Error('Gmail is busy. Retry the import later.');
  }
  return {
    profile: options => get('profile', {}, options),
    // An explicit * scans all regular messages, including ones whose only
    // files are inline. Keep Gmail's normal spam and trash exclusions.
    list: ({ query, pageToken, maxResults, signal }) => get('messages', { ...(query === '*' ? {} : { q: query }), maxResults, ...(pageToken ? { pageToken } : {}) }, { signal, limit: 1024 * 1024 }),
    message: (id, options) => get('messages/' + encodeURIComponent(id), { format: 'full' }, options),
    attachment: (messageId, attachmentId, options) => get('messages/' + encodeURIComponent(messageId) + '/attachments/' + encodeURIComponent(attachmentId), {}, options),
  };
}
module.exports = { API_BASE, createApi, wait };

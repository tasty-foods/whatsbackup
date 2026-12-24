'use strict';

const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { setTimeout: sleep } = require('node:timers/promises');
const { idleDeadline } = require('../gmail/idle-deadline');
const { readJson, reconnect, providers } = require('./auth');

const DRIVE = 'https://www.googleapis.com/drive/v3/';
const DROPBOX = 'https://api.dropboxapi.com/2/';
const CONTENT = 'https://content.dropboxapi.com/2/files/';
const jsonPost = data => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
const tooLarge = () => Object.assign(new Error('This file exceeds the import size limit.'), { code: 'ETOOBIG' });

// Never trust the provider's filename as a local path or remove a file we
// didn't create. Enforce the cap on bytes actually received, including exports.
async function save(response, item, destination, maxBytes, signal, touch) {
  if (!response.body) throw new Error('No file data was returned.');
  const length = Number(response.headers.get('content-length'));
  if (length > maxBytes) throw tooLarge();
  const result = response.headers.get('dropbox-api-result');
  if (result) {
    let meta;
    try { meta = JSON.parse(result); } catch (_) { throw new Error('Dropbox returned invalid file details.'); }
    const file = meta?.file_metadata || meta;
    if (file?.id !== item.id || file?.rev !== item.revision) throw new Error('This file changed during import. Retry the scan.');
  }
  let bytes = 0;
  const hash = item.sha256 ? createHash('sha256') : null;
  const handle = await fs.open(destination, 'wx', 0o600);
  try {
    await pipeline(response.body, async function* count(chunks) {
      for await (const chunk of chunks) {
        touch();
        bytes += chunk.length;
        if (bytes > maxBytes) throw tooLarge();
        hash?.update(chunk);
        yield chunk;
      }
    }, handle.createWriteStream(), { signal });
    signal.throwIfAborted();
    if ((item.size != null && bytes !== item.size) || (hash && hash.digest('hex') !== item.sha256)) {
      throw new Error('The file changed or arrived incomplete. Retry the scan.');
    }
    return { bytes };
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.unlink(destination).catch(() => {});
    throw error;
  }
}

function createClient({ provider, access, fetchImpl, delay = sleep, idleMs = 45000 }) {
  const google = provider === providers.googledrive;
  const title = provider.title;
  async function request(url, options, signal, { token, write } = {}) {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const bearer = token || await access(signal);
      const deadline = idleDeadline(idleMs);
      const combined = AbortSignal.any([signal, deadline.signal]);
      let response, denial;
      try {
        response = await fetchImpl(url, {
          ...options, redirect: 'error', signal: combined,
          headers: { ...options.headers, Authorization: 'Bearer ' + bearer },
        });
        if (response.ok) {
          if (write) return await write(response, combined, deadline.touch);
          return await readJson(response, 8 * 1024 * 1024, deadline.touch);
        }
        if (google && response.status === 403) {
          const denied = await readJson(response, 32768, deadline.touch).catch(() => null);
          denial = denied?.error?.errors?.[0]?.reason || denied?.error?.details?.[0]?.reason;
        }
      } finally {
        deadline.clear();
        if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
      }
      const status = ['rateLimitExceeded', 'userRateLimitExceeded', 'RATE_LIMIT_EXCEEDED'].includes(denial) ? 429 : response.status;
      if (status === 401 && !token && !refreshed) {
        refreshed = true;
        await access(signal, true);
        continue;
      }
      if ((status === 429 || status >= 500) && attempt < 3) {
        const after = Number(response.headers.get('retry-after')) || 2 ** attempt;
        if (after <= 60) {
          await delay(Math.max(100, after * 1000), undefined, { signal });
          continue;
        }
      }
      if (status === 401) throw reconnect('Authorization expired. Connect ' + title + ' again.');
      const hint = ['accessNotConfigured', 'SERVICE_DISABLED'].includes(denial)
        ? 'Enable Google Drive API in the project for your Google client, then connect again.'
        : denial === 'domainPolicy' ? 'Your Google Workspace policy blocks access to Drive.'
        : status === 403 && google && token ? 'Check that the Drive API is enabled and that the account grants read-only access.'
        : status === 403
        ? google ? 'Check that the Drive API is enabled and that you can download this file.' : 'Check the app’s read permissions.'
        : status === 404 || status === 409 ? 'The file or folder listing is no longer available. Retry the scan.'
        : 'Try again later.';
      throw Object.assign(new Error(title + ' returned ' + status + '. ' + hint), { status });
    }
  }
  async function account(token, signal) {
    const profile = google
      ? await request(DRIVE + 'about?fields=user(emailAddress)', {}, signal, { token })
      : await request(DROPBOX + 'users/get_current_account', jsonPost(null), signal, { token });
    const email = google ? profile.user?.emailAddress : profile.email;
    if (typeof email !== 'string' || email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      throw new Error(title + ' returned no account details. Connect again.');
    }
    return email.toLowerCase();
  }
  function page({ folders, cursor, signal }) {
    if (!google) {
      const resource = cursor ? 'files/list_folder/continue' : 'files/list_folder';
      const args = cursor ? { cursor } : { path: '', recursive: true, include_deleted: false, include_non_downloadable_files: true, limit: 500 };
      return request(DROPBOX + resource, jsonPost(args), signal);
    }
    // One pass over folder metadata avoids a request per directory. Restrict
    // the corpus to this user's Drive, including shared files they can access.
    const query = new URLSearchParams({
      q: "trashed = false and mimeType " + (folders ? '=' : '!=') + " 'application/vnd.google-apps.folder'",
      spaces: 'drive', corpora: 'user', includeItemsFromAllDrives: true, supportsAllDrives: true,
      pageSize: 500, fields: folders ? 'nextPageToken,incompleteSearch,files(id,name,parents)'
        : 'nextPageToken,incompleteSearch,files(id,name,parents,modifiedTime,createdTime,version,mimeType,size,sha256Checksum,capabilities(canDownload))',
      ...(cursor ? { pageToken: cursor } : {}),
    });
    return request(DRIVE + 'files?' + query, {}, signal);
  }
  function download(item, destination, { signal, maxBytes = Infinity }) {
    if (!(maxBytes > 0) || item.size > maxBytes) throw tooLarge();
    const write = (response, combined, touch) => save(response, item, destination, maxBytes, combined, touch);
    if (google) {
      if (!/^[\w-]+$/.test(item.id)) throw new Error('Invalid Google Drive file ID.');
      const suffix = item.export ? '/export?mimeType=' + encodeURIComponent(item.mime) : '?alt=media&supportsAllDrives=true';
      return request(DRIVE + 'files/' + item.id + suffix, {}, signal, { write });
    }
    if (!/^id:[\w-]+$/.test(item.id)) throw new Error('Invalid Dropbox file ID.');
    return request(CONTENT + (item.export ? 'export' : 'download'), {
      method: 'POST', headers: { 'Dropbox-API-Arg': JSON.stringify({ path: item.id }) },
    }, signal, { write });
  }
  return { account, page, download };
}

module.exports = { createClient };

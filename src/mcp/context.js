'use strict';
const { createHash } = require('node:crypto');

class ToolError extends Error {}
const fail = message => new ToolError(message);

// Gemini uses a Google image URL component as its primary key. Never hand
// that URL component to another service, even in a citation or error message.
const alias = id => 'wbimg_' + createHash('sha256').update(id).digest('hex');
function identifiers(getStore = () => require('../store')) {
  const known = new Map();
  let revision;
  function external(value) {
    if (typeof value !== 'string') return value;
    const raw = value.replace(/^media:/, '');
    if (!raw.startsWith('gemini_')) return value;
    const token = alias(raw);
    known.set(token, raw);
    return (value === raw ? '' : 'media:') + token;
  }
  function internal(value) {
    if (typeof value !== 'string' || !/^(media:)?wbimg_[a-f0-9]{64}$/.test(value)) return value;
    const token = value.replace(/^media:/, '');
    if (!known.has(token)) {
      const store = getStore();
      if (store.catalogRevision() !== revision) {
        revision = store.catalogRevision();
        // Restores can refer to hidden records from a previous connection.
        // Never grant access here. Each operation checks visibility itself.
        for (const r of store.everyRecord()) if (r.id.startsWith('gemini_')) external(r.id);
      }
    }
    if (!known.has(token)) throw fail('This image is no longer available. Search again.');
    return (token === value ? '' : 'media:') + known.get(token);
  }
  return { external, internal };
}

function context({ port, phoneRequest, ids, active }) {
  const origin = 'http://127.0.0.1:' + port;
  const link = id => origin + '/#archive=' + encodeURIComponent(ids.external(id));
  async function request(method, route, body, image = false) {
    if (!active()) throw fail('The connection was closed.');
    // Routes are chosen in code. Never take a target URL from tool input.
    const url = new URL(route, origin);
    if (!['GET', 'POST'].includes(method) || url.origin !== origin || !url.pathname.startsWith('/api/') ||
        url.username || url.password || url.hash || /[\r\n\\]/.test(route)) throw fail('Unsupported action.');
    const res = await fetch(url, {
      method, redirect: 'error', signal: AbortSignal.timeout(50000),
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 404) throw fail('Item or preview unavailable. Refresh the search and check the original on this PC.');
      throw fail('WhatsBackUp declined this request. Check the selection and the app on this PC.');
    }
    const mimeType = res.headers.get('content-type')?.split(';')[0];
    if (image) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(mimeType) || Number(res.headers.get('content-length')) > 2 * 1024 * 1024) {
        await res.body?.cancel();
        throw fail('No supported thumbnail is available for this item.');
      }
      const data = Buffer.from(await res.arrayBuffer());
      if (!data.length || data.length > 2 * 1024 * 1024) throw fail('The preview is empty or too large.');
      return { type: 'image', mimeType, data: data.toString('base64') };
    }
    if (mimeType !== 'application/json') throw fail('Unexpected archive response.');
    return res.json();
  }
  return {
    link, fail, api: (method, route, body) => request(method, route, body),
    preview(id) {
      if (!id || id === '.' || id === '..' || String(id).startsWith('keyphone-')) throw fail('Choose an imported Library file.');
      return request('GET', '/api/thumbnail/' + encodeURIComponent(id), undefined, true);
    },
    async keyphone(action, input) {
      if (!active() || !phoneRequest) throw fail('Keyphone access is off.');
      const result = await phoneRequest(action, input);
      if (!result || result.error) throw fail('Keyphone could not complete this request. Check the phone on this PC.');
      return result;
    },
  };
}
module.exports = { context, identifiers, ToolError, fail };

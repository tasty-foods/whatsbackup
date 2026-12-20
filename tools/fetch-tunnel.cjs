'use strict';
// The Windows runtime is pinned independently of the desktop app. No CLI,
// public forwarding helper or admin credentials are needed on the user's PC.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { unzipSync } = require('fflate');
const version = 'v0.0.23';
const name = 'tunnel-client-runtime-' + version + '-windows-amd64';
const url = 'https://github.com/openai/tunnel-client/releases/download/' + version + '/' + name + '.zip';
const digest = '8e3ec48552c29c9c5fe030c6217afbbf0c92550821ff56b06e1aa89157e983ad';
const files = ['tunnel-client-runtime.exe', 'NOTICE', 'LICENSE', name + '-licenses.txt', name + '.spdx.json'];
const root = path.resolve(__dirname, '../build/mcp-runtime');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

async function stage() {
  fs.mkdirSync(root, { recursive: true });
  const archive = path.join(root, name + '.zip');
  let bytes = fs.existsSync(archive) && fs.readFileSync(archive);
  if (!bytes || hash(bytes) !== digest) {
    const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error('OpenAI tunnel runtime download failed (' + response.status + ')');
    bytes = Buffer.from(await response.arrayBuffer());
    if (hash(bytes) !== digest) throw new Error('Unexpected OpenAI tunnel runtime checksum.');
    fs.writeFileSync(archive, bytes);
  }
  const entries = unzipSync(bytes);
  for (const file of files) {
    const dest = path.join(root, file);
    if (!entries[file]) throw new Error('Missing tunnel runtime file ' + file);
    if (!fs.existsSync(dest) || !fs.readFileSync(dest).equals(entries[file])) fs.writeFileSync(dest, entries[file]);
  }
  console.log('Verified OpenAI tunnel runtime ' + version + ' (Windows x64).');
}
if (require.main === module) stage().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { stage, files, root };

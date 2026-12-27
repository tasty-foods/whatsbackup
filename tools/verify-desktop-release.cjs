'use strict';
// Run before publishing: an installer without matching latest.yml cannot be
// discovered or verified by installed copies of WhatsBackUp.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const yaml = require('js-yaml');
const zlib = require('node:zlib');

async function verify(directory = path.resolve(__dirname, '../dist')) {
  const helper = 'native/KeyphoneHost.exe';
  assert.deepEqual(fs.readFileSync(path.join(directory, 'win-unpacked', 'resources', 'app', helper)),
    fs.readFileSync(path.resolve(__dirname, '..', helper)), 'Packaged Keyphone device support differs from the build');
  const version = require('../package.json').version;
  const metadata = yaml.load(fs.readFileSync(path.join(directory, 'latest.yml'), 'utf8'));
  assert.equal(metadata.version, version, 'The update manifest must match the app version');
  const filename = `WhatsBackUp-Setup-${version}.exe`;
  const installer = path.join(directory, filename);
  const file = metadata.files.find(item => item.url === filename);
  assert.ok(file, 'latest.yml must point to the Windows installer');
  assert.equal(metadata.path, filename);
  assert.equal(fs.statSync(installer).size, file.size, 'Installer size differs from latest.yml');
  const hash = crypto.createHash('sha512');
  for await (const chunk of fs.createReadStream(installer)) hash.update(chunk);
  const sha512 = hash.digest('base64');
  assert.equal(file.sha512, sha512, 'Installer checksum differs from latest.yml');
  assert.equal(metadata.sha512, sha512);
  const blockmap = JSON.parse(zlib.gunzipSync(fs.readFileSync(installer + '.blockmap')));
  assert.ok(blockmap.files.length > 0, 'A differential-update blockmap must be included');
  const resources = path.join(directory, 'win-unpacked/resources');
  const tunnel = require('./fetch-tunnel.cjs');
  for (const file of ['@modelcontextprotocol/sdk/dist/cjs/server/streamableHttp.js', 'ajv/dist/ajv.js']) {
    assert.ok(fs.existsSync(path.join(resources, 'app/node_modules', file)), 'Missing MCP runtime dependency ' + file);
  }
  const modules = path.join(resources, 'app/node_modules');
  for (const model of ['blazeface', 'faceres', 'movenet-lightning']) {
    for (const ext of ['json', 'bin']) {
      const asset = path.join('@vladmandic/human/models', model + '.' + ext);
      assert.deepEqual(fs.readFileSync(path.join(modules, asset)), fs.readFileSync(path.join(__dirname, '../node_modules', asset)), 'Missing or changed local photo model ' + asset);
    }
  }
  for (const file of ['@vladmandic/human/dist/human.node.js', '@tensorflow/tfjs-core/package.json',
    '@tensorflow/tfjs-converter/package.json', '@tensorflow/tfjs-backend-wasm/dist/tfjs-backend-wasm.wasm',
    '@tensorflow/tfjs-backend-wasm/dist/tfjs-backend-wasm-simd.wasm']) {
    assert.ok(fs.existsSync(path.join(modules, file)), 'Missing People runtime ' + file);
  }
  for (const file of tunnel.files) {
    assert.deepEqual(fs.readFileSync(path.join(resources, 'mcp-runtime', file)),
      fs.readFileSync(path.join(tunnel.root, file)), 'Missing or changed tunnel runtime file ' + file);
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(resources, 'app/package.json'))).version, version);
  const feed = yaml.load(fs.readFileSync(path.join(resources, 'app-update.yml'), 'utf8'));
  assert.equal(feed.provider, 'github');
  assert.equal(feed.owner, 'tasty-foods');
  assert.equal(feed.repo, 'whatsbackup');
  for (const relative of ['src/content/worker.js', 'public/content-search.js', 'public/third-party.html', 'node_modules/ffmpeg-static/ffmpeg.exe', 'node_modules/ffmpeg-static/ffmpeg.exe.LICENSE', 'node_modules/sharp/package.json', 'node_modules/pdfjs-dist/legacy/build/pdf.mjs']) {
    assert.ok(fs.existsSync(path.join(resources, 'app', relative)), `Missing content-search runtime: ${relative}`);
  }
  for (const relative of ['pdfjs-dist/build/pdf.mjs', 'pdfjs-dist/build/pdf.worker.mjs', 'pdfjs-dist/web/pdf_viewer.mjs',
    'pdfjs-dist/web/pdf_viewer.css', 'pdfjs-dist/cmaps', 'pdfjs-dist/wasm', 'pdfjs-dist/standard_fonts', 'xlsx/xlsx.js', 'xlsx/LICENSE']) {
    assert.ok(fs.existsSync(path.join(resources, 'app/node_modules', relative)), `Missing document preview runtime: ${relative}`);
  }
  for(const directory of ['electron','src','public'])for(const name of fs.readdirSync(path.resolve(__dirname,'..',directory),{recursive:true})){
    const relative=path.join(directory,name),source=path.resolve(__dirname,'..',relative);if(!fs.statSync(source).isFile())continue;
    assert.deepEqual(fs.readFileSync(path.join(resources,'app',relative)),fs.readFileSync(source),`Packaged runtime differs from source: ${relative}`);
  }
  assert.ok(fs.existsSync(path.join(resources, 'app/node_modules/puppeteer/package.json')), 'Missing source browser runtime');
  verifyChrome(resources);
  return { version, installer, bytes: file.size, sha512, feed: 'tasty-foods/whatsbackup', assets: [filename, filename + '.blockmap', 'latest.yml'] };
}

// The installer must carry exactly one Chrome: the pinned build, complete.
// A half-copied browser would stop WhatsApp capture on every PC that updates.
function verifyChrome(resources) {
  const chrome = require('./fetch-chrome.js');
  const root = path.join(resources, 'chromium');
  const exes = fs.readdirSync(root, { recursive: true }).filter(name => path.basename(name).toLowerCase() === 'chrome.exe');
  assert.equal(exes.length, 1, `The installer must carry exactly one Chrome, found ${exes.length}`);
  return chrome.checkBuild(chrome.buildDir(root));
}

if (require.main === module) verify().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { verify, verifyChrome };

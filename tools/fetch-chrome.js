'use strict';
// Puts a Chrome build inside build/chromium so the installer can carry it and
// the target machine needs nothing installed. Pinned on purpose: the linked
// WhatsApp session is a Chromium profile, and swapping the browser under it is
// how you end up asking everyone to scan a QR code again.
//
// The copy is made in build/chromium.tmp and only moved into place once it is
// complete, with a marker file that records how many files and bytes it holds.
// An interrupted build therefore never looks "already staged", and an older
// build left in build/chromium is removed so the installer carries one browser.
const fs = require('fs');
const path = require('path');
const os = require('os');

const BUILD_ID = process.env.WB_CHROME_BUILD || '146.0.7680.31';
const DEST = path.join(__dirname, '..', 'build', 'chromium');
const STAGE = DEST + '.tmp';
const CACHE = path.join(os.homedir(), '.cache', 'puppeteer', 'chrome', `win64-${BUILD_ID}`);
const MARKER = 'wb-complete.json';
const REQUIRED = ['chrome.exe', 'chrome.dll', 'icudtl.dat', 'resources.pak'];

const buildDir = (root, id = BUILD_ID) => path.join(root, 'chrome', `win64-${id}`);

function census(dir) {
  let files = 0, bytes = 0;
  for (const name of fs.readdirSync(dir, { recursive: true })) {
    if (path.basename(name) === MARKER) continue;
    const st = fs.statSync(path.join(dir, name));
    if (st.isFile()) { files++; bytes += st.size; }
  }
  return { files, bytes };
}

// Folder that holds chrome.exe inside a staged build, or null.
function exeFolder(dir) {
  for (const name of fs.readdirSync(dir, { recursive: true })) {
    if (path.basename(name).toLowerCase() === 'chrome.exe') return path.dirname(path.join(dir, name));
  }
  return null;
}

// Throws with a plain reason when the build folder is not a complete Chrome.
function checkBuild(dir, id = BUILD_ID) {
  let marker;
  try { marker = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8')); }
  catch { throw new Error(`Chrome ${id} was not staged completely (no ${MARKER} in ${dir})`); }
  if (marker.buildId !== id) throw new Error(`Chrome in ${dir} is ${marker.buildId}, expected ${id}`);
  const now = census(dir);
  if (now.files !== marker.files || now.bytes !== marker.bytes) {
    throw new Error(`Chrome in ${dir} is incomplete: ${now.files} files / ${now.bytes} bytes, expected ${marker.files} / ${marker.bytes}`);
  }
  const exe = exeFolder(dir);
  if (!exe) throw new Error(`No chrome.exe in ${dir}`);
  for (const file of REQUIRED) if (!fs.existsSync(path.join(exe, file))) throw new Error(`Chrome in ${dir} is missing ${file}`);
  return { ...now, exe: path.join(exe, 'chrome.exe') };
}

const isComplete = (dir) => { try { checkBuild(dir); return true; } catch { return false; } };

function removeOtherBuilds() {
  const parent = path.join(DEST, 'chrome');
  if (!fs.existsSync(parent)) return;
  for (const name of fs.readdirSync(parent)) {
    if (name === `win64-${BUILD_ID}`) continue;
    console.log('Removing old Chrome build', name);
    fs.rmSync(path.join(parent, name), { recursive: true, force: true });
  }
}

async function main() {
  const final = buildDir(DEST);
  if (isComplete(final)) { removeOtherBuilds(); console.log('Chrome', BUILD_ID, 'already staged in build/chromium'); return; }

  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(STAGE, { recursive: true });
  const staged = buildDir(STAGE);

  // Reuse the copy puppeteer already downloaded when there is one - it saves
  // pulling ~400 MB again on every build machine that has run puppeteer.
  if (fs.existsSync(CACHE)) {
    console.log('Copying Chrome', BUILD_ID, 'from the puppeteer cache…');
    fs.mkdirSync(path.dirname(staged), { recursive: true });
    fs.cpSync(CACHE, staged, { recursive: true });
  } else {
    console.log('Downloading Chrome', BUILD_ID, '…');
    const { install, Browser } = require('@puppeteer/browsers');
    await install({ browser: Browser.CHROME, buildId: BUILD_ID, cacheDir: STAGE });
  }

  const exe = exeFolder(staged);
  if (!exe) throw new Error('the staged copy has no chrome.exe');
  for (const file of REQUIRED) if (!fs.existsSync(path.join(exe, file))) throw new Error(`the staged copy is missing ${file}`);
  fs.writeFileSync(path.join(staged, MARKER), JSON.stringify({ buildId: BUILD_ID, ...census(staged) }, null, 2));

  fs.rmSync(final, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(final), { recursive: true });
  fs.renameSync(staged, final);
  fs.rmSync(STAGE, { recursive: true, force: true });
  removeOtherBuilds();
  checkBuild(final);
  console.log('Staged', final);
}

module.exports = { BUILD_ID, MARKER, census, checkBuild, buildDir };

if (require.main === module) main().catch((e) => { console.error('fetch-chrome failed:', e.message); process.exit(1); });

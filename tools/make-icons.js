'use strict';

// The site, desktop workspace, installer and tray share one vector master.
// Run npm run icons to generate the Windows assets at their native sizes.
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');

const root = path.resolve(__dirname, '..');
const output = path.join(root, 'build', 'icons');
const site = path.join(root, 'docs');
const appSizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const traySizes = [16, 20, 24, 32, 40, 48, 64];

// Status badges have different outlines so they also read without colour.
const warning = '<path d="M50 39 63 60H37Z" fill="#f8bf4d" stroke="#172a25" stroke-width="3" stroke-linejoin="round"/>';
const starting = '<circle cx="52" cy="52" r="10.5" fill="#77857f" stroke="#fff9e9" stroke-width="3"/>'
  + '<path d="M47 52h10" stroke="#fff" stroke-width="3" stroke-linecap="round"/>';

async function renderIco(svg, sizes, muted = false) {
  const directory = Buffer.alloc(6 + 16 * sizes.length);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(sizes.length, 4);

  const frames = [];
  let offset = directory.length;
  for (const [index, size] of sizes.entries()) {
    const image = sharp(Buffer.from(svg), { density: 384 }).resize(size, size);
    if (muted) image.modulate({ saturation: 0 });
    const png = await image.ensureAlpha().png().toBuffer();
    const entry = 6 + 16 * index;
    directory[entry] = directory[entry + 1] = size === 256 ? 0 : size;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(png.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    frames.push(png);
    offset += png.length;
  }
  return Buffer.concat([directory, ...frames]);
}

async function generate() {
  // Keep the demo’s search illustration in sync with the Windows dashboard.
  fs.copyFileSync(path.join(root, 'public', 'orbit.js'), path.join(site, 'assets', 'orbit.js'));
  const master = fs.readFileSync(path.join(site, 'assets', 'wb-monogram.svg'), 'utf8');
  fs.mkdirSync(output, { recursive: true });

  const app = await renderIco(master, appSizes);
  fs.writeFileSync(path.join(output, 'app.ico'), app);
  fs.writeFileSync(path.join(root, 'build', 'icon.ico'), app);
  fs.writeFileSync(path.join(root, 'icon.ico'), app);
  fs.writeFileSync(path.join(root, 'public', 'wb-monogram.svg'), master);

  for (const [state, badge] of [['ok', ''], ['warn', warning], ['off', starting]]) {
    const svg = master.replace('</svg>', badge + '</svg>');
    const ico = await renderIco(svg, traySizes, state === 'off');
    fs.writeFileSync(path.join(output, 'tray-' + state + '.ico'), ico);
  }
  fs.writeFileSync(path.join(site, 'favicon.ico'), await renderIco(master, [16, 32, 48]));
  await sharp(Buffer.from(master), { density: 384 })
    .resize(180, 180)
    .flatten({ background: '#076353' })
    .png()
    .toFile(path.join(site, 'apple-touch-icon.png'));
  for (const alias of ['archive-mark.svg', 'icon.svg']) {
    fs.writeFileSync(path.join(site, 'assets', alias), master);
  }
  console.log('Generated WhatsBackUp desktop, installer, tray and website icons.');
}

generate().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

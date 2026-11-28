'use strict';

// Render the public sharing image and keep the older preview URL current.
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const puppeteer = require('puppeteer');

const assets = path.resolve(__dirname, '../docs/assets');
const assetUrl = name => pathToFileURL(path.join(assets, name)).href;
const markup = `<!doctype html><html lang="en"><meta charset="utf-8"><style>
  * { box-sizing: border-box; forced-color-adjust: none; }
  body { margin: 0; width: 1200px; height: 630px; display: grid; grid-template-columns: 53% 47%;
    background: #e9f1e5; color: #182e28; font-family: "Segoe UI", Arial, sans-serif; }
  main { align-self: center; padding: 52px; }
  header { display: flex; align-items: center; gap: 12px; font-size: 33px; font-weight: 700; letter-spacing: -.05em; }
  h1 { margin: 45px 0 27px; font: 400 73px/.99 Georgia, serif; letter-spacing: -.06em; }
  i { color: #075f50; }
  p { margin: 0; font-size: 23px; line-height: 1.45; }
  .photograph { width: 100%; height: 630px; object-fit: cover; }
</style><main>
  <header><img src="${assetUrl('archive-mark.svg')}" width="46" height="46" alt="">WhatsBackUp</header>
  <h1>Find that photo<br><i>from the chat.</i></h1>
  <p>Save WhatsApp photos, messages<br>and files on your Windows PC.</p>
</main><img class="photograph" src="${assetUrl('archive-hero-1120.webp')}" alt=""></html>`;

(async () => {
  const launch = { headless: true, args: ['--font-render-hinting=none', '--allow-file-access-from-files'] };
  if (process.env.CHROME_PATH) launch.executablePath = process.env.CHROME_PATH;
  const browser = await puppeteer.launch(launch);
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1200, height: 630, deviceScaleFactor: 1 });
    await page.goto(assetUrl('../index.html'));
    await page.setContent(markup, { waitUntil: 'load' });
    await page.evaluate(() => Promise.all(Array.from(document.images, image => image.decode())));
    await page.screenshot({ path: path.join(assets, 'archive-social.jpg'), type: 'jpeg', quality: 88 });
    await page.screenshot({ path: path.join(assets, 'og.png'), type: 'png' });
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

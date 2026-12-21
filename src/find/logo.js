'use strict';
// A worker, one isolated export at a time. Only the checked picture bytes
// enter this worker. Never send a filename, SVG markup or metadata back.
const { workerData, parentPort } = require('node:worker_threads');
const sharp = require('sharp');
const { bytes, crop, original, format } = workerData;
const fail = message => { throw Object.assign(new Error(message), { reason: message }); };

function region(width, height) {
  if (!crop) return { left: 0, top: 0, width, height };
  const left = Math.floor(crop.left * width), top = Math.floor(crop.top * height);
  return {
    left, top,
    width: Math.min(width, Math.ceil((crop.left + crop.width) * width)) - left,
    height: Math.min(height, Math.ceil((crop.top + crop.height) * height)) - top,
  };
}

// Accept an opaque matte only if almost the entire border agrees. A picture
// with existing transparency keeps its own mask. Busy edges stay untouched.
function matte(data, width, height) {
  if (width < 4 || height < 4) return null;
  const samples = [];
  for (let x = 0; x < width; x += Math.ceil(width / 200)) {
    samples.push(4 * x, 4 * (x + (height - 1) * width));
  }
  for (let y = 0; y < height; y += Math.ceil(height / 200)) {
    samples.push(4 * y * width, 4 * ((y + 1) * width - 1));
  }
  const median = a => a.sort((a, b) => a - b)[a.length >> 1];
  const rgb = [0, 1, 2].map(c => median(samples.map(i => data[i + c])));
  const distance = i => Math.max(Math.abs(data[i] - rgb[0]), Math.abs(data[i + 1] - rgb[1]), Math.abs(data[i + 2] - rgb[2]));
  const spread = samples.map(distance).sort((a, b) => a - b);
  const noise = spread[Math.floor(0.92 * spread.length)];
  if (noise > 16) return null;
  return { rgb, distance, tolerance: Math.max(5, noise + 3) };
}

function removeMatte(data, width, height, { rgb, distance, tolerance }) {
  // Only pixels connected to the frame are background. This preserves
  // enclosed details and white lettering on a coloured badge.
  const frontier = new Uint32Array(width * height);
  let end = 0;
  function add(pixel) {
    const i = pixel * 4;
    if (data[i + 3] && distance(i) <= tolerance) {
      data[i + 3] = 0;
      frontier[end++] = pixel;
    }
  }
  for (let x = 0; x < width; x++) { add(x); add(x + (height - 1) * width); }
  for (let y = 0; y < height; y++) { add(y * width); add((y + 1) * width - 1); }
  for (let i = 0; i < end; i++) {
    const p = frontier[i];
    if (p % width) add(p - 1);
    if ((p + 1) % width) add(p + 1);
    if (p >= width) add(p - width);
    if (p < width * (height - 1)) add(p + width);
  }
  // If there is no foreground, leave the input intact.
  if (end === width * height || !end) {
    for (let i = 0; i < end; i++) data[frontier[i] * 4 + 3] = 255;
    return false;
  }
  // Undo the original matte at anti-aliased edges. Estimate opacity from
  // the same colour one pixel farther in. A solid pale mark stays pale.
  function soften(i, step) {
    if (data[i + 3] !== 255 || data[i + step + 3] !== 255) return;
    const d = distance(i), solid = distance(i + step);
    if (solid < 50 || d >= solid - 4) return;
    const alpha = d / solid;
    for (let c = 0; c < 3; c++) {
      if (Math.abs(data[i + c] - rgb[c] - alpha * (data[i + step + c] - rgb[c])) > 12) return;
    }
    for (let c = 0; c < 3; c++) data[i + c] = data[i + step + c];
    data[i + 3] = Math.max(1, Math.round(alpha * 255));
  }
  const stride = 4 * width;
  for (let j = 0; j < end; j++) {
    const i = frontier[j] * 4;
    if (i % stride >= 8) soften(i - 4, -4);
    if (i % stride < stride - 8) soften(i + 4, 4);
    if (i >= 2 * stride) soften(i - stride, -stride);
    if (i < data.length - 2 * stride) soften(i + stride, stride);
  }
  return true;
}

function bounds(data, width, height) {
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    const x = (i / 4) % width, y = Math.floor(i / 4 / width);
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  if (x1 < x0) fail('The selection is empty. Choose an area that contains the mark.');
  // One clear pixel, when available, protects the outermost stroke.
  const left = Math.max(0, x0 - 1), top = Math.max(0, y0 - 1);
  return { left, top, width: Math.min(width, x1 + 2) - left, height: Math.min(height, y1 + 2) - top };
}

async function exportPicture() {
  const image = sharp(bytes, { limitInputPixels: 64000000, failOn: 'error', pages: 1 });
  const meta = await image.metadata();
  if (!['jpeg', 'png', 'webp', 'gif', 'tiff', 'heif'].includes(meta.format)) fail('Choose a saved raster picture.');
  const area = region(meta.autoOrient.width, meta.autoOrient.height);
  const { width, height } = area;
  if (width * height > 16000000 || Math.max(width, height) > 20000)
    fail('Choose a smaller area of the picture, up to 16 megapixels.');
  const pixels = await image.autoOrient().extract(area).toColourspace('srgb').ensureAlpha().raw().toBuffer();
  let transparent = false;
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i] < 255) { transparent = true; break; }
  }
  const background = !original && !transparent && matte(pixels, width, height);
  const backgroundRemoved = !!background && removeMatte(pixels, width, height, background);
  transparent ||= backgroundRemoved;
  const box = !original && transparent ? bounds(pixels, width, height) : { left: 0, top: 0, width, height };
  const output = sharp(pixels, { raw: { width, height, channels: 4 } }).extract(box);
  const cropped = !!crop || box.width !== width || box.height !== height;
  let note = original ? 'Background kept.' : backgroundRemoved ? 'Plain background removed. Check the edges.'
    : transparent ? 'Original transparency kept.' : 'No clear background found. Try a tighter crop.';
  if (meta.pages > 1) note += ' First frame only.';
  if (format === 'svg') {
    const { trace } = require('./trace');
    const data = await trace(output, box, fail);
    return { data, mimeType: 'image/svg+xml', width: box.width, height: box.height, backgroundRemoved, transparent, cropped,
      note: 'Approximate flat-colour trace. ' + note };
  }
  const data = await output.png().toBuffer();
  return { data, mimeType: 'image/png', width: box.width, height: box.height, backgroundRemoved, transparent, cropped, note };
}

exportPicture().then(
  // Small SVGs may occupy part of a pooled Buffer. Transfer only this file.
  result => {
    const data = Uint8Array.from(result.data);
    parentPort.postMessage({ ...result, data }, [data.buffer]);
  },
  e => parentPort.postMessage({ error: e.reason || 'Could not read this picture. Try another saved image or a smaller crop.' }),
);

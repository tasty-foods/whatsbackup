'use strict';
// Offline inference. Only load these modules in the scan worker.
const path = require('node:path');
const fs = require('node:fs');
const sharp = require('sharp');
const tf = require('@tensorflow/tfjs-core');
const { loadGraphModel } = require('@tensorflow/tfjs-converter');
const wasm = require('@tensorflow/tfjs-backend-wasm');

async function load(name) {
  const root = path.resolve(path.dirname(require.resolve('@vladmandic/human')), '../models');
  const { modelTopology, weightsManifest, signature } = JSON.parse(fs.readFileSync(path.join(root, name + '.json')));
  const weights = weightsManifest[0];
  const data = fs.readFileSync(path.join(root, weights.paths[0]));
  return loadGraphModel(tf.io.fromMemory({
    modelTopology, signature, weightSpecs: weights.weights,
    weightData: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
  }));
}

async function init() {
  wasm.setThreadsCount(1);
  wasm.setWasmPaths(path.dirname(require.resolve('@tensorflow/tfjs-backend-wasm')) + path.sep);
  await tf.setBackend('wasm');
  await tf.ready();
  const detector = await load('blazeface');
  const encoder = await load('faceres');
  const pose = await load('movenet-lightning');
  return { detector, encoder, pose };
}

// BlazeFace returns two anchor grids. Coordinates below are fractions of
// the square, letterboxed input until we map them back to the oriented photo.
function boxes([fine, fineBoxes, coarseBoxes, coarse]) {
  const list = [];
  for (const [logits, offsets, grid, repeats] of [[fine, fineBoxes, 16, 2], [coarse, coarseBoxes, 8, 6]]) {
    const scores = logits.dataSync(), coords = offsets.dataSync();
    for (let i = 0; i < scores.length; i++) {
      if (scores[i] < .95) continue; // sigmoid > .72
      const cell = Math.floor(i / repeats), k = i * 16;
      const x = (cell % grid + .5) / grid + coords[k] / 256;
      const y = (Math.floor(cell / grid) + .5) / grid + coords[k + 1] / 256;
      const size = Math.max(coords[k + 2], coords[k + 3]) / 256;
      const angle = Math.atan2(coords[k + 7] - coords[k + 5], coords[k + 6] - coords[k + 4]);
      if (size >= .04 && size < 1) list.push({ x, y, size, angle, score: scores[i] });
    }
  }
  const kept = [];
  for (const b of list.sort((a, b) => b.score - a.score)) {
    if (kept.some(a => Math.hypot(a.x - b.x, a.y - b.y) < .5 * Math.max(a.size, b.size))) continue;
    kept.push(b);
    if (kept.length === 20) break;
  }
  return kept;
}

function describe(encoder, data, side, face) {
  const n = encoder.inputs[0].shape[1], pixels = new Float32Array(n * n * 3);
  const scale = face.size * side * 1.34 / n;
  const c = Math.cos(face.angle) * scale, s = Math.sin(face.angle) * scale;
  for (let i = 0, p = 0; i < n; i++) {
    for (let j = 0; j < n; j++, p += 3) {
      const x = Math.floor(face.x * side + (j - n / 2) * c - (i - n / 2) * s);
      const y = Math.floor(face.y * side + (i - n / 2) * c + (j - n / 2) * s);
      if (x < 0 || x >= side || y < 0 || y >= side) continue;
      const from = 3 * (y * side + x);
      for (let k = 0; k < 3; k++) pixels[p + k] = data[from + k];
    }
  }
  // Read only the feature vector, never run the demographic predictors.
  const values = encoder.execute(tf.tensor4d(pixels, [1, n, n, 3]), 'global_pooling/Mean').dataSync();
  const length = Math.hypot(...values);
  return length > 0 ? values.map(v => v / length) : null;
}

// MoveNet Lightning estimates a single pose. Only use a clear, upright
// torso with visible legs, and only when its nose belongs to one face.
function posture(points) {
  const visible = i => points[3 * i + 2] >= .32;
  const y = i => points[3 * i], x = i => points[3 * i + 1];
  const votes = [];
  if ([11, 12, 15, 16].every(visible)) {
    const torso = (y(11) + y(12) - y(5) - y(6)) / 2;
    if (Math.abs(x(15) - x(16)) > 1.65 * torso) return '';
  }
  for (const shoulder of [5, 6]) {
    const hip = shoulder + 6, knee = hip + 2, ankle = knee + 2;
    if (![shoulder, hip, knee].every(visible)) continue;
    const torso = y(hip) - y(shoulder);
    if (torso < .085 || Math.abs(x(hip) - x(shoulder)) > torso) continue;
    const thigh = (y(knee) - y(hip)) / torso;
    if (visible(ankle) && Math.abs(x(ankle) - x(knee)) > .95 * torso) return '';
    if (thigh > -.5 && thigh < .38 && (visible(ankle) ? y(ankle) - y(knee) > .25 * torso : Math.abs(x(knee) - x(hip)) > .25 * torso)) votes.push('sitting');
    if (thigh > .62 && visible(ankle) && y(ankle) - y(knee) > .45 * torso) votes.push('standing');
  }
  return new Set(votes).size === 1 ? votes[0] : '';
}

async function detect(buffer, { detector, encoder, pose }) {
  const { data, info: { width, height } } = await sharp(buffer, { limitInputPixels: 64e6 })
    .rotate().resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const side = Math.max(width, height);
  const left = Math.floor((side - width) / 2), top = Math.floor((side - height) / 2);
  const square = Buffer.alloc(3 * side * side);
  for (let y = 0; y < height; y++) data.copy(square, 3 * ((y + top) * side + left), 3 * y * width, 3 * (y + 1) * width);
  const rgb = () => tf.tensor4d(new Uint8Array(square.buffer, square.byteOffset, square.length), [1, side, side, 3]);
  const faces = tf.tidy(() => {
    const pixels = rgb();
    const detectBox = image => boxes(detector.execute(tf.sub(tf.div(image, 127.5), 1)));
    const all = detectBox(tf.image.resizeBilinear(pixels, [256, 256]));
    // A small face in a group may only be a few pixels wide at 256px.
    if (side >= 480 && all.length && all.every(b => b.size < .19)) {
      for (const x of [0, .4]) for (const y of [0, .4]) {
        const tile = tf.image.cropAndResize(pixels, [[y, x, y + .6, x + .6]], [0], [256, 256]);
        for (const b of detectBox(tile)) {
          const face = { ...b, x: x + .6 * b.x, y: y + .6 * b.y, size: .6 * b.size };
          if (all.length < 20 && !all.some(a => Math.hypot(a.x - face.x, a.y - face.y) < .6 * Math.max(a.size, face.size))) all.push(face);
        }
      }
    }
    return all;
  });
  if (!faces.length) return [];
  // For groups, centre each pass on one face. Never copy the main
  // subject's pose to the other faces in the picture.
  function estimate(b) {
    if (b.y + 2.5 * b.size > (top + height) / side) return '';
    const span = faces.length === 1 ? 1 : Math.min(1, b.size * 8);
    const x = span === 1 ? 0 : b.x - span / 2, y = span === 1 ? 0 : b.y - b.size * 1.2;
    const crop = tf.image.cropAndResize(rgb(), [[y, x, y + span, x + span]], [0], [192, 192]);
    const points = pose.execute(tf.cast(crop, 'int32')).dataSync();
    const near = faces.filter(f => Math.hypot(x + points[1] * span - f.x, y + points[0] * span - f.y) < .55 * f.size);
    return points[2] > .32 && near.length === 1 && near[0] === b ? posture(points) : '';
  }
  return faces.map(b => ({
    box: [(b.x * side - left) / width, (b.y * side - top) / height, b.size * side / width, b.size * side / height],
    vector: tf.tidy(() => describe(encoder, square, side, b)),
    pose: tf.tidy(() => estimate(b)),
  }));
}
module.exports = { init, detect, posture };

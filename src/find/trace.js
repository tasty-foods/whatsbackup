'use strict';
// A small, bounded contour tracer for flat artwork. Output consists entirely
// of numeric coordinates and RGB fills. No source bytes or markup are copied.
const distance = (a, i, b) => (a[i] - b[0]) ** 2 + (a[i + 1] - b[1]) ** 2 + (a[i + 2] - b[2]) ** 2;

function palette(pixels, unsuitable) {
  const bins = new Map();
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue;
    const key = (pixels[i] >> 4) * 256 + (pixels[i + 1] >> 4) * 16 + (pixels[i + 2] >> 4);
    if (!bins.has(key)) bins.set(key, [0, 0, 0, 0]);
    const bin = bins.get(key);
    for (let c = 0; c < 3; c++) bin[c] += pixels[i + c];
    bin[3]++;
  }
  const colours = [];
  for (const bin of Array.from(bins.values()).sort((a, b) => b[3] - a[3])) {
    const rgb = bin.slice(0, 3).map(v => Math.round(v / bin[3]));
    if (!colours.some(other => distance(rgb, 0, other) < 32 ** 2)) colours.push(rgb);
    if (colours.length === 8) break;
  }
  const labels = new Uint8Array(pixels.length / 4);
  let opaque = 0, missed = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue;
    let best = Infinity;
    for (let c = 0; c < colours.length; c++) {
      const d = distance(pixels, i, colours[c]);
      if (d < best) { labels[i / 4] = c + 1; best = d; }
    }
    opaque++;
    if (best > 32 ** 2) missed++;
  }
  if (!opaque || missed > opaque * 0.08) unsuitable();
  return { labels, colours };
}

// Reduce the short steps on sloping edges to line segments with at most a
// fraction of a pixel of error. Use a stack so long outlines cannot recurse.
function simplify(points) {
  const n = points.length;
  const keep = new Uint8Array(n), stack = [[0, n - 1]];
  keep[0] = keep[n - 1] = 1;
  let budget = n * 48;
  while (stack.length) {
    const [a, b] = stack.pop();
    const [x, y] = points[a], dx = points[b][0] - x, dy = points[b][1] - y;
    const len = dx * dx + dy * dy;
    let limit = 0.62 ** 2, split = 0;
    for (let k = a + 1; k < b; k++) {
      if (--budget < 0) return points;
      const u = points[k][0] - x, v = points[k][1] - y;
      const t = len ? Math.max(0, Math.min(1, (u * dx + v * dy) / len)) : 0;
      const d = (u - t * dx) ** 2 + (v - t * dy) ** 2;
      if (d > limit) { limit = d; split = k; }
    }
    if (split) { keep[split] = 1; stack.push([a, split], [split, b]); }
  }
  return points.filter((_, i) => keep[i]);
}

function contours(labels, target, w, h, unsuitable) {
  // Walk clockwise with the fill on the right. At a shared corner, turning
  // right follows the current component instead of joining diagonal marks.
  const stride = w + 1, delta = [1, stride, -1, -stride];
  const edges = new Map();
  function add(vertex, direction) {
    if (edges.size > 64000) unsuitable();
    edges.set(vertex, (edges.get(vertex) || 0) | (1 << direction));
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = x + y * w, v = x + y * stride;
      if (labels[p] !== target) continue;
      if (!y || labels[p - w] !== target) add(v, 0);
      if (x === w - 1 || labels[p + 1] !== target) add(v + 1, 1);
      if (y === h - 1 || labels[p + w] !== target) add(v + 1 + stride, 2);
      if (!x || labels[p - 1] !== target) add(v + stride, 3);
    }
  }
  const paths = [];
  for (const start of edges.keys()) {
    while (edges.has(start)) {
      const points = [];
      let v = start, previous = 3;
      do {
        const mask = edges.get(v);
        if (!mask) unsuitable();
        let dir = (previous + 1) & 3;
        while (!(mask & (1 << dir))) dir = (dir + 3) & 3;
        if (!points.length || previous !== dir) points.push([v % stride, Math.floor(v / stride)]);
        const rest = mask ^ (1 << dir);
        if (rest) edges.set(v, rest); else edges.delete(v);
        v += delta[dir];
        previous = dir;
      } while (v !== start);
      const polygon = simplify(points);
      if (polygon.length >= 3) paths.push('M' + polygon.join(' ') + 'Z');
      if (paths.length > 1500) unsuitable();
    }
  }
  return paths.join('');
}

async function trace(image, box, fail) {
  const unsuitable = () => fail('SVG tracing works best with simple, flat colours. Try a smaller crop or download the PNG.');
  const { data, info } = await image.resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
    .raw().toBuffer({ resolveWithObject: true });
  const { labels, colours } = palette(data, unsuitable);
  const shapes = [];
  for (let i = 0; i < colours.length; i++) {
    const d = contours(labels, i + 1, info.width, info.height, unsuitable);
    const hex = colours[i].map(n => n.toString(16).padStart(2, '0')).join('');
    if (d) shapes.push('<path fill="#' + hex + '" fill-rule="evenodd" d="' + d + '"/>');
  }
  if (!shapes.length) unsuitable();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + box.width + '" height="' + box.height +
    '" viewBox="0 0 ' + info.width + ' ' + info.height + '">' + shapes.join('') + '</svg>';
  if (svg.length > 1000000) unsuitable();
  return Buffer.from(svg);
}
module.exports = { trace };

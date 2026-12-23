'use strict';
const text = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : '';
const list = (value, count = 12) => Array.isArray(value) ? value.map(v => text(v, 500)).filter(Boolean).slice(0, count) : [];
function visualLabel(value) {
  const v = value && typeof value === 'object' ? value : {};
  const result = { caption: text(v.caption, 3000), scene: text(v.scene, 500), text_in_image: text(v.text_in_image, 3000), subjects: list(v.subjects, 12), tags: list(v.tags, 20), details: list(v.details, 12) };
  if (!result.caption && !result.details.length && !result.text_in_image) throw new Error('The AI returned no usable description. Try another model or retry this file.');
  return result;
}
function frameLabels(value, allowed) {
  if (!Array.isArray(value)) throw new Error('The AI did not describe the sampled video frames. Retry this file.');
  // A model may answer 2 for the frame sent as 2.3, or "4.6" as text. Each
  // answer is moved to the nearest timestamp that was really sent, but only
  // when it is close: within half a second, or half the smallest gap between
  // samples. Anything further away is an invented moment and is dropped.
  const times = [...new Set((Array.isArray(allowed) ? allowed : []).map(Number).filter(Number.isFinite))].sort((a, b) => a - b);
  let gap = Infinity;
  for (let i = 1; i < times.length; i++) gap = Math.min(gap, times[i] - times[i - 1]);
  const tolerance = Math.max(0.5, Number.isFinite(gap) ? gap / 2 : 0);
  const seen = new Set();
  const frames = [];
  for (const row of value) {
    if (!row || row.seconds === null || row.seconds === '' || typeof row.seconds === 'boolean') continue;
    const said = Number(row.seconds);
    if (!Number.isFinite(said)) continue;
    let at = null, best = Infinity;
    for (const t of times) { const d = Math.abs(t - said); if (d < best) { best = d; at = t; } }
    if (at === null || best > tolerance || seen.has(at)) continue;
    const description = text(row.description, 3000);
    if (!description) continue;
    seen.add(at); frames.push({ seconds: at, description });
  }
  if (!frames.length) throw new Error('The AI returned no descriptions at the supplied video timestamps. Retry this file.');
  return frames.sort((a, b) => a.seconds - b.seconds);
}
// For a pass over the whole library: one statement for all its labels, instead
// of a new one for each, which was most of what such a pass cost.
function labelReader(ai) {
  let one = null;
  try { one = ai.db().prepare('SELECT label_json FROM ai_labels WHERE kind = ? AND ref_id = ?'); } catch (_) {}
  return (kind, id) => {
    let row;
    if (one) { try { row = one.get(kind, id); } catch (_) { one = null; } }    // the database was closed meanwhile
    if (!one) return (ai.getLabel(kind, id) || {}).label || null;
    try { return row ? JSON.parse(row.label_json) : null; } catch (_) { return null; }
  };
}
// Awaited between the steps of a long pass: once `most` milliseconds were
// spent, capture and the dashboard get their turn first.
function breather(most = 15) {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < most) return;
    await new Promise(r => setImmediate(r));
    since = performance.now();
  };
}
module.exports = { visualLabel, frameLabels, labelReader, breather };

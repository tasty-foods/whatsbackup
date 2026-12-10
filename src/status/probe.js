'use strict';
// How long a video is and how big its picture is, asked of the ffmpeg that
// already ships with the app. A browser tab cannot do this: a blank page is
// not allowed to open a file from disk, so that check failed for every video.
// The file path is handed over as one argument, never through a shell or a
// URL, so names with '#', '%' or '?' in them are fine.
const { execFile } = require('child_process');

function parseProbe(stderr) {
  const text = String(stderr || '');
  const d = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const v = text.match(/Stream #[^\n]*Video:[^\n]*?,\s*(\d{2,5})x(\d{2,5})(?=[\s,\[]|$)/m);
  if (!d || !v) return { ok: false };
  return { ok: true, duration: +d[1] * 3600 + +d[2] * 60 + +d[3], width: +v[1], height: +v[2] };
}

// Resolves { ok: true, duration, width, height } or { ok: false }. Never rejects.
// `unavailable: true` means the check itself could not run (no ffmpeg, or it
// ran out of time on a slow drive): that says nothing about the video.
function probeVideo(file) {
  return new Promise((resolve) => {
    let bin = null;
    try { bin = require('ffmpeg-static'); } catch (_) {}
    if (!bin) return resolve({ ok: false, unavailable: true });
    try {
      // "ffmpeg -i file" with nothing to write exits 1 by design. What it
      // learned about the file is on stderr either way.
      execFile(bin, ['-hide_banner', '-nostdin', '-i', String(file)], { timeout: 20000, windowsHide: true, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => {
          const meta = parseProbe(stderr);
          if (!meta.ok && error && (error.killed || typeof error.code === 'string')) meta.unavailable = true;
          resolve(meta);
        });
    } catch (_) { resolve({ ok: false, unavailable: true }); }
  });
}

module.exports = { probeVideo, parseProbe };

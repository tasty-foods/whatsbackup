'use strict';
// Decoding, PDF parsing and cloud reads stay off the capture engine's event loop.
const { parentPort } = require('node:worker_threads');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const PreviewFormat = require('../../public/preview-format');
// Text, sheets and first-frame posters do not need an image decoder.
let decoder;
function sharp(...args) {
  if (!decoder) {
    decoder = require('sharp');
    decoder.concurrency(1);
    decoder.cache({ memory: 24, files: 0, items: 30 });
  }
  return decoder(...args);
}
const LIMIT = 200000;
const { WORKBOOKS } = require('./formats');
const officeFormats = new Set(['.docx', '.docm', '.xlsx', '.pptx', '.pptm', '.odt', '.ods', '.odp']);
const coded = (message, code) => Object.assign(new Error(message), { code });
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const image = async (bytes, edge = 1280) => ({ mediaType: 'image/jpeg', data: (await sharp(bytes, { limitInputPixels: 80000000 }).rotate().resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer()).toString('base64') });
const xmlText = s => s.replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

// When this reader is about to be ended (see lane() in files.js). Nothing it
// starts may be given longer than that; 0 would mean no limit.
let endsAt = Infinity;
const within = most => Math.max(500, Math.min(most, endsAt - Date.now()));
function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile(require('ffmpeg-static'), ['-hide_banner', '-nostdin', ...args], { timeout: within(30000), windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' }, (error, stdout, stderr) => {
      // Probing with ffmpeg -i intentionally exits 1, with duration on stderr.
      if (error) return reject(Object.assign(new Error(error.killed ? 'Video reading timed out. Check that the file is available offline.' : 'This video could not be decoded.'), { detail: String(stderr).slice(-400) }, error.killed ? { code: 'FILE_UNAVAILABLE' } : {}));
      resolve({ stdout, stderr: String(stderr) });
    });
  });
}
async function duration(file) {
  return new Promise((resolve, reject) => {
    execFile(require('ffmpeg-static'), ['-hide_banner', '-nostdin', '-i', file], { timeout: within(20000), windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const m = String(stderr).match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (!m) return reject(new Error('Cannot read video duration. Make the file available offline and retry.'));
      resolve(+m[1] * 3600 + +m[2] * 60 + +m[3]);
    });
  });
}
async function resolveFile({paths, dirs, filename}) {
  if (!filename || path.basename(filename) !== filename) throw new Error('Invalid file name.');
  for (const file of new Set(paths || dirs.map(dir => path.join(dir, filename)))) {
    try { const stat = await fs.stat(file); if (stat.isFile()) return {file, stat}; } catch (_) {}
  }
  // Coded so the AI queue can tell "not here now" from "cannot be read".
  throw coded('File is missing or its drive is disconnected.', 'MISSING');
}

async function withPdf(bytes, read) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const root = path.dirname(require.resolve('pdfjs-dist/package.json')) + path.sep;
  const loading = pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, useSystemFonts: true,
    cMapUrl: root + 'cmaps/', cMapPacked: true, standardFontDataUrl: root + 'standard_fonts/', wasmUrl: root + 'wasm/', verbosity: 0 });
  try { return await read(await loading.promise); }
  finally { await loading.destroy(); }
}

async function renderPdfPage(pdf, page, edge) {
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: Math.min(2, edge / Math.max(base.width, base.height)) });
  const canvas = pdf.canvasFactory.create(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)));
  try {
    await page.render({ canvasContext: canvas.context, viewport }).promise;
    return canvas.canvas.toBuffer('image/png');
  } finally { pdf.canvasFactory.destroy(canvas); }
}

async function thumbnail(task) {
  const { file, stat } = await resolveFile(task);
  let source = file;
  if (task.format === 'pdf') {
    if (stat.size > 200 * 1024 * 1024) throw new Error('PDF is too large for a thumbnail.');
    source = await withPdf(await fs.readFile(file), async pdf => renderPdfPage(pdf, await pdf.getPage(1), 640));
  } else if (task.extension === 'svg') {
    if (stat.size > 16 * 1024 * 1024) throw new Error('SVG is too large for an image preview.');
    source = await fs.readFile(file);
  } else if (task.format === 'video') {
    // Decode a single frame from the start without probing for duration or
    // seeking across a cloud file. FFmpeg already returns the finished JPEG.
    const { stdout } = await ffmpeg(['-loglevel', 'error', '-filter_threads', '1', '-threads', '1',
      '-protocol_whitelist', 'file', '-i', file, '-frames:v', '1', '-an', '-sn', '-dn', '-vf',
      'scale=440:440:force_original_aspect_ratio=decrease:flags=fast_bilinear',
      '-threads', '1', '-q:v', '5', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1']);
    if (stdout.length < 4 || stdout.readUInt16BE(0) !== 0xffd8 || stdout.readUInt16BE(stdout.length - 2) !== 0xffd9) {
      throw new Error('This video did not produce a complete preview.');
    }
    await savePicture(task.destination, stdout);
    return task.destination;
  }
  const edge = task.edge || (task.format === 'pdf' ? 640 : 440);
  const resized = sharp(source, { limitInputPixels: 80000000 }).rotate()
    .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true });
  const bytes = task.format ? await resized.flatten({ background: '#fff' }).jpeg({ quality: 82 }).toBuffer() : await resized.jpeg({ quality: 72 }).toBuffer();
  await savePicture(task.destination, bytes);
  return task.destination;
}
// A picture is served as soon as its name exists, so it gets that name whole.
async function savePicture(destination, bytes) {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const temporary = destination + '.' + crypto.randomUUID() + '.tmp';
  try { await fs.writeFile(temporary, bytes); await fs.rename(temporary, destination); }
  catch (error) { await fs.rm(temporary, { force: true }).catch(() => {}); throw error; }
}

function officeParagraphs(xml) {
  const paragraphs = xml.match(/<(w:p|a:p|text:p|text:h)(?:\s[^>]*)?>[\s\S]*?<\/\1>/g);
  if (!paragraphs) return xmlText(xml);
  return paragraphs.map(paragraph => {
    if (paragraph.startsWith('<text:')) return xmlText(paragraph);
    const runs = paragraph.matchAll(/<(?:w:t|a:t)(?:\s[^>]*)?>([\s\S]*?)<\/(?:w:t|a:t)>|<(w:tab|w:br|a:br)\b[^>]*\/>/g);
    const text = Array.from(runs, run => run[1] ?? (run[2] === 'w:tab' ? '\t' : '\n')).join('');
    return xmlText(text);
  }).filter(Boolean).join('\n');
}

async function readPrefix(file, length) {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

async function extract(task) {
  const { file, stat } = await resolveFile(task);
  if (task.kind === 'video') {
    const seconds = await duration(file);
    const count = Math.min(task.frames || 6, Math.max(1, Math.ceil(seconds / 2)));
    const frames = [];
    const grab = (at) => ffmpeg(['-threads', '1', '-ss', String(at), '-i', file, '-frames:v', '1', '-an', '-vf', 'scale=960:960:force_original_aspect_ratio=decrease', '-threads', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1']);
    for (let i = 0; i < count; i++) {
      let at = Math.max(0, Math.min(seconds - .15, count === 1 ? 0 : .2 + (seconds - .4) * i / (count - 1)));
      let r = await grab(at);
      // A seek past the last picture of a clip gives nothing back. Half a
      // second earlier usually has one; otherwise this moment is left out
      // rather than sent to the AI as an empty picture, which it refuses.
      if (!r.stdout || !r.stdout.length) {
        at = Math.max(0, at - .5);
        r = await grab(at);
        if (!r.stdout || !r.stdout.length) continue;
      }
      const seconds1 = Math.round(at * 10) / 10;
      if (frames.some((f) => f.seconds === seconds1)) continue;
      frames.push({ seconds: seconds1, mediaType: 'image/jpeg', data: r.stdout.toString('base64') });
      if (frames.length === 1 && task.poster) {
        const poster = await sharp(r.stdout).resize({ width: 440, height: 440, fit: 'inside' }).jpeg({ quality: 72 }).toBuffer();
        await savePicture(task.poster, poster).catch(() => {});   // the one of before can be open: it is being shown
      }
    }
    if (!frames.length) throw new Error('This video could not be decoded.');
    return { hash: hash(`${stat.size}:${stat.mtimeMs}:${count}`), duration: seconds, frames };
  }
  const ext = '.' + (PreviewFormat.extension(task) || '');
  const preview = task.action === 'document-preview';
  const isPdf = ext === '.pdf' || task.mimetype === 'application/pdf';
  const sizeLimitMB = isPdf ? 200 : 50;
  const plainPreview = preview && PreviewFormat.of(task) === 'text' && !officeFormats.has(ext);
  if (!plainPreview && stat.size > sizeLimitMB * 1024 * 1024) throw coded(`File exceeds the ${sizeLimitMB} MB reading limit.`, 'TOO_LARGE');
  // A grid cell shows at most seven rows. Read only the beginning of a large
  // delimited file. Opening the sheet still uses the complete bounded reader.
  const shortSheet = preview && task.compact && (ext === '.csv' || ext === '.tsv');
  const prefix = shortSheet ? 128 * 1024 : plainPreview ? (task.compact ? 32768 : LIMIT * 4) : 0;
  const bytes = prefix ? await readPrefix(file, Math.min(stat.size, prefix)) : await fs.readFile(file);
  if (preview && PreviewFormat.of(task) === 'sheet') {
    const result = require('./sheet-preview').sheetPreview(bytes, ext.slice(1), task.compact);
    if (bytes.length < stat.size) result.truncated = true;
    return result;
  }
  if (task.kind === 'image') return { hash: hash(bytes), image: await image(bytes) };
  const chunks = [], scans = [];
  let truncated = false, totalPages = null, cover;
  if (/^image\//.test(task.mimetype || '') || ['.jpg', '.jpeg', '.png', '.webp', '.tif', '.tiff', '.bmp', '.gif'].includes(ext)) {
    chunks.push({ page: 1, text: '' }); totalPages = 1;
    if ((task.ocrPages ?? 4) > 0) scans.push({ page: 1, documentImage: true, ...await image(bytes, 1500) });
  } else if (isPdf) {
    await withPdf(bytes, async pdf => {
      totalPages = pdf.numPages;
      const max = Math.min(pdf.numPages, task.pages || 30);
      let chars = 0;
      for (let n = 1; n <= max && chars < LIMIT; n++) {
        const page = await pdf.getPage(n);
        const content = await page.getTextContent();
        const text = content.items.map(item => item.str + (item.hasEOL ? '\n' : ' ')).join('').slice(0, LIMIT - chars);
        chunks.push({ page: n, text }); chars += text.length;
        if (text.trim().length < 60 && scans.length < (task.ocrPages ?? 4)) {
          scans.push({ page: n, ...await image(await renderPdfPage(pdf, page, 1500), 1500) });
        }
        page.cleanup();
      }
      truncated = max < pdf.numPages || chars >= LIMIT;
    });
  } else if (officeFormats.has(ext)) {
    // Unzip only document XML; never execute macros, scripts, links or embedded files.
    const { unzipSync, strFromU8 } = require('fflate');
    let expanded = 0;
    const isCover = name => /^(?:docProps\/thumbnail\.(?:jpe?g|png)|Thumbnails\/thumbnail\.png)$/i.test(name);
    const parts = unzipSync(bytes, { filter: entry => {
      const wanted = /^(word\/(document|header\d+|footer\d+)|xl\/(sharedStrings|worksheets\/sheet\d+)|ppt\/slides\/slide\d+|content)\.xml$/.test(entry.name)
        || (preview && isCover(entry.name) && entry.originalSize <= 4 * 1024 * 1024);
      if (!wanted) return false;
      expanded += entry.originalSize;
      if (expanded > 30 * 1024 * 1024) throw coded('Document is too large to unpack safely.', 'TOO_LARGE');
      return true;
    } });
    if (ext === '.xlsx') {
      const shared = strFromU8(parts['xl/sharedStrings.xml'] || new Uint8Array()).match(/<si\b[^>]*>[\s\S]*?<\/si>/g)?.map(xmlText) || [];
      let total = 0;
      for (const [name, data] of Object.entries(parts).filter(([name]) => /xl\/worksheets\//.test(name)).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))) {
        const rows = strFromU8(data).match(/<row\b[^>]*>[\s\S]*?<\/row>/g) || [];
        const text = rows.map(row => (row.match(/<c\b[^>]*>[\s\S]*?<\/c>/g) || []).map(cell => {
          const value = cell.match(/<v\b[^>]*>([\s\S]*?)<\/v>/)?.[1] || '';
          return /\bt=["']s["']/.test(cell) ? shared[Number(value)] || '' : /\bt=["']inlineStr["']/.test(cell) ? xmlText(cell) : xmlText(value);
        }).join(' | ')).join('\n').slice(0, LIMIT - total);
        chunks.push({ section: 'Sheet ' + name.match(/sheet(\d+)/)[1], text }); total += text.length;
        if (total >= LIMIT) { truncated = true; break; }
      }
      return { hash: hash(bytes), chunks, scans, truncated, totalPages };
    }
    let length = 0;
    for (const [name, data] of Object.entries(parts).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))) {
      if (isCover(name)) continue;
      if (length >= LIMIT) { truncated = true; break; }
      const value = officeParagraphs(strFromU8(data));
      const text = value.slice(0, LIMIT - length);
      if (text.length < value.length) truncated = true;
      chunks.push({ section: name.includes('slide') ? 'Slide ' + name.match(/slide(\d+)/)[1] : name.includes('sheet') ? 'Sheet ' + name.match(/sheet(\d+)/)[1] : 'Document', text }); length += text.length;
    }
    if (preview && (task.compact || !length)) {
      const part = Object.keys(parts).find(isCover);
      if (part) {
        try { cover = await image(Buffer.from(parts[part]), task.compact ? 420 : 1280); }
        catch { /* Some Office covers use an image codec unavailable on this PC. */ }
      }
    }
  } else if (WORKBOOKS.has(ext.slice(1))) {
    // Older and binary Excel workbooks: the same bounded reader the preview uses.
    const sheet = require('./sheet-preview').sheetPreview(bytes, ext.slice(1), false);
    let total = 0;
    for (const c of sheet.chunks) {
      const text = c.rows.map(row => row.join(' | ')).join('\n').slice(0, LIMIT - total);
      chunks.push({ section: 'Sheet ' + c.section, text }); total += text.length;
      if (total >= LIMIT) break;
    }
    truncated = !!sheet.truncated || total >= LIMIT;
  } else if (PreviewFormat.of(task) === 'text' || ext === '.csv' || ext === '.tsv') {
    let text = bytes.toString(bytes[0] === 255 && bytes[1] === 254 ? 'utf16le' : 'utf8');
    if (['.html', '.htm', '.xml'].includes(ext)) text = xmlText(text.replace(/<script[\s\S]*?<\/script>/gi, ''));
    if (ext === '.rtf') text = text.replace(/\\[a-z]+-?\d* ?|[{}]/gi, ' ');
    truncated = bytes.length < stat.size || text.length > LIMIT;
    chunks.push({ text: text.slice(0, LIMIT) });
  } else throw coded('Unsupported document format. Use PDF, DOCX, XLSX, PPTX, OpenDocument or a text file.', 'UNSUPPORTED');
  if (preview) {
    if (!task.compact) return { chunks: chunks.filter(c => c.text.trim()), cover, truncated };
    const chunk = chunks.find(c => c.text.trim());
    return { chunks: chunk ? [{ section: chunk.section, text: chunk.text.trim().slice(0, 500) }] : [], cover, truncated };
  }
  return { hash: hash(bytes), chunks, scans, truncated, totalPages };
}

parentPort.on('message', async task => {
  endsAt = task.endsAt || Infinity;
  try {
    const result = task.action === 'thumbnail' ? await thumbnail(task) : await extract(task);
    parentPort.postMessage({ id: task.id, result });
  } catch (e) { parentPort.postMessage({ id: task.id, error: e.message, ...(e && typeof e.code === 'string' ? { code: e.code } : {}) }); }
});

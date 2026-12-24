'use strict';

// Read the temporary file once, without trusting an extension or MIME type.
// Decode only a raster image, using the same edge and JPEG settings as the
// normal image reader. No original bytes, EXIF, file paths or message data
// are passed to the provider.
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const sharp = require('sharp');
const { MAX_IMAGE_BYTES } = require('./label');
const { classifyImport } = require('../cleanup/import-review');

async function prepare(file, signal) {
  signal.throwIfAborted();
  const handle = await fs.open(file, 'r');
  let bytes;
  const digest = crypto.createHash('sha256');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > MAX_IMAGE_BYTES) return null;
    bytes = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, Math.min(256 * 1024, bytes.length - offset));
      if (!bytesRead) return null;
      digest.update(bytes.subarray(offset, offset + bytesRead));
      offset += bytesRead;
    }
    const end = await handle.stat();
    if (end.size !== stat.size || end.mtimeMs !== stat.mtimeMs) return null;
  } finally { await handle.close(); }
  signal.throwIfAborted();
  const decoder = sharp(bytes, { limitInputPixels: 80000000 });
  const { format } = await decoder.metadata();
  if (!['jpeg', 'png', 'webp', 'heif', 'avif', 'gif', 'tiff'].includes(format)) return null;
  const hash = digest.digest('hex');
  return { hash, async pixels() {
    signal.throwIfAborted();
    const data = await decoder.rotate().resize({ width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 82 }).toBuffer();
    return { mediaType: 'image/jpeg', data: data.toString('base64') };
  } };
}

// This is only the picture pass. Importers also apply their own safeguards
// using local context (source, sender, file details) before any decision.
function protect(label) {
  const tip = classifyImport({ id: 'screen', source: 'gmail', kind: 'image' }, label);
  if (label.cleanupHint !== 'keep' && (tip?.protected || label.kind === 'document' || label.version_hint)) {
    return { ...label, cleanupHint: 'keep', cleanupConfidence: 0 };
  }
  // An older description, including a photo shared from another source,
  // may have no screening fields. Never infer high confidence from the text.
  if (!label.cleanupHint) return { ...label, cleanupHint: tip?.reason ? 'review' : 'keep', cleanupConfidence: 0 };
  if (!Number.isFinite(label.cleanupConfidence) || label.cleanupConfidence < 0 || label.cleanupConfidence > 1) {
    return { ...label, cleanupConfidence: 0 };
  }
  return label;
}

module.exports = { prepare, protect };

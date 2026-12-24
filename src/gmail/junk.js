'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

// Only small raster images qualify. A filename or an advertised MIME type
// alone is not enough. Never render markup, follow URLs or open a cloud copy.
const MAX_BYTES = 64 * 1024;
async function dimensions(file, size, hash) {
  if (!file || !Number.isSafeInteger(size) || size < 10 || size > MAX_BYTES) return null;
  let handle;
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size !== size) return null;
    handle = await fs.open(file, 'r');
    const bytes = Buffer.alloc(size);
    if ((await handle.read(bytes)).bytesRead !== size || crypto.createHash('sha256').update(bytes).digest('hex') !== hash) return null;
    const magic = bytes.readUInt32BE();
    if (![0x89504e47, 0x47494638, 0x52494646].includes(magic) && bytes.readUInt16BE() !== 0xffd8) return null;
    const info = await require('sharp')(bytes, { limitInputPixels: 1000000 }).metadata();
    if (info.exif || info.pages > 1 || !['png', 'gif', 'webp', 'jpeg'].includes(info.format)) return null;
    return { width: info.width, height: info.height };
  } catch (_) {
    // An unsupported or unavailable image remains a normal Library item.
    return null;
  } finally { if (handle) await handle.close().catch(() => {}); }
}

function reasonFor(group, width, height, size) {
  if (!(width > 0 && height > 0) || size > MAX_BYTES) return null;
  if (width <= 2 && height <= 2 && size <= 4096) return 'pixel';
  const icon = width <= 96 && height <= 96;
  const banner = width <= 440 && height <= 120 && width >= 2 * height;
  if (!icon && !banner) return null;
  if (group.logo && (group.inline.size || group.possibleInline.size >= 3)) return 'logo';
  // Legacy journals don't record disposition. For those we need both a
  // conventional mail-client name and the same bytes in several messages.
  if (group.signature && group.possibleInline.size >= 3
      && (icon || width >= 2.5 * height) && size <= 32 * 1024) return 'signature';
  return null;
}

function createIndex({ cfg, store }) {
  const groups = new Map();
  function observe(hash, info) {
    if (!info?.gmailMessageId || !/^[a-f0-9]{64}$/.test(hash)) return;
    let group = groups.get(hash);
    if (!group) {
      group = { messages: new Set(), inline: new Set(), possibleInline: new Set(), logo: false, signature: false };
      groups.set(hash, group);
    }
    // One forwarded message often contains several identical MIME parts.
    // Only count it once, including when replayed after an interruption.
    const key = (info.gmailAccount || '') + '\0' + info.gmailMessageId;
    group.messages.add(key);
    if (info.gmailInline === false) return;
    group.possibleInline.add(key);
    if (info.gmailInline === true) group.inline.add(key);
    const name = path.win32.parse(String(info.originalFilename || info.docName || '')).name.toLowerCase();
    if (/(^|[^a-z0-9])(?:logo|companylogo|brandlogo)\d*(?:[^a-z0-9]|$)/.test(name)) group.logo = true;
    if (/^(image\d{1,6}|attachment-[\d.]+)$|(?:^|[-_. ])(?:signature|footer|social|icon|facebook|linkedin|instagram)(?:[-_. \d]|$)/.test(name)) group.signature = true;
  }

  async function describe(record, file, holdNew = false) {
    if (record?.kind !== 'image' || record.source !== 'gmail' || record.purged || store.isHidden?.(record.id)) return null;
    const hash = record.contentHash || record.hash;
    observe(hash, record);
    const group = groups.get(hash);
    if (!group) return null;
    const old = record.gmailAsset;
    const counts = { messages: group.messages.size, inlineMessages: group.inline.size };
    const local = !file && cfg.IMAGES_DIR && record.filename && !/[\\/:\0]/.test(record.filename) && !/^\.+$/.test(record.filename)
      ? path.join(cfg.IMAGES_DIR, record.filename) : file;
    // Once historical evidence has been collected, normal launches don't
    // reopen these files. A verified download can supply missing dimensions.
    const shape = old && (!file || old.width && old.height) ? old : await dimensions(local, record.size, hash);
    const width = shape?.width || null, height = shape?.height || null;
    const reason = reasonFor(group, width, height, record.size);
    // A repeat is useful evidence for review, never a reason to hide a
    // previously saved picture. Only a new, obvious decoration can be held.
    const obvious = reason === 'pixel' || (reason === 'logo' && record.gmailInline && width <= 320 && record.size <= 32768);
    const held = old?.held === true || (holdNew && obvious && record.importKept !== true);
    return { ...counts, width, height, reason, held: !!held };
  }

  async function refresh(record, file, cancelled = () => false) {
    const next = await describe(record, file);
    if (!next || cancelled()) return;
    const old = record.gmailAsset;
    if (old && (old.messages > next.messages || Object.keys(next).every(key => old[key] === next[key]))) return;
    store.setField?.(record.id, 'gmailAsset', next);
  }
  return { observe, describe, refresh };
}
module.exports = { createIndex };

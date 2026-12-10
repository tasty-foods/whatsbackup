'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const cleanHeader = value => String(value || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 4000);
function decodeHeader(value) {
  return cleanHeader(String(value || '').replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (all, charset, type, encoded) => {
    try {
      const bytes = type.toLowerCase() === 'b' ? Buffer.from(encoded, 'base64') : Buffer.from(encoded.replace(/_/g, ' ').replace(/=([a-f0-9]{2})/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16))), 'binary');
      return new TextDecoder(charset).decode(bytes);
    } catch (_) { return all; }
  }));
}
const header = (part, name) => decodeHeader((part?.headers || []).find(h => String(h.name).toLowerCase() === name.toLowerCase())?.value);
function attachments(payload) {
  const out = [], stack = [{ part: payload, address: '0', depth: 0 }]; let visited = 0;
  while (stack.length) {
    const { part, address, depth } = stack.pop();
    if (!part || typeof part !== 'object') continue;
    if (++visited > 10000 || depth > 50) throw new Error('This email has too many nested MIME parts to import safely.');
    const mime = String(part.mimeType || 'application/octet-stream').toLowerCase().split(';')[0];
    const disposition = header(part, 'content-disposition');
    const named = typeof part.filename === 'string' && !!part.filename.trim();
    const inlineMedia = /^(image|video|audio)\//.test(mime);
    if ((named || /^attachment\b/i.test(disposition) || inlineMedia) && (part.body?.attachmentId || typeof part.body?.data === 'string')) {
      out.push({ partId: String(part.partId || address), attachmentId: part.body.attachmentId ? String(part.body.attachmentId) : null, filename: named ? decodeHeader(part.filename) : 'attachment-' + address + extensionFor(mime), mime, size: Number(part.body.size) || 0, data: part.body.data });
    }
    if (Array.isArray(part.parts)) for (let i = part.parts.length - 1; i >= 0; i--) stack.push({ part: part.parts[i], address: address + '.' + i, depth: depth + 1 });
  }
  return out;
}
// The picture and video extensions the dashboard shows as media. A file in
// the pictures or videos folder is opened by its extension, so only a name
// that ends in one of these may be stored there.
const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.heif', '.avif', '.tif', '.tiff', '.bmp'];
const VIDEO_EXT = ['.mp4', '.mov', '.m4v', '.webm', '.avi', '.mkv', '.3gp'];
const AUDIO_EXT = ['.mp3', '.wav', '.ogg', '.m4a', '.flac'];
// The extension that belongs to a declared picture or video type. The type is
// the sender's text, so these tables have no inherited keys to match by accident.
const table = entries => Object.assign(Object.create(null), entries);
const MEDIA_EXT = table({ 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/pjpeg': '.jpg', 'image/png': '.png', 'image/x-png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/heic': '.heic', 'image/heif': '.heif', 'image/avif': '.avif', 'image/tiff': '.tif', 'image/bmp': '.bmp', 'image/x-ms-bmp': '.bmp', 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/x-m4v': '.m4v', 'video/webm': '.webm', 'video/x-msvideo': '.avi', 'video/x-matroska': '.mkv', 'video/3gpp': '.3gp' });
const OTHER_EXT = table({ 'audio/mpeg': '.mp3', 'application/pdf': '.pdf', 'text/plain': '.txt', 'application/zip': '.zip' });
function extensionFor(mime) {
  return MEDIA_EXT[mime] || OTHER_EXT[mime] || '.bin';
}
// Cut by whole characters. Cutting an emoji in half leaves a name that cannot
// be turned into a web address, and that email then fails on every run.
const wellFormed = value => typeof value.toWellFormed === 'function' ? value.toWellFormed() : value.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd');
const clip = (value, length) => Array.from(value).slice(0, length).join('');
function safeName(value, mime) {
  let name = path.posix.basename(wellFormed(String(value || '')).replace(/\\/g, '/')).replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').replace(/[ .]+$/g, '').trim();
  if (!name || /^\.+$/.test(name)) name = 'attachment' + extensionFor(mime);
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = '_' + name;
  const ext = clip(path.extname(name), 16); name = clip(path.basename(name, path.extname(name)), 90) + ext;
  // Store attachments that run on a double-click as inert downloads. Never launch/import code.
  if (/\.(exe|com|scr|pif|bat|cmd|ps1|vbs|vbe|js|jse|wsf|wsh|hta|msi|msp|msix|appx|appinstaller|lnk|url|scf|reg|cpl|msc|jar|chm|iso|img|vhd|vhdx)$/i.test(name)) name += '.download';
  // The sender chooses both the type and the name. A part sent as a picture
  // or a video but named offer.html would sit in the pictures folder and open
  // as a web page. Its name gets the extension of the type it claims
  // (offer.html.png), so it can only ever be shown as that picture or video.
  const media = MEDIA_EXT[mime], last = path.extname(name).toLowerCase();
  if (media && !IMAGE_EXT.includes(last) && !VIDEO_EXT.includes(last)) name += media;
  return name;
}
// Pictures and videos go by the extension of the stored name alone, never by
// the type the sender declared (see safeName). Anything else is a document,
// kept in the files folder, which is only ever handed out as a download.
function mediaKind(mime, filename) {
  const ext = path.extname(filename).toLowerCase();
  if (IMAGE_EXT.includes(ext)) return 'image';
  if (VIDEO_EXT.includes(ext)) return 'video';
  if (/^audio\//.test(mime) || AUDIO_EXT.includes(ext)) return 'audio';
  return 'document';
}
const recordId = (account, messageId, partId) => 'gmail_' + crypto.createHash('sha256').update([account.toLowerCase(), messageId, partId].join('\0')).digest('hex');
function provenance(message, account, part, now = Date.now()) {
  const raw = Number(message.internalDate), dated = Date.parse(header(message.payload, 'date'));
  const ts = Number.isFinite(raw) && raw > 0 && raw < 8640000000000000 ? raw : Number.isFinite(dated) ? dated : now;
  return { gmailAccount: account, gmailMessageId: String(message.id || ''), gmailThreadId: String(message.threadId || ''), gmailPartId: part.partId, gmailAttachmentId: part.attachmentId, sender: header(message.payload, 'from'), subject: header(message.payload, 'subject'), originalTimestamp: ts, originalFilename: part.filename, mimetype: part.mime };
}
module.exports = { header, decodeHeader, attachments, safeName, mediaKind, recordId, provenance };

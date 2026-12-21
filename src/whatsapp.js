'use strict';
require('./wwebjs-patches');                 // before the library: it takes its helpers at load time
const { Client, LocalAuth, Chat } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const store = require('./store');
const settings = require('./settings');
const messages = require('./messages');
const contacts = require('./contacts');

const state = {
  status: 'starting',        // starting | qr | authenticated | ready | disconnected | error | stopping
  qrDataUrl: null,
  me: null,
  lastError: null,
  needsRelink: false,        // set when the phone unlinked this device; cleared when it is linked again
  startedAt: Date.now(),
};

// Every change of the link status goes through here, so "how long has it been
// like this" has an answer - the tray and the dashboard both ask.
let statusSince = Date.now();
function setStatus(status) {
  if (state.status === status) return;
  state.status = status;
  statusSince = Date.now();
}
const linkDisabled = () => process.env.WB_NO_WHATSAPP === '1';

let reconnecting = false;
let reconnectAttempts = 0;
let reconnectTimer = null;
let stopping = false;          // the engine is closing: nothing starts, restarts or writes any more

const backfill = {
  running: false, saved: 0, skipped: 0, messages: 0, doneChats: 0, totalChats: 0,
  startedAt: null, finishedAt: null, error: null, cancelled: false,
};
let backfillCancel = false;

// Catching up: messages that arrived while this PC was off never fire a live
// event, so on every connect (and every twenty minutes after) the chats that
// moved since we last looked are read back and anything missing is saved.
const sync = {
  running: false, reason: null, chats: 0, done: 0, newMessages: 0, newMedia: 0,
  startedAt: null, finishedAt: null, lastError: null, lastAt: null,
  gaps: 0,                     // chats where catch-up could not reach back to what is already held
};
const CATCHUP_DELAY_MS = 20 * 1000;
const CATCHUP_EVERY_MS = 20 * 60 * 1000;
const CATCHUP_CHATS = 60;
const CATCHUP_MESSAGES = 80;
// How far back one catch-up reads a chat to reach what is already held. Every
// message read stays in the WhatsApp page's memory, so it stops here and the
// chat is reported as having a gap instead.
const CATCHUP_MAX_MESSAGES = 1280;
let catchUpTimer = null;

// Capture health. WhatsApp changes its internals without warning, and when that
// happens every download starts failing while everything else still looks fine —
// that is exactly how this app lost a month of capture. Fresh media should
// always be downloadable, so repeated live failures mean something is broken.
const UNHEALTHY_AFTER = 3;
const health = {
  consecutiveFailures: 0,
  lastError: null,
  lastErrorAt: null,
  lastCaptureAt: null,
  totalCaptured: 0,
  lastStorageError: null,      // a folder or cloud drive problem, counted apart
  lastStorageErrorAt: null,
  silentMisses: 0,             // live photos and files in a row that were wanted and left nothing behind
};
function noteCaptureOk() {
  health.consecutiveFailures = 0;
  health.silentMisses = 0;
  health.lastError = null;
  health.lastCaptureAt = Date.now();
  health.totalCaptured++;
  noteStorageOk();
}
function noteCaptureFail(e) {
  health.consecutiveFailures++;
  health.lastError = describeError(e);
  health.lastErrorAt = Date.now();
}
// The download worked and the file could not be written: a full disk, a media
// folder that is gone. Kept apart from "WhatsApp changed", because the person
// has to do the opposite thing about it - and it stays up until a file is
// saved again, so the dashboard and the tray can say so for as long as it lasts.
const STORAGE_SENTENCE = {
  ENOSPC: 'The disk is full.',
  ENOENT: 'The media folder could not be found.',
  EPERM: 'Windows did not allow writing to the media folder.',
  EACCES: 'Windows did not allow writing to the media folder.',
  EIO: 'The drive reported an error while writing.',
  EROFS: 'The drive can only be read, not written to.',
};
let storageError = '';
function noteStorageFail(e) {
  health.lastStorageError = describeError(e);
  health.lastStorageErrorAt = Date.now();
  storageError = STORAGE_SENTENCE[e && e.code] || 'A file could not be written to the media folder.';
}
function noteStorageOk() {
  health.lastStorageError = null;
  health.lastStorageErrorAt = null;
  storageError = '';
}
const SILENT_MISSES = 5;
const captureBroken = () => health.consecutiveFailures >= UNHEALTHY_AFTER || health.silentMisses >= SILENT_MISSES;
// What WhatsApp Web itself says about its connection (CONNECTED, TIMEOUT …),
// as the once-a-minute check last heard it.
const phone = { state: null, since: 0 };
// Read by the tray every few seconds: memory only, no archive or database call.
function getHealth() {
  const storageOk = !health.lastStorageErrorAt;
  const out = {
    needsRelink: state.needsRelink,
    status: state.status,
    lastError: state.lastError,
    linkDisabled: linkDisabled(),
    link: {
      status: state.status, since: statusSince, needsRelink: state.needsRelink, disabled: linkDisabled(),
      lastError: state.lastError, phoneState: phone.state, phoneStateSince: phone.since,
    },
    health: { ...health, storageOk, storageError: storageOk ? '' : storageError, ok: !captureBroken() && storageOk },
  };
  // The conversations database keeps its own last error in memory.
  try { if (typeof messages.health === 'function') out.database = messages.health(); } catch (_) {}
  return out;
}

// Guard against calls that never resolve (whatsapp-web.js can hang on a bad
// chat or a stalled media download) — skip the item instead of freezing.
function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, reject) => { t = setTimeout(() => reject(new Error('timeout: ' + (label || ''))), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

// Errors thrown inside WhatsApp Web's own minified code arrive as a single
// letter ("r") — keep the class name so the log says at least something.
function describeError(e) {
  if (!e) return 'unknown error';
  const name = e.name && e.name !== 'Error' ? e.name + ': ' : '';
  return (name + (e.message || String(e))).slice(0, 300);
}

function logStack(e) {
  if (e && e.stack) console.error(e.stack.split('\n').slice(0, 8).join('\n'));
}

// WhatsApp renamed the serialized field on message ids (a minified "$1" today),
// so msg.id._serialized — which whatsapp-web.js relies on — is undefined. Find
// the key by shape rather than by that name, and rebuild it if it's gone too.
function msgKey(msg) {
  const id = msg && msg.id;
  if (!id) return null;
  if (typeof id === 'string') return id;
  if (typeof id._serialized === 'string') return id._serialized;
  const remote = id.remote, local = id.id;
  if (!remote || !local) return null;
  const serialized = Object.values(id).find(
    (v) => typeof v === 'string' && v.includes(String(remote)) && v.includes(String(local))
  );
  if (serialized) return serialized;
  const parts = [String(!!id.fromMe), String(remote), String(local)];
  if (id.participant) parts.push(String(id.participant));
  return parts.join('_');
}

function getState() {
  const { qrDataUrl, ...rest } = state;
  let conversations = { messages: 0, chats: 0 };
  try { conversations = messages.counts(); } catch (_) {}
  const h = getHealth();
  return {
    ...rest,
    link: h.link,
    counts: store.counts(),
    catalogRevision: store.catalogRevision(),
    conversations,
    conversationsEnabled: captureConversations(),
    cloudConfigured: cfg.CLOUD_CONFIGURED,
    cloudAvailable: cfg.CLOUD_AVAILABLE,
    cloudRoot: cfg.CLOUD_ROOT,
    qr: qrDataUrl,
    backfill: { ...backfill, lastImportAt: settings.read().lastImportAt || backfill.finishedAt || 0 },
    health: h.health,
    sync: { ...sync, contacts: contacts.size() },
  };
}

const EXT = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'image/gif': 'gif', 'video/mp4': 'mp4', 'video/3gpp': '3gp', 'video/quicktime': 'mov',
  'video/x-matroska': 'mkv', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
  'audio/aac': 'aac', 'audio/wav': 'wav', 'application/pdf': 'pdf',
  // Documents: Office's own types are long and none of them is an extension.
  'application/msword': 'doc', 'application/vnd.ms-excel': 'xls', 'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.oasis.opendocument.text': 'odt', 'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'text/plain': 'txt', 'text/csv': 'csv', 'application/zip': 'zip', 'application/x-zip-compressed': 'zip',
  'application/rtf': 'rtf', 'text/rtf': 'rtf', 'image/heic': 'heic', 'image/heif': 'heif',
  'audio/x-m4a': 'm4a', 'audio/x-wav': 'wav', 'video/x-msvideo': 'avi',
};
// The type is whatever the sender's phone says it is. A photo, video or voice
// note only ever gets an extension that belongs to its kind, so a "picture"
// declared as text/html cannot land in the pictures folder as a web page.
const EXT_BY_KIND = {
  image: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'heif', 'avif', 'bmp', 'tif', 'tiff'],
  sticker: ['webp', 'png', 'gif', 'jpg', 'jpeg'],
  video: ['mp4', 'm4v', 'mov', '3gp', 'mkv', 'webm', 'avi'],
  voice: ['ogg', 'oga', 'opus', 'mp3', 'm4a', 'aac', 'wav', 'amr', 'flac', 'webm'],
  audio: ['ogg', 'oga', 'opus', 'mp3', 'm4a', 'aac', 'wav', 'amr', 'flac', 'webm'],
};
// File types Windows runs on a double-click. A received document keeps its
// name for display, but the file on disk gets ".download" added.
const RUNNABLE_EXT = new Set(['exe', 'com', 'scr', 'pif', 'bat', 'cmd', 'ps1', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh',
  'hta', 'msi', 'msp', 'msix', 'appx', 'lnk', 'url', 'scf', 'reg', 'cpl', 'msc', 'jar', 'chm', 'iso', 'img', 'vhd', 'vhdx']);
// A document's own name says best what it is ("Invoice 4021.xlsx"); the type
// is the fallback, and a type with no known extension becomes .bin - never
// the raw tail of the type.
const extFor = (m, name, kind = 'document') => {
  const type = String(m || '').split(';')[0].trim().toLowerCase();
  const allowed = EXT_BY_KIND[kind];
  if (!allowed) {
    const own = /\.([A-Za-z0-9]{1,6})$/.exec(String(name || ''));
    const ext = own ? own[1].toLowerCase() : (EXT[type] || 'bin');
    return RUNNABLE_EXT.has(ext) ? ext + '.download' : ext;
  }
  if (EXT[type] && allowed.includes(EXT[type])) return EXT[type];
  const tail = type.split('/')[1] || '';
  return allowed.includes(tail) ? tail : 'bin';
};
const sanitize = (x) => (x || 'unknown').replace(/[^\p{L}\p{N}\-_. ]/gu, '_').replace(/\s+/g, ' ').trim().slice(0, 60) || 'unknown';
const stamp = (ms) => { const d = new Date(ms), p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };
const mirrorImages = () => (process.env.WA_MIRROR_IMAGES === '1') || !!settings.read().mirrorImages;
const captureConversations = () => !!settings.read().captureConversations;

// What WhatsApp calls a message type → the kind we file it under, and the
// setting that switches that kind on. Anything not listed is never captured.
const KIND_BY_TYPE = { image: 'image', video: 'video', ptt: 'voice', audio: 'audio', document: 'document', sticker: 'sticker' };
const KIND_SETTING = {
  image: 'captureImages', video: 'captureVideos', voice: 'captureVoice',
  audio: 'captureAudio', document: 'captureDocuments', sticker: 'captureStickers',
};
// Images and stickers sit together in the gallery; voice notes, audio and
// documents share a files folder; videos are the ones that go to the cloud.
const AREA_BY_KIND = { image: 'images', sticker: 'images', video: 'videos', voice: 'files', audio: 'files', document: 'files' };

// "Skip these chats" and the group-chat switch stop everything from a chat:
// no files, no message text, nothing passed on to AI. An entry is matched,
// whatever its capitals or stray spaces, against the chat's id and every name
// the chat goes by here - WhatsApp's own, the one found for it, the one the
// dashboard shows and the contact's. When the chat could not be read, the
// message itself still says which chat it belongs to.
function chatAllowed(msg, chat) {
  const s = settings.read();
  const id = String((chat && chat.id && chat.id._serialized) || (msg ? (msg.fromMe ? msg.to : msg.from) : '') || '');
  const isGroup = (chat && !!chat.isGroup) || /@g\.us$/.test(id);
  if (isGroup && !s.captureGroups) return false;
  const excluded = (Array.isArray(s.excludedChats) ? s.excludedChats : [])
    .map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
  if (!excluded.length) return true;
  const names = [id, chat && chat.name, chat && chat._wbName];
  if (id) {
    try { const row = messages.getChat(id); if (row && row.name) names.push(row.name); } catch (_) {}
    try { names.push(contacts.resolve(id)); } catch (_) {}
  }
  const mine = new Set(names.filter(Boolean).map((n) => String(n).trim().toLowerCase()));
  return !excluded.some((x) => mine.has(x));
}

// Decided before downloading, so an excluded chat never costs bandwidth.
function shouldCapture(msg, chat, kind) {
  if (!kind) return false;
  const s = settings.read();
  if (!s[KIND_SETTING[kind]]) return false;
  if (msg.fromMe && !s.captureSent) return false;
  if (!msg.fromMe && !s.captureReceived) return false;
  return chatAllowed(msg, chat);
}

// System/protocol message types that carry no human content — skip in the transcript.
const SKIP_TYPES = new Set(['e2e_notification', 'notification', 'notification_template', 'gp2', 'protocol', 'ciphertext', 'revoked']);

// Sender label: 'me' for own messages, a resolved name for group participants,
// and null for 1:1 chats (where the sender is just the chat itself).
function authorName(msg, chat) {
  if (msg.fromMe) return 'me';
  if (chat && chat.isGroup) return contacts.resolve(msg.author) || (msg.author ? String(msg.author).replace(/@.*$/, '') : '');
  return null;
}

// A chat's name is the contact's name, and the chat object often does not
// carry it: for the @lid ids WhatsApp now uses it has neither a name nor a
// phone number, which is how the busiest chats came to be called "unknown".
// So the contact is asked, once per chat, and the answer kept for a while.
const chatNames = new Map();                 // chatId -> { name, at }
const NAME_TTL_MS = 6 * 60 * 60 * 1000;
const phoneish = (u) => { const d = String(u || '').replace(/\D/g, ''); return d.length >= 8 && d.length <= 15 ? '+' + d : ''; };
function cachedChatName(chat) {
  const id = chat && chat.id && chat.id._serialized;
  const hit = id && chatNames.get(id);
  return hit && Date.now() - hit.at < NAME_TTL_MS ? hit.name : '';
}
// An unsaved number's chat is titled with the number itself. The chat list
// and the address book often know better (a business name, the name the
// person gave themselves), and that is the name everything else of the chat
// is shown under - so new files are saved under it from the start instead of
// being renamed at the next sync.
function betterNameFor(id) {
  if (!id) return '';
  try { const row = messages.getChat(id); if (row && row.name && row.name !== 'unknown' && !numberish(row.name)) return row.name; } catch (_) {}
  try { const n = contacts.resolve(id); if (n && !numberish(n)) return n; } catch (_) {}
  return '';
}
async function chatDisplayName(chat, msg) {
  const id = chat && chat.id && chat.id._serialized;
  if (chat && chat.name) return numberish(chat.name) ? (betterNameFor(id) || chat.name) : chat.name;
  const cached = cachedChatName(chat);
  if (cached) return cached;
  let name = (id && contacts.resolve(id)) || '';
  if (!name && chat && typeof chat.getContact === 'function') {
    try {
      const ct = await chat.getContact();
      if (ct) name = ct.isMe ? 'Notes to self' : (ct.name || ct.pushname || ct.shortName || phoneish(ct.number) || '');
    } catch (_) {}
  }
  if (!name && msg && !msg.fromMe && msg._data && msg._data.notifyName) name = String(msg._data.notifyName);
  if (!name && chat && chat.id && !/@lid$/.test(id || '')) name = phoneish(chat.id.user);
  if (id && name) chatNames.set(id, { name, at: Date.now() });
  return name || 'unknown';
}

// Chats saved before their name could be found are given it now — in the
// conversations, and in the gallery's copy of the name on each photo.
let readyClient = null;
// The gallery's copy of chat names, for a whole list of chats at once: the
// index is rewritten once for the list, not once per chat. pairs is
// [{ chatId, name }]. An older store without the batched form is asked chat by chat.
function renameInIndex(pairs) {          // only records still called "unknown"
  if (!pairs.length) return 0;
  if (typeof store.renameChats === 'function') {
    try { return store.renameChats(pairs, { onlyUnknown: true }) || 0; } catch (e) { console.warn('[names] gallery names not updated:', describeError(e)); return 0; }
  }
  let n = 0;
  for (const p of pairs) { try { n += store.renameChat(p.chatId, p.name) || 0; } catch (_) {} }
  return n;
}
function retitleInIndex(pairs) {         // every record of the chat saved under another name
  if (!pairs.length) return 0;
  if (typeof store.retitleChats === 'function') {
    try { return store.retitleChats(pairs) || 0; } catch (e) { console.warn('[names] gallery names not updated:', describeError(e)); return 0; }
  }
  let n = 0;
  for (const p of pairs) { try { n += store.retitleChat(p.chatId, p.name) || 0; } catch (_) {} }
  return n;
}
async function repairUnknownChats(c, { reason = 'startup' } = {}) {
  // What the database already knows comes first: no network, no waiting.
  let healed = 0;
  const known = [];
  try {
    for (const id of messages.unknownChatIds()) {
      const name = messages.bestNameFor(id);
      if (name) { messages.renameChat(id, name); known.push({ chatId: id, name }); healed++; }
    }
  } catch (_) {}
  renameInIndex(known);
  let ids = [];
  try { ids = messages.unknownChatIds(); } catch (_) {}
  // The @lid ids WhatsApp now uses carry no number. The client can be asked
  // which phone each one belongs to, and the phone's contact has the name.
  try {
    const lids = ids.filter((id) => /@lid$/.test(id));
    if (lids.length && typeof c.getContactLidAndPhone === 'function') {
      const pairs = await withTimeout(c.getContactLidAndPhone(lids), 30000, 'lid lookup');
      const n = contacts.addLidMappings(pairs || []);
      if (n) console.log(`[names] ${n} lid ids mapped to phone numbers`);
    }
  } catch (_) {}
  let fixed = healed;
  const found = [];
  for (const id of ids) {
    let name = contacts.resolve(id) || '';
    if (!name) {
      let chat = null;
      try { chat = await c.getChatById(id); } catch (_) {}
      if (!chat) continue;
      name = await chatDisplayName(chat, null);
    }
    if (!name || name === 'unknown') continue;
    try { messages.renameChat(id, name); found.push({ chatId: id, name }); fixed++; } catch (_) {}
  }
  renameInIndex(found);
  // Group authors stored as raw ids get their names now that the book is in.
  try { const n = messages.fillAuthorNames((a) => contacts.resolve(a)); if (n) console.log(`[names] ${n} group messages given their author's name`); } catch (_) {}
  if (ids.length) console.log(`[names] ${reason}: ${fixed} of ${ids.length} unnamed chats given their name`);
  return { checked: ids.length, fixed };
}

// WhatsApp Web's October 2026 build stopped filling in `_serialized` on its
// message keys (fromMe, remote, id and $1 are there; 0 of 231 keys had it on
// 2026-10-12). The library looks messages up by that field, so asking it for a
// chat ended in IndexedDB "No key or key range specified": msg.getChat(),
// getChatById() and fetchMessages() failed for 231 of 238 chats. Names came out
// as "unknown", sent messages had no chat to go to, and catch-up read nothing.
// The key's own toString() is the serialized form, so the field is given back
// on the class, as a getter, where an own property would still take precedence.
async function installKeyShim(c) {
  try {
    return await c.pupPage.evaluate(() => {
      const C = window.require('WAWebCollections');
      let sample = null;
      for (const ch of C.Chat.getModelsArray()) { if (ch.lastReceivedKey) { sample = ch.lastReceivedKey; break; } }
      if (!sample) { const m = C.Msg.getModelsArray()[0]; sample = m && m.id; }
      if (!sample) return 'no key yet';
      if (typeof sample._serialized === 'string') return 'not needed';
      const proto = Object.getPrototypeOf(sample);
      if (!proto || Object.prototype.hasOwnProperty.call(proto, '_serialized')) return 'already there';
      Object.defineProperty(proto, '_serialized', {
        configurable: true, enumerable: false,
        get() { try { return this.toString(); } catch (_) { return undefined; } },
      });
      return typeof sample._serialized === 'string' ? 'installed' : 'did not take';
    });
  } catch (e) { return 'failed: ' + describeError(e); }
}

// The address book, read from the phone and written down.
async function syncContacts(c, { reason = 'startup' } = {}) {
  const cs = await withTimeout(c.getContacts(), 120000, 'getContacts');
  // The library files a hidden-number (@lid) contact under its phone number
  // when it knows one and drops the lid, so a chat or group author that only
  // ever appears as @lid finds no name. WhatsApp's own list has both.
  try {
    const lids = await withTimeout(c.pupPage.evaluate(() => {
      const out = [];
      for (const ct of window.require('WAWebCollections').Contact.getModelsArray()) {
        try {
          const id = ct.id && ct.id._serialized;
          if (!id || !/@lid$/.test(id)) continue;
          const name = ct.name || '', push = ct.pushname || '', biz = ct.verifiedName || '';
          if (!name && !push && !biz) continue;
          const pn = ct.phoneNumber ? (ct.phoneNumber._serialized || String(ct.phoneNumber)) : '';
          out.push({ id, lid: id, name: name || biz, pushname: push, number: pn.replace(/@.*$/, ''), isMyContact: !!ct.isMyContact, isBusiness: !!biz });
        } catch (_) {}
      }
      return out;
    }), 60000, 'lid contacts');
    if (lids.length) cs.push(...lids.map((x) => ({ ...x, id: x.id })));
  } catch (e) { console.warn('[contacts] hidden-number contacts not read:', describeError(e)); }
  const n = contacts.load(cs);
  console.log(`[contacts] ${reason}: ${n} names (${cs.length} contacts read)`);
  return n;
}

// The chat list as WhatsApp reports it, written down with each chat's own
// last-activity time — which is how a catch-up knows where to look.
//
// Read from the page's own rows. The library's Chat object keeps neither `t`
// nor `formattedTitle` (they become `timestamp` and `name`), so reading them
// off it gave every chat a last-activity time of 0 — and catch-up, which only
// reads chats whose activity is newer than what it last saw, read nothing.
async function syncChatList(c) {
  const rows = await readChatRows(c);
  const flat = rows.map((r) => ({
    id: r.id,
    name: chatTitle(r) || contacts.resolve(r.id) || '',
    isGroup: !!r.isGroup,
    lastTs: (r.t || 0) * 1000,
    archived: !!r.archived,
  })).filter((x) => x.id && x.id !== 'status@broadcast');
  messages.upsertChats(flat);
  healChatNames(flat);
  return flat.length;
}

// The name a person sees for a chat in WhatsApp. A saved contact or a group
// has a real title; an unsaved number's title is just the number, and then a
// business's verified name or the name they gave themselves says more.
const numberish = (s) => /^[+\d][\d\s()+\-]{5,}$/.test(String(s || '').trim());
function chatTitle(r) {
  const title = String(r.title || '').trim();
  if (title && !numberish(title)) return title;
  return r.verifiedName || r.pushname || title || '';
}

// Old messages and photos keep the name a chat had when they arrived — a
// number, or "unknown" while WhatsApp could not be asked. Once WhatsApp gives
// a real name, everything from that chat is shown under it.
function healChatNames(flat) {
  const pairs = flat.filter((ch) => ch.id && ch.name && !numberish(ch.name)).map((ch) => ({ chatId: ch.id, name: ch.name }));
  if (!pairs.length) return 0;
  let chats = 0;
  // The conversations: all chats in one go when the database offers that.
  if (typeof messages.retitleChats === 'function') {
    try { if (messages.retitleChats(pairs)) chats++; } catch (_) {}
  } else {
    for (const p of pairs) { try { if (messages.retitleChat(p.chatId, p.name)) chats++; } catch (_) {} }
  }
  // The gallery: one pass over the index and at most one rewrite of it.
  const files = retitleInIndex(pairs);
  if (chats || files) console.log(`[names] chats now shown under the name WhatsApp gives them (${files} saved file${files === 1 ? '' : 's'} renamed in the list)`);
  return chats || (files ? 1 : 0);
}

// Reads back the recent messages of every chat that moved since we last
// looked, saving media and text that live capture never saw. Idempotent:
// everything is keyed by message id and inserted with OR IGNORE.
//
// A catch-up used to read the newest 80 messages of a chat and tick the whole
// chat off. After a weekend away a busy group has more than 80 new ones, and
// the rest were never asked for. Now it reads further back - 80, 320, 1280 -
// until it reaches something it already holds. A chat it still cannot connect
// is not ticked off: it is remembered as having a gap, which only a history
// import can close.
//
// chatId -> { floor, covered, lastTs, at }: `floor` is the point that could
// not be reached, `covered` the newest message that was read, `lastTs` the
// chat's own last activity then. Written to the database's notes, so a
// restart does not forget them.
const gapChats = new Map();
const GAPS_KEY = 'catchup_gaps';
const GAP_KEPT_MS = 90 * 24 * 3600 * 1000;
let gapsLoaded = false;
function loadGaps() {
  if (gapsLoaded) return;
  gapsLoaded = true;
  try {
    const raw = typeof messages.getMeta === 'function' ? messages.getMeta(GAPS_KEY) : null;
    const saved = raw ? JSON.parse(raw) : null;
    for (const id of Object.keys(saved || {})) {
      const g = saved[id];
      if (!g || typeof g !== 'object' || Date.now() - (Number(g.at) || 0) > GAP_KEPT_MS) continue;
      gapChats.set(id, { floor: Number(g.floor) || 0, covered: Number(g.covered) || 0, lastTs: Number(g.lastTs) || 0, at: Number(g.at) || 0 });
    }
  } catch (_) {}
  sync.gaps = gapChats.size;
}
function saveGaps() {
  sync.gaps = gapChats.size;
  try { if (typeof messages.setMeta === 'function') messages.setMeta(GAPS_KEY, JSON.stringify(Object.fromEntries(gapChats))); } catch (_) {}
}
// A read that went back to the gap's lower edge, or to the start of the chat, closes it.
function closesGap(gap, msgs, asked) {
  if (msgs.length < asked) return true;
  const oldest = oldestOf(msgs);
  return !!oldest && oldest.ts <= gap.floor;
}
function oldestOf(msgs) {
  let best = null;
  for (const m of msgs) {
    const ts = m && m.timestamp ? m.timestamp * 1000 : 0;
    if (ts && (!best || ts < best.ts)) best = { ts, key: msgKey(m) };
  }
  return best;
}
function heldRow(key) {
  if (!key) return null;
  try { return messages.getById(key) || null; } catch (_) { return null; }
}
const cleanText = (body) => require('./content/message-text')(body);
// A message already held that WhatsApp's copy has since changed - edited, or
// deleted for everyone - while this PC was not listening.
function noteLaterChange(held, msg, key) {
  try {
    if (msg.type === 'revoked') { if (!held.revoked) messages.markRevoked(key); return; }
    if (!msg.latestEditSenderTimestampMs) return;
    const body = cleanText(msg.body);
    if (body && body !== (held.body || '')) messages.updateBody(key, body, Number(msg.latestEditSenderTimestampMs) || Date.now());
  } catch (_) {}
}
// Saves a batch of conversation rows. `fatal` means the database itself is in
// trouble (a full disk, a damaged file) rather than one odd message: the chat
// is then not ticked off, so the same messages are asked for again later.
function saveRows(rows) {
  try {
    if (typeof messages.addManyDetailed === 'function') {
      const r = messages.addManyDetailed(rows) || {};
      return { saved: Number(r.saved) || 0, fatal: !!r.fatal, error: r.fatal ? String(r.error || 'the conversations could not be written to the database') : '' };
    }
    return { saved: messages.addMany(rows) || 0, fatal: false, error: '' };
  } catch (e) { return { saved: 0, fatal: true, error: describeError(e) }; }
}
// Chats WhatsApp says have moved but that came back with nothing to read.
const emptyReads = new Map();

async function catchUp(c, { reason = 'startup', chatIds = null, limit = CATCHUP_MESSAGES } = {}) {
  if (sync.running) return { ok: false, error: 'already running' };
  if (!c || state.status !== 'ready') return { ok: false, error: 'not linked' };
  if (backfill.running) return { ok: false, error: 'history import is running' };
  Object.assign(sync, { running: true, reason, chats: 0, done: 0, newMessages: 0, newMedia: 0, startedAt: Date.now(), finishedAt: null, lastError: null });
  try {
    loadGaps();
    await installKeyShim(c);                     // a page reload would have taken it away
    if (!chatIds) await syncChatList(c);
    const lastActivity = (id) => { try { const row = messages.getChat(id); return (row && row.last_ts) || 0; } catch (_) { return 0; } };
    const targets = chatIds
      ? chatIds.map((id) => ({ id, synced_ts: 0, last_ts: lastActivity(id) }))
      // Chats with a known gap stay on this list; they are given room of their own.
      : messages.chatsNeedingSync(CATCHUP_CHATS + gapChats.size);
    sync.chats = targets.length;
    const wantConvo = captureConversations();
    let gapsChanged = false;
    for (const t of targets) {
      if (stopping || state.status !== 'ready') break;
      const lastTs = t.last_ts || 0;
      let gap = gapChats.get(t.id) || null;
      // A chat with a gap that has not moved since it was last read: nothing new to fetch.
      if (gap && !chatIds && lastTs <= gap.lastTs) { sync.done++; continue; }
      let chat = null;
      try { chat = await withTimeout(c.getChatById(t.id), 30000, 'getChatById'); } catch (e) { sync.lastError = describeError(e); }
      if (!chat) { sync.done++; continue; }
      try { chat._wbName = await chatDisplayName(chat, null); } catch (_) {}
      // A skipped chat is not read at all. It is still ticked off, or it would
      // be asked for again on every run.
      if (!chatAllowed(null, chat)) {
        try { messages.noteSynced(t.id, Math.max(lastTs, t.synced_ts || 0)); } catch (_) {}
        // Nor is it reported as having a gap no import will ever close.
        if (gapChats.delete(t.id)) gapsChanged = true;
        sync.done++; continue;
      }
      // Read back until this run meets what the last one saw.
      const floor = chatIds ? 0 : (gap ? gap.covered : (t.synced_ts || 0));
      let msgs = [], asked = limit, reached = true;
      try {
        for (;;) {
          msgs = await withTimeout(chat.fetchMessages({ limit: asked }), Math.max(45000, asked * 40), 'fetch ' + (chat._wbName || t.id));
          if (!(floor > 0) || msgs.length < asked) break;          // nothing to connect to, or the whole chat was read
          const oldest = oldestOf(msgs);
          if (!oldest || oldest.ts <= floor) break;                 // back to what was read last time
          if (heldRow(oldest.key) || store.has(oldest.key)) break;  // live capture already holds it
          if (asked >= CATCHUP_MAX_MESSAGES) { reached = false; break; }
          asked = Math.min(CATCHUP_MAX_MESSAGES, asked * 4);
        }
      } catch (e) { sync.lastError = describeError(e); sync.done++; continue; }
      if (gap && closesGap(gap, msgs, asked)) { gapChats.delete(t.id); gap = null; gapsChanged = true; }
      const rows = [];
      let newest = t.synced_ts || 0;
      let storageFailed = false;
      let linkGone = false;
      for (const msg of msgs) {
        if (stopping) break;
        // The link went down (or was replaced) while this chat was read: what
        // is left of it would only fail to download, so it is read again later.
        if (c !== client || state.status !== 'ready') { linkGone = true; break; }
        const ts = msg.timestamp ? msg.timestamp * 1000 : 0;
        if (ts > newest) newest = ts;
        const key = msgKey(msg);
        const held = heldRow(key);
        if (held) {
          noteLaterChange(held, msg, key);
          // Already held: nothing to download, nothing to insert.
          if (!msg.hasMedia || store.has(key)) continue;
        }
        let mediaRec = null;
        try {
          mediaRec = await withTimeout(saveMediaMessage(msg, chat), cfg.DOWNLOAD_TIMEOUT_MS, 'download');
          if (mediaRec) {
            sync.newMedia++;
            noteStorageOk();
            // The text was saved before its file: the conversation is shown the file now.
            if (held) { try { messages.linkMedia(key, mediaRec.kind, mediaRec.serve, mediaRec.id); } catch (_) {} }
            try { require('./ai').noteNewMedia(mediaRec); } catch (_) {}
          }
        } catch (e) {
          // A file that could not be written is not "gone": the chat stays on
          // the list and is read again once the folder works. Anything else is
          // media that has expired - the text is still worth keeping.
          if (e && e.storage) { storageFailed = true; noteStorageFail(e); sync.lastError = 'a file could not be saved: ' + describeError(e); }
        }
        if (wantConvo && !held && keepInTranscript(msg)) {
          const row = buildMsgRow(msg, chat, mediaRec);
          if (row) rows.push(row);
        }
      }
      if (stopping) break;
      let dbFailed = false;
      if (rows.length) {
        const r = saveRows(rows);
        sync.newMessages += r.saved;
        if (r.fatal) { dbFailed = true; sync.lastError = r.error; }
      }
      // WhatsApp counts things as activity that are not messages (a group
      // notice, a deleted message), so a chat's last activity can be later
      // than its newest message. Ticking it off at that later time stops it
      // coming back on every run - but only once something was read, or the
      // chat came back empty three runs in a row.
      const empties = msgs.length ? 0 : (emptyReads.get(t.id) || 0) + 1;
      if (empties) emptyReads.set(t.id, empties); else emptyReads.delete(t.id);
      const upTo = msgs.length || empties >= 3 ? Math.max(newest, lastTs) : newest;
      if (c !== client || state.status !== 'ready') linkGone = true;
      if (storageFailed || dbFailed || linkGone) { /* not ticked off: asked for again at the next run */ }
      else if (!reached) {
        gapChats.set(t.id, { floor: gap ? gap.floor : (t.synced_ts || 0), covered: newest, lastTs, at: Date.now() });
        gapsChanged = true;
        console.warn(`[sync] "${chat._wbName || t.id}" has more new messages than one catch-up reads - older ones are missing until a history import`);
      } else if (gap) { gap.covered = Math.max(gap.covered, newest); gap.lastTs = lastTs; gapsChanged = true; }
      else messages.noteSynced(t.id, upTo);
      sync.done++;
    }
    if (gapsChanged) saveGaps();
    if (sync.lastError && sync.done) console.warn(`[sync] ${reason}: last problem — ${sync.lastError}`);
    if (sync.newMessages || sync.newMedia) console.log(`[sync] ${reason}: ${sync.done} chats checked, ${sync.newMessages} messages and ${sync.newMedia} files that were missing`);
    else console.log(`[sync] ${reason}: ${sync.done} chats checked, nothing was missing`);
    if (sync.gaps) console.warn(`[sync] ${sync.gaps} chat${sync.gaps === 1 ? ' has' : 's have'} older gaps - run Import history`);
    return { ok: true, chats: sync.done, newMessages: sync.newMessages, newMedia: sync.newMedia, gaps: sync.gaps };
  } catch (e) {
    sync.lastError = describeError(e);
    console.error('[sync] failed:', describeError(e));
    return { ok: false, error: describeError(e) };
  } finally {
    sync.running = false; sync.finishedAt = Date.now(); sync.lastAt = Date.now();
  }
}

function scheduleCatchUp(c, delay) {
  clearTimeout(catchUpTimer);
  catchUpTimer = setTimeout(async () => {
    if (c !== client || state.status !== 'ready') return;
    try { await catchUp(c, { reason: 'periodic' }); } catch (_) {}
    scheduleCatchUp(c, CATCHUP_EVERY_MS);
  }, delay);
  if (catchUpTimer.unref) catchUpTimer.unref();
}

// Build a conversation row from a message (+ optional saved-media record).
function buildMsgRow(msg, chat, mediaRec) {
  const id = msgKey(msg);
  if (!id) return null;
  const ts = msg.timestamp ? msg.timestamp * 1000 : Date.now();
  // When the chat could not be read, the message itself says where it
  // belongs — but for one you sent, `from` is you and the chat is `to`.
  const chatId = (chat && chat.id && chat.id._serialized) || (msg.fromMe ? msg.to : msg.from) || 'unknown';
  let known = null;
  if (!chat) { try { known = messages.getChat(chatId); } catch (_) {} }
  const chatName = (chat && (chat._wbName || chat.name)) || cachedChatName(chat)
    || (known && known.name) || contacts.resolve(chatId) || 'unknown';
  // Link to the saved media file: the fresh record, or an already-captured one.
  const existing = mediaRec || store.get(id);
  const rawAuthor = msg.fromMe ? 'me' : (chat && chat.isGroup ? (msg.author ? String(msg.author) : '') : null);
  return {
    id, chatId, chatName, ts, fromMe: !!msg.fromMe,
    // The raw id is kept so a name learned later can be filled in; the
    // resolved name travels beside it for the thread to show.
    author: rawAuthor === null ? null : (rawAuthor || authorName(msg, chat)),
    authorName: msg.fromMe ? 'me' : (chat && chat.isGroup ? (contacts.resolve(msg.author) || (msg._data && msg._data.notifyName) || null) : null),
    type: msg.type || 'chat',
    body: require('./content/message-text')(msg.body),
    mediaKind: existing ? existing.kind : (KIND_BY_TYPE[msg.type] || null),
    mediaServe: existing ? existing.serve : null,
    mediaId: existing ? existing.id : null,
  };
}

function keepInTranscript(msg) {
  if (msg.from === 'status@broadcast' || msg.to === 'status@broadcast') return false;
  if (SKIP_TYPES.has(msg.type)) return false;
  if (!msg.body && !msg.hasMedia && msg.type === 'chat') return false;
  return true;
}

// The library's Message.downloadMedia() looks the message up by
// msg.id._serialized (now undefined), so it asks WhatsApp for message
// "undefined" and gets back a minified error. Same download sequence, real key.
async function downloadMediaByKey(key) {
  return client.pupPage.evaluate(async (msgId) => {
    const Collections = window.require('WAWebCollections');
    let msg = Collections.Msg.get(msgId);
    if (!msg) {
      const got = await Collections.Msg.getMessagesById([msgId]);
      msg = got && got.messages && got.messages[0];
    }
    // Not in the page's collection at all — genuinely nothing to fetch (a silent
    // skip). But a message that IS here yet carries no mediaData is the exact
    // shape of a WhatsApp rename: report it as unavailable so a live failure
    // counts against health instead of vanishing silently.
    if (!msg) return null;
    if (!msg.mediaData) return { unavailable: 'media data missing — WhatsApp internals may have changed' };
    if (msg.mediaData.mediaStage === 'REUPLOADING') return { unavailable: 'expired (WhatsApp no longer has the file)' };
    // WhatsApp's own errors here are minified, so report the media stage — that
    // is the part that says whether the file is simply gone.
    if (msg.mediaData.mediaStage !== 'RESOLVED') {
      try { await msg.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1 }); }
      catch (e) { return { unavailable: 'not retrievable (stage ' + (msg.mediaData.mediaStage || '?') + ')' }; }
    }
    const stage = msg.mediaData.mediaStage || '';
    if (stage.includes('ERROR') || stage === 'FETCHING') return { unavailable: 'not retrievable (stage ' + stage + ')' };
    const qpl = { addAnnotations() { return this; }, addPoint() { return this; } };
    // WhatsApp's downloader checks the file's type against the kind of media
    // since early October 2026, and takes application/octet-stream when none is
    // given — which it then refuses for every photo and video
    // (InvalidMediaFileType). The message knows its own type; pass it on.
    // (wwebjs/whatsapp-web.js#201908, open upstream.)
    const FALLBACK_TYPE = { image: 'image/jpeg', video: 'video/mp4', ptt: 'audio/ogg; codecs=opus', audio: 'audio/mpeg', sticker: 'image/webp', document: 'application/octet-stream' };
    const mimetype = msg.mimetype || FALLBACK_TYPE[msg.type] || 'application/octet-stream';
    let bytes;
    try {
      bytes = await window.require('WAWebDownloadManager').downloadManager.downloadAndMaybeDecrypt({
        directPath: msg.directPath, encFilehash: msg.encFilehash, filehash: msg.filehash,
        mediaKey: msg.mediaKey, mediaKeyTimestamp: msg.mediaKeyTimestamp, type: msg.type,
        mimetype, signal: new AbortController().signal, downloadQpl: qpl,
      });
    } catch (e) {
      return { unavailable: 'download failed — ' + ((e && e.name) || 'error') + ': ' + ((e && e.message) || 'unknown') };
    }
    return { data: await window.WWebJS.arrayBufferToBase64Async(bytes), mimetype };
  }, key);
}

// Shared by live capture AND history import. Returns the record, or null.
// `live` is a message that has just arrived: WhatsApp always has that one, so
// not finding it is not "nothing to fetch" but a sign that WhatsApp's
// internals changed again - it is reported instead of passed over in silence.
// History stays quiet about it: old media really is gone sometimes.
async function saveMediaMessage(msg, chatObj, { live = false } = {}) {
  if (!msg.hasMedia) return null;
  if (msg.from === 'status@broadcast' || msg.to === 'status@broadcast') return null;
  const kind = KIND_BY_TYPE[msg.type];
  if (!kind) return null;

  let chat = chatObj;
  if (!chat) { try { chat = await msg.getChat(); } catch (_) { chat = null; } }
  if (chat && !chat._wbName) { try { chat._wbName = await chatDisplayName(chat, msg); } catch (_) {} }
  if (!shouldCapture(msg, chat, kind)) return null;

  const id = msgKey(msg);
  if (!id) { if (live) throw new Error('message has no readable id - WhatsApp internals may have changed'); return null; }
  if (store.has(id)) return null;

  const media = await downloadMediaByKey(id);
  if (media && media.unavailable) throw new Error(media.unavailable);
  if (!media || !media.data) {
    if (live) throw new Error('message not found by key - WhatsApp internals may have changed');
    return null;
  }

  const ts = msg.timestamp ? msg.timestamp * 1000 : Date.now();
  const dir = msg.fromMe ? 'out' : 'in';
  const chatName = (chat && (chat._wbName || chat.name)) || cachedChatName(chat) || 'unknown';
  const number = (chat && chat.id && chat.id.user) || '';

  const ext = extFor(media.mimetype, msg.type === 'document' ? (msg._data && msg._data.filename) : '', kind);
  // The tag comes from the message's own id, and a name another record holds
  // is never taken: see media-name.js for the album that was being lost.
  const mediaName = require('./media-name');
  const filename = mediaName.unused(`${stamp(ts)}__${dir}__${sanitize(chatName)}__${mediaName.tagFor(msg, id)}.${ext}`, (name) => store.hasFilename(name));
  const buf = Buffer.from(media.data, 'base64');

  // Async writes so a slow cloud-drive write doesn't block the shared event loop
  // (which also serves the dashboard the user is looking at).
  const area = AREA_BY_KIND[kind];
  const rec = {
    id, ts, dir, kind, chat: chatName, number, mimetype: media.mimetype,
    filename, serve: '/media/' + area + '/' + encodeURIComponent(filename), size: buf.length,
    caption: require('./content/message-text')(msg.body),
    docName: msg.type === 'document' ? (msg._data && msg._data.filename) || '' : '',
    cloud: false,
  };
  const directCloud = cfg.CLOUD_ROOT && cfg.CLOUD_AVAILABLE && !cfg.CLOUD_ORGANIZING &&
    (area === 'videos' || (area === 'images' && mirrorImages()));
  const relative = directCloud ? require('./storage-layout').cloudRelative(rec, cfg.CLOUD_LAYOUT) : null;
  const cloudTarget = relative && area === 'videos' ? path.join(cfg.CLOUD_ROOT, relative) : null;
  let destination = cloudTarget || path.join(area === 'videos' ? cfg.LOCAL_VIDEO_DIR : area === 'files' ? cfg.FILES_DIR : cfg.IMAGES_DIR, filename);
  try {
    try {
      if (cloudTarget) await require('./cloud-io').prepareParent(cfg.CLOUD_ROOT, destination);
      else await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      await fs.promises.writeFile(destination, buf, cloudTarget ? { flag: 'wx' } : undefined);
      if (cloudTarget) { rec.cloud = true; rec.cloudFile = relative; }
    }
    catch (error) {
      if (!cloudTarget) throw error;
      destination = path.join(cfg.LOCAL_VIDEO_DIR, filename);
      await fs.promises.mkdir(path.dirname(destination), { recursive: true }); await fs.promises.writeFile(destination, buf);
    }
  } catch (e) {
    // Tagged so the health net can tell "the drive went away" from "WhatsApp
    // changed its internals". They need opposite reactions from the user.
    e.storage = true;
    throw e;
  }
  // A document someone sent is marked the way a browser marks a download, so
  // Windows asks before running it. Drives that cannot hold the mark say no,
  // and that is fine.
  if (kind === 'document' && dir === 'in' && process.platform === 'win32') {
    try { await fs.promises.writeFile(destination + ':Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n'); } catch (_) {}
  }
  if (relative && area === 'images') {
    try {
      const mirror = path.join(cfg.CLOUD_ROOT, relative);
      await require('./cloud-io').prepareParent(cfg.CLOUD_ROOT, mirror);
      await fs.promises.writeFile(mirror, buf, { flag: 'wx' });
      rec.cloudFile = relative;
    } catch (_) {}
  }
  if (rec.cloudFile) rec.cloudFileLayout = cfg.CLOUD_LAYOUT;
  // The index not taking the record (disk full, drive gone) is a storage
  // problem like the file write above, not a sign that WhatsApp changed.
  try { store.addRecord(rec); } catch (e) { e.storage = true; throw e; }
  try { require('./backup').nudge(rec); } catch (_) {}
  return rec;
}

async function handleMessage(msg) {
  if (stopping) return;
  let chat = null;
  try { chat = await msg.getChat(); } catch (_) {}
  if (chat) { try { chat._wbName = await chatDisplayName(chat, msg); } catch (_) {} }
  if (stopping) return;
  // A skipped chat leaves nothing behind: no file, no text, nothing for AI.
  let allowed = true;
  try { allowed = chatAllowed(msg, chat); } catch (_) {}
  if (!allowed) return;
  // A photo, video, voice note or document this app is set to keep and does
  // not hold yet. If several of those in a row leave nothing behind and raise
  // no error either, something changed underneath - see SILENT_MISSES.
  let wanted = false;
  try {
    const kind = KIND_BY_TYPE[msg.type];
    const key = msgKey(msg);
    wanted = !!kind && msg.from !== 'status@broadcast' && msg.to !== 'status@broadcast'
      && shouldCapture(msg, chat, kind) && !(key && store.has(key));
  } catch (_) {}
  // Media and transcript are tracked separately: a failed download must not
  // cost us the message text, and only download failures count against health.
  try {
    const rec = await saveMediaMessage(msg, chat, { live: true });
    if (rec) {
      noteCaptureOk();
      console.log(`[capture] ${new Date(rec.ts).toLocaleString()}  ${rec.kind.toUpperCase()} ${rec.dir === 'out' ? '→sent' : '←recv'}  ${rec.chat}  (${(rec.size / 1024).toFixed(0)} KB)`);
      try { require('./ai').noteNewMedia(rec); } catch (_) {}
    } else if (wanted) {
      health.silentMisses++;
      if (health.silentMisses >= SILENT_MISSES) {
        health.lastError = 'photos and files are arriving but none could be read - WhatsApp internals may have changed';
        health.lastErrorAt = Date.now();
        if (health.silentMisses === SILENT_MISSES) console.error('[capture] ' + health.lastError);
      }
    }
  } catch (e) {
    if (e && e.storage) {
      // The download worked and the bytes are in hand; we just couldn't write
      // them. That is not "WhatsApp may have changed": it is a full disk or a
      // folder that is gone, and it is reported as exactly that.
      noteStorageFail(e);
      console.error('[capture] could not save the file:', describeError(e), '- check the media folder or cloud drive.');
    } else {
      noteCaptureFail(e);
      console.error('[capture] download failed:', describeError(e), `(${health.consecutiveFailures} in a row)`);
      if (captureBroken()) console.error('[capture] capture looks broken — WhatsApp may have changed again. Check for an update.');
    }
  }
  if (stopping) return;
  try {
    if (captureConversations() && keepInTranscript(msg)) {
      const row = buildMsgRow(msg, chat, null);
      if (row) {
        messages.addMessage(row);
        try { require('./ai').noteNewMessages(row.chatId); } catch (_) {}
      }
    }
  } catch (e) { console.error('[capture] transcript error:', describeError(e)); }
}

// Edits and deletions after the fact. The archive keeps what was said; it only
// notes that WhatsApp's copy changed.
function handleEdit(msg, newBody) {
  try { const id = msgKey(msg); if (id) messages.updateBody(id, newBody != null ? String(newBody) : (msg.body || '')); } catch (_) {}
}
function handleRevoke(after, before) {
  try { const id = msgKey(before || after); if (id) messages.markRevoked(id); } catch (_) {}
}

let client = null;

// Read the chat list straight from WhatsApp's own collection, taking only the
// few fields the import needs and skipping any chat we can't read. Unlike the
// library's getChats(), this touches no group metadata / LID / last-message
// code, so one chat WhatsApp changed under us can't sink the whole import.
async function readChatRows(c) {
  return withTimeout(c.pupPage.evaluate(() => {
    const out = [];
    for (const chat of window.require('WAWebCollections').Chat.getModelsArray()) {
      try {
        const id = chat && chat.id && chat.id._serialized;
        if (!id) continue;
        const r = { id, user: chat.id.user || '', server: chat.id.server || '', title: '', pushname: '', verifiedName: '', isGroup: false, archived: false, t: 0 };
        try { r.title = chat.formattedTitle || chat.name || ''; } catch (_) {}
        try { const ct = chat.contact; if (ct) { r.pushname = ct.pushname || ''; r.verifiedName = ct.verifiedName || ''; } } catch (_) {}
        try { r.isGroup = !!chat.groupMetadata || chat.id.server === 'g.us'; } catch (_) {}
        try { r.archived = !!chat.archive; } catch (_) {}
        try { r.t = chat.t || 0; } catch (_) {}
        out.push(r);
      } catch (_) {}
    }
    return out;
  }), 60000, 'readChatRows');
}
async function listChatsTolerant(c) {
  const rows = await readChatRows(c);
  return rows.map((r) => new Chat(c, {
    id: { _serialized: r.id, user: r.user, server: r.server },
    formattedTitle: r.title || r.user || '',
    isGroup: r.isGroup, t: r.t, _wbArchived: r.archived,
  }));
}

// Prefer the library's own listing; fall back when a new WhatsApp Web build
// breaks it (which is what "import error: r" was).
async function listChatsForImport(c) {
  try {
    return await withTimeout(c.getChats(), 60000, 'getChats');
  } catch (e) {
    console.warn('[history] getChats() failed (' + describeError(e) + ') — using the tolerant chat listing instead.');
    logStack(e);
    return await listChatsTolerant(c);
  }
}

// Pull historical media from existing chats (best-effort — WhatsApp limits
// how far back a linked device can see).
async function runBackfill(limitPerChat) {
  if (backfill.running) return backfill;
  if (!client || state.status !== 'ready') { backfill.error = 'not linked yet'; return backfill; }
  const limit = limitPerChat || settings.read().backfillLimit || cfg.BACKFILL_LIMIT;
  backfillCancel = false;
  Object.assign(backfill, { running: true, saved: 0, skipped: 0, messages: 0, doneChats: 0, totalChats: 0, startedAt: Date.now(), finishedAt: null, error: null, cancelled: false });
  console.log(`[history] Import started (up to ${limit} messages/chat)…`);
  // Tally why items were skipped — otherwise "565 skipped" says nothing about
  // whether the media is simply too old or something broke.
  const skipReasons = new Map();
  const noteSkip = (e) => {
    backfill.skipped++;
    const k = describeError(e).slice(0, 120);
    skipReasons.set(k, (skipReasons.get(k) || 0) + 1);
  };
  try {
    loadGaps();
    const chats = await listChatsForImport(client);
    backfill.totalChats = chats.length;
    let gapsChanged = false;
    for (const chat of chats) {
      if (backfillCancel || stopping) break;
      const name = (chat && chat.name) || (chat && chat.id && chat.id.user) || '?';
      const chatId = chat && chat.id && chat.id._serialized;
      // A skipped chat is not read at all - no files, no text.
      let allowed = true;
      try { if (chat && !chat._wbName) chat._wbName = await chatDisplayName(chat, null); } catch (_) {}
      try { allowed = chatAllowed(null, chat); } catch (_) {}
      if (!allowed) { if (chatId && gapChats.delete(chatId)) gapsChanged = true; backfill.doneChats++; continue; }
      let msgs = [];
      // Reading far back means asking WhatsApp for one screenful after another:
      // the time allowed grows with how much was asked for (30 s for the usual
      // few hundred, up to 15 minutes for a chat's whole history).
      try { msgs = await withTimeout(chat.fetchMessages({ limit }), Math.max(30000, Math.min(15 * 60000, limit * 40)), 'fetch ' + name); }
      catch (e) { noteSkip(e); console.warn(`[history] skip chat "${name}" (${describeError(e)})`); backfill.doneChats++; continue; }
      const wantConvo = captureConversations();
      const convoRows = [];
      let newest = 0;
      let storageFailed = false;
      for (const msg of msgs) {
        if (backfillCancel || stopping) break;
        const ts = msg.timestamp ? msg.timestamp * 1000 : 0;
        if (ts > newest) newest = ts;
        let mediaRec = null;
        try {
          mediaRec = await withTimeout(saveMediaMessage(msg, chat), cfg.DOWNLOAD_TIMEOUT_MS, 'download');
          if (mediaRec) {
            backfill.saved++;
            noteStorageOk();
            // The text was saved before its file: the conversation is shown the file now.
            const key = mediaRec.id;
            if (heldRow(key)) { try { messages.linkMedia(key, mediaRec.kind, mediaRec.serve, mediaRec.id); } catch (_) {} }
            try { require('./ai').noteNewMedia(mediaRec); } catch (_) {}
          }
        } catch (e) {
          if (e && e.storage) { storageFailed = true; noteStorageFail(e); }
          noteSkip(e);
        }
        if (wantConvo && keepInTranscript(msg)) {
          const row = buildMsgRow(msg, chat, mediaRec);
          if (row) convoRows.push(row);
        }
      }
      let dbFailed = false;
      if (convoRows.length) {
        const r = saveRows(convoRows);
        backfill.messages += r.saved;
        if (r.fatal) { dbFailed = true; backfill.error = 'The conversations could not be saved: ' + r.error; }
      }
      // Ticked off only when the whole read was looked at and kept: a stopped
      // import, a folder that could not be written or a database that refused
      // leaves the chat to be read again.
      const finished = !backfillCancel && !stopping;
      if (chatId && finished && !storageFailed && !dbFailed) {
        try { messages.noteSynced(chatId, newest); } catch (_) {}
        // A history import that read back far enough closes a catch-up gap.
        const gap = gapChats.get(chatId);
        if (gap && closesGap(gap, msgs, limit)) { gapChats.delete(chatId); gapsChanged = true; }
      }
      if (!finished) break;
      backfill.doneChats++;
      if (backfill.doneChats % 10 === 0) console.log(`[history] ${backfill.doneChats}/${backfill.totalChats} chats · ${backfill.saved} saved · ${backfill.skipped} skipped`);
    }
    if (gapsChanged) saveGaps();
    if (backfillCancel) { backfill.cancelled = true; console.log(`[history] Import stopped after ${backfill.doneChats} of ${backfill.totalChats} chats.`); }
    console.log(`[history] Import done. ${backfill.saved} new items from ${backfill.totalChats} chats (${backfill.skipped} skipped).`);
    for (const [reason, n] of [...skipReasons].sort((a, b) => b[1] - a[1]).slice(0, 5)) {
      console.log(`[history] skipped ${n} × ${reason}`);
    }
  } catch (e) {
    backfill.error = "Couldn't read your chat list — " + describeError(e);
    console.error('[history] import error:', describeError(e));
    logStack(e);
  }
  backfill.running = false;
  backfillCancel = false;
  backfill.finishedAt = Date.now();
  if (!backfill.cancelled && typeof process !== 'undefined' && process.parentPort) require('./desktop-events').report(backfill.error ? 'issueImport' : 'import');
  // Kept in settings rather than memory: "last synced" is the first thing
  // looked at after a restart, which is exactly when memory is empty.
  try { settings.write({ lastImportAt: backfill.finishedAt }); } catch (_) {}
  return backfill;
}

// Stop a running history import. A chat being read cannot be interrupted, so
// it stops after that one; what was saved so far is kept.
function cancelBackfill() {
  if (!backfill.running) return { ok: false, running: false, message: 'No import is running.' };
  backfillCancel = true;
  return { ok: true, running: true, message: 'Stopping after the current chat…' };
}

// ---------- status stories ----------
// The one door through which a status leaves this machine. Content is
// {type:'text'|'image'|'video', text?, filePath?, caption?}. The library has
// first-class support — sendMessage to status@broadcast — and returns null
// (with a console warning) rather than throwing when it refuses a type, so
// null is turned back into an error the caller can log and count.
async function sendStatus(content) {
  if (!client) throw new Error('Not running');
  if (state.status !== 'ready') throw new Error('Not linked — status ' + state.status);
  const { MessageMedia } = require('whatsapp-web.js');
  let payload;
  const options = {};
  if (content.type === 'text') {
    payload = String(content.text || '').trim().slice(0, 700);
    if (!payload) throw new Error('Empty status text');
  } else {
    payload = MessageMedia.fromFilePath(content.filePath);
    if (content.caption) options.caption = String(content.caption).slice(0, 700);
  }
  const timeoutMs = content.type === 'video' ? 240000 : 90000;
  const msg = await withTimeout(client.sendMessage('status@broadcast', payload, options), timeoutMs, 'status post');
  if (!msg) throw new Error('WhatsApp refused this status type (see engine log)');
  return { id: msgKey(msg), ts: msg.timestamp ? msg.timestamp * 1000 : Date.now() };
}

// The status-card renderer borrows the browser this client already owns.
// Only a linked client's browser that is still connected: one that is starting,
// reconnecting or gone would only make the renderer fail with a protocol error.
function getBrowser() {
  if (!client || state.status !== 'ready' || stopping) return null;
  const b = client.pupBrowser;
  if (!b) return null;
  try {
    const up = typeof b.connected === 'boolean' ? b.connected : (typeof b.isConnected === 'function' ? b.isConnected() : true);
    return up ? b : null;
  } catch (_) { return null; }
}

function browserUserAgent() {
  let major = '146';
  try {
    const m = /win64-(\d+)\./.exec(String(cfg.CHROME_PATH || '')) || /^(\d+)\./.exec(process.versions.chrome || '');
    if (m) major = m[1];
  } catch (_) {}
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + major + '.0.0.0 Safari/537.36';
}

function buildClient() {
  // Chromium's sandbox works out of the box on Windows — the --no-sandbox pair
  // this used to carry are Linux/CI habits, and running unsandboxed while
  // rendering media from strangers is exposure we don't need. WB_NO_SANDBOX is
  // the escape hatch if some machine turns out to need it.
  // WhatsApp Web answers a browser that calls itself HeadlessChrome with
  // "update Chrome" and nothing else - from one morning on, after months of
  // working. It is the same Chrome; it gives the name of the Chrome it is.
  const args = ['--disable-gpu', '--user-agent=' + browserUserAgent(), '--disable-blink-features=AutomationControlled'];
  if (process.env.WB_NO_SANDBOX === '1') args.push('--no-sandbox', '--disable-setuid-sandbox');
  // WA_DEBUG_PORT opens Chrome's debugging port so the WhatsApp Web page can be
  // inspected while the app runs — needed whenever WhatsApp changes its
  // internals and the library starts throwing minified errors.
  if (process.env.WA_DEBUG_PORT) args.push('--remote-debugging-port=' + process.env.WA_DEBUG_PORT);

  const puppeteerOpts = {
    // WhatsApp Web can take minutes to come up on a large account; the
    // three-minute default was hit once and left the link in "error".
    protocolTimeout: 10 * 60 * 1000, headless: true, args, ignoreDefaultArgs: ['--enable-automation'] };
  if (cfg.CHROME_PATH) puppeteerOpts.executablePath = cfg.CHROME_PATH;  // the Chrome we ship

  const c = new Client({
    authStrategy: new LocalAuth({ dataPath: cfg.AUTH_DIR }),
    // A stale cached WhatsApp bundle can authenticate but never finish syncing.
    // Keep the linked session, but fetch the current web application on startup.
    webVersionCache: { type: 'none' },
    puppeteer: puppeteerOpts,
  });

  // A client that has been replaced (by the watchdog, a reconnect or an
  // unlink) may still fire events while it closes; none of them may touch
  // the shared state any more.
  c.on('qr', async (qr) => {
    if (c !== client || stopping) return;
    clearTimeout(startWatchdog);
    setStatus('qr');
    try { const url = await qrcode.toDataURL(qr, { margin: 1, width: 320 }); if (c === client) state.qrDataUrl = url; } catch (_) {}
    console.log(`\n[link] Scan required at http://localhost:${cfg.PORT}\n`);
  });
  // Accepted is not ready. On 2026-10-11 WhatsApp Web accepted the session and
  // synced, then the library hung hooking into its events and never said ready —
  // so the watchdog stays armed until ready, and a link stuck between the two is
  // restarted like one that never started.
  c.on('authenticated', () => { if (c !== client || stopping) return; setStatus('authenticated'); state.qrDataUrl = null; watchStart(ACCEPTED_TO_READY_MS); });
  c.on('ready', () => {
    if (c !== client || stopping) return;
    clearTimeout(startWatchdog); startAttempts = 0;
    setStatus('ready');
    state.lastError = null;
    state.qrDataUrl = null;
    state.needsRelink = false;
    reconnecting = false;
    reconnectAttempts = 0;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    try { const i = c.info; state.me = (i && (i.pushname || (i.wid && i.wid.user))) || 'linked'; } catch (_) { state.me = 'linked'; }
    console.log(`[link] Ready. Linked as ${state.me}. Capturing images & videos now.`);
    watchBrowser(c);
    startHeartbeat(c);
    // The address book first, so names resolve; then the chat list; then the
    // chats that moved while we were away.
    readyClient = c;
    (async () => {
      const shim = await installKeyShim(c);
      if (shim !== 'not needed') console.log('[link] message keys: ' + shim);
      try { await syncContacts(c, { reason: 'connected' }); } catch (e) { console.warn('[contacts] load failed:', e.message); }
      try { await syncChatList(c); } catch (e) { console.warn('[chats] list failed:', e.message); }
      try { require('./maintenance').refileSentOnce(); } catch (_) {}
      try { await repairUnknownChats(c); } catch (_) {}
      if (c === client && !stopping) scheduleCatchUp(c, CATCHUP_DELAY_MS);
    })();
  });
  // Edits, deletions and renames after the fact.
  c.on('message_edit', (msg, newBody) => handleEdit(msg, newBody));
  c.on('message_revoke_everyone', (after, before) => handleRevoke(after, before));
  // A burst of group changes (members joining one after another) reads the
  // chat list once, a minute after the first of them.
  c.on('group_update', () => {
    chatNames.clear();
    if (c !== client || groupSyncTimer) return;
    groupSyncTimer = setTimeout(() => {
      groupSyncTimer = null;
      if (c === client && state.status === 'ready' && !stopping) syncChatList(c).catch(() => {});
    }, GROUP_SYNC_DELAY_MS);
    if (groupSyncTimer.unref) groupSyncTimer.unref();
  });
  c.on('contact_changed', () => { chatNames.clear(); });
  c.on('auth_failure', (m) => { if (c !== client || stopping) return; setStatus('error'); state.lastError = 'auth_failure: ' + m; });
  c.on('disconnected', (reason) => {
    if (c !== client || stopping) return;
    stopHeartbeat(c);
    // The phone unlinked this device. The app does not just sit there: it
    // starts again, which brings up a QR code on the main screen to scan.
    // On LOGOUT the library itself already reloads the page to show one;
    // the start watchdog makes sure it does.
    if (/LOGOUT|UNPAIRED|CONFLICT|DEPRECATED/i.test(String(reason))) {
      state.needsRelink = true;
      state.lastError = `This PC was unlinked from WhatsApp (${reason}). Scan the QR code on the main screen to link it again.`;
      console.warn('[link] Terminal disconnect:', reason, '- needs re-link, starting again for a new QR code.');
      if (/LOGOUT/i.test(String(reason))) { setStatus('starting'); watchStart(); return; }
      setStatus('error');
      scheduleReconnect(c, { force: true });
      return;
    }
    setStatus('disconnected');
    state.lastError = 'disconnected: ' + reason;
    scheduleReconnect(c);
  });
  c.on('message_create', (msg) => { if (c === client) return handleMessage(msg); });
  return c;
}

// The library only notices WhatsApp's own state changes. When the Chrome
// behind it exits or its tab crashes (out of memory after days in the tray,
// ended in Task Manager), nothing is said and the link stayed "ready" while
// nothing was captured. So the browser and page are watched as well, and the
// page is asked once a minute whether it still answers.
const watched = new WeakSet();
function watchBrowser(c) {
  const b = c.pupBrowser, p = c.pupPage;
  try {
    if (b && typeof b.once === 'function' && !watched.has(b)) {
      watched.add(b);
      b.once('disconnected', () => linkLost(c, 'the WhatsApp browser closed'));
    }
  } catch (_) {}
  try {
    if (p && typeof p.on === 'function' && !watched.has(p)) {
      watched.add(p);
      p.on('error', (e) => linkLost(c, 'the WhatsApp page crashed: ' + describeError(e)));
      p.once('close', () => linkLost(c, 'the WhatsApp page closed'));
    }
  } catch (_) {}
}
function linkLost(c, reason) {
  if (c !== client || stopping) return;
  if (state.status !== 'ready' && state.status !== 'authenticated') return;
  stopHeartbeat(c);
  setStatus('disconnected');
  state.lastError = reason;
  console.error('[link] ' + reason + ' - starting it again');
  scheduleReconnect(c);
}

const HEARTBEAT_MS = 60 * 1000;
const HEARTBEAT_TIMEOUT_MS = 20 * 1000;
const HEARTBEAT_FAILS = 3;
let heartbeatTimer = null;
let heartbeatClient = null;
let heartbeatFails = 0;
function stopHeartbeat(c) {
  if (c && c !== heartbeatClient) return;
  clearTimeout(heartbeatTimer);
  heartbeatTimer = null; heartbeatClient = null; heartbeatFails = 0;
}
// One unanswered check is a busy page; three in a row is a dead one. What the
// page says about its connection is only reported: WhatsApp Web finds its
// own way back after a network drop, and restarting Chrome offline gains nothing.
function startHeartbeat(c) {
  stopHeartbeat();
  if (!c || typeof c.getState !== 'function') return;
  heartbeatClient = c;
  const beat = () => {
    heartbeatTimer = setTimeout(async () => {
      heartbeatTimer = null;
      if (c !== client || c !== heartbeatClient || stopping || state.status !== 'ready') return;
      try {
        const s = await withTimeout(c.getState(), HEARTBEAT_TIMEOUT_MS, 'state check');
        heartbeatFails = 0;
        if ((s || null) !== phone.state) { phone.state = s || null; phone.since = Date.now(); }
      } catch (e) {
        heartbeatFails++;
        console.warn(`[link] the WhatsApp page did not answer (${heartbeatFails} in a row): ${describeError(e)}`);
        if (heartbeatFails >= HEARTBEAT_FAILS) { linkLost(c, 'the WhatsApp page stopped answering'); return; }
      }
      if (c === client && c === heartbeatClient && state.status === 'ready' && !stopping) beat();
    }, HEARTBEAT_MS);
    if (heartbeatTimer.unref) heartbeatTimer.unref();
  };
  beat();
}
const GROUP_SYNC_DELAY_MS = 60 * 1000;
let groupSyncTimer = null;

// Reconnect with exponential backoff (capped), a single-flight guard, and a
// reschedule if the attempt itself fails — so a transient failure doesn't
// permanently kill capture.
// A Chrome still running after destroy() is ended here, and waited for, so
// its hold on the session folder is gone before anything starts on it again.
async function closeClient(c, label, budgetMs = 15000) {
  if (!c) return;
  stopHeartbeat(c);
  let proc = null;
  try { proc = (c.pupBrowser && typeof c.pupBrowser.process === 'function' && c.pupBrowser.process()) || null; } catch (_) {}
  try { await withTimeout(Promise.resolve().then(() => c.destroy()), budgetMs, label); } catch (_) {}
  if (proc && proc.exitCode === null && !proc.signalCode) {
    const exited = new Promise((resolve) => { try { proc.once('exit', resolve); } catch (_) { resolve(); } });
    try { proc.kill(); } catch (_) {}
    await withTimeout(exited, 3000, 'browser exit').catch(() => {});
  }
}

function scheduleReconnect(c, { force = false } = {}) {
  if (c !== client || stopping) return;                  // not the one that is running any more
  if (reconnecting) return;
  reconnecting = true;
  const delay = Math.min(60000, 5000 * Math.pow(2, reconnectAttempts));
  reconnectAttempts++;
  console.warn(`[link] Reconnecting in ${Math.round(delay / 1000)}s (attempt ${reconnectAttempts})…`);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (c !== client || stopping) { reconnecting = false; return; }
    // An unlinked device is started again too (that is what brings up a new
    // QR code), with the same growing wait between tries.
    if (!force && state.status === 'ready') { reconnecting = false; return; }
    // Initialization can reject after launching Chromium. Close that browser
    // first so a retry cannot strand another browser and profile in memory.
    setStatus('starting');
    await closeClient(c, 'closing interrupted WhatsApp browser');
    if (c !== client || stopping) { reconnecting = false; return; }
    watchStart();
    try { await c.initialize(); if (c === client) reconnecting = false; }
    catch (e) {
      if (c !== client || stopping) return;
      reconnecting = false;
      setStatus('error');
      state.lastError = describeError(e);
      console.error('[link] reconnect failed:', e.message);
      scheduleReconnect(c);
    }
  }, delay);
}

// A start that neither succeeds nor fails is the worst kind: no QR, no
// "ready", no error — and no browser, once, for nine minutes, after a start
// that had timed out and been killed. Nothing is captured while it waits.
// So a start is watched: make no progress for this long and it is torn
// down and begun again, a few times, with the wait growing each time.
const START_WATCHDOG_MS = 4 * 60 * 1000;          // launch to accepted: a QR or a slow load can take a while
const ACCEPTED_TO_READY_MS = 90 * 1000;           // accepted to ready is about a second when it works
let startAttempts = 0;
let startWatchdog = null;

function watchStart(ms = START_WATCHDOG_MS) {
  clearTimeout(startWatchdog);
  startWatchdog = setTimeout(async () => {
    if (state.status === 'ready') return;               // it got there
    if (state.status === 'qr') return;                  // waiting on a person, not stuck
    if (state.status === 'error' && state.needsRelink) return;
    startAttempts++;
    // Never give up: a stall is WhatsApp's page misbehaving for a moment, and
    // giving up meant no capture until someone restarted the app. The wait
    // between tries grows to five minutes instead.
    console.error(`[link] not ready after ${Math.round(ms / 1000)}s (stuck at ${state.status}) — restarting the link (attempt ${startAttempts})`);
    clearTimeout(reconnectTimer); reconnectTimer = null;
    reconnecting = false;
    const old = client; client = null;                  // nothing may reconnect the old one now
    tearingDown = true;
    try { if (old) await closeClient(old, 'closing stalled WhatsApp'); } finally { tearingDown = false; }
    // Stopped, started again meanwhile (Reconnect), or an Unlink is under way -
    // that one starts the fresh client itself, once the old session is gone.
    if (stopping || client || unlinking) return;
    // Kept, so a Reconnect pressed while it waits starts one client, not two.
    clearTimeout(restartTimer);
    const wait = restartSoon ? 0 : Math.min(5 * 60000, 5000 * startAttempts);
    restartSoon = false;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (client || stopping || unlinking) return;
      startClient({ retry: true });
    }, wait);
  }, ms);
  if (startWatchdog.unref) startWatchdog.unref();
}
let restartTimer = null;       // the watchdog's pending fresh start
let tearingDown = false;       // the watchdog is closing the stalled client
let restartSoon = false;       // Reconnect was pressed while it did: start as soon as it is closed

function startClient({ retry = false } = {}) {
  if (stopping) return null;
  if (!retry) {
    store.loadAll();
    try { messages.init(); } catch (e) { console.error('[messages] init failed:', e.message); }
    // Names known from the last session, before the link is even up.
    try { const n = contacts.loadFromDb(); if (n) console.log('[contacts] ' + n + ' names loaded from the database'); } catch (_) {}
    relinkMediaOnce();
  }
  // For tests and for working on the dashboard: everything but the phone link.
  if (process.env.WB_NO_WHATSAPP === '1') {
    setStatus('disconnected');
    state.lastError = 'WhatsApp link disabled (WB_NO_WHATSAPP=1)';
    console.log('[link] disabled by WB_NO_WHATSAPP — dashboard and archive only');
    return null;
  }
  clearTimeout(restartTimer); restartTimer = null; restartSoon = false;
  setStatus('starting');
  client = buildClient();
  watchStart();
  // A failed first start is retried the way a dropped link is, rather than
  // left as an error until someone restarts the app.
  const mine = client;
  client.initialize().catch((e) => {
    if (client !== mine || stopping) return;             // torn down by the watchdog; it is starting a fresh one
    setStatus('error'); state.lastError = e.message; console.error('[link] initialize failed:', e.message); scheduleReconnect(mine);
  });
  return client;
}

// Files saved after their message row was written (a catch-up or import
// that found the file later) were never shown in the conversation. Once, at
// start, every such row is given its file.
const RELINK_KEY = 'media_relinked_v1';
function relinkMediaOnce() {
  try {
    if (typeof messages.relinkMedia !== 'function' || typeof messages.getMeta !== 'function' || typeof store.everyRecord !== 'function') return;
    if (messages.getMeta(RELINK_KEY)) return;
    const n = messages.relinkMedia(store.everyRecord());
    if (typeof messages.setMeta === 'function') messages.setMeta(RELINK_KEY, String(Date.now()));
    if (n) console.log(`[messages] ${n} conversation messages linked to their saved file`);
  } catch (e) { console.warn('[messages] saved files not linked to the conversations:', describeError(e)); }
}

function clearLinkTimers() {
  clearTimeout(startWatchdog); startWatchdog = null;
  clearTimeout(reconnectTimer); reconnectTimer = null;
  clearTimeout(catchUpTimer); catchUpTimer = null;
  clearTimeout(restartTimer); restartTimer = null;
  clearTimeout(groupSyncTimer); groupSyncTimer = null;
  stopHeartbeat();
  reconnecting = false;
  reconnectAttempts = 0;
}

// Unlink this device and come back with a fresh QR. The phone is told first
// (the polite path); whether or not that worked, the browser is closed, the
// local session removed and a fresh start made, which shows a new QR code.
// Pressed twice, it still runs once.
let unlinking = null;
function unlink() {
  if (unlinking) return unlinking;
  if (linkDisabled() || stopping) return Promise.resolve({ ok: false, message: 'Not running' });
  unlinking = (async () => {
    clearLinkTimers();
    const c = client;
    client = null; readyClient = null;                   // its own LOGOUT event is ignored from here on
    setStatus('starting');
    state.me = null; state.qrDataUrl = null;
    let phoneTold = false;
    if (c && c.pupPage && typeof c.pupPage.evaluate === 'function') {
      phoneTold = await withTimeout(c.pupPage.evaluate(() => window.require('WAWebSocketModel').Socket.logout()), 15000, 'logout')
        .then(() => true, () => false);
    }
    if (!phoneTold) console.warn('[link] the phone could not be told; removing the local session anyway');
    await closeClient(c, 'closing WhatsApp to unlink');
    let removed = false;
    try {
      const auth = c && c.authStrategy;
      if (auth && auth.userDataDir && typeof auth.logout === 'function') { await auth.logout(); removed = true; }
    } catch (e) { console.warn('[link] session not removed by the library:', describeError(e)); }
    if (!removed && cfg.AUTH_DIR) {
      try { await fs.promises.rm(path.join(cfg.AUTH_DIR, 'session'), { recursive: true, force: true, maxRetries: 5 }); }
      catch (e) { console.warn('[link] session folder not removed:', describeError(e)); }
    }
    state.needsRelink = false;
    if (!stopping) startClient({ retry: true });
    return { ok: true, phoneTold };
  })().finally(() => { unlinking = null; });
  return unlinking;
}

// The engine is closing (Quit, restart, update): the WhatsApp browser is
// closed properly instead of being cut off with the engine, which is what
// damages a saved session. Nothing starts or restarts after this.
let shuttingDown = null;
function shutdown() {
  if (shuttingDown) return shuttingDown;
  stopping = true;
  backfillCancel = true;
  clearLinkTimers();
  const c = client;
  client = null; readyClient = null;
  setStatus('stopping');
  shuttingDown = (async () => {
    try { await withTimeout(closeClient(c, 'closing WhatsApp to stop', 5000), 8000, 'shutdown'); }
    catch (_) { try { c && c.pupBrowser && c.pupBrowser.process && c.pupBrowser.process()?.kill(); } catch (_) {} }
  })().catch(() => {});
  return shuttingDown;
}

// Ask for a reconnect now instead of waiting out the backoff.
function reconnectNow() {
  if (stopping) return { ok: false, message: 'Not running' };
  if (unlinking) return { ok: true, pending: true };
  if (!client) {
    // The watchdog is closing a stalled start: it starts once, right after.
    if (tearingDown) { restartSoon = true; return { ok: true, pending: true }; }
    clearTimeout(restartTimer); restartTimer = null;
    startClient({ retry: true });
    return { ok: true };
  }
  if (reconnecting && !reconnectTimer) return { ok: true };
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  reconnecting = false;
  reconnectAttempts = 0;
  scheduleReconnect(client, { force: true });
  return { ok: true };
}

const whenLinked = (fn) => (readyClient && state.status === 'ready' && readyClient === client)
  ? fn(readyClient) : Promise.resolve({ ok: false, error: 'not linked' });

module.exports = {
  repairNames: () => readyClient ? repairUnknownChats(readyClient, { reason: 'manual' }) : Promise.resolve({ checked: 0, fixed: 0, error: 'not linked' }),
  syncContacts: () => whenLinked(async (c) => { const n = await syncContacts(c, { reason: 'manual' }); await repairUnknownChats(c, { reason: 'manual' }); return { ok: true, names: n }; }),
  catchUp: (opts) => whenLinked((c) => catchUp(c, { reason: 'manual', ...(opts || {}) })),
  syncChat: (chatId, limit) => whenLinked((c) => catchUp(c, { reason: 'chat', chatIds: [chatId], limit: Math.min(1000, Math.max(20, limit || 200)) })),
  getSyncState: () => ({ ...sync }),
  startClient, getState, getHealth, runBackfill, cancelBackfill, unlink, reconnectNow, sendStatus, getBrowser, shutdown,
};

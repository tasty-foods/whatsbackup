'use strict';
// Writes a full conversation transcript to a LOCAL folder (kept off the cloud
// for privacy). Produces one HTML file per chat + an index + a JSON dump.
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const messages = require('./messages');
const contacts = require('./contacts');

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
// Windows will not create a file called CON, NUL, COM1 and the like, with
// any extension, so a chat with such a name gets a "_" in front.
function safeFile(s) {
  const name = String(s || 'chat').replace(/[^\p{L}\p{N}\-_. ]/gu, '_').slice(0, 60) || 'chat';
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *(\.|$)/i.test(name) ? '_' + name : name;
}

// Who wrote a message, the way the dashboard shows it: the name saved with
// it, else the address book's name, else the phone number, else the raw id.
// A group message from an unknown member is never signed with the group's name.
function authorLabel(m, chatName) {
  if (m.fromMe) return 'You';
  const author = m.author && m.author !== 'me' ? String(m.author) : '';
  if (m.authorName) return m.authorName;
  if (!author) return chatName;
  let known = null;
  try { known = contacts.resolve(author); } catch (_) { known = null; }
  if (known) return known;
  if (/@(c\.us|lid|s\.whatsapp\.net)$/.test(author)) return '+' + author.replace(/@.*$/, '');
  return author;
}

const PAGE_CSS = `body{background:#0b141a;color:#e9edef;font:14px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;margin:0;padding:24px;max-width:820px;margin:0 auto}
h1{font-size:20px}a{color:#53bdeb}.msg{max-width:75%;margin:6px 0;padding:8px 10px;border-radius:8px;background:#202c33;clear:both;float:left}
.msg.out{background:#005c4b;float:right}.meta{font-size:11px;color:#8696a0;margin-top:3px}.day{clear:both;text-align:center;color:#8696a0;margin:16px 0;font-size:12px}
.media{color:#8696a0;font-style:italic}.row{overflow:hidden}`;

// Two formatters made once. toLocaleDateString/TimeString build one per call,
// and at two calls per message that was most of an export: 25 s for 300,000
// messages against under half a second, with the same text.
const DAY_FORMAT = new Intl.DateTimeFormat([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const TIME_FORMAT = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit' });
function dayLabel(ms) { return DAY_FORMAT.format(new Date(ms)); }
function timeLabel(ms) { return TIME_FORMAT.format(new Date(ms)); }

function renderChat(name, rows) {
  let html = `<!doctype html><meta charset="utf-8"><title>${esc(name)}</title><style>${PAGE_CSS}</style><h1>${esc(name)}</h1><p><a href="index.html">← all chats</a></p>`;
  let lastDay = null;
  for (const m of rows) {
    const day = dayLabel(m.ts);
    if (day !== lastDay) { html += `<div class="day">${esc(day)}</div>`; lastDay = day; }
    const media = m.mediaKind ? `<div class="media">[${esc(m.mediaKind)}]</div>` : '';
    const body = m.body ? esc(m.body).replace(/\n/g, '<br>') : '';
    html += `<div class="row"><div class="msg ${m.fromMe ? 'out' : ''}">${media}${body}<div class="meta">${esc(authorLabel(m, name))} · ${timeLabel(m.ts)}</div></div></div>`;
  }
  return html;
}

// Async, with a pause between chats, so a long export does not hold up
// capture and the dashboard while it writes. A second click while one is
// being written gets that same export, not a second one into the same folder.
let running = null;
function exportTranscript() {
  if (!running) running = writeTranscript().finally(() => { running = null; });
  return running;
}
async function writeTranscript() {
  const rows = messages.allForExport();
  const dir = path.join(cfg.DATA_DIR, 'exports', 'transcript-' + stamp());
  fs.mkdirSync(dir, { recursive: true });

  // Group by chat.
  const byChat = new Map();
  for (const m of rows) {
    const key = m.chatId;
    if (!byChat.has(key)) byChat.set(key, { name: m.chatName || key, rows: [] });
    byChat.get(key).rows.push(m);
  }

  const chatsMeta = [];
  // Compared without case: Windows sees "Mom.html" and "mom.html" as one file,
  // and no chat may take the place of the index.
  const usedNames = new Set(['index.html']);
  for (const [key, { name, rows: rr }] of byChat) {
    // The rows arrive ordered by chat name first, and a chat saved under more
    // than one name (it was "unknown" for a while) came out with its history
    // in pieces. A transcript reads in the order things were said.
    rr.sort((a, b) => a.ts - b.ts);
    let file = safeFile(name) + '.html';
    let i = 2; while (usedNames.has(file.toLowerCase())) file = safeFile(name) + '-' + (i++) + '.html';
    usedNames.add(file.toLowerCase());
    await fs.promises.writeFile(path.join(dir, file), renderChat(name, rr));
    await new Promise((resolve) => setImmediate(resolve));
    chatsMeta.push({ name, file, count: rr.length, lastTs: rr.length ? rr[rr.length - 1].ts : 0 });
  }
  chatsMeta.sort((a, b) => b.lastTs - a.lastTs);

  const index = `<!doctype html><meta charset="utf-8"><title>WhatsApp transcript</title><style>${PAGE_CSS}
    table{width:100%;border-collapse:collapse}td{padding:8px 6px;border-bottom:1px solid #202c33}</style>
    <h1>WhatsApp transcript</h1><p>${byChat.size} chats · ${rows.length} messages · exported ${new Date().toLocaleString()}</p>
    <table>${chatsMeta.map((c) => `<tr><td><a href="${esc(c.file)}">${esc(c.name)}</a></td><td>${c.count} msgs</td><td>${c.lastTs ? dayLabel(c.lastTs) : ''}</td></tr>`).join('')}</table>`;
  await fs.promises.writeFile(path.join(dir, 'index.html'), index);
  await fs.promises.writeFile(path.join(dir, 'messages.json'), JSON.stringify(rows));

  return { dir, chats: byChat.size, messages: rows.length, index: path.join(dir, 'index.html') };
}

module.exports = { exportTranscript, authorLabel, safeFile };

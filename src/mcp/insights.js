'use strict';

const messages = require('../messages');
const { visibleMessage, messageInfo, messagePage, clip, raw, iso, page, bounds, interval, integer, string, choice, tool } = require('./archive');

const excerpt = (m, size) => ({
  id: 'message:' + m.id, ...messageInfo(m), text: clip(m.body, size), truncated: m.body.length > size,
});

function context({ messageId, before = 5, after = 5 }, ctx) {
  const anchor = messages.getById(raw('message', messageId));
  if (!visibleMessage(anchor)) throw ctx.fail('This saved message is unavailable. Search again for its current ID.');
  // Use the same (timestamp, ID) cursor and visibility checks as read_thread.
  // A timestamp alone would drop neighbours in a rapid burst of messages.
  const range = { chatId: anchor.chatId, cursor: { ts: anchor.ts, id: anchor.id } };
  const older = before && messagePage({ ...range, order: 'newest', limit: before });
  const newer = after && messagePage({ ...range, order: 'oldest', limit: after });
  const focus = excerpt(anchor, 900);
  return {
    chatId: anchor.chatId, id: focus.id, url: ctx.link(focus.id),
    anchorIndex: older?.items?.length || 0,
    items: [...(older ? older.items.reverse() : []), focus, ...(newer ? newer.items : [])],
    olderCursor: older?.nextCursor || null, newerCursor: newer?.nextCursor || null,
  };
}

function awaiting(args, ctx) {
  const now = Date.now(), { from, to } = bounds(args);
  const latestAllowedArrival = now - (args.minHours || 0) * 3600000;
  const known = new Map(messages.allChats().map(row => [row.id, row]));
  const self = new Set(messages.allContacts().filter(c => c.is_me).flatMap(c => [c.id, c.lid]));
  const rows = [];
  for (const { chatId, lastFromMe, lastTs } of messages.listChats()) {
    if (lastFromMe || self.has(chatId) || lastTs < from || lastTs >= to || lastTs > latestAllowedArrival) continue;
    const chat = known.get(chatId);
    const group = !!chat?.is_group || chatId.endsWith('@g.us');
    if (group && !args.includeGroups) continue;
    if (!/^\d+@(?:c\.us|lid)$|^\d+(?:-\d+)?@g\.us$/.test(chatId)) continue;
    // Check the actual last row before projecting it. Filtering the thread
    // first could make an old incoming message appear to need a reply.
    const [m] = messages.getThread(chatId, null, 1);
    if (!visibleMessage(m) || m.fromMe || m.revoked || (!m.body && !m.mediaKind && !m.mediaId)) continue;
    rows.push({ m, chat, group });
  }
  const order = args.order === 'oldest' ? 1 : -1;
  rows.sort((a, b) => order * (a.m.ts - b.m.ts) || a.m.chatId.localeCompare(b.m.chatId));
  return {
    note: 'The latest saved message was incoming. This cannot establish whether a reply is needed or was already sent elsewhere. Same-second messages use ID order. A null possibleSyncGap means no activity time is known.',
    ...page(rows, args, ({ m, chat, group }) => {
      const item = excerpt(m, 300);
      const latest = Math.max(chat?.last_ts || 0, chat?.synced_ts || 0);
      return {
        ...item, url: ctx.link(item.id), group, archived: !!chat?.archived,
        minutesSinceMessage: Math.floor((now - m.ts) / 60000),
        knownActivityAt: iso(latest || null), possibleSyncGap: latest ? latest > m.ts : null,
      };
    }),
  };
}

module.exports = [
  tool('awaiting_reply', 'Find WhatsApp chats whose latest saved message is incoming. A reply may already have been sent. Excludes groups by default. Dates and minHours filter the latest message. Newest first unless order is oldest. Check possibleSyncGap before drawing conclusions.',
    { ...interval, minHours: integer(0, 1000000), includeGroups: { type: 'boolean' }, order: choice('oldest', 'newest'),
      offset: integer(0, 10000000), limit: integer(1, 25) }, [], awaiting),
  tool('message_context', 'Read a saved WhatsApp message and nearby messages from the same chat in chronological order, default five each side. anchorIndex is zero-based. Continue via read_thread with olderCursor and newest order, or newerCursor and oldest order.',
    { messageId: string(2048, 'Raw WhatsApp message ID or message:<id>.'), before: integer(0, 20), after: integer(0, 20) }, ['messageId'], context),
];

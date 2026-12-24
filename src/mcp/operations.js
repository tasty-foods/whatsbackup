'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { inside } = require('../cloud-io');

// Keep dashboard responses local. In particular, state can contain a pairing QR,
// source sessions have login URLs, and the status queue stores absolute paths.
const object = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const choice = (...values) => ({ type: 'string', enum: values });
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const bool = { type: 'boolean' };
const recordId = { type: 'string', minLength: 1, maxLength: 512, pattern: '\\S', description: 'Library record ID or media:<id>.' };
const rowId = integer(1, Number.MAX_SAFE_INTEGER);
const pageFields = { offset: integer(0, 10000000), limit: integer(1, 30) };
const write = { write: true };
const external = { write: true, openWorld: true };
const change = { ...external, destructive: true };
const tool = (name, description, inputSchema, run, flags) => ({ name, description, inputSchema, run, ...flags });
const get = (ctx, route) => ctx.api('GET', route);
const post = (ctx, route, body = {}) => ctx.api('POST', route, body);
const mediaKey = id => id.replace(/^media:/, '');

// Explicit scalar allowlists even for nested objects. Never forward exceptions,
// log text, full configs, filesystem locations or arbitrary source metadata.
function pick(row, keys) {
  const out = {};
  for (const key of keys.split(' ')) {
    const value = row?.[key];
    if (value === null || typeof value === 'boolean' || Number.isFinite(value)) out[key] = value;
    if (typeof value === 'string' && !/(?:[A-Za-z]:[\\/]|\\\\|^\/|file:|\bBearer\s+\S+|\bsk-[\w-]{8,})/i.test(value)) out[key] = value.slice(0, 700);
  }
  return out;
}

function page(rows, { offset = 0, limit = 15 }, project) {
  const items = rows.slice(offset, offset + limit).map(project);
  return { total: rows.length, offset, items, nextOffset: offset + items.length < rows.length ? offset + items.length : null };
}

function result(row, extra = '') {
  return { ok: row.ok !== false && !row.error, ...pick(row, 'started alreadyRunning running pending cancelled ' + extra) };
}

async function overview({ includeStorage, includePerformance }, ctx) {
  const [s, h] = await Promise.all([get(ctx, '/api/state'), get(ctx, '/api/health')]);
  const out = {
    ...pick(s, 'version startedAt cloudConfigured cloudAvailable conversationsEnabled'),
    settingsUnreadable: !!h.settingsUnreadable,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    library: pick(s.counts, 'images videos total'),
    conversations: pick(s.conversations, 'messages chats'),
    whatsapp: { ...pick(h.link, 'status since needsRelink disabled phoneState phoneStateSince'), hasError: !!h.lastError },
    capture: pick(h.health, 'ok consecutiveFailures silentMisses totalCaptured lastCaptureAt lastErrorAt storageOk lastStorageErrorAt'),
    index: pick(h.indexHealth, 'ok records damagedLines loadFailed'),
    database: pick(h.databaseHealth, 'ok lastErrorAt'),
    historyImport: { ...pick(s.backfill, 'running saved skipped messages doneChats totalChats startedAt finishedAt lastImportAt cancelled'), hasError: !!s.backfill?.error },
    sync: { ...pick(s.sync, 'running chats done newMessages newMedia gaps contacts startedAt finishedAt lastAt'), hasError: !!s.sync?.lastError },
  };
  if (includeStorage) {
    const storage = await get(ctx, '/api/storage');
    out.storage = { totalBytes: Number(storage.total) };
    for (const kind of ['images', 'files', 'videos', 'data']) out.storage[kind] = pick(storage[kind], 'bytes files');
  }
  if (includePerformance) {
    out.performance = pick(await get(ctx, '/api/performance'), 'engineMemoryMB pcFreeMemoryMB pcTotalMemoryMB loopP95Ms loopMaxMs uptimeSeconds');
  }
  return out;
}

const sources = {
  chatgpt: ['/api/chatgpt/state', '/api/chatgpt/scan', '/api/chatgpt/cancel'],
  gemini: ['/api/gemini/state', '/api/gemini/scan', '/api/gemini/cancel'],
  googlephotos: ['/api/google-photos/state', '/api/google-photos/scan', '/api/google-photos/cancel'],
  googlephotos_picker: ['/api/google-photos/picker/state', '/api/google-photos/picker/import', '/api/google-photos/picker/cancel'],
  ...Object.fromEntries(['googledrive','dropbox','pcloud','photofolder'].map(source => [source, ['state','sync','cancel'].map(action => '/api/drives/' + source + '/' + action)])),
  gmail: ['/api/gmail/state', '/api/gmail/sync', '/api/gmail/cancel'],
};
const runFields = 'phase at finishedAt messages conversations of total images videos saved skipped failed duplicates unchanged ignored waitingUntil cancelled complete selected processed knownFailures';
const phoneFields = 'available enabled running total saved skipped failed lastCheck';

async function sourceStatus(_, ctx) {
  const summary = await get(ctx, '/api/sources/summary');
  const counts = {};
  for (const name of ['whatsapp', 'chatgpt', 'gemini', 'googlephotos', 'gmail', 'keyphone', 'pcloud', 'googledrive', 'dropbox']) {
    counts[name] = pick(summary[name], 'count bytes shared images');
  }
  const imports = { keyphone: pick(await get(ctx, '/api/keyphone/import'), phoneFields) };
  await Promise.all(Object.entries(sources).map(async ([name, [route]]) => {
    const s = await get(ctx, route);
    imports[name] = {
      ...pick(s, 'linked busy stopping status enabled configured lastScanAt nextScanAt hasSavedSession connectionVerified needsReconnect hasSavedConnection retrying needsSignIn scanHours syncMinutes resumable skippedEmails'),
      hasError: !!s.lastError,
      progress: s.progress ? pick(s.progress, runFields) : null,
      lastRun: s.lastRun ? pick(s.lastRun, runFields) : null,
    };
    if (s.session) imports[name].selection = pick(s.session, 'ready expiresAt');
  }));
  return { counts, imports };
}

async function runImport({ source, action }, ctx) {
  if (source === 'keyphone') {
    if (action !== 'start') throw ctx.fail('Phone supports a photo rescan only.');
    // Check and trigger synchronously. A delayed POST with enabled:true could
    // otherwise override the owner's decision to turn photo import off.
    const phone = require('../keyphone-import');
    const state = phone.status();
    if (!state.available || !state.enabled) throw ctx.fail('Enable Phone photo import in WhatsBackUp on this PC first.');
    return pick(phone.configure(true), phoneFields);
  }
  const [status, start, cancel] = sources[source];
  const state = await get(ctx, status);
  if (action === 'cancel') {
    if (!state.busy || state.status !== 'scanning') throw ctx.fail('No import is running for this source.');
    return result(await post(ctx, cancel));
  }
  if (state.busy) throw ctx.fail('The source is busy. Check source_status before retrying.');
  if (!state.linked && !(source === 'googlephotos' && state.hasSavedSession)) throw ctx.fail('Connect this source in WhatsBackUp first.');
  if (action === 'retry_skipped') {
    if (source !== 'gmail') throw ctx.fail('Only Gmail supports retry_skipped.');
    return result(await post(ctx, '/api/gmail/retry-skipped'), 'count');
  }
  if (source === 'googlephotos_picker' && !state.session?.ready) throw ctx.fail('Finish choosing photos on the PC first.');
  return result(await post(ctx, start));
}

async function syncWhatsApp({ action, chatId, limit }, ctx) {
  if (chatId !== undefined && action !== 'chat') throw ctx.fail('Use action chat to sync only one chat.');
  if (limit !== undefined && !['chat', 'history'].includes(action)) throw ctx.fail('Only chat and history take a message limit.');
  switch (action) {
    case 'chat':
      if (!chatId || (limit && limit > 1000)) throw ctx.fail('Provide a chatId and at most 1,000 messages for a single chat.');
      return result(await post(ctx, '/api/chats/sync', { chatId: chatId.replace(/^chat:/, ''), limit: limit ?? 200 }), 'chats newMessages newMedia gaps');
    case 'catch_up': return result(await post(ctx, '/api/chats/sync'), 'chats newMessages newMedia gaps');
    case 'history': return result(await post(ctx, '/api/backfill', limit ? { limit } : {}));
    case 'stop_history': return result(await post(ctx, '/api/backfill/cancel'));
    case 'contacts': return result(await post(ctx, '/api/contacts/sync'), 'names');
    case 'repair_names': return result(await post(ctx, '/api/chats/repair-names'), 'checked fixed');
    case 'reconnect': return result(await post(ctx, '/api/reconnect'));
  }
}

async function backupStatus(args, ctx) {
  const [progress, archive, organizer] = await Promise.all([
    get(ctx, '/api/backup/progress'), get(ctx, '/api/archive-backup'), get(ctx, '/api/backup/organize/status'),
  ]);
  const out = {
    media: { ...pick(progress, 'running done total copied failed bytes startedAt finishedAt'), hasError: !!progress.lastError },
    archive: { ...pick(archive, 'enabled configured running lastAt bytes'), hasError: !!archive.lastError },
    organization: pick(organizer, 'running done total failed cancelled canUndo'),
  };
  if (args.verify || args.listMissing) {
    const report = await get(ctx, args.listMissing ? '/api/backup/status?ids=1' : '/api/backup/status?ids=0');
    out.coverage = pick(report, 'configured available onCloud onlyHere unknown total');
    if (report.configured && !report.available) out.coverage.warning = 'Drive unavailable. Counts reflect previously checked files only. Unchecked files are unknown.';
    for (const kind of ['image', 'video', 'file']) {
      if (report.byKind?.[kind]) out.coverage[kind] = pick(report.byKind[kind], 'total onCloud unknown');
    }
    if (args.listMissing) out.onlyHereIds = page(report.onlyHereIds, args, id => pick({ id }, 'id').id);
  }
  return out;
}

async function runBackup({ target }, ctx) {
  if (target === 'media') return result(await post(ctx, '/api/backup/sweep'));
  // The local Copy now button can make a one-off copy without daily
  // backups enabled. Remote actions must respect both opt-in and size guards.
  const archive = require('../archive-backup');
  const state = archive.status();
  if (!state.enabled || !state.configured) throw ctx.fail('Enable conversation backups to a cloud folder on this PC first.');
  return result(await archive.run({ force: false, reason: 'mcp' }), 'at bytes files');
}

async function organize({ action, layout, previewId }, ctx) {
  if (action === 'stop') return result(await post(ctx, '/api/backup/organize/stop'));
  if (action === 'undo') return result(await post(ctx, '/api/backup/organize/undo'));
  if (!layout) throw ctx.fail('Choose a cloud folder layout.');
  if (action === 'preview') {
    const preview = await post(ctx, '/api/backup/organize/preview', { layout });
    return { layout, ...pick(preview, 'previewId count bytes conflicts') };
  }
  if (!previewId) throw ctx.fail('Preview the layout first and use its previewId within 15 minutes.');
  return result(await post(ctx, '/api/backup/organize/start', { layout, previewId }));
}

const scanInfo = data => pick(data, 'running phase processed total records bytesRead cached failed missing sharedRecords cancelled startedAt finishedAt');
const categories = ['duplicate', 'duplicate-elsewhere', 'tiny', 'iterations', 'burst', 'sticker'];

async function cleanupReview(args, ctx) {
  if (args.view === 'scan') return scanInfo(await get(ctx, '/api/cleanup/exact'));
  if (args.view === 'set_aside') {
    const list = await get(ctx, '/api/cleanup/list');
    // Only the identifiers and recovery metadata needed to select a restore.
    return { bytes: Number(list.bytes), ...page(list.items, args, row => pick(row, 'id kind bytes physicalBytes at')) };
  }
  const report = await get(ctx, '/api/cleanup/suggest');
  const groups = report.groups.filter(group => categories.includes(group.reason));
  const out = {
    ...pick(report, 'totalBytes totalCount library'), scan: scanInfo(report.exactScan),
    groups: groups.map(group => pick(group, 'reason label detail sure count bytes')),
  };
  if (args.category) {
    const selected = groups.find(group => group.reason === args.category);
    out.candidates = page(selected?.items || [], args, row => ({
      ...pick(row, 'id ts kind source bytes exact elsewhere chat'), keep: row.keep ? pick(row.keep, 'id') : null,
    }));
  }
  return out;
}

async function cleanupFiles({ action, ids }, ctx) {
  ids = ids.map(mediaKey);
  if (new Set(ids).size !== ids.length || ids.some(id => !id.trim() || /^keyphone-/i.test(id))) {
    throw ctx.fail('Choose distinct Library items. Local phone previews are unavailable.');
  }
  const outcome = action === 'restore'
    ? await post(ctx, '/api/cleanup/restore', { ids })
    : await post(ctx, '/api/cleanup/quarantine', { ids, reason: 'Selected in ChatGPT' });
  const failedIds = (outcome.failed || []).map(row => row.id).filter(id => ids.includes(id));
  return { ...result(outcome, 'moved restored'), failedIds, complete: outcome.ok === true && !failedIds.length };
}

async function maintenance({ task, action }, ctx) {
  const route = task === 'document_names' ? '/api/maintenance/fix-doc-names' : '/api/maintenance/refile-sent';
  const report = await post(ctx, route, { dryRun: action === 'preview' });
  return pick(report, 'dryRun found renamed cloudRenamed moved chats');
}

const preferences = {
  uiTheme: choice('dark', 'amethyst', 'cobalt', 'copper', 'light', 'system'), uiLayout: choice('grid', 'masonry', 'list'),
  uiDensity: choice('comfortable', 'compact'), uiStartView: choice('search', 'overview', 'media', 'convo'),
  uiReduceMotion: bool, uiVideoPreview: bool, uiShowCaptions: bool,
  performanceMode: choice('quiet', 'balanced', 'fast'), notifyOnProblem: bool,
  notifyArrivals: bool, notifyMessages: bool, notifyBackups: bool, notifySources: bool, notifyTasks: bool, notifyUpdates: bool, notifyStatus: bool,
};
const editable = Object.keys(preferences);
const readOnly = 'cloudLayout mirrorImages captureImages captureVideos captureVoice captureAudio captureDocuments captureStickers captureSent captureReceived captureGroups captureConversations backupConversations backfillLimit autoImportHours keyphoneImport aiEnabled aiPaused aiTranscribeAudio chatgptUploads chatgptGenerated chatgptSearchChats statusEnabled statusConsent statusPaused statusDryRun statusMaxPerDay statusMinGapMin statusCatchupMin statusQuietFrom statusQuietTo';

async function setPreferences(args, ctx) {
  const patch = {};
  for (const key of editable) if (Object.hasOwn(args, key)) patch[key] = args[key];
  if (!Object.keys(patch).length || Object.keys(patch).length !== Object.keys(args).length) throw ctx.fail('Choose one or more supported desktop preferences.');
  const response = await post(ctx, '/api/settings', patch);
  return { ok: !!response.ok && !response.rejected?.length, settings: pick(response.settings, editable.join(' ')) };
}

async function statusStudio(args, ctx) {
  const summary = await get(ctx, '/api/status/summary');
  const out = {
    ...pick(summary, 'enabled consent paused dryRun postsToday lastPostAt'),
    health: pick(summary.health, 'ok consecutiveFailures lastOkAt lastErrorAt'),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
  if (args.view === 'queue' || args.view === 'history') {
    const rows = await get(ctx, args.view === 'queue' ? '/api/status/queue' : '/api/status/history');
    out[args.view] = page(rows, args, row => ({
      ...pick(row, 'id type record_id template position created_at failed_at at slot_id source ok dry caption'),
      ...(row.type === 'text' ? pick(row, 'body') : {}),
    }));
  } else {
    out.slots = page(summary.slots, args, slot => pick(slot, 'id kind at weekday every_hours source enabled next_run_at last_run_at'));
  }
  return out;
}

async function checkStatusMode(mode, ctx) {
  const s = await get(ctx, '/api/status/summary');
  if (s.enabled !== true || s.consent !== true) throw ctx.fail('Enable Status Studio and accept its notice locally first.');
  if (s.dryRun !== (mode === 'dry_run')) throw ctx.fail('Status Studio mode does not match. Check status_studio and confirm the current mode.');
  return s;
}

async function checkStatusMedia(id, ctx) {
  const store = require('../store');
  const rec = store.get(id);
  const unavailable = () => ctx.fail('Choose an available photo or video in the Library.');
  if (!require('./archive').visible(rec) || !['image', 'video'].includes(rec.kind) ||
      typeof rec.filename !== 'string' || !rec.filename || /[\\/:\0]|[. ]$/.test(rec.filename)) throw unavailable();
  const cfg = require('../config');
  const file = await require('../backup').localPathFor(rec);
  if (!file || ![cfg.MEDIA_ROOT, cfg.CLOUD_ROOT].some(root => root && inside(root, file))) throw unavailable();
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || path.relative(file, await fs.realpath(file))) throw unavailable();
  // Dashboard retries reuse the original caption, even if a new one was
  // supplied. Require removal first so an unapproved caption cannot go out.
  const queue = await get(ctx, '/api/status/queue');
  if (queue.some(item => item.type === rec.kind && (item.record_id === id || item.body === file))) {
    throw ctx.fail('This file is already in the queue or awaiting review. Check status_studio before changing it.');
  }
}

async function queueStatus({ mode, text, template, recordId, caption }, ctx) {
  if (recordId ? text != null || template != null : !text?.trim() || caption != null) {
    throw ctx.fail('Supply exactly one text with optional template, or a Library recordId with optional caption.');
  }
  if (text?.length > 700 || caption?.length > 700) throw ctx.fail('A status or caption can hold up to 700 UTF-16 code units.');
  if (recordId) {
    recordId = mediaKey(recordId);
    await checkStatusMedia(recordId, ctx);
  }
  await checkStatusMode(mode, ctx);
  const item = recordId ? { recordId, caption: caption || '' } : { text, template: template || 'gradient' };
  return { mode, ...result(await post(ctx, '/api/status/queue', item), 'id already') };
}

async function scheduleStatus({ mode, kind, at, weekday, everyHours, id }, ctx) {
  if ((kind === 'interval') !== (everyHours !== undefined) || (kind !== 'interval') !== (at !== undefined) ||
      (kind === 'weekly') !== (weekday !== undefined)) {
    throw ctx.fail('Daily needs at, weekly needs at and weekday, and interval needs everyHours alone.');
  }
  const s = await checkStatusMode(mode, ctx);
  if (id && !s.slots.some(slot => slot.id === id && slot.source === 'queue')) throw ctx.fail('Only existing queue slots can be rescheduled.');
  const slot = { kind, at: at ?? null, weekday: weekday ?? null, every_hours: everyHours ?? null, source: 'queue', enabled: true };
  if (id) slot.id = id;
  return { mode, ...result(await post(ctx, '/api/status/slots', slot), 'id') };
}

async function manageStatus({ action, id, ids }, ctx) {
  if ((action === 'reorder') !== (ids != null) || (!['pause', 'reorder'].includes(action)) !== (id != null)) {
    throw ctx.fail('Use ids only for reorder, no IDs for pause, and one id for all other actions.');
  }
  if (action === 'pause') return result(await post(ctx, '/api/settings', { statusPaused: true }));
  if (action === 'reorder') {
    const queue = await get(ctx, '/api/status/queue');
    const order = new Set(ids);
    if (order.size !== ids.length || order.size !== queue.length || queue.some(row => !order.has(row.id))) {
      throw ctx.fail('Read the queue again and include every current queue ID exactly once.');
    }
    return result(await post(ctx, '/api/status/queue/reorder', { ids }));
  }
  const rows = await get(ctx, action === 'remove_item' ? '/api/status/queue' : '/api/status/slots');
  if (!rows.some(row => row.id === id)) throw ctx.fail('That item or slot is no longer available.');
  if (action === 'remove_item') return result(await post(ctx, '/api/status/queue/delete', { id }));
  if (action === 'remove_slot') return result(await post(ctx, '/api/status/slots/delete', { id }));
  return result(await post(ctx, '/api/status/slots', { id, enabled: false }), 'id');
}

const mode = { ...choice('dry_run', 'live'), description: 'Must match the current desktop mode. Dry-run items remain queued and can post if the owner switches to live later.' };
const statusText = { type: 'string', minLength: 1, maxLength: 700 };

module.exports = [
  tool('app_overview', 'Check WhatsBackUp version, WhatsApp connection, capture and database health, counts, gaps and import progress. Optionally measure storage and performance. Times are Unix milliseconds.',
    object({ includeStorage: bool, includePerformance: bool }), overview),
  tool('source_status', 'Show archive counts and bytes by source, connected importers, schedules, last runs, progress and Phone photo import. No private phone backups or sign-in links.',
    object(), sourceStatus),
  tool('run_import', 'Start or cancel an import from a linked source using existing cloud and AI settings. Phone start only rescans already-enabled photo imports. Google picker requires a completed selection. Only Gmail supports retry_skipped. Check source_status for completion.',
    object({ source: choice(...Object.keys(sources), 'keyphone'), action: choice('start', 'cancel', 'retry_skipped') }, ['source', 'action']), runImport, external),
  tool('whatsapp_sync', 'Sync recent activity in all changed chats (catch_up) or one chat by chatId (chat). History imports up to limit messages per chat across WhatsApp. Also stop history, sync contacts, repair unknown names or reconnect. Check app_overview for progress.',
    object({
      action: choice('catch_up', 'chat', 'history', 'stop_history', 'contacts', 'repair_names', 'reconnect'),
      chatId: { type: 'string', maxLength: 128, pattern: '^(chat:)?[0-9]+(-[0-9]+)?@(c\\.us|g\\.us|lid)$' },
      limit: { ...integer(20, 100000), description: 'Per chat. Single chat maximum 1000, default 200. History defaults to the desktop preference.' },
    }, ['action']), syncWhatsApp, external),
  tool('backup_status', 'Read progress for media, conversation backups and cloud organization. verify checks coverage using the app cache. listMissing includes paged raw Library IDs with no known copy. Offline answers may be stale.',
    object({ verify: bool, listMissing: bool, ...pageFields }), backupStatus),
  tool('run_backup', 'Run a media sweep to the configured cloud folder or copy the conversations, contacts, index and labels if conversation backup is already enabled. Use backup_status to check results.',
    object({ target: choice('media', 'conversations') }, ['target']), runBackup, external),
  tool('organize_cloud', 'Preview cloud folder moves first. Start with the same layout and previewId to move existing files and set the future layout. Stop pauses further moves. Undo restores journaled moves, leaving the configured layout unchanged.',
    object({
      action: choice('preview', 'start', 'stop', 'undo'), layout: choice('content', 'flat', 'source-date'),
      previewId: { type: 'string', pattern: '^[a-f0-9-]{36}$' },
    }, ['action']), organize, change),
  tool('cleanup_review', 'Read scan progress, review cleanup suggestions by category, or list items set aside for restoration. Duplicate-elsewhere removes a copy from a different chat or source. Other suggestions may be unique files.',
    object({ view: choice('scan', 'suggestions', 'set_aside'), category: choice(...categories), ...pageFields }, ['view']), cleanupReview),
  tool('cleanup_scan', 'Start or stop checking exact duplicate files. Does not move files. Check cleanup_review for progress and suggested copies.',
    object({ action: choice('start', 'stop') }, ['action']), async ({ action }, ctx) =>
      result(await post(ctx, action === 'start' ? '/api/cleanup/exact/scan' : '/api/cleanup/exact/stop')), write),
  tool('cleanup_files', 'Move selected Library IDs and their configured cloud copies into reversible quarantine, or restore them. Review the items first. Check failedIds for skipped files. No permanent deletion.',
    object({ action: choice('set_aside', 'restore'), ids: { type: 'array', items: recordId, uniqueItems: true, minItems: 1, maxItems: 50 } }, ['action', 'ids']), cleanupFiles, change),
  tool('archive_maintenance', 'Preview or apply repairs to incorrect document extensions (including cloud copies) or misfiled sent messages. Preview counts before applying.',
    object({ task: choice('document_names', 'refile_sent'), action: choice('preview', 'apply') }, ['task', 'action']), maintenance, change),
  tool('preferences', 'Read display preferences, capture settings, import limits and status posting safeguards. Paths, account details, secret values and custom prompts are omitted.',
    object(), async (_, ctx) => {
      const { settings } = await get(ctx, '/api/settings');
      return { editable: pick(settings, editable.join(' ')), readOnly: pick(settings, readOnly) };
    }),
  tool('update_preferences', 'Change desktop display, performance or problem notification preferences only.',
    { ...object(preferences), minProperties: 1 }, setPreferences, write),
  tool('status_studio', 'Check WhatsApp Status Studio mode and schedule slots, queued posts or the last 80 history entries. Dry runs do not publish. Times use the PC timezone. Use preferences for posting limits.',
    object({ view: choice('slots', 'queue', 'history'), ...pageFields }, ['view']), statusStudio),
  tool('queue_status', 'Queue text or one Library image/video for scheduled WhatsApp Status publication. Confirm the audience and exact content. A live queue may post at the next slot. Dry-run items remain queued.',
    object({ mode, text: statusText, template: choice('native', 'gradient', 'night', 'paper', 'bold'), recordId, caption: statusText }, ['mode']), queueStatus, change),
  tool('schedule_status', 'Create or reschedule an enabled slot for WhatsApp Status queue publication. Daily and weekly use local HH:MM with up to three minutes of jitter. Sunday is 0. Interval takes everyHours alone. Check the queue and audience before scheduling.',
    object({
      mode, id: rowId, kind: choice('daily', 'weekly', 'interval'), at: { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' },
      weekday: integer(0, 6), everyHours: integer(1, 168),
    }, ['mode', 'kind']), scheduleStatus, change),
  tool('manage_status', 'Pause Status Studio, disable or remove a slot by id, remove a queued item by id, or reorder all queue ids. Removing or reordering changes what can post next. No change to consent or dry-run mode.',
    object({
      action: choice('pause', 'disable_slot', 'remove_slot', 'remove_item', 'reorder'), id: rowId,
      ids: { type: 'array', items: rowId, minItems: 1, maxItems: 500, uniqueItems: true },
    }, ['action']), manageStatus, change),
];

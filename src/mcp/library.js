'use strict';

// Operate on the running engine's archive. A dashboard record ID is never
// a file name or a URL, and an imported phone picture has a normal Library ID.
// These tools never access the separate phone catalogue or SMS.
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { inside } = require('../cloud-io');
const { visible: visibleRecord, visibleMessage } = require('./archive');

const object = (properties = {}, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const oneOf = (...values) => ({ type: 'string', enum: values });
const string = maxLength => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S' });
const id = string(506);
const ids = { type: 'array', items: id, minItems: 1, maxItems: 50, uniqueItems: true };
const name = string(60);
const date = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const page = { limit: { type: 'integer', minimum: 1, maximum: 25 }, offset: { type: 'integer', minimum: 0, maximum: 1000000 } };
const groupKind = oneOf('media', 'chat', 'topic');
const filters = object({
  q: string(300), contentScope: oneOf('all', 'content', 'names'),
  source: oneOf('whatsapp', 'keyphone', 'gmail', 'googlephotos', 'chatgpt', 'gemini', 'googledrive', 'dropbox', 'pcloud'),
  kind: oneOf('photos', 'videos', 'files'), fileType: oneOf('pdf', 'sheets', 'text', 'audio', 'other'),
  exact: oneOf('image', 'video', 'document', 'voice', 'audio', 'sticker'),
  dir: oneOf('in', 'out'), album: string(100), project: string(100), tag: string(100),
  from: date, to: date, favorite: { type: 'boolean' }, backup: oneOf('cloud', 'local'),
  final: oneOf('kept', 'suggested'), sort: oneOf('new', 'old', 'big', 'small', 'name', 'chat', 'match'),
});

const read = (name, description, inputSchema, run) => ({ name, description, inputSchema, run });
const write = (...args) => ({ ...read(...args), write: true });
const external = (...args) => ({ ...write(...args), openWorld: true });
const destructive = (...args) => ({ ...write(...args), destructive: true });

function paginate(items, { offset = 0, limit = 10 }, project) {
  const rows = items.slice(offset, offset + limit).map(project);
  return { total: items.length, nextOffset: offset + rows.length < items.length ? offset + rows.length : null, items: rows };
}

// Project by field, including nested data. Never pass on engine errors,
// file locations, download links, or provider responses wholesale.
const text = (value, cap = 240) => typeof value === 'string' ? value.slice(0, cap)
  .replace(/(?:\b(?:https?|file):\/\/|[a-z]:[\\/]|\\\\)\S*/gi, '[location]')
  .replace(/\b(?:sk-[\w-]{8,}|Bearer\s+\S+)/gi, '[redacted]') : '';
const fields = (row, keys) => {
  const out = {};
  for (const key of keys.split(' ')) {
    const value = row?.[key];
    if (typeof value === 'string') out[key] = text(value, 300);
    else if (typeof value === 'boolean' || Number.isFinite(value) || value === null) out[key] = value;
  }
  return out;
};
const raw = (value, kind) => value?.startsWith(kind + ':') ? value.slice(kind.length + 1) : value;
const groups = () => require('../ai/store');
const store = () => require('../store');
function visible(key) {
  const rec = store().get(key);
  return visibleRecord(rec) ? rec : null;
}
function selected(values, ctx) {
  const records = values.map(key => visible(raw(key, 'media')));
  if (records.some(rec => !rec)) throw ctx.fail('Choose items currently in the Library. Only imported phone photos are available.');
  if (new Set(records).size !== records.length) throw ctx.fail('Choose each item once.');
  return records;
}
function chatIdFor(key, ctx) {
  const chatId = raw(key, 'chat');
  if (!require('../messages').listChats().some(c => c.chatId === chatId)) throw ctx.fail('Choose a conversation with archived messages.');
  return chatId;
}
function requireGroup(kind, key, ctx) {
  const group = groups().listGroups(kind).find(g => g.id === raw(key, 'album'));
  if (!group) throw ctx.fail('Choose an existing album, project or theme of this kind.');
  return group;
}
function publicGroup(g) {
  return { id: g.id, ...fields(g, 'name kind description emoji'), pinned: !!g.pinned };
}
function view({ id, name, filters: saved }) {
  return { id, name: text(name, 60), filters: fields(saved, Object.keys(filters.properties).join(' ')) };
}
function activeSet(set) {
  return set && set.status !== 'not_versions' && set.members.length >= 2 && set.members.length <= 6 &&
    set.members.every(visible) && (!set.decidedId || set.members.includes(set.decidedId)) &&
    (!set.suggestedId || set.members.includes(set.suggestedId));
}

const tools = [
  read('preview_media', 'Show a thumbnail of one Library photo, sticker, video or supported document. Use a raw ID or media:<id>. For fine photo detail use inspect_photo if enabled. No local-only phone previews.',
    object({ id }, ['id']), async ({ id }, ctx) => {
      const [rec] = selected([id], ctx);
      if (!['image', 'video', 'document', 'sticker'].includes(rec.kind)) throw ctx.fail('This item has no visual preview.');
      await checkedSource(rec, ctx);
      const image = await ctx.preview(rec.id);
      selected([id], ctx); // The item may have been set aside while its thumbnail was generated.
      return { content: [image] };
    }),

  {
    ...external('inspect_photo', 'Inspect one Library photo at the original saved resolution, including imported phone photos. Use a raw ID or media:<id>. For tiny print, crop the upright original using percentages from the top left, e.g. left 50, top 0, width 50, height 50 for the top right quarter. Metadata is removed. Request only the photo the user wants to inspect.',
      object({ id, crop: object({
        left: { type: 'integer', minimum: 0, maximum: 99 },
        top: { type: 'integer', minimum: 0, maximum: 99 },
        width: { type: 'integer', minimum: 1, maximum: 100 },
        height: { type: 'integer', minimum: 1, maximum: 100 },
      }, ['left', 'top', 'width', 'height']) }, ['id']), inspectPhoto),
    prepareApproval: preparePhoto,
  },

  read('list_saved_views', 'List saved Library filters. Use browse_library with favorite=true to see starred items.',
    object(page), async args => paginate(require('../library').read().views, args, view)),

  write('set_favorites', 'Add or remove stars on up to 50 Library items by raw ID or media:<id>. No files are moved.',
    object({ ids, favorite: { type: 'boolean' } }, ['ids', 'favorite']), async ({ ids, favorite }, ctx) => {
      const keys = selected(ids, ctx).map(rec => rec.id);
      require('../library').favorite(keys, favorite);
      return { favorite, count: keys.length };
    }),

  write('save_view', 'Save a named Library filter in the desktop sidebar. Dates are inclusive local days. Use raw album or project IDs.',
    object({ name, filters: { ...filters, minProperties: 1 } }, ['name', 'filters']), async ({ name, filters }, ctx) => {
      const f = { ...filters };
      if (f.fileType && !f.kind) f.kind = 'files';
      if (f.fileType && f.kind !== 'files') throw ctx.fail('File types only apply to Documents & files.');
      for (const d of [f.from, f.to].filter(Boolean)) {
        if (!Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d) throw ctx.fail('Enter a real calendar date.');
      }
      if (f.from && f.to && f.from > f.to) throw ctx.fail('The end date must be on or after the start date.');
      if (f.album && f.album !== 'unsorted') f.album = requireGroup('media', f.album, ctx).id;
      if (f.project) f.project = requireGroup('chat', f.project, ctx).id;
      const library = require('../library');
      if (library.read().views.length >= 30) throw ctx.fail('Remove a saved view to make room for another.');
      return view(library.saveView(name, f).views.at(-1));
    }),

  destructive('delete_view', 'Remove one saved sidebar view by ID. Its matching files and favourites stay in place.',
    object({ id }, ['id']), async ({ id }, ctx) => {
      const library = require('../library');
      if (!library.read().views.some(v => v.id === id)) throw ctx.fail('This saved view does not exist.');
      library.deleteView(id);
      return { removed: true };
    }),

  read('list_groups', 'List media albums, chat projects or topic themes. Supply groupId to page through visible members instead.',
    object({ kind: groupKind, groupId: id, ...page }, ['kind']), async (args, ctx) => {
      const { kind, groupId } = args;
      const members = key => groups().membersOf(key).filter(m => kind !== 'media' || visible(m.ref_id));
      if (!groupId) return paginate(groups().listGroups(kind), args, g => ({
        ...publicGroup(g), members: kind === 'media' ? members(g.id).length : g.members,
      }));
      const group = requireGroup(kind, groupId, ctx);
      return { group: publicGroup(group), ...paginate(members(group.id), args, m => ({
        id: m.ref_id, kind: m.kind, assignedBy: m.source, fetchId: kind + ':' + m.ref_id,
      })) };
    }),

  destructive('manage_group', 'Create, rename or delete an album (media), project (chat) or theme (topic). Delete clears assignments but keeps the archive. Create needs name, rename needs groupId and name, delete needs only groupId.',
    object({ action: oneOf('create', 'rename', 'delete'), kind: groupKind, groupId: id, name }, ['action', 'kind']),
    async ({ action, kind, groupId, name }, ctx) => {
      const needsId = action !== 'create', needsName = action !== 'delete';
      if (needsId !== !!groupId || needsName !== !!name || name?.length > 60) throw ctx.fail('Supply the fields required for this group action. Names can be up to 60 characters.');
      const group = groupId && requireGroup(kind, groupId, ctx);
      if (action === 'delete') {
        await ctx.api('POST', '/api/ai/group/delete', { id: group.id });
        return { removed: true };
      }
      const clean = name.trim();
      if (groups().listGroups(kind).some(g => g.id !== group?.id && g.name.trim().toLowerCase() === clean.toLowerCase())) {
        throw ctx.fail('A group with this name already exists.');
      }
      const key = group ? group.id : groups().createGroup({ kind, name: clean, pinned: 1 });
      if (group) await ctx.api('POST', '/api/ai/group/rename', { id: key, name: clean });
      return { id: key, kind, name: text(clean, 60) };
    }),

  write('assign_group', 'Move a Library item to a media album, a conversation to a chat project, or a topic to a theme. Use action unfile to remove that assignment. Saved manual placements survive AI sorting.',
    object({ kind: groupKind, id, action: oneOf('move', 'unfile'), groupId: id }, ['kind', 'id', 'action']),
    async ({ action, kind, id, groupId }, ctx) => {
      if ((action === 'move') !== !!groupId) throw ctx.fail('Include groupId only when moving to a group.');
      const destination = groupId ? requireGroup(kind, groupId, ctx).id : null;
      if (kind === 'topic') {
        const key = raw(id, 'topic');
        if (!groups().getTopic(key)) throw ctx.fail('Choose an archived topic.');
        groups().setMember('topic', key, destination || groups().UNFILED, 'user');
      } else {
        const rec = kind === 'media' && selected([id], ctx)[0];
        await ctx.api('POST', '/api/ai/group/assign', {
          kind: rec ? require('../ai/label').kindOf(rec) : 'chat',
          refId: rec ? rec.id : chatIdFor(id, ctx), groupId: destination,
        });
      }
      return { assigned: !!destination, groupId: destination };
    }),

  read('list_topics', 'Browse indexed conversation topics, decisions and keywords. Filter by chat, theme or words. Use fetch with topic:<id> for detail.',
    object({ chatId: id, themeId: id, query: string(150), ...page }), async (args, ctx) => {
      const { chatId, themeId, query } = args;
      const theme = themeId && requireGroup('topic', themeId, ctx);
      const members = theme && new Set(groups().membersOf(theme.id).map(m => m.ref_id));
      const topics = chatId ? groups().topicsOf(raw(chatId, 'chat')).reverse() : groups().allTopics();
      const needle = query?.trim().toLowerCase();
      const matches = topics.filter(t => (!members || members.has(t.id)) && (!needle ||
        [t.title, t.summary, ...t.keywords, ...t.decisions, ...t.people].some(v => String(v).toLowerCase().includes(needle))));
      return paginate(matches, args, t => ({
        id: t.id, chatId: t.chatId, ...fields(t, 'title summary fromTs toTs msgCount'),
        keywords: t.keywords.slice(0, 8).map(v => text(v, 60)), decisions: t.decisions.slice(0, 5).map(v => text(v, 120)),
      }));
    }),

  read('list_finals', 'Compare versions of images or documents and inspect suggestions. Use status marked to see individual files already kept as finals, including standalone items.',
    object({ status: oneOf('marked', 'kept', 'suggested', 'pending', 'dismissed', 'failed'), ...page }), async args => {
      const marks = groups().allFinalMarks().filter(m => visible(m.ref_id));
      if (args.status === 'marked') return paginate(marks, args, m => ({
        id: m.ref_id, setId: m.set_id, keptAt: m.marked_at, localCopyRecorded: !!m.local_path, cloudCopyRecorded: !!m.cloud_path,
      }));
      const kept = new Set(marks.map(m => m.ref_id));
      const sets = groups().listFinalSets(args.status).filter(activeSet);
      return paginate(sets, args, s => ({
        ...fields(s, 'id status kind chat reason confidence'), suggestedId: s.suggestedId, decidedId: s.decidedId,
        members: s.members.map(key => ({ id: key, kept: kept.has(key), ...fields(visible(key), 'ts docName caption') })),
      }));
    }),

  external('choose_final', 'Mark a Library item as final. Copies it to Finals on this PC and the configured cloud folder when available. Supply setId to decide a specific set of versions.',
    object({ id, setId: id }, ['id']), async ({ id, setId }, ctx) => {
      const [rec] = selected([id], ctx);
      const set = setId && groups().getFinalSetById(setId);
      if (setId && (!activeSet(set) || !set.members.includes(rec.id))) throw ctx.fail('Choose a visible member of this set.');
      await checkedSource(rec, ctx);
      const result = await ctx.api('POST', '/api/finals/keep', { refId: rec.id, setId });
      return { kept: !!result.ok, local: !!result.local, cloud: !!result.cloud };
    }),

  write('review_versions', 'Dismiss a suggested set of versions or reopen a dismissed set. Does not delete any files or change which final copies are kept.',
    object({ action: oneOf('dismiss', 'reopen'), setId: id }, ['action', 'setId']), async ({ action, setId }, ctx) => {
      const set = groups().getFinalSetById(setId);
      const dismiss = action === 'dismiss';
      if (!activeSet(set) || set.status !== (dismiss ? 'suggested' : 'dismissed')) throw ctx.fail('Check the current status of this set.');
      await ctx.api('POST', dismiss ? '/api/finals/dismiss' : '/api/finals/reopen', { setId });
      return { status: dismiss ? 'dismissed' : 'suggested' };
    }),

  read('ai_status', 'Read AI and local document progress, coverage, permissions and monthly budget. Set estimate=true for a full-pass cost estimate in USD including separate audio costs. Set issues=true for recent failed or skipped IDs.',
    object({ estimate: { type: 'boolean' }, issues: { type: 'boolean' } }), async (args, ctx) => {
      const s = await ctx.api('GET', '/api/ai/status');
      const out = {
        ...fields(s, 'enabled configured consent paused running phase outcome provider mode done total failed skipped topics embeddings finals analyseImages analyseChats analyseVideos analyseDocuments transcribeAudio sendDocumentText spendThisMonth budget budgetUsed'),
        yiddishToolsConfigured: require('../ai').hasYiddishToolsKey(),
        capabilities: fields(s.capabilities, 'vision audio embeddings'),
        jobs: fields(s.jobs, 'queued done error skipped parked'),
        localDocuments: fields(s.localDocuments, 'running done total failed'),
        coverage: Object.fromEntries(['images', 'videos', 'documents', 'audio', 'chats'].map(kind =>
          [kind, fields(s.coverage?.[kind], 'count labelled todo')])),
      };
      if (args.estimate) {
        const estimate = await ctx.api('GET', '/api/ai/estimate');
        out.estimate = { ...fields(estimate, 'cost costKnown audioCost audioSeconds audioUnavailable embeddingsUnavailable'),
          todo: fields(estimate.todo, 'images videos documents audio chats topicWindows embeddings finals') };
      }
      if (args.issues) {
        const issues = await ctx.api('GET', '/api/content/issues');
        out.issues = issues.filter(r => visible(r.ref_id)).slice(0, 25)
          .map(r => ({ id: r.ref_id, ...fields(r, 'state type') }));
      }
      return out;
    }),

  external('run_ai', 'Start an AI job with existing permissions. May send data to providers and incur charges. Use selection for up to 50 IDs, yiddish for one voice note via Yiddish Tools. Other jobs apply archive-wide. Versions may also queue vectors and resume pending jobs. Check ai_status first.',
    object({
      job: oneOf('selection', 'yiddish', 'index', 'vectors', 'arrange', 'versions', 'full'),
      ids: { ...ids, description: 'Required only for selection and yiddish.' },
    }, ['job']), async ({ job, ids }, ctx) => {
      const scoped = job === 'selection' || job === 'yiddish';
      if (scoped !== !!ids) throw ctx.fail('Use IDs only with selection or yiddish, and always supply them for these jobs.');
      const s = await checkAI(ctx);
      if (s.running || s.localDocuments?.running) throw ctx.fail('Wait for the current indexing job to finish.');
      if (job === 'versions') {
        if (!s.finals) throw ctx.fail('Version detection is switched off on this PC.');
        // The dashboard also queues missing vectors (and kicks existing work).
        const result = await ctx.api('POST', '/api/finals/detect', {});
        return fields(result, 'ok queued running');
      }
      if (job === 'vectors' && (!s.embeddings || !s.capabilities.embeddings)) throw ctx.fail('Search by meaning is unavailable in your AI settings.');
      const body = { arrangeOnly: job === 'arrange', indexOnly: job === 'index', vectorsOnly: job === 'vectors' };
      if (scoped) {
        const records = selected(ids, ctx);
        const allowed = { image: s.analyseImages, video: s.analyseVideos, document: s.analyseDocuments, audio: s.transcribeAudio && s.capabilities.audio };
        for (const rec of records) {
          checkFilename(rec, ctx);
          if (rec.kind === 'sticker' || !allowed[require('../ai/label').kindOf(rec)]) {
            throw ctx.fail('This selection includes an unsupported type or one switched off in AI settings.');
          }
        }
        if (job === 'yiddish') {
          if (records.length !== 1 || records[0].kind !== 'voice') throw ctx.fail('Choose one archived voice note.');
          if (!require('../ai').hasYiddishToolsKey()) throw ctx.fail('Configure Yiddish Tools on this PC first.');
          body.asYiddish = true;
        }
        body.ids = records.map(r => r.id);
      }
      return jobResult(await ctx.api('POST', '/api/ai/run', body), ctx);
    }),

  write('pause_ai', 'Pause active or queued AI processing after the current item. Resumption is a desktop action.',
    object(), async (_, ctx) => jobResult(await ctx.api('POST', '/api/ai/cancel', {}), ctx)),

  write('index_documents', 'Read unindexed document text locally without a paid AI request. Scans may still need AI. Check ai_status for progress.',
    object(), async (_, ctx) => jobResult(await ctx.api('POST', '/api/content/read-documents', {}), ctx)),

  external('ask_archive_ai', 'Run WhatsBackUp Ask anything with the configured AI. Can send a query and archive excerpts to providers and incur charges. Returns an answer when available plus sources and matches. Prefer search for local lookup.',
    object({ query: string(500) }, ['query']), async ({ query }, ctx) => {
      await checkAI(ctx);
      const result = await ctx.api('POST', '/api/find', { q: query, ai: true, check: true });
      const hits = Object.values(result.groups).flat();
      const byId = new Map(hits.map(h => [h.key, h]));
      const best = new Map(result.best.map(h => [h.key, text(h.why, 180)]));
      const first = [...new Set([...result.sources, ...best.keys(), ...result.top, ...byId.keys()])].slice(0, 30);
      // The app may have set more files aside during the provider call.
      for (const key of first) {
        if ((key.startsWith('media:') && !visible(raw(key, 'media'))) ||
            (key.startsWith('message:') && !visibleMessage(require('../messages').getById(raw(key, 'message'))))) {
          throw ctx.fail('The visible archive changed during search. Please retry.');
        }
      }
      return {
        aiUsed: !!result.ai.used, answer: text(result.answer, 4000), ...fields(result, 'stage cost total'),
        notices: result.notices.map(n => text(n.code, 40)).slice(0, 5),
        matches: first.map(key => ({
          id: key, source: result.sources.includes(key), why: best.get(key),
          ...fields(byId.get(key), 'type ts chat title snippet page seconds'),
        })),
      };
    }),

  write('export_local', 'Save up to 50 selected Library files (512 MiB total) as a ZIP, or one saved conversation as JSON Lines in WhatsBackUp’s local data/exports folder. Supply either ids or chatId. Returns a filename and counts only.',
    object({ ids, chatId: id }), exportLocal),
];

async function checkAI(ctx) {
  const s = await ctx.api('GET', '/api/ai/status');
  if (!s.enabled || !s.consent || !s.configured) throw ctx.fail('Configure and approve AI on this PC first.');
  if (s.paused) throw ctx.fail('AI is paused. Resume it in WhatsBackUp first.');
  if (s.budget && s.budgetUsed >= s.budget) throw ctx.fail('The monthly AI budget is used up.');
  return s;
}
function jobResult(result, ctx) {
  if (!result.ok) throw ctx.fail('Could not start or change indexing. Check AI & search on this PC.');
  return fields(result, 'ok started alreadyRunning idle');
}

function checkFilename(rec, ctx) {
  if (typeof rec.filename !== 'string' || !rec.filename || /[\\/:\0]|[. ]$/.test(rec.filename)) {
    throw ctx.fail('This file is unavailable.');
  }
}

async function checkedSource(rec, ctx) {
  checkFilename(rec, ctx);
  const cfg = require('../config');
  const file = await require('../backup').localPathFor(rec);
  if (!file || ![cfg.MEDIA_ROOT, cfg.CLOUD_ROOT].some(root => root && inside(root, file))) throw ctx.fail('A file is missing or outside the archive.');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || path.relative(file, await fs.realpath(file))) throw ctx.fail('Only regular, unlinked Library files are available.');
  if (visible(rec.id) !== rec) throw ctx.fail('This file is no longer available.');
  return { file, stat };
}

async function preparePhoto({ id, crop }, ctx) {
  if (crop && (crop.left + crop.width > 100 || crop.top + crop.height > 100))
    throw ctx.fail('The crop must fit within 100% of the upright photo.');
  const [rec] = selected([id], ctx);
  if (rec.kind !== 'image' && !(rec.kind === 'document' && require('../../public/preview-format').of(rec) === 'image'))
    throw ctx.fail('Choose a saved Library photo or an image attachment.');
  const { file, stat } = await checkedSource(rec, ctx);
  if (!stat.size || stat.size > 96 * 1024 * 1024) throw ctx.fail('Choose a non-empty photo up to 96 MiB.');
  const label = text(path.basename(rec.originalFilename || rec.docName || rec.filename), 180)
    .replace(/[\x00-\x1f\x7f\u2028-\u202e\u2066-\u2069]/g, ' ');
  const area = crop ? 'a full-resolution crop (coordinates below are percentages)' : 'the whole photo at full resolution';
  return { rec, file, stat, description: 'Send ' + area + ' to ChatGPT?\n\nPhoto: ' + label +
    '\nCamera and location metadata will be removed. Visible text and faces will remain.' };
}

async function inspectPhoto({ id, crop }, ctx, approved) {
  if (!approved) throw ctx.fail('This photo needs your approval on the PC.');
  const { rec, file, stat } = approved;
  const changed = () => ctx.fail('The selected photo changed. Choose it again before sharing.');
  const verify = async () => {
    if (selected([id], ctx)[0] !== rec) throw changed();
    const current = await checkedSource(rec, ctx);
    if (current.file !== file || !samePhoto(current.stat)) throw changed();
  };
  const samePhoto = info => info.isFile() && info.nlink === 1 &&
    ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(k => info[k] === stat[k]);
  await verify();
  const handle = await fs.open(file, 'r');
  let bytes;
  try {
    if (!samePhoto(await handle.stat())) throw changed();
    bytes = Buffer.alloc(stat.size);
    for (let pos = 0; pos < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, pos, bytes.length - pos, pos);
      if (!bytesRead) throw changed();
      pos += bytesRead;
    }
    if (!samePhoto(await handle.stat())) throw changed();
  } finally { await handle.close(); }
  const result = await require('./photo').renderPhoto(bytes, crop, ctx.fail);
  await verify();
  return result;
}

// Archive backup has a fixed list of inputs and excludes data/exports.
// Also reject a user-configured cloud root enclosing the export location,
// an aliased data folder and any redirected or linked source files.
async function exportDirectory(ctx) {
  const cfg = require('../config');
  const dir = path.join(cfg.DATA_DIR, 'exports');
  const cloud = cfg.CLOUD_ROOT;
  const encloses = root => !path.relative(root, dir) || inside(root, dir);
  const unsafe = () => ctx.fail('Choose a local WhatsBackUp data folder outside the cloud folder before exporting.');
  if (!path.isAbsolute(dir) || dir.startsWith('\\\\') || path.relative(cfg.DATA_DIR, await fs.realpath(cfg.DATA_DIR))) throw unsafe();
  if (cloud && (encloses(cloud) || encloses(await fs.realpath(cloud).catch(() => cloud)))) throw unsafe();
  await fs.mkdir(dir, { recursive: true });
  if ((await fs.lstat(dir)).isSymbolicLink() || path.relative(dir, await fs.realpath(dir))) throw unsafe();
  return dir;
}

async function mediaZip(records, handle, ctx) {
  const keys = records.map(r => r.id);
  let bytes = 0;
  const entries = await require('../media-export').planSelection(keys, {
    getRecord: visible, hiddenIds: store().hiddenIds,
    evidenceFor: require('../cloud-catalog').evidence,
    async pathsFor(rec) {
      const { file, stat } = await checkedSource(rec, ctx);
      bytes += stat.size;
      if (bytes > 512 * 1024 * 1024) throw ctx.fail('Choose a selection of at most 512 MiB.');
      return [file];
    },
  });
  selected(keys, ctx);
  const zip = require('archiver')('zip', { store: true });
  zip.on('warning', err => zip.destroy(err));
  for (const { file, name } of entries) zip.file(file, { name });
  await Promise.all([pipeline(zip, handle.createWriteStream()), zip.finalize()]);
  selected(keys, ctx);
  return { files: entries.length, sourceBytes: bytes };
}

async function exportLocal({ ids, chatId }, ctx) {
  if (!!ids === !!chatId) throw ctx.fail('Choose either one chat or a selection of Library IDs.');
  const records = ids && selected(ids, ctx);
  const key = chatId && chatIdFor(chatId, ctx);
  const dir = await exportDirectory(ctx);
  const filename = 'WhatsBackUp-' + randomUUID() + (ids ? '.zip' : '.jsonl');
  const file = path.join(dir, filename);
  // Exclusive creation avoids overwriting an existing file or following a
  // link. On failure remove only the incomplete file we just created.
  const handle = await fs.open(file, 'wx', 0o600);
  let complete = false;
  try {
    let result;
    if (records) {
      result = await mediaZip(records, handle, ctx);
    } else {
      const messages = require('../messages');
      let cursor, count = 0;
      for (;;) {
        const rows = messages.windowFrom(key, cursor?.ts, cursor?.id, 500);
        if (!rows.length) break;
        cursor = rows.at(-1);
        let chunk = '';
        for (const m of rows) {
          if (!visibleMessage(m)) continue;
          chunk += JSON.stringify({ id: m.id, chat: m.chatName, ts: m.ts, fromMe: !!m.fromMe,
            author: m.authorName || m.author, type: m.type, body: m.body, mediaKind: m.mediaKind }) + '\n';
          count++;
        }
        await handle.writeFile(chunk);
        if (rows.length < 500) break;
      }
      result = { messages: count };
    }
    complete = true;
    return { filename, ...result };
  } finally {
    await handle.close();
    if (!complete) await fs.unlink(file).catch(() => {});
  }
}

module.exports = tools;

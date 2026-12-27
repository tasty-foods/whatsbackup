'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { safeName, mediaKind } = require('./gmail/mime');
const { hashFile, commitAttachment } = require('./gmail/files');
const { create, digestOf } = require('./import-catalog');
const folder = require('./drive-folder');
const sources = { pcloud:'pCloud', googledrive:'Google Drive', dropbox:'Dropbox', photofolder:'Photo folder' };
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const intervals = [0, 5, 15, 30, 60, 360, 1440];
const reserve = 2 * 1024 ** 3;
const message = e => e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'Folder or file unavailable. Check that the drive is mounted.'
  : e.syscall ? 'Could not read or save a file (' + (e.code || 'I/O error') + ').'
  : String(e.message || 'Check the connection and try again.').slice(0, 350);

function createImporter({ source, cfg, store, paths, settings, history, remote, screen, cloudPathsFor, noteNewMedia, nudgeBackup }) {
  if (!Object.hasOwn(sources, source)) throw Error('Unknown source.');
  const file = path.join(paths.DATA_DIR, source + '-files.ndjson');
  const catalog = create({ cfg, store, cloudPathsFor });
  const field = source + 'Folder', cadence = source + 'Minutes';
  let timer, active, controller, closing = false, nextScanAt = null, lastRun = null, progress = null;
  const prefs = () => {
    const s = settings.read();
    return { folder: s[field] || '', minutes: intervals.includes(s[cadence]) ? s[cadence] : 15,
      exclusions: [cfg.MEDIA_ROOT, cfg.CLOUD_ROOT, s.cloudRoot, s.mediaRoot, paths.APP_HOME, paths.DATA_DIR,
        process.env.WB_INSTALL_DIR, ...(s.previousCloudRoots || [])] };
  };
  function getState() {
    const { folder, minutes } = prefs(), auth = !folder && remote ? remote.status() : {};
    const linked = !!folder || !!auth.linked;
    const lastError = auth.lastError || lastRun?.firstError || null;
    return { ...auth, source, folder, linked, enabled: linked && minutes > 0, syncMinutes: minutes,
      busy: !!active || !!auth.busy, stopping: !!controller?.signal.aborted, nextScanAt, lastRun, lastScanAt: lastRun?.finishedAt,
      status: active ? 'scanning' : auth.busy ? auth.status : lastError ? 'error' : linked ? 'linked' : 'unlinked',
      lastError, progress };
  }
  function schedule(immediate = false) {
    clearTimeout(timer); nextScanAt = null;
    if (closing || active) return;
    const state = getState();
    if (!state.enabled || (!state.folder && state.needsReconnect)) return;
    const delay = state.syncMinutes * 60000;
    const due = (lastRun?.finishedAt || 0) + (lastRun?.failed ? Math.min(delay, 5 * 60000) : delay);
    const wait = immediate ? 250 : Math.max(10000, Math.min(delay, due - Date.now()));
    nextScanAt = Date.now() + wait;
    timer = setTimeout(() => { if (!start().ok) schedule(); }, wait);
    timer.unref?.();
  }
  async function readKnown() {
    const seen = new Map();
    let handle;
    try {
      handle = await fs.open(file, 'r');
      for await (const line of handle.readLines()) {
        try { const r = JSON.parse(line); if (r.key && r.id) seen.set(r.key, r); } catch (_) {}
      }
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    finally { await handle?.close(); }
    return seen;
  }
  async function importOne(item, seen, options, run, local, account) {
    const { signal } = options;
    const key = sha(JSON.stringify([account, item.id]));
    const prior = seen.get(key);
    const row = prior && store.get(prior.id);
    if (row && item.revision && prior.revision === item.revision && digestOf(row) === prior.hash &&
        await catalog.available(row, prior.size, signal)) {
      catalog.link(row, origin, item.name);
      run.unchanged++;
      return;
    }
    const name = safeName(item.name, item.mime);
    const kind = mediaKind(item.mime, name);
    if (item.size === 0 || (source === 'photofolder' && !['image','video'].includes(kind))) { run.skipped++; return; }
    // A skip refers to a particular revision. Keep the account, path and
    // provider ID out of its identifier. There is no receipt until saved.
    const candidate = source + '_' + sha(JSON.stringify([source, key, item.revision || [name, item.size, item.date]]));
    const before = await screen?.before({ id: candidate, source, kind, name, mime: item.mime, size: item.size, signal });
    signal.throwIfAborted();
    if (before?.action === 'skip') { run.autoSkipped++; return; }
    const restoring = before?.action === 'keep';
    async function receipt(record, hash, size) {
      const entry = { key, id: record.id, revision: item.revision, hash, size };
      await fs.appendFile(file, '\n' + JSON.stringify(entry), { mode: 0o600 });
      seen.set(key, entry);
    }
    // Google Drive supplies a content digest for ordinary files. A match
    // must still be verified against a real copy or a removal decision.
    if (!restoring && !local && /^[a-f0-9]{64}$/.test(item.sha256) && Number.isSafeInteger(item.size)) {
      const unlock = await catalog.lock(item.sha256, signal);
      try {
        const match = await catalog.find({ hash: item.sha256, size: item.size }, signal);
        signal.throwIfAborted();
        if (match) {
          catalog.link(match, origin, name);
          await receipt(match, item.sha256, item.size);
          run.duplicates++;
          return;
        }
      } finally { unlock(); }
    }
    const sub = kind === 'image' ? 'images' : kind === 'video' ? 'videos' : 'files';
    const directory = kind === 'image' ? cfg.IMAGES_DIR : kind === 'video' ? cfg.LOCAL_VIDEO_DIR : cfg.FILES_DIR;
    await fs.mkdir(directory, { recursive: true });
    const space = await fs.statfs(directory);
    const maxBytes = Math.floor((space.bavail * space.bsize - reserve) / 2);
    if (maxBytes < 1) throw Object.assign(Error('Free up space on the Library drive to continue importing.'), { full: true });
    if (item.size > maxBytes) throw Error('A file needed more space than available. Smaller files will still import.');
    const temporary = path.join(directory, '.' + crypto.randomUUID() + '.part');
    try {
      await (local ? folder : remote).download(item, temporary, { signal, maxBytes });
      signal.throwIfAborted();
      const size = (await fs.stat(temporary)).size;
      if (!size || (item.size != null && item.size !== size)) throw Error('Download size changed. The file will be retried.');
      const hash = await hashFile(temporary, signal), release = await catalog.lock(hash, signal);
      let releaseClaim;
      try {
        let record = await catalog.find({ hash, size }, signal);
        if (restoring && screen.claimRetry) {
          releaseClaim = screen.claimRetry(candidate);
          if (!releaseClaim) { run.autoSkipped++; return; }
        }
        if (record) {
          if (restoring && !record.purged && !record.hidden && store.isImportHeld?.(record) &&
              !(store.isHidden ? store.isHidden(record.id) : store.hiddenIds?.().has(record.id))) {
            await screen.release(record);
          }
          catalog.link(record, origin, name);
          run.duplicates++;
        } else {
          const id = source + '_' + hash, existing = store.get(id);
          const ts = Number(item.date) > 0 && Number(item.date) < 8640000000000000 ? Number(item.date) : Date.now();
          const filename = existing?.filename || new Date(ts).toISOString().slice(0, 10).replaceAll('-', '') + '__' + source + '__' + hash.slice(0, 24) + '__' + name;
          const destination = !existing ? directory : existing.kind === 'image' ? cfg.IMAGES_DIR : existing.kind === 'video' ? cfg.LOCAL_VIDEO_DIR : cfg.FILES_DIR;
          record = existing || { id, source: origin, kind, filename, hash, size, ts, dir:'in', chat: sources[source],
            importedAt: Date.now(), dateSource: source, importMethod: local ? 'folder' : 'api',
            originalFilename: name, docName: name, mimetype: item.mime, number:'', caption:'', generated:false, cloud:false,
            serve:'/media/' + sub + '/' + encodeURIComponent(filename) };
          // Repairing a missing copy reuses its original decision. Inspect
          // only genuinely new bytes, while this hash's import lock is held.
          let decision;
          if (!existing && screen) {
            decision = restoring ? before : await screen.inspect({
              id, source: origin, kind, name, mime: item.mime, size, signal, file: temporary, hash,
            });
            if (restoring) record.importKept = true;
          }
          signal.throwIfAborted();
          await commitAttachment({ temporary, target: path.join(destination, filename), hash }, signal, { fromInternet: sub === 'files' });
          // Applying can persist a label. Wait for a verified local file.
          const held = existing ? store.isImportHeld?.(existing) : await screen?.apply(record, decision);
          if (existing || store.addRecord(record)) {
            if (held) run[decision?.action === 'skip' ? 'autoSkipped' : 'held']++;
            else {
              run.saved++; run[kind === 'image' ? 'images' : kind === 'video' ? 'videos' : 'files']++;
              noteNewMedia(record);
              if (source !== 'pcloud') nudgeBackup(record);
            }
          }
        }
        await receipt(record, hash, size);
        if (restoring) screen.restored(candidate);
      } finally { releaseClaim?.(); release(); }
    } finally { await fs.unlink(temporary).catch(() => {}); }
  }
  const origin = source === 'photofolder' ? 'googlephotos' : source;
  async function checkLink(signal) {
    const { folder: directory, exclusions } = prefs();
    if (!directory) return remote?.checkLink(signal) ?? false;
    const { root } = await folder.validate(directory, exclusions);
    signal?.throwIfAborted();
    const handle = await fs.opendir(root);
    await handle.close();
    return prefs().folder === directory;
  }
  async function scan(options, signal) {
    const run = progress = { at: Date.now(), total:0, saved:0, images:0, videos:0, files:0, duplicates:0,
      unchanged:0, failed:0, skipped:0, autoSkipped:0, held:0, firstError:null, complete:false, cancelled:false };
    const issue = e => { run.failed++; run.firstError ||= message(e); };
    try {
      await fs.mkdir(paths.DATA_DIR, { recursive:true });
      const seen = await readKnown();
      const local = !!options.folder;
      if (!local && remote.checkLink && !await remote.checkLink(signal)) throw Error('Check the connected account before importing.');
      const account = local ? 'local' : remote.status().account;
      const list = local ? folder.list(options.folder, options.exclusions, { signal, issue }) : remote.list({ signal });
      for await (const item of list) {
        signal.throwIfAborted();
        run.total++;
        try { await importOne(item, seen, { signal }, run, local, account); }
        catch (e) {
          if (signal.aborted || e.full || e.reconnect || [401,429].includes(e.status) || e.code === 'ENOSPC') throw e;
          issue(e);
        }
      }
      run.complete = !run.failed;
    } catch (e) { if (signal.aborted) run.cancelled = true; else issue(e); }
    finally {
      run.finishedAt = Date.now(); lastRun = run; progress = null;
      history.write(source, run);
    }
  }
  function start() {
    const state = getState();
    if (closing || state.busy || !state.linked) return { ok:false, error: state.busy ? 'Already working.' : 'Connect the source first.' };
    clearTimeout(timer); nextScanAt = null;
    controller = new AbortController();
    active = scan(prefs(), controller.signal).finally(() => { active = null; controller = null; schedule(); });
    return { ok:true, started:true };
  }
  function stop() {
    if (controller) controller.abort();
    else remote?.stop();
    return { ok:true };
  }
  async function configure({ minutes, directory, appKey }) {
    if (getState().busy) return { ok:false, error:'Stop the import or sign-in first.' };
    const patch = {};
    if (minutes !== undefined) {
      if (!intervals.includes(minutes)) throw Error('Choose a supported interval.');
      patch[cadence] = minutes;
    }
    if (directory !== undefined) {
      if (remote?.status().linked || remote?.status().needsReconnect) throw Error('Disconnect the account before choosing a synced folder.');
      await folder.validate(directory, prefs().exclusions);
      patch[field] = directory;
    }
    if (appKey !== undefined) {
      if (source !== 'dropbox' || !/^[a-z0-9_-]{5,100}$/i.test(appKey)) throw Error('Enter the Dropbox app key.');
      if (remote.status().linked) throw Error('Disconnect Dropbox before changing the app key.');
      patch.dropboxAppKey = appKey;
    }
    settings.write(patch);
    if (directory) { lastRun = null; history.write(source, null); }
    schedule(true);
    if (directory && !prefs().minutes) return start();
    return { ok:true };
  }
  async function disconnect() {
    if (getState().busy) return { ok:false, error:'Stop the import or sign-in first.' };
    if (remote && !prefs().folder) {
      const result = await remote.disconnect();
      if (!result.ok) return result;
    }
    settings.write({ [field]:'' }); lastRun = null; history.write(source, null);
    schedule();
    return { ok:true };
  }
  async function connect() {
    if (!remote || prefs().folder || getState().busy) return { ok:false,error:'Disconnect the folder or stop the current import first.' };
    return remote.beginConnect();
  }
  async function init() {
    lastRun = history.read(source);
    await remote?.init();
    schedule();
  }
  async function shutdown() {
    closing = true; clearTimeout(timer); stop();
    await Promise.allSettled([active, remote?.shutdown()]);
  }
  return { getState, checkLink, start, stop, configure, disconnect, connect, init, schedule, shutdown, remote };
}
const instances = new Map();
function get(source) {
  if (!Object.hasOwn(sources, source)) throw Error('Unknown source.');
  if (!instances.has(source)) {
    const settings = require('./settings');
    const remote = ['googledrive','dropbox'].includes(source) ? require('./remote-drives').createDrive({
      source, settings, onLinked: () => get(source).schedule(true),
    }) : null;
    const importer = createImporter({ source, remote, screen:require('./import-screen'), cfg:require('./config'), store:require('./store'), settings,
      history:require('./source-history'), paths:require('./paths'), cloudPathsFor:r => require('./backup').cloudPathsFor(r),
      noteNewMedia:r => require('./ai').noteNewMedia(r), nudgeBackup:r => require('./backup').nudge(r) });
    instances.set(source, importer);
  }
  return instances.get(source);
}
module.exports = { sources, createImporter, get, all: () => Object.keys(sources).map(get) };

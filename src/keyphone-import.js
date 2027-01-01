'use strict';

// Only validated photos are copied out of the phone backup. The Library owns
// its copy, so renaming, cleanup and cloud organization cannot alter the KP1 archive.
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const phone = require('./keyphone');
const RETRY_MS = 20000, RECONCILE_MS = 180000, CHANGE_MS = 1500;

// The temporary name can outlive a crash or a virus scan. It is a second name
// of the same file, so removing it loses nothing.
async function dropTemporaryNames(target) {
  const folder = path.dirname(target), file = await fs.lstat(target, { bigint: true });
  for (const name of await fs.readdir(folder)) {
    if (!/^\.kp-[0-9a-f-]{36}\.part$/.test(name)) continue;
    const temp = path.join(folder, name), info = await fs.lstat(temp, { bigint: true });
    if (info.dev === file.dev && info.ino === file.ino) await fs.rm(temp, { force: true, maxRetries: 3 });
  }
}

async function saveOriginal(target, photo) {
  const temp = path.join(path.dirname(target), '.kp-' + randomUUID() + '.part');
  const out = await fs.open(temp, 'wx');
  try {
    try {
      await out.writeFile(photo.bytes);
      await out.sync();
    } finally { await out.close(); }
    try {
      // Never replace a file, including one from an interrupted index append.
      // A link shows the finished file at once. Not every drive supports it.
      await fs.link(temp, target).catch(error => {
        if (error.code === 'EEXIST') throw error;
        return fs.copyFile(temp, target, fs.constants.COPYFILE_EXCL);
      });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  } finally {
    await fs.rm(temp, { force: true, maxRetries: 3 }).catch(() => {});
  }
  let stat = await fs.lstat(target);
  if (stat.nlink > 1) {
    await dropTemporaryNames(target);
    stat = await fs.lstat(target);
  }
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== photo.bytes.length ||
      phone.hash(await fs.readFile(target)) !== photo.digest) {
    throw new Error('The Library copy could not be verified.');
  }
}

function createImporter({
  root = phone.installedRoot(), store = require('./store'), settings = require('./settings'),
  cfg = require('./config'), images = cfg.IMAGES_DIR,
  cloudPathsFor = rec => require('./backup').cloudPathsFor(rec),
  notifyBackup = rec => require('./backup').nudge(rec),
  notifyAI = rec => require('./ai').noteNewMedia(rec),
  watch = process.platform === 'win32' ? require('node:fs').watch : null,
} = {}) {
  const catalog = require('./import-catalog').create({ cfg: { ...cfg, IMAGES_DIR: images }, store, cloudPathsFor });
  let timer, pending, stopped = false, generation = 0, cache = new Map();
  let started = false, watcher, dirty = false;
  let enabled = !!root && settings.read().keyphoneImport === true;
  const stats = { saved: 0, skipped: 0, failed: 0, lastCheck: 0 };
  let countedAt, total = 0;
  function status() {
    const revision = store.catalogRevision?.();
    if (revision !== countedAt) {
      total = store.everyRecord().filter(r => (r.source === 'keyphone' || Object.hasOwn(r.alsoFrom || {}, 'keyphone')) && !store.isImportHeld?.(r) && !r.purged && !store.isHidden(r.id)).length;
      countedAt = revision;
    }
    return { available: !!root, enabled, running: !!pending, total, ...stats };
  }

  // On Windows, one native change subscription replaces repeated walks of
  // the USB tree. Keep a periodic check for missed events, and the original
  // retry interval when watching is unavailable or a transfer had trouble.
  function schedule() {
    clearTimeout(timer);
    if (!started || !enabled || stopped || pending) return;
    const delay = dirty ? CHANGE_MS : watcher && !stats.failed ? RECONCILE_MS : RETRY_MS;
    timer = setTimeout(check, delay);
    timer.unref?.();
  }
  function closeWatcher() {
    const old = watcher;
    watcher = null;
    old?.close();
  }
  function listen() {
    if (!started || watcher || !watch) return;
    try {
      const current = watcher = watch(root, { recursive: true, persistent: false }, (_, name) => {
        // Treat a notification as a hint only. The normal scan validates
        // paths and contents, including for files received during a scan.
        if (current !== watcher || dirty || (name && !/^(USB|Received)(?:[\\/]|$)/i.test(name))) return;
        dirty = true;
        schedule();
      });
      const lost = () => {
        if (current !== watcher) return;
        closeWatcher();
        schedule();
      };
      current.on('error', lost).on('close', lost);
    } catch { closeWatcher(); }
  }

  async function scan(ticket) {
    const cancelled = () => stopped || !enabled || ticket !== generation;
    const next = new Map();
    Object.assign(stats, { saved: 0, skipped: 0, failed: 0 });
    const failed = () => { stats.failed++; };
    try {
      const plain = await phone.plainDirectory(root);
      if (cancelled()) return;
      if (!plain) { closeWatcher(); return; }
      listen();
      if (store.health().loadFailed) throw new Error('Archive unavailable');
      for (const folder of ['USB', 'Received']) {
        for await (const file of phone.candidates(path.join(root, folder), folder === 'USB', 0, failed)) {
          if (cancelled()) return;
          try {
            const info = await fs.lstat(file);
            const signature = phone.stamp(info);
            const prior = cache.get(file);
            if (prior?.signature === signature && store.has(prior.id)) {
              next.set(file, prior);
              stats.skipped++;
              continue;
            }
            const photo = await phone.inspect(root, file, info);
            if (!photo) continue;
            const id = 'kp_' + photo.digest;
            next.set(file, { signature, id });
            // Also covers hidden and permanently removed items. A reconnect
            // must never resurrect a user's cleanup decisions.
            if (store.has(id) || store.importMatch?.(id)) { stats.skipped++; continue; }
            if (cancelled()) return;
            const ts = Math.trunc(info.mtimeMs);
            const stamp = new Date(ts).toISOString().slice(0, 19).replace(/[-:T]/g, '');
            const filename = stamp + '__keyphone__' + photo.digest.slice(0, 32) + path.extname(file).toLowerCase();
            await fs.mkdir(images, { recursive: true });
            const rec = {
              id, ts, importedAt: Date.now(), dir: 'in', kind: 'image', source: 'keyphone',
              chat: 'Keyphone', number: '', filename, docName: path.basename(file),
              originalFilename: path.basename(file), serve: '/media/images/' + encodeURIComponent(filename),
              size: photo.bytes.length, mimetype: photo.type, hash: photo.digest,
              caption: '', generated: false, cloud: false, importMethod: folder === 'USB' ? 'usb' : 'bluetooth',
            };
            const saved = await catalog.saveBytes(rec, photo.bytes, async () => {
              await saveOriginal(path.join(images, filename), photo);
              return !cancelled() && store.addRecord(rec);
            }, { cancelled, onMatch: match => next.set(file, { signature, id: match.id }) });
            if (saved) {
              stats.saved++;
              try { notifyBackup(rec); } catch { /* The periodic cloud sweep will retry. */ }
              try { notifyAI(rec); } catch { /* The normal AI queue can retry. */ }
            } else stats.skipped++;
          } catch { failed(); }
        }
      }
    } catch (error) {
      // Either device folder can be missing before the first phone backup.
      if (!cancelled()) closeWatcher();
      if (error.code !== 'ENOENT') failed();
    } finally {
      if (!cancelled()) {
        cache = next;
        stats.lastCheck = Date.now();
        // Quiet checks stay silent.
        if ((stats.saved || stats.failed) && typeof process !== 'undefined' && process.parentPort) {
          require('./desktop-events').report(stats.failed ? 'issueImport' : 'import');
        }
      }
    }
  }
  function check() {
    if (!enabled || stopped) return Promise.resolve();
    if (!pending) {
      clearTimeout(timer);
      dirty = false;
      const ticket = generation;
      pending = scan(ticket).finally(() => {
        pending = null;
        if (ticket !== generation && enabled && !stopped) check();
        else schedule();
      });
    }
    return pending;
  }
  function configure(on) {
    if (!root || stopped || typeof on !== 'boolean') throw new Error('Keyphone import is unavailable.');
    if (on !== enabled) {
      settings.write({ keyphoneImport: on });
      enabled = on;
      generation++;
      cache.clear();
      if (!enabled) { clearTimeout(timer); closeWatcher(); }
    }
    if (enabled) check();
    return status();
  }
  function init() {
    if (!root || started || stopped) return;
    started = true;
    check();
  }
  async function shutdown() {
    stopped = true;
    clearTimeout(timer);
    closeWatcher();
    await pending;
  }
  return { init, shutdown, check, configure, status };
}

let instance;
function service() { return instance ||= createImporter(); }
module.exports = {
  createImporter, init: () => service().init(), shutdown: () => instance?.shutdown(),
  status: () => service().status(), configure: enabled => service().configure(enabled),
};

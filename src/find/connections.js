'use strict';
// Account sign-in, a reachable folder and a successful copy are separate
// facts. The pCloud account itself is checked by the desktop process. This
// module has no access to its credentials and returns no paths or secrets.
const fs = require('node:fs/promises');

async function bounded(task, milliseconds, signal) {
  let timer, abort;
  signal?.throwIfAborted();
  try {
    return await Promise.race([
      Promise.resolve().then(task).catch(() => null),
      new Promise(resolve => {
        timer = setTimeout(() => resolve(null), milliseconds);
        abort = () => resolve(null);
        signal?.addEventListener('abort', abort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    signal?.throwIfAborted();
  }
}

const unavailable = ['unknown', 'Unavailable', 'The connection could not be checked.'];
function googleStatus(browser, picker, checks) {
  if (checks.picker === true) return ['connected', 'Connected', 'Google confirmed access to the photos and videos you select.'];
  if (checks.browser === true) return ['connected', 'Connected', 'Google confirmed the browser sign-in on this PC.'];
  if (browser?.busy || picker?.busy) return ['busy', 'In use', 'A Google Photos operation is in progress.'];
  if (checks.picker === null || checks.browser === null) return ['unknown', 'Unverified', 'Could not verify the saved sign-in. Try again later.'];
  if (checks.picker === false || checks.browser === false) return ['unknown', 'Check sign-in', 'Google Photos access could not be confirmed. Check your connection in Sources.'];
  if (picker?.linked) return ['unknown', 'Picker linked', 'Saved authorization for selected photos. Ask to check access now.'];
  if (browser?.connectionVerified && browser.status !== 'error') return ['connected', 'Linked', 'Browser sign-in was verified during this app session.'];
  if (browser?.hasSavedSession) return ['unknown', 'Sign-in saved', 'Ask to check your saved Google Photos sign-in.'];
  if (!browser || !picker || picker.lastError) return unavailable;
  return ['unconfigured', 'Not connected', 'Connect Google Photos in Sources or import a Takeout folder.'];
}

function service(id, name, tab, [state, label, detail], count = null, unit = '') {
  return { id, name, tab, state, label, detail, count, unit };
}

function createStatus({ cfg, store, google, picker, backup, archiveBackup, stat = fs.stat }) {
  let cached;
  const pending = new Map();
  function counts() {
    if (store.health().loadFailed) return { photos: null, videos: null, files: null, total: null, imported: null };
    const revision = store.catalogRevision();
    if (cached?.revision === revision) return cached.counts;
    const { images: photos, videos, total } = store.counts();
    let imported = 0;
    for (const row of store.everyRecord()) {
      if (row.source === 'googlephotos' && !row.purged && !row.sample && !store.isHidden(row.id)) imported++;
    }
    cached = { revision, counts: { photos, videos, total, files: total - photos - videos, imported } };
    return cached.counts;
  }

  // Don't queue duplicate filesystem requests behind a sleeping drive.
  async function folder(root, signal) {
    if (!root) return false;
    return bounded(() => {
      if (!pending.has(root)) {
        pending.set(root, stat(root).then(result => result.isDirectory(), () => false).finally(() => pending.delete(root)));
      }
      return pending.get(root);
    }, 1800, signal);
  }

  async function photos(verify, signal) {
    const browser = google.getState(), selected = picker.getState(), checks = {};
    if (verify && !browser.busy && !selected.busy) {
      // The two connectors share a lease. The official selected-photo
      // authorization is sufficient on its own and costs no browser launch.
      if (selected.linked) checks.picker = await bounded(() => picker.checkLink(signal), 7500, signal);
      if (!checks.picker && browser.hasSavedSession) checks.browser = await bounded(() => google.checkLink(), 10000, signal);
    }
    return googleStatus(browser, selected, checks);
  }

  return async function status({ signal, verify = false, ids = ['google', 'pcloud', 'local'] } = {}) {
    signal?.throwIfAborted();
    const [photoState, cloud, local] = await Promise.all([
      ids.includes('google') ? photos(verify, signal).catch(() => unavailable) : null,
      ids.includes('pcloud') ? folder(cfg.CLOUD_ROOT, signal) : null,
      ids.includes('local') ? folder(cfg.MEDIA_ROOT, signal) : null,
    ]);
    signal?.throwIfAborted();
    const { imported, ...totals } = counts();
    const sweep = backup.progress(), archive = archiveBackup.status();
    const services = [];
    if (photoState) services.push(service('google', 'Google Photos', 'connection', photoState, imported, 'imported'));
    if (ids.includes('pcloud')) {
      const folderState = !cfg.CLOUD_ROOT ? ['unconfigured', 'No folder', 'No backup folder is configured.']
        : cloud === null ? ['unknown', 'No response', 'The backup folder did not respond in time.']
        : cloud ? ['unknown', 'Drive ready', 'The backup folder is reachable.']
        : ['offline', 'Drive offline', 'The configured backup folder is unavailable.'];
      services.push(service('pcloud', 'pCloud', 'storage', folderState,
        sweep.finishedAt ? sweep.copied : null, 'copied in last pass'));
    }
    if (ids.includes('local')) {
      const localState = local === null ? unavailable
        : !local ? ['offline', 'Unavailable', 'The local media folder is unavailable.']
        : totals.total === null ? ['unknown', 'Index unavailable', 'The media folder is reachable but the Library could not be read.']
        : ['connected', 'Available', 'The local media folder is reachable. Library counts include cloud-only files.'];
      services.push(service('local', 'Local drive', 'storage', localState, totals.total, 'in Library'));
    }
    return {
      checkedAt: Date.now(), services, counts: totals, activity: require('./activity').series(),
      lastBackupAt: archive.lastAt || null,
      backup: {
        running: sweep.running, done: sweep.done, total: sweep.total, failed: sweep.failed, copied: sweep.copied,
        lastSweepAt: sweep.finishedAt || null, archiveRunning: archive.running, archiveFailed: !!archive.lastError,
      },
    };
  };
}

let current;
function status(options) {
  current ||= createStatus({
    cfg: require('../config'), store: require('../store'), google: require('../google-photos'),
    picker: require('../google-photos/picker'), backup: require('../backup'), archiveBackup: require('../archive-backup'),
  });
  return current(options);
}
module.exports = { createStatus, status };

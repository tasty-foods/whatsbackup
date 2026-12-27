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
  if (browser?.enabled) {
    if (browser.busy) return ['busy', 'Checking timeline', 'The Google Photos browser is working.'];
    if (checks.browser === true) return ['connected', 'Timeline verified', 'Browser access verified. Imports run on a schedule.'];
    if (!browser.hasSavedSession || browser.needsSignIn) return ['offline', 'Sign in for auto import', 'The picker only grants access to selected files. Sign into the timeline separately.'];
    if (browser.lastError || browser.status === 'error' || checks.browser === false) return ['offline', 'Timeline scan failed', 'Check automatic import in Sources. The picker only imports selected files.'];
    if (checks.browser === null || picker?.busy) return ['unknown', 'Unverified', 'Could not check automatic imports now. Try again later.'];
    if (browser.connectionVerified) return ['connected', 'Automatic import on', 'The last browser check succeeded.'];
    return ['unknown', 'Timeline unverified', 'Automatic import is scheduled. Browser access has not been verified.'];
  }
  if (checks.picker === true) return ['connected', 'Picker only', 'Google confirmed access to the photos and videos you select.'];
  if (picker?.needsReconnect && !browser?.hasSavedSession) return ['offline', 'Reconnect Picker', 'Sign in to choose photos manually. Automatic timeline import has a separate sign-in.'];
  if (checks.browser === true) return ['connected', 'Connected', 'Google confirmed the browser sign-in on this PC.'];
  if (browser?.busy || picker?.busy) return ['busy', 'In use', 'A Google Photos operation is in progress.'];
  if (checks.picker === null || checks.browser === null) return ['unknown', 'Unverified', 'Could not verify the saved sign-in. Try again later.'];
  if (checks.picker === false || checks.browser === false) return ['unknown', 'Check sign-in', 'Google Photos access could not be confirmed. Check your connection in Sources.'];
  if (picker?.linked) return ['unknown', 'Picker only', 'Saved authorization for selected photos. Ask to check access now.'];
  if (browser?.connectionVerified && browser.status !== 'error') return ['connected', 'Linked', 'Browser sign-in was verified during this app session.'];
  if (browser?.hasSavedSession) return ['unknown', 'Sign-in saved', 'Ask to check your saved Google Photos sign-in.'];
  if (picker?.vaultConfigured === false) return ['unconfigured', 'Desktop required', 'Open the installed app to check the Google Photos Picker.'];
  if (!browser || !picker || picker.lastError) return unavailable;
  return ['unconfigured', 'Not connected', 'Connect Google Photos in Sources or import a Takeout folder.'];
}

function service(id, name, tab, [state, label, detail], count = null, unit = '') {
  return { id, name, tab, state, label, detail, count, unit };
}

function createStatus({ cfg, store, google, picker, backup, archiveBackup, readSource, checkSource, stat = fs.stat, access = fs.access }) {
  let cached;
  const pending = new Map();
  function counts() {
    if (store.health().loadFailed) return { photos: null, videos: null, files: null, total: null, imported: null };
    const revision = store.catalogRevision();
    if (cached?.revision === revision) return cached.counts;
    const { images: photos, videos, total } = store.counts();
    let imported = 0;
    const perSource = {};
    for (const row of store.everyRecord()) {
      if (row.purged || row.sample || store.isHidden(row.id) || store.isImportHeld?.(row)) continue;
      if (row.dateSource === 'photofolder') perSource.photofolder = (perSource.photofolder || 0) + 1;
      for (const key of [row.source || 'whatsapp', ...Object.keys(row.alsoFrom || {})]) {
        if (key === 'googlephotos') imported++;
        if (key) perSource[key] = (perSource[key] || 0) + 1;
      }
    }
    cached = { revision, counts: { photos, videos, total, files: total - photos - videos, imported, perSource } };
    return cached.counts;
  }

  // Don't queue duplicate filesystem requests behind a sleeping drive.
  async function folder(root, signal, destination = false) {
    if (!root) return false;
    const key = (destination ? 'write:' : 'read:') + root;
    return bounded(() => {
      if (!pending.has(key)) {
        pending.set(key, stat(root).then(async result => {
          if (!result.isDirectory()) return false;
          if (!destination) return true;
          await access(root, fs.constants.R_OK | fs.constants.W_OK);
          return result;
        }).catch(() => false).finally(() => pending.delete(key)));
      }
      return pending.get(key);
    }, 1800, signal);
  }

  async function photos(verify, signal) {
    const browser = google.getState(), selected = picker.getState(), checks = {};
    if (verify && !browser.busy && !selected.busy) {
      // Verify the connection the owner relies on for scheduled imports.
      if (selected.linked) checks.picker = await bounded(() => picker.checkLink(signal), 7500, signal);
      if ((browser.enabled || !checks.picker) && browser.hasSavedSession) checks.browser = await bounded(() => google.checkLink(), 10000, signal);
    }
    const result = googleStatus(browser, selected, checks);
    if (browser.enabled && Object.hasOwn(checks, 'picker')) {
      result[2] += checks.picker === true ? ' Picker access verified.' : ' Picker access could not be verified.';
    }
    return result;
  }

  async function verifySources(ids, signal) {
    const checks = new Map();
    await Promise.all(ids.map(async id => {
      const key = id === 'pcloudsource' ? 'pcloud' : id;
      if (!readSource || !['gmail','googledrive','dropbox','pcloud','photofolder','chatgpt','gemini','keyphone','whatsapp'].includes(key) || id === 'pcloud') return;
      const state = readSource(key);
      if (key === 'whatsapp' ? state.status !== 'ready' : !state.linked || state.busy || state.needsReconnect) return;
      const timeout = ['chatgpt','gemini'].includes(key) ? 20000 : 8000;
      const deadline = AbortSignal.timeout(timeout);
      const check = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const result = await bounded(() => checkSource ? checkSource(key, check)
        : state.folder ? folder(state.folder, check) : null, timeout, signal);
      const now = readSource(key);
      checks.set(key, now.account === state.account && now.folder === state.folder && !deadline.aborted ? result : null);
    }));
    return checks;
  }

  return async function status({ signal, verify = false, ids = ['google', 'gmail', 'pcloudsource', 'googledrive', 'dropbox', 'photofolder', 'pcloud', 'local'] } = {}) {
    signal?.throwIfAborted();
    const [photoState, cloud, local, checks] = await Promise.all([
      ids.includes('google') ? photos(verify, signal).catch(() => unavailable) : null,
      ids.includes('pcloud') ? folder(cfg.CLOUD_ROOT, signal, verify) : null,
      ids.includes('local') ? folder(cfg.MEDIA_ROOT, signal, verify) : null,
      verify ? verifySources(ids, signal) : new Map(),
    ]);
    signal?.throwIfAborted();
    const { imported, perSource = {}, ...totals } = counts();
    const sweep = backup.progress(), archive = archiveBackup.status();
    const services = [];
    if (photoState) services.push(service('google', 'Google Photos', 'connection', photoState, imported, 'imported'));
    if (readSource) {
      for (const [key, title] of Object.entries({ gmail:'Gmail', pcloud:'pCloud', googledrive:'Google Drive', dropbox:'Dropbox', photofolder:'Photo folder', chatgpt:'ChatGPT', gemini:'Gemini', keyphone:'Phone photos', whatsapp:'WhatsApp' })) {
        const id = key === 'pcloud' ? 'pcloudsource' : key;
        if (!ids.includes(id) && !(key === 'pcloud' && ids.includes('pcloud'))) continue;
        const s = readSource(key);
        if (key === 'photofolder' && !s.folder && !verify) continue;
        const checked = checks.get(key);
        if (key === 'whatsapp') {
          const result = s.status !== 'ready' || checked === false ? ['offline','Not ready','Check the WhatsApp link in Sources.']
            : verify && s.folder && checked !== true ? [checked === false ? 'offline' : 'unknown', 'Check folder', 'Choose a readable source folder outside WhatsBackUp storage.']
          : verify && checked !== true ? unavailable
            : s.health?.ok === false ? ['unknown','Check capture','WhatsApp is connected but saving needs attention.']
            : ['connected','Ready','WhatsApp is connected in the running app.'];
          services.push(service(id, title, 'connection', result));
          continue;
        }
        const manual = !s.enabled || (key === 'gmail' && Number(s.syncMinutes) === 0);
        const state = s.busy ? ['busy', s.status === 'connecting' ? 'Signing in' : 'Importing', 'An operation is in progress.']
          : !s.linked && s.vaultConfigured === false ? ['unconfigured', 'Desktop required', 'Open the installed app to check this account.']
          : s.needsReconnect ? ['offline', 'Reconnect', 'Sign in again to resume importing. Saved files are kept.']
          : !s.linked ? ['unconfigured', key === 'pcloud' ? 'Choose source folder' : 'Connect', 'Set up imports in Sources.']
          : verify && checked !== true ? [checked === false ? 'offline' : 'unknown', 'Unverified', 'Could not verify this source now. Check its settings and try again.']
          : s.lastError ? ['offline', checked ? 'Reachable, import failed' : 'Import failed', 'Open Sources to review the last import.']
          : checked ? ['connected', key === 'keyphone' ? 'Phone archive available' : s.folder ? 'Folder readable' : 'Sign-in verified',
              key === 'keyphone' ? 'Checked the backup folder on this computer. Phone pairing is separate.'
                : manual ? 'Automatic imports are off.' : 'Automatic imports are enabled.']
          : manual ? ['unknown','Manual import','Automatic imports are off.']
          : !s.lastRun || !s.lastScanAt || s.lastRun.cancelled || s.lastRun.failed || (key === 'gmail' && !s.connectionVerified) ? ['unknown', 'Awaiting check', 'A source is saved. Waiting for the next automatic check.']
          : ['connected', 'Auto import on', 'Last checked ' + new Date(s.lastScanAt).toLocaleString()];
        services.push(service(id, title, 'connection', state, perSource[key] || 0, 'in Library'));
      }
    }
    if (ids.includes('pcloud')) {
      const sameFolder = verify && cloud && local && (cfg.CLOUD_ROOT === cfg.MEDIA_ROOT ||
        (cloud.ino && cloud.dev === local.dev && cloud.ino === local.ino));
      const folderState = !cfg.CLOUD_ROOT ? ['unconfigured', 'No folder', 'No backup folder is configured.']
        : sameFolder ? ['unknown', 'Same as media folder', 'Choose a separate location for backups.']
        : cloud === null ? ['unknown', 'No response', 'The backup folder did not respond in time.']
        : cloud ? [verify ? 'connected' : 'unknown', 'Drive ready', 'The backup folder is reachable.']
        : ['offline', 'Drive unavailable', 'Check the backup folder and its read and write permissions.'];
      services.push(service('pcloud', 'Backup folder', 'storage', folderState,
        sweep.finishedAt ? sweep.copied : null, 'copied in last pass'));
    }
    if (ids.includes('local')) {
      const localState = local === null ? unavailable
        : !local ? ['offline', 'Unavailable', 'Check the media folder and its read and write permissions.']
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

function connector(key) {
  if (key === 'whatsapp') return require('../whatsapp');
  if (key === 'gmail') return require('../gmail');
  if (key === 'chatgpt') return require('../chatgpt');
  if (key === 'gemini') return require('../gemini');
  return require('../drive-import').get(key);
}
let current;
function status(options) {
  current ||= createStatus({
    cfg: require('../config'), store: require('../store'), google: require('../google-photos'),
    readSource: key => {
      if (key === 'whatsapp') return connector(key).getHealth();
      if (key === 'keyphone') {
        const s = require('../keyphone-import').status();
        return { linked: s.available, enabled: s.enabled, busy: s.running };
      }
      return connector(key).getState();
    },
    checkSource: async (key, signal) => {
      if (key === 'keyphone') {
        const phone = require('../keyphone');
        return phone.plainDirectory(phone.installedRoot());
      }
      const source = connector(key);
      let ok;
      try { ok = await source.checkLink(signal); }
      catch (error) {
        if (source.getState().folder && ['ENOENT','ENOTDIR','EACCES','EPERM'].includes(error.code)) return false;
        throw error;
      }
      // A browser may retain a saved sign-in when the live probe was inconclusive.
      if (['chatgpt', 'gemini'].includes(key) && source.getState().status === 'error') return null;
      return ok;
    },
    picker: require('../google-photos/picker'), backup: require('../backup'), archiveBackup: require('../archive-backup'),
  });
  return current(options);
}
module.exports = { createStatus, status };

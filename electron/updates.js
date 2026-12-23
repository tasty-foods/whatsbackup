'use strict';

// Keep update state in the desktop process. A failed request must never leave
// the window saying "Checking…", or be mistaken for a successful check.
const CHECK_INTERVAL = 4 * 60 * 60 * 1000;
const RETRY_INTERVAL = 15 * 60 * 1000;
// A downloaded update is announced once, then again once a day: the app lives
// in the tray, and one toast shown while nobody is looking is easily missed.
const REMIND_INTERVAL = 24 * 60 * 60 * 1000;
// electron-updater's own limit listens for an event that Electron's requests do
// not have, so a server that never answers would be waited for until a restart.
const CHECK_LIMIT = 2 * 60 * 1000;

// onChange(status)  called when the status or the version changes, so the tray can follow
// blocked()         returns a sentence while installing would be unsafe, otherwise nothing
function createUpdates({ getUpdater, packaged, current, notify = () => {}, onInstallError = () => {}, onChange = () => {}, blocked = () => null, logger = console, now = Date.now, checkLimit = CHECK_LIMIT }) {
  let updater;
  let checking;
  let auto = null;      // the background schedule, kept so a failed download can bring the next try forward
  let noticeAt = 0;
  let state = { status: 'idle', version: null, latestVersion: null, percent: 0, error: null, checkedAt: 0, attemptedAt: 0 };
  const blockedReason = () => { try { return blocked() || null; } catch (_) { return null; } };
  const status = () => ({ ...state, current, packaged, blocked: blockedReason() });
  const change = patch => {
    const before = state;
    state = { ...state, ...patch };
    if (before.status !== state.status || before.version !== state.version) { try { onChange(status()); } catch (_) {} }
  };
  const fail = error => {
    const wasInstalling = state.status === 'installing';
    change({ status: 'error', error: String(error && error.message || error || 'Update check failed').slice(0, 2000) });
    logger.error('[update] ' + state.error);
    if (wasInstalling) onInstallError();
    else retrySoon();
  };
  // A check that was given up on can still fail, long after the next one brought
  // an update. check() hears of its own failure from its promise, so a failed
  // check that is only announced is not news, and neither is anything that goes
  // wrong while a downloaded update waits.
  const trouble = (error, message) => {
    if (state.status !== 'ready' && !/^Cannot check for updates/.test(message)) return fail(error);
    logger.error('[update] ' + String(error && error.message || error).slice(0, 2000));
  };
  // Such a check can also be answered after all. It must not hide that update.
  const settled = () => ['ready', 'installing'].includes(state.status);
  // Installing replaces the whole program folder. While something of the
  // user's is inside it, the update must not install itself when the app quits.
  const applyHold = () => { if (updater) updater.autoInstallOnAppQuit = !blockedReason(); };
  const announce = () => { noticeAt = now(); try { notify(state.version); } catch (_) {} };

  function setup() {
    if (updater) return updater;
    const candidate = getUpdater();
    candidate.logger = logger;
    candidate.autoDownload = true;
    candidate.autoInstallOnAppQuit = !blockedReason();
    candidate.autoRunAppAfterInstall = true;
    candidate.allowDowngrade = false;
    candidate.allowPrerelease = false;
    candidate.disableWebInstaller = true;
    candidate.on('checking-for-update', () => { if (!settled()) change({ status: 'checking', error: null }); });
    candidate.on('update-available', info => {
      if (settled()) return;
      change({ status: 'downloading', version: info.version, latestVersion: info.version, percent: 0, error: null });
    });
    candidate.on('update-not-available', info => {
      if (settled()) return;
      change({ status: 'current', version: null, latestVersion: info && info.version || current, percent: 0, error: null, checkedAt: now() });
    });
    candidate.on('download-progress', progress => {
      if (settled()) return;
      change({ status: 'downloading', percent: Math.max(0, Math.min(100, Math.round(Number(progress.percent) || 0))) });
    });
    candidate.on('update-downloaded', info => {
      if (state.status === 'installing') return;
      const alreadyReady = state.status === 'ready' && state.version === info.version;
      change({ status: 'ready', version: info.version, latestVersion: info.version, percent: 100, error: null, checkedAt: now() });
      applyHold();
      if (!alreadyReady) announce();
    });
    candidate.on('error', trouble);
    updater = candidate;
    return updater;
  }

  function check() {
    if (!packaged) {
      change({ status: 'source', error: null });
      return Promise.resolve(status());
    }
    if (checking) return checking;
    applyHold();
    if (['downloading', 'ready', 'installing'].includes(state.status)) return Promise.resolve(status());
    change({ status: 'checking', error: null, version: null, percent: 0, attemptedAt: now() });
    let limit;
    const late = new Promise((_, reject) => {
      limit = setTimeout(() => {
        // The updater hands out a pending check again and again: let go of it, or the next try waits for this one.
        if (updater) updater.checkForUpdatesPromise = null;
        reject(new Error('The update server did not answer. Check your internet connection and try again.'));
      }, checkLimit);
      limit.unref?.();
    });
    const answer = Promise.resolve().then(() => setup().checkForUpdates()).then(result => {
      // electron-updater emits an error for most download failures, but still
      // consume the promise so a rejection cannot become unhandled.
      if (result && result.downloadPromise) result.downloadPromise.catch(error => trouble(error));
      return result;
    });
    checking = Promise.race([answer, late]).then(result => {
      if (!result) throw new Error('The desktop updater is unavailable. Reinstall the latest Windows release.');
      change({ checkedAt: now() });
      return status();
    }).catch(error => { fail(error); return status(); }).finally(() => { clearTimeout(limit); checking = null; });
    return checking;
  }

  async function install(beforeInstall = () => {}) {
    if (!updater || state.status !== 'ready') return false;
    if (blockedReason()) { applyHold(); return false; }
    change({ status: 'installing', error: null });
    try {
      await beforeInstall();
      updater.quitAndInstall(true, true);
      return state.status !== 'error'; // The updater may emit a synchronous install error.
    } catch (error) { fail(error); return false; }
  }

  // A download that fails after the check itself succeeded arrives as a late
  // error, when the next look is already four hours away. Bring it forward.
  function retrySoon() {
    const mine = auto;
    if (!mine || mine.stopped || mine.running) return;
    mine.cancel(mine.id);
    mine.id = mine.schedule(mine.tick, RETRY_INTERVAL);
  }

  function startAutomatic(enabled, schedule = setTimeout, cancel = clearTimeout) {
    stopAutomatic();
    const mine = auto = { schedule, cancel, id: null, tick: null, stopped: false, running: false };
    mine.tick = async () => {
      if (mine.stopped) return;
      mine.running = true;
      try {
        // Read the preference each time, so changing it works without a restart.
        if (enabled()) await check();
        if (state.status === 'ready' && !blockedReason() && now() - noticeAt >= REMIND_INTERVAL) announce();
      } finally { mine.running = false; }
      if (!mine.stopped) mine.id = schedule(mine.tick, state.status === 'error' ? RETRY_INTERVAL : CHECK_INTERVAL);
    };
    mine.id = schedule(mine.tick, 20000);
  }

  function stopAutomatic() {
    if (auto) { auto.stopped = true; auto.cancel(auto.id); auto = null; }
  }

  return { check, status, install, startAutomatic, stopAutomatic, applyHold };
}

module.exports = { createUpdates, CHECK_INTERVAL, RETRY_INTERVAL, REMIND_INTERVAL, CHECK_LIMIT };

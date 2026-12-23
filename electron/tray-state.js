'use strict';
// What the tray says about capture.
//
// One pure function, so every label can be tested without Electron: the shell
// collects the facts, this decides the words, the icon and whether the owner
// should be told. The first rule that applies wins, and it is always the thing
// to act on first. A tray that reads "Capturing" while nothing is being saved
// is the failure this file exists to prevent.
const CONNECT_GRACE_MS = 5 * 60 * 1000;   // starting or signing in: the engine's own start watchdog allows 4 minutes
const RETRY_GRACE_MS = 3 * 60 * 1000;     // a dropped link reconnects by itself; stay quiet this long
const LINK_ALERT_MS = 10 * 60 * 1000;     // still not connected: tell the owner
const FAILED_STARTS = 3;                  // engine exits in a row without a good start

const OK = 'tray-ok.ico', OFF = 'tray-off.ico', WARN = 'tray-warn.ico';
const quiet = (label, icon) => ({ label, icon, alertKey: null });
const warn = (label, alertKey = null) => ({ label, icon: WARN, alertKey });

// engineUp      the engine process is running and its dashboard answers
// failedStarts  engine exits in a row before it was ready, or soon after
// slowStart     the engine has been starting for minutes
// unresponsive  the engine stopped answering its health check
// status        the WhatsApp link, in the engine's own words; undefined when
//               the engine does not report it (then the link is left out)
// needsRelink   the phone dropped this PC as a linked device
// linkDisabled  WhatsApp capture is switched off on purpose
// healthy       false after several downloads failed in a row
// storageOk     false while new files cannot be written to the media folder
// downMs        how long the link has not been ready
function describe(facts = {}) {
  const { engineUp, status, needsRelink, linkDisabled, healthy, storageOk } = facts;
  const downMs = Math.max(0, Number(facts.downMs) || 0);

  if (!engineUp) {
    if ((Number(facts.failedStarts) || 0) >= FAILED_STARTS) return warn('Capture cannot start', 'engine-failing');
    if (facts.slowStart) return warn('Still starting…');
    return quiet('Starting…', OFF);
  }
  if (facts.unresponsive) return warn('Not responding');

  const linkKnown = typeof status === 'string' && status !== '' && !linkDisabled;
  if (linkKnown && (needsRelink || status === 'qr')) return warn('Scan the QR code to link WhatsApp', 'relink');
  if (storageOk === false) return warn('Cannot save new files', 'storage');
  if (linkKnown && status !== 'ready') {
    const grace = status === 'starting' || status === 'authenticated' ? CONNECT_GRACE_MS : RETRY_GRACE_MS;
    if (downMs <= grace) return quiet('Connecting…', OFF);
    return warn('WhatsApp is not connected', downMs >= LINK_ALERT_MS ? 'link-down' : null);
  }
  if (healthy === false) return warn('Capture may be broken', 'capture-broken');
  return quiet('Capturing', OK);
}

module.exports = { describe, CONNECT_GRACE_MS, RETRY_GRACE_MS, LINK_ALERT_MS, FAILED_STARTS };

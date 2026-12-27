'use strict';
// Persistent, user-editable settings. Written by the Settings panel and the
// first-run wizard, read by config.js at startup. Lives at <appHome>/data.
const fs = require('fs');
const path = require('path');
const paths = require('./paths');

const FILE = path.join(paths.DATA_DIR, 'settings.json');

const DEFAULTS = {
  // Dashboard
  port: 8788,
  uiTheme: 'dark',
  uiLayout: 'grid',
  uiDensity: 'comfortable',
  uiStartView: 'search',     // Ask anything; 'overview' is Home
  uiReduceMotion: false,
  uiVideoPreview: true,
  uiShowCaptions: true,
  performanceMode: 'quiet',

  // Where things are kept. Empty mediaRoot means "<appHome>\media"; empty
  // cloudRoot means no cloud copy at all — a fresh PC has no pCloud drive.
  mediaRoot: '',
  cloudRoot: '',
  cloudLayout: 'content',
  mirrorImages: false,
  // Independent from the legacy Windows-only preview, which never allowed uploads.
  keyphoneImport: false,

  // What to capture
  captureImages: true,
  captureVideos: true,
  captureVoice: false,
  captureAudio: false,
  captureDocuments: false,
  captureStickers: false,
  captureSent: true,
  captureReceived: true,
  captureGroups: true,
  excludedChats: [],
  captureConversations: true,
  // Also copy the conversations database and the index to the cloud folder.
  // Off until asked for. AI and ChatGPT have independent access controls.
  backupConversations: false,
  lastArchiveBackupAt: 0,

  // History import
  backfillLimit: 400,
  downloadTimeoutSec: 90,
  autoImportHours: 0,        // 0 = only when asked; otherwise run the import this often
  lastImportAt: 0,           // when the last import finished, kept across restarts

  // Desktop behaviour
  startWithWindows: false,
  startMinimized: false,
  closeToTray: true,
  notifyOnProblem: true,
  notifyArrivals: true, notifyMessages: true, notifyBackups: true, notifySources: true, notifyTasks: true, notifyUpdates: true, notifyStatus: true,
  autoUpdate: true,

  // AI sorting. Off until the user turns it on and accepts the notice.
  aiEnabled: false,
  aiConsent: false,
  aiProvider: 'anthropic',
  aiModel: 'claude-haiku-4-5',
  aiBaseUrl: '',
  aiOpenaiApiMode: 'auto',
  aiOpenaiModelMode: 'manual',
  aiOpenaiStrength: 'balanced',   // light | balanced | strong: which model Auto gives each kind of job
  aiOpenaiReasoningEffort: 'auto',
  aiKeyEnc: '',              // DPAPI ciphertext; the plaintext key is never stored
  aiKeysEnc: {},             // provider -> DPAPI ciphertext, for the fallback chain
  yiddishToolsKeyEnc: '',    // separate, transcription-only credential
  aiChain: [],               // ordered provider names to fall through when one runs out
  aiChainModels: {},         // provider -> model name, for chained providers with no default

  // ChatGPT as a second source: off until connected, then read on a schedule.
  chatgptEnabled: false,
  chatgptScanHours: 6,
  chatgptUploads: true,      // photos you sent to ChatGPT
  chatgptGenerated: true,    // photos ChatGPT made
  chatgptSearchChats: true,  // also look inside older chats for photos the lists do not reach
  geminiEnabled: false,
  geminiScanHours: 6,
  googlePhotosEnabled: false,
  googlePhotosScanHours: 6,
  googlePhotosTokensEnc:'',
  gmailEnabled: false,
  gmailHoldJunk: true,
  filterImportExtras: true, // Local file metadata only. Skips are recoverable.
  importScreening: false,    // Enable per PC. Never opts anyone into a provider.
  gmailClientId: '',
  gmailClientSecretEnc: '',
  gmailTokensEnc: '',
  googleDriveTokensEnc: '', dropboxTokensEnc: '', dropboxAppKey: '',
  googledriveFolder: '', dropboxFolder: '', pcloudFolder: '', photofolderFolder: '',
  googledriveMinutes: 15, dropboxMinutes: 15, pcloudMinutes: 15, photofolderMinutes: 15,
  previousCloudRoots: [],
  gmailQuery: 'has:attachment',
  gmailSyncMinutes: 0,
  gmailMaxAttachmentMB: 25,
  gmailMaxMessagesPerSync: 500,
  aiChainEnabled: false,
  aiMode: 'assist',          // manual | imports (Gmail, Photos and drives) | assist | auto
  aiAnalyseImages: true,
  aiAnalyseChats: true,
  aiAnalyseVideos: true,
  aiAnalyseDocuments: true,
  autoReadImportedDocuments: true,
  aiSendDocumentText: false, // the text inside documents goes to the AI service only when this is switched on
  aiVideoFrames: 6,
  aiDocumentPages: 30,
  aiOcrPages: 4,
  aiPaused: false,
  aiResumeOnLaunch: true,
  aiTranscribeAudio: false,  // voice notes and audio, through a speech model — off until asked for
  aiTopics: true,            // read conversations stretch by stretch into topics
  aiEmbeddings: true,        // vectors for search by meaning, when a provider in the chain can make them
  aiFinals: true,            // find versions of one thing and suggest which to keep
  aiMonthlyBudget: 5,        // USD; 0 = no cap
  aiJsonSchema: true,        // set from the connection probe
  aiArrangeFailedAt: 0,      // written by the AI runner: when arranging last failed
  aiOutageRequeued: false,   // written by the AI runner after an outage requeue

  // Housekeeping
  logMaxMB: 5,

  // Status Studio. Off until the notice is accepted, and dry-run until the
  // user deliberately goes live — the two most reversible defaults there are.
  statusEnabled: false,
  statusConsent: false,
  statusPaused: false,
  statusDryRun: true,
  statusMaxPerDay: 3,
  statusMinGapMin: 120,
  statusCatchupMin: 120,
  statusQuietFrom: '',
  statusQuietTo: '',
  statusFolder: '',
  statusFooter: '',
  statusAiPrompt: '',
  statusAiChatAware: false,

  // First run
  setupComplete: false,
  consentAccepted: false,
};

// The last successful read. A file that exists but momentarily can't be read
// or parsed (locked mid-write, transient I/O) must not be mistaken for a fresh
// install: that would show the first-run wizard on a configured machine, and
// the next write() would merge the user's patch over defaults - wiping the
// stored folders and the encrypted AI key.
let lastGood = null, lastGoodAt = 0;   // and the date of the file it was read from
// True while the file is there but neither it nor its backup can be read: the
// values handed out are then defaults, not the owner's. Callers that would act
// on them (the shell's login-item sync, the health report) ask unreadable().
let unreadableNow = false;
let reported = false;
let restored = false;                  // a missing file was put back; said once in the log
// What was restored but could not be written back (a full disk, say): answered
// from memory, and written again only after a while.
let unwritten = null, writeAgainAt = 0;
const WRITE_AGAIN_MS = 15 * 1000;
let setAside = false;
// True when the last read failed because the file could not be opened (locked,
// I/O error) rather than because it was damaged. Its contents may be perfectly
// good, so a write must not replace them with defaults.
let readFailed = false;

const BAK = FILE + '.bak';
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
function pause(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (_) {} }

// The parsed object, null when the text is not usable settings (empty, cut
// off, zero-filled after a power cut), undefined when the file is missing.
function parseFile(file) {
  let text;
  for (let attempt = 0; ; attempt++) {
    try { text = fs.readFileSync(file, 'utf8'); break; }
    catch (e) {
      if (e.code === 'ENOENT') return undefined;
      if (attempt >= 3) throw e;
      pause(25);
    }
  }
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch (_) { return null; }
}

const dateOf = (file) => { try { return fs.statSync(file).mtimeMs; } catch (_) { return 0; } };

// The copies of this file and of the list of saved files (.bak) are asked for
// when the file itself is lost. A copy that cannot be read then may only be in
// use for a moment, so it is waited for and nothing is saved meanwhile. One
// that still cannot be read after two minutes, or at a later start, is given
// another name - never deleted - and things go on without it. A program that
// holds it does not allow even that: then the waiting goes on.
// The start of the waiting is noted beside the copy, because the shell and the
// engine both read this file, and for the next start.
const COPY_WAIT_MS = 2 * 60 * 1000, COPY_AGAIN_MS = 3000;
const waiting = new Map();             // copy -> { since, again }
const running = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function setCopyAside(bak) {
  const now = Date.now(), date = dateOf(bak);
  let wait = waiting.get(bak);
  if (!wait) {
    let note = null;
    try { note = JSON.parse(fs.readFileSync(bak + '.waiting', 'utf8')); } catch (_) {}
    if (note && note.date === date && note.since > 0) wait = { since: note.pid !== process.pid && running(note.pid) ? note.since : 0 };
    else {
      wait = { since: now };
      try { fs.writeFileSync(bak + '.waiting', JSON.stringify({ pid: process.pid, since: now, date })); } catch (_) {}
      console.error('[backup copy] ' + bak + ' is needed and cannot be read right now - nothing is saved over it, and it is tried again');
    }
    waiting.set(bak, wait);
  }
  wait.again = now + COPY_AGAIN_MS;
  if (wait.since > now) wait.since = now;                  // the clock was put back
  if (now - wait.since < COPY_WAIT_MS) return '';
  const aside = bak + '.unreadable-' + new Date(now).toISOString().replace(/[:.]/g, '-');
  try { fs.renameSync(bak, aside); console.error('[backup copy] ' + bak + ' could not be read for a long time and was set aside as ' + aside); }
  catch (e) { if (e.code !== 'ENOENT') return ''; }        // no longer there: the other process did it
  copyDone(bak);
  return aside;
}
function copyDone(bak) {
  waiting.delete(bak);
  try { fs.rmSync(bak + '.waiting', { force: true }); } catch (_) {}
}
// Whether the copy was refused a moment ago and still is: asked without the
// patience of a real attempt, because captures and reads of the settings do.
function copyRefused(bak) {
  const left = (waiting.get(bak)?.again || 0) - Date.now();
  if (left <= 0 || left > COPY_AGAIN_MS) return false;
  try { fs.closeSync(fs.openSync(bak, 'r')); return false; } catch (e) { return e.code !== 'ENOENT'; }
}
// { value } of a copy, or { aside } once it has been set aside; an error while it is waited for.
function readCopy(bak, readFile) {
  if (copyRefused(bak)) throw new Error('The backup copy ' + bak + ' cannot be opened right now.');
  try { const value = readFile(bak); copyDone(bak); return { value }; }
  catch (e) { const aside = setCopyAside(bak); if (!aside) throw e; return { aside }; }
}

// Puts the settings back in place of a missing or damaged file. Those that
// came from the copy may lack the last change, so they carry the time.
function restore(held, fromCopy) {
  if (!unwritten) unwritten = fromCopy ? { ...held, settingsRestoredAt: Date.now() } : held;
  const values = unwritten;
  if (Date.now() >= writeAgainAt) {
    try { atomicWrite(values); unwritten = null; writeAgainAt = 0; }
    catch (_) { writeAgainAt = Date.now() + WRITE_AGAIN_MS; }
  }
  return values;
}

// The settings cannot be told right now: what was read before is served, or
// failing that, defaults that can't hijack a configured install into setup.
// Nothing may be saved over what is there.
function unopened() {
  readFailed = true;
  if (lastGood) return finish(lastGood, true);
  unreadableNow = true;
  return { ...DEFAULTS, setupComplete: true, consentAccepted: true };
}

function read() {
  let s = {};
  let existed = false;
  let parsed, at = dateOf(FILE);       // asked for first: a file replaced meanwhile is newer than this
  try { parsed = parseFile(FILE); readFailed = false; }
  catch (_) {
    // Still locked after a few tries: serve the last good copy; failing that,
    // defaults that can't hijack a configured install into setup.
    if (lastGood) return finish(lastGood, true);
    unreadableNow = true;
    readFailed = true;
    return { ...DEFAULTS, setupComplete: true, consentAccepted: true };
  }
  if (parsed) unwritten = null;
  if (parsed === undefined) {
    // A missing file is a first run only when nothing was ever saved here. The
    // copy beside it, or what this process read before, says otherwise.
    let held = unwritten || lastGood, fromCopy = false;
    // The other process may have saved changes since this one last read.
    if (!unwritten && (!held || dateOf(BAK) > lastGoodAt)) {
      let copy;
      try { copy = readCopy(BAK, parseFile).value; } catch (_) { return unopened(); }
      if (copy) { held = copy; fromCopy = true; }
    }
    unreadableNow = false;
    if (!held) return { ...DEFAULTS };
    // The other process may have put it back, or been replacing it, just now.
    if (!unwritten) { pause(50); at = dateOf(FILE); try { parsed = parseFile(FILE); } catch (_) {} }
    if (!parsed) {
      if (!restored) console.error('[settings] settings.json was missing - using ' + (fromCopy ? 'the copy saved before the last change' : 'the settings read before'));
      restored = true;
      parsed = restore(held, fromCopy);
      at = dateOf(unwritten ? BAK : FILE);
    }
  }
  if (parsed === null) {
    // Damaged. The copy kept by the last good write takes its place.
    let backup = null;
    if (!unwritten) {
      try { backup = readCopy(BAK, parseFile).value; }
      catch (_) { if (!lastGood || dateOf(BAK) > lastGoodAt) return unopened(); }
    }
    if (unwritten || backup) {
      if (!unwritten) console.error('[settings] settings.json could not be read - using the copy saved before the last change');
      parsed = restore(backup, true);
      at = dateOf(unwritten ? BAK : FILE);
    } else {
      unreadableNow = true;
      if (!reported) { reported = true; console.error('[settings] settings.json could not be read and there is no usable backup - using defaults until settings are saved again'); }
      if (lastGood) return finish(lastGood, true);
      return { ...DEFAULTS, setupComplete: true, consentAccepted: true };
    }
  }
  s = parsed;
  existed = true;
  lastGood = s;
  lastGoodAt = at;
  unreadableNow = false;
  return finish(s, existed);
}

function finish(stored, existed) {
  const s = { ...stored };
  // Older versions persisted every default with every unrelated settings
  // edit. Adopt the new default once and retain subsequent layout choices.
  if (s.cloudLayout === 'source-date' && !s.cloudLayoutChosen) s.cloudLayout = 'content';
  // The app now opens on Ask anything. Home was the default every install
  // saved, so it is replaced once; a start view chosen since then is kept.
  if (s.uiTheme === 'system' && !s.uiThemeChosen) s.uiTheme = 'dark';
  if (s.uiStartView === 'overview' && !s.uiStartViewChosen) s.uiStartView = 'search';
  // Someone already running the pre-desktop version has a settings file but no
  // setupComplete flag - they've long since linked, so don't send them through
  // the first-run wizard.
  if (existed && s.setupComplete === undefined) s.setupComplete = true;
  if (existed && s.consentAccepted === undefined) s.consentAccepted = true;
  return { ...DEFAULTS, ...s };
}

// Written to a temporary file, flushed to disk, then swapped in. The file it
// replaces is kept as settings.json.bak first, but only when it still reads
// back: a damaged file must never overwrite the good backup.
function atomicWrite(next) {
  fs.mkdirSync(paths.DATA_DIR, { recursive: true });
  // The desktop shell and the engine both write this file; a temporary name
  // of its own per process keeps one from renaming the other's half-written copy.
  const tmp = FILE + '.' + process.pid + '.tmp';
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, JSON.stringify(next, null, 2));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const date = dateOf(tmp);
    let current = null;
    try { current = parseFile(FILE); } catch (_) {}
    if (current) { try { fs.copyFileSync(FILE, BAK); } catch (_) {} }
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(tmp, FILE); return date; }
      catch (e) {
        // Windows refuses a rename while another process has the file open
        // for a moment (an antivirus scan, the other process reading it).
        if (!RETRY_CODES.has(e.code) || attempt >= 5) throw e;
        pause(20 * (attempt + 1));
      }
    }
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    throw e;
  }
}

function write(patch) {
  const base = read();
  // The file is there but could not be opened, and nothing good was read before:
  // the values in hand are defaults. Writing them would replace the owner's
  // settings, so nothing is saved this time.
  if (readFailed) throw new Error('The settings file could not be opened right now, so nothing was saved. Try again in a moment.');
  // Writing over a damaged file replaces it with defaults plus this change.
  // Keep the damaged bytes beside it, once, in case something can be saved.
  if (unreadableNow && !setAside) {
    try {
      if (fs.existsSync(FILE)) fs.copyFileSync(FILE, path.join(paths.DATA_DIR, 'settings.corrupt-' + Date.now() + '.json'));
      setAside = true;
    } catch (_) {}
  }
  const next = { ...base, ...patch };
  if (Object.hasOwn(patch, 'cloudLayout')) next.cloudLayoutChosen = true;
  if (Object.hasOwn(patch, 'uiTheme')) next.uiThemeChosen = true;
  if (Object.hasOwn(patch, 'uiStartView')) next.uiStartViewChosen = true;
  lastGoodAt = atomicWrite(next);
  unwritten = null;
  lastGood = next;
  unreadableNow = false;
  return next;
}

const unreadable = () => unreadableNow;

module.exports = { read, write, unreadable, readCopy, copyRefused, FILE, DEFAULTS };

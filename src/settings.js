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
  gmailClientId: '',
  gmailClientSecretEnc: '',
  gmailTokensEnc: '',
  gmailQuery: 'has:attachment',
  gmailSyncMinutes: 0,
  gmailMaxAttachmentMB: 25,
  gmailMaxMessagesPerSync: 500,
  aiChainEnabled: false,
  aiMode: 'assist',          // manual | assist (manual, then auto for new items) | auto
  aiAnalyseImages: true,
  aiAnalyseChats: true,
  aiAnalyseVideos: true,
  aiAnalyseDocuments: true,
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
let lastGood = null;
// True while the file is there but neither it nor its backup can be read: the
// values handed out are then defaults, not the owner's. Callers that would act
// on them (the shell's login-item sync, the health report) ask unreadable().
let unreadableNow = false;
let reported = false;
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

function read() {
  let s = {};
  let existed = false;
  let parsed;
  try { parsed = parseFile(FILE); readFailed = false; }
  catch (_) {
    // Still locked after a few tries: serve the last good copy; failing that,
    // defaults that can't hijack a configured install into setup.
    if (lastGood) return finish(lastGood, true);
    unreadableNow = true;
    readFailed = true;
    return { ...DEFAULTS, setupComplete: true, consentAccepted: true };
  }
  if (parsed === undefined) {
    // A genuinely missing file is a genuine first run.
    unreadableNow = false;
    return { ...DEFAULTS };
  }
  if (parsed === null) {
    // Damaged. The copy kept by the last good write takes its place.
    let backup = null;
    try { backup = parseFile(BAK); } catch (_) {}
    if (backup) {
      console.error('[settings] settings.json could not be read - using the copy saved before the last change');
      try { atomicWrite(backup); } catch (_) {}
      parsed = backup;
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
    let current = null;
    try { current = parseFile(FILE); } catch (_) {}
    if (current) { try { fs.copyFileSync(FILE, BAK); } catch (_) {} }
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(tmp, FILE); break; }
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
  atomicWrite(next);
  lastGood = next;
  unreadableNow = false;
  return next;
}

const unreadable = () => unreadableNow;

module.exports = { read, write, unreadable, FILE, DEFAULTS };

'use strict';
// The engine-facing surface: configuration, the job runner, and the passes.
//
// Work is a queue of small jobs — label this photo, read this document,
// transcribe this voice note, read the next stretch of this chat into topics,
// embed these labels, judge this set of versions — drained a few at a time
// against a chain of providers. Then the arrange passes group what was
// learned into albums, projects and themes. Everything is cached by content,
// so a second run over the same library costs nothing. A run can be paused
// and resumed, narrowed to one file, and throttled to leave the PC alone.
const settings = require('../settings');
const store = require('../store');
const messages = require('../messages');
const ai = require('./store');
const label = require('./label');
const arrange = require('./arrange');
const probeMod = require('./probe');
const { probe } = probeMod;
const { PRESETS, costOf, audioCapCostOf, priceFor } = require('./presets');
const { AiError, reachable } = require('./provider');
// Who is resting, for how long, and how fast to ask: see limits.js.
const limits = require('./limits');
const appConfig = require('../config');
try { limits.configure({ file: appConfig && appConfig.DATA_DIR ? appConfig.DATA_DIR + '/ai-rest.json' : null }); } catch (_) {}

// Loaded when first needed, so the runner's own dependencies stay the few
// above and the passes that build on it can be swapped under test.
const topics = () => require('./topics');
const finals = () => require('./finals');
const embedMod = () => require('./embed');
const documents = () => require('../content/documents');

const CONCURRENCY = 3;
// A model on this machine is already using every core for a single request,
// so asking it for three at once splits the same cores and adds contention
// rather than throughput. Remote providers are waiting on a network round
// trip and still want the parallelism.
const LOCAL_CONCURRENCY = 1;
const MAX_ATTEMPTS = 3;

// provider -> key. The shell decrypts and hands these over in memory; the
// plaintext never lands in settings.json, a log, or this repo.
let apiKeys = {};
// This credential is for a single fixed service. Keep it out of the chat
// provider map, test-connection configs, and provider error objects.
let yiddishToolsKey = '';
const setYiddishToolsKey = key => { yiddishToolsKey = typeof key === 'string' ? key.trim() : ''; };
const hasYiddishToolsKey = () => !!yiddishToolsKey;
let autoAvailability = { models: [], ready: false, checkedAt: 0, notice: 'Availability is checked when Auto starts working.' };
let autoPreparing = null;
let autoKeyVersion = 0;
let lastAutoChoice = null;
const setKeys = (map) => {
  const next = map && typeof map === 'object' ? { ...map } : {};
  // A provider whose key changed starts clean: a refused or exhausted key's
  // rests say nothing about the new one. The same key, handed over again at
  // every start, keeps its rests (limits.noteKey compares fingerprints).
  for (const who of new Set([...Object.keys(apiKeys), ...Object.keys(next)])) {
    try { if (limits.noteKey(who, next[who] || '')) console.log(`[ai] ${who}: new key — its rests are cleared`); } catch (_) {}
  }
  if (next.openai !== apiKeys.openai) {
    autoKeyVersion++;
    autoAvailability = { models: [], ready: false, checkedAt: 0, notice: 'Availability is checked when Auto starts working.' };
    autoPreparing = null; lastAutoChoice = null;
  }
  apiKeys = next;
  if (settings.read().aiOpenaiModelMode === 'auto') Promise.resolve(prepareAutoRouting()).catch(() => {});
};
// An older shell sends one key with no provider; attribute it to the configured one.
const setKey = (k) => { const who = settings.read().aiProvider; apiKeys = k && who ? { [who]: k } : {}; };
// One provider's key is dropped from memory (the custom address changed, so
// the key saved for the old one must not travel to the new one).
const forgetKey = (who) => {
  if (!who || !Object.prototype.hasOwnProperty.call(apiKeys, who)) return false;
  const next = { ...apiKeys };
  delete next[who];
  setKeys(next);
  return true;
};
const keyFor = (who) => apiKeys[who] || '';
const hasKey = (who) => !!keyFor(who || settings.read().aiProvider);

let state = {
  running: false,
  phase: 'idle',          // idle | labelling | arranging | finals
  done: 0, total: 0, failed: 0, skipped: 0,
  cost: 0, costCap: 0, tokensIn: 0, tokensOut: 0,
  message: '',
  error: null,
  startedAt: null,
  runId: null,
  current: '',            // what the runner is on, for the progress line
};
let cancelRequested = false;
// Chat jobs of this pass that found the chat up to date. Every new message
// queues them, and most have nothing to do: that is no run to put on record.
let upToDate = { done: 0, skipped: 0 };
// Files a person pointed at for this run ("Index this file", "Transcribe").
// Asking for one by name overrides the switch that says its kind is not read
// automatically.
let askedFor = new Set();

// What the last "Test connection" learned, and what a run learns the hard way.
// Keyed by the exact endpoint, because the answer changes with the model name.
// One entry per endpoint and model: with fallback models in the chain, more
// than one of them can be found blind.
//
// None of it is for ever. One refused picture or one bad voice note used to
// switch a model's eyes or a provider's ears off until the app restarted, and
// the whole queue then waited behind it. A mark now lapses by itself (half an
// hour for pictures, an hour for speech and vectors), and it takes more than
// one bad file to set it.
const VISION_OFF_MS = 30 * 60 * 1000;
const CAP_OFF_MS = 60 * 60 * 1000;
const lapsed = (map, k, ms) => { const at = map.get(k); if (!at) return true; if (Date.now() - at > ms) { map.delete(k); return true; } return false; };
const visionOff = new Map();                          // "address|model" -> when it was found unable to read pictures
const visionKey = (c) => `${c.baseUrl}|${c.model}`;
const visionIsOff = (c) => !lapsed(visionOff, visionKey(c), VISION_OFF_MS);
const noteVisionOff = (c) => { visionOff.set(visionKey(c), Date.now()); };
const noteVisionOk = (c) => { visionOff.delete(visionKey(c)); imageRejects = 0; lastRejected = ''; capOk(c.provider + '|audio'); capOk(c.provider + '|embed'); };
let imageRejects = 0;                                 // photos rejected in a row, reset by any success
let lastRejected = '';                                // the photo that was rejected last: the same one twice counts once
const eyesChecked = new Map();                        // "address|model" -> when the red-square test last ran for it
// A refusal that says the model has no image input at all - not that this
// picture was bad ("could not process image" is about the picture).
const NO_IMAGE_INPUT = /does(?: not|n't) (?:support|accept) (?:image|vision|multimodal)|(?:image|vision|multimodal)(?: input| inputs)?(?: is| are)? not supported|not a (?:vision|multimodal) model/i;
const NO_EYES = 'no model in the chain can read images';
// The same for speech and vectors: a provider whose audio or embeddings
// endpoint is missing is not asked again for an hour.
const capOff = new Map();                             // "provider|audio" / "provider|embed" -> when
const capIsOff = (k) => !lapsed(capOff, k, CAP_OFF_MS);
const capStrikes = new Map();                         // same keys -> { n, item }: requests refused in a row
// One refused file is that file. Two different ones in a row, with no success
// in between, is the endpoint.
function capStrike(k, item) {
  const had = capStrikes.get(k);
  if (had && had.item === item) return false;
  const n = (had ? had.n : 0) + 1;
  if (n < 2) { capStrikes.set(k, { n, item }); return false; }
  capStrikes.delete(k); capOff.set(k, Date.now());
  return true;
}
const capOk = (k) => { capStrikes.delete(k); capOff.delete(k); embedMissing.delete(k); };
// A vector model the provider says it does not know. Once can be a bad moment,
// and new vectors of another model are found by no search; the third time, an
// hour apart each, it has been withdrawn, and another provider may take over.
const embedMissing = new Map();                       // "provider|embed" -> times in a row
function noteEmbedMissing(c) {
  const k = c.provider + '|embed', n = (embedMissing.get(k) || 0) + 1;
  capOff.set(k, Date.now()); embedMissing.set(k, n);
  if (n >= 3) limits.rest(c.provider, c.embedModel, DAY, limits.WITHDRAWN);
}
const withdrawn = (c) => limits.restOf(c.provider, c.embedModel).why === limits.WITHDRAWN;

// The chain: the configured provider first, then each fallback that has a
// key, and within each provider its chosen model first, then the preset's
// other models that can do the job. A model or provider that just refused work
// rests for as long as the refusal says (limits.js), so the runner walks past
// it instead of asking again every single item.

function chainProviders() {
  const s = settings.read();
  const first = s.aiProvider;
  if (!s.aiChainEnabled) return [first];
  const rest = (s.aiChain || []).filter((x) => x && x !== first);
  return [first, ...rest];
}

function remainingBudget() {
  const limit = Number(settings.read().aiMonthlyBudget) || 0;
  if (!limit) return Infinity;
  return Math.max(0, limit - spentThisMonth());
}

async function prepareAutoRouting(force = false, preview = false) {
  if ((!preview && (settings.read().aiOpenaiModelMode !== 'auto' || !chainProviders().includes('openai'))) || !hasKey('openai')) return autoAvailability;
  if (autoPreparing) return autoPreparing;
  if (!force && autoAvailability.checkedAt && Date.now() - autoAvailability.checkedAt < (autoAvailability.ready ? 15 * 60 * 1000 : 60 * 1000)) return autoAvailability;
  const version = autoKeyVersion, cfg = configFor('openai');
  const work = (async () => {
    try {
      const result = await require('./models').getModels({ provider: 'openai', apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, force });
      if (version !== autoKeyVersion) return autoAvailability;
      autoAvailability = { models: result.ok ? result.models : [], ready: !!result.ok, checkedAt: Date.now(), notice: result.ok ? '' : (result.error || 'OpenAI model availability could not be checked. Your queue is kept.') };
    } catch (_) {
      if (version === autoKeyVersion) autoAvailability = { models: [], ready: false, checkedAt: Date.now(), notice: 'OpenAI model availability could not be checked. Your queue is kept.' };
    }
    return autoAvailability;
  })();
  autoPreparing = work;
  try { return await work; } finally { if (autoPreparing === work) autoPreparing = null; }
}

function autoPlan(needs = {}) {
  const base = configFor('openai');
  return require('./auto-router').plan({ task: needs.task, needs, request: needs.request, record: needs.record, models: autoAvailability.models, manualModel: base.model, budgetRemaining: remainingBudget(), strength: settings.read().aiOpenaiStrength });
}

function autoRoutingStatus(preview = false) {
  const enabled = settings.read().aiOpenaiModelMode === 'auto';
  if (!enabled && !preview) return { enabled: false, routes: [], lastChoice: null };
  const routes = [
    { role: 'routine', label: 'Photos, short requests and routine tagging', task: 'label_image' },
    { role: 'visual', label: 'Video scenes and scanned pages', task: 'label_video' },
    { role: 'complex', label: 'Complex documents and archive questions', task: 'archive_answer', complex: true },
  ].map(route => { const chosen = autoPlan(route)[0]; return { role: route.role, label: route.label, model: chosen?.model || null, available: !!chosen }; });
  const budget = Number(settings.read().aiMonthlyBudget) || 0;
  const notice = (autoAvailability.notice || 'Chooses a listed OpenAI model for each job.') + (budget ? ' Monthly AI budget: $' + budget + '.' : ' No monthly spending limit is set.');
  return { enabled, preview, ready: autoAvailability.ready, checkedAt: autoAvailability.checkedAt || null, budget, notice, routes, lastChoice: lastAutoChoice };
}

// The next provider that could actually do this job: has a key if it needs one,
// isn't benched, and has the ability the job needs — eyes for a photograph,
// ears for a voice note, an embeddings model for vectors.
//
// Free tiers count per model at Gemini and Groq, so a second model of the same
// provider is a second allowance, not a second try at the same one.
function candidates(needs = {}) {
  const out = [];
  for (const who of chainProviders()) {
    if (!who) continue;
    const base = configFor(who);
    if (base.keyRequired && !hasKey(who)) continue;
    const fb = (PRESETS[who] && PRESETS[who].fallbacks) || {};
    const extra = (needs.needsAudio || needs.needsEmbed) ? []
      : needs.needsVision ? (fb.vision || []) : (fb.text || fb.vision || []);
    if (who === 'openai' && settings.read().aiOpenaiModelMode === 'auto' && !needs.needsAudio && !needs.needsEmbed) {
      for (const choice of autoPlan(needs)) out.push({ ...base, model: choice.model, openaiApiMode: 'auto', openaiReasoningEffort: 'auto', autoRole: choice.role, autoReason: choice.reason, automatic: true });
      continue;
    }
    const models = [base.model, ...extra].filter((m, i, a) => m && a.indexOf(m) === i);
    for (const model of models) out.push(model === base.model ? base : { ...base, model, fallback: true });
  }
  if (needs.needsEmbed) { const home = vectorHome(); if (home) return out.filter((c) => c.embedModel === home.embedModel); }
  return out;
}
// Vectors compare only within one model, so new ones are made by the model
// most of the library is in, as long as someone in the chain has it: a rest or
// an hour of refusals is waited for. Null when there are none yet, or nobody
// has their model.
let vectorRows = { rev: -1, at: 0, rows: [] };
function vectorModels() {
  try {
    const rev = ai.embeddingsRevision(), old = Date.now() - vectorRows.at > 60 * 1000;
    // Counting reads every vector, and which model leads hardly ever changes.
    if (rev !== vectorRows.rev && (old || !vectorRows.rows.length)) vectorRows = { rev, at: Date.now(), rows: ai.embeddingModels() };
  } catch (_) { return []; }
  return vectorRows.rows;
}
function vectorHome() {
  for (const { model } of vectorModels()) {
    const who = chainProviders().find((w) => { const c = w && configFor(w); return c && c.embedModel === model && (!c.keyRequired || hasKey(w)) && !withdrawn(c); });
    if (who) return configFor(who);
  }
  return null;
}
const vectorCount = (model) => (vectorModels().find((r) => r.model === model) || { c: 0 }).c;
// Embeddings and speech have their own model; that is the one that rests.
const restModelOf = (c, needs) => (needs.needsEmbed ? c.embedModel : needs.needsAudio ? c.audioModel : c.model);
function able(c, needs) {
  if (needs.needsVision && visionIsOff(c)) return false;
  if (needs.needsAudio && (!c.audioModel || capIsOff(c.provider + '|audio'))) return false;
  if (needs.needsEmbed && (!c.embedModel || capIsOff(c.provider + '|embed'))) return false;
  return true;
}
function pickProvider(needs = {}) {
  const now = Date.now();
  for (const c of candidates(needs)) {
    if (!able(c, needs)) continue;
    if (limits.restingUntil(c.provider, restModelOf(c, needs)) > now) continue;
    return { ...c, restModel: restModelOf(c, needs) };
  }
  return null;
}
// When nothing can take a job right now: the soonest something will, or null
// when nothing in the chain could do it even then (no key, no such ability).
function nextAvailable(needs = {}) {
  let best = null;
  const home = needs.needsEmbed && vectorHome();
  for (const c of candidates(needs)) {
    const m = restModelOf(c, needs);
    let r = limits.restOf(c.provider, m);
    if (!able(c, needs)) {
      // The library's own provider does not take vectors just now: nobody else's will do.
      const off = home && capOff.get(c.provider + '|embed');
      if (!off) continue;
      if (off + CAP_OFF_MS > r.until) r = { until: off + CAP_OFF_MS, why: 'not answering for vectors' };
    }
    if (!best || r.until < best.until) best = { until: r.until, provider: c.provider, model: m, why: r.why };
  }
  return best;
}
const clock = (ms) => { const d = new Date(ms); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
// A rest that is about the line or the service, not about an allowance.
const OUTAGE = /could not be reached|not answering|its server had an error|busy right now|too slow to answer/;
function waitMessage(next, needs = {}) {
  if (!next && settings.read().aiOpenaiModelMode === 'auto' && hasKey('openai')) return autoAvailability.notice || 'Auto has no available model with enough budget headroom for this job. The queue is kept; check the monthly budget or switch to a manual model.';
  // There are models, but none of them can do this kind of work.
  if (!next && needs.needsVision && candidates(needs).length) return 'The model could not read pictures. Press Test connection in AI settings, or wait 30 minutes. The queue is kept.';
  if (!next) return 'No provider in the AI chain has a working key yet. Add one in AI settings; the queue is kept.';
  const tomorrow = new Date(next.until).toDateString() !== new Date().toDateString();
  if (OUTAGE.test(next.why || '')) return `Waiting for the AI service - ${next.provider} is tried again around ${clock(next.until)}${tomorrow ? ' tomorrow' : ''} (${next.why}). Nothing is lost. The queue resumes by itself.`;
  return `Waiting for free AI quota — ${next.provider} is back around ${clock(next.until)}${tomorrow ? ' tomorrow' : ''} (${next.why}). Nothing is lost; the queue resumes by itself.`;
}
function waitError(next, needs) {
  const e = new AiError(waitMessage(next, needs), { kind: 'wait', retryable: true });
  e.until = next ? next.until : Date.now() + (settings.read().aiOpenaiModelMode === 'auto' ? 60 * 1000 : 15 * 60 * 1000);
  return e;
}
// A model name saved for one provider that plainly belongs to another (an
// OpenRouter "vendor/model:free" under Anthropic, say) would fail every call;
// such a name is ignored in favour of the provider's own default.
function foreignModel(who, m) {
  if (!m) return false;
  if (who === 'anthropic') return !/^claude/i.test(m);
  if (who === 'gemini') return !/^(models\/)?(gemini|gemma|learnlm)/i.test(m);
  if (who === 'openai') return m.includes('/') || (m.includes(':') && !/^ft:[A-Za-z0-9_.:-]+$/.test(m));
  return false;
}

function configFor(who) {
  const s = settings.read();
  const preset = PRESETS[who] || PRESETS.custom;
  // Model and address follow the provider: the fields the user typed belong to
  // the provider they were typed for, and a fallback uses its own preset.
  const isCurrent = who === s.aiProvider;
  let model = isCurrent
    ? (s.aiModel || preset.defaultModel)
    : ((s.aiChainModels || {})[who] || preset.defaultModel || '');
  if (foreignModel(who, model)) model = preset.defaultModel || '';
  // Only a custom or a local provider has an address of its own. For every
  // other one the address is the provider's, whatever the settings file says:
  // a changed aiBaseUrl must never send a saved key, photos or chat text to
  // a server the key was not saved for.
  const ownAddress = isCurrent && (who === 'custom' || !PRESETS[who] || !!preset.local);
  return {
    provider: who,
    model,
    baseUrl: ((ownAddress && s.aiBaseUrl) || preset.baseUrl || '').trim(),
    apiKey: keyFor(who),
    jsonSchema: s.aiJsonSchema !== false,
    openaiApiMode: s.aiOpenaiApiMode || 'auto',
    openaiModelMode: who === 'openai' ? s.aiOpenaiModelMode || 'manual' : 'manual',
    openaiReasoningEffort: s.aiOpenaiReasoningEffort || 'auto',
    keyRequired: preset.keyRequired,
    local: !!preset.local,
    audioModel: preset.audio ? preset.audio.model : '',
    embedModel: preset.embeddings ? preset.embeddings.model : '',
    embedDims: preset.embeddings ? preset.embeddings.dims : 0,
    embedInputType: !!(preset.embeddings && preset.embeddings.inputType),
  };
}

function config() {
  const s = settings.read();
  return configFor(s.aiProvider);
}

// What the chain can do, all told — the settings pane says it in words.
function capabilities() {
  const out = { vision: false, audio: false, embeddings: false, audioBy: null, embeddingsBy: null };
  for (const who of chainProviders()) {
    if (!who) continue;
    const c = configFor(who);
    if (c.keyRequired && !hasKey(who)) continue;
    if (!visionIsOff(c)) out.vision = true;
    if (c.audioModel && !capIsOff(who + '|audio') && !out.audio) { out.audio = true; out.audioBy = who; }
    if (c.embedModel && !capIsOff(who + '|embed') && !withdrawn(c) && !out.embeddings) { out.embeddings = true; out.embeddingsBy = who; }
  }
  const home = vectorHome();
  if (home) { out.embeddings = true; out.embeddingsBy = home.provider; }
  return out;
}

// The few numbers a progress bar needs, without the census and the counts the
// full status carries (it is asked for every second while a run is going).
const progress = () => ({ ...state, jobs: ai.jobCounts(), paused: pausedNow() });

function status() {
  const s = settings.read();
  const main = configFor(s.aiProvider);
  const counts = ai.jobCounts();
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const cap = capabilities();
  let localDocuments = { running: false };
  try { localDocuments = documents().status(); } catch (_) {}
  return {
    enabled: !!s.aiEnabled,
    configured: !!(s.aiProvider && (!main.keyRequired || hasKey(s.aiProvider))),
    provider: s.aiProvider,
    model: main.model,
    modelMode: s.aiProvider === 'openai' ? s.aiOpenaiModelMode || 'manual' : 'manual',
    autoRouting: autoRoutingStatus(),
    consent: !!s.aiConsent,
    mode: s.aiMode || 'assist',
    paused: pausedNow(s),
    localDocuments,
    coverage: census(),
    analyseImages: s.aiAnalyseImages !== false,
    analyseChats: s.aiAnalyseChats !== false,
    analyseVideos: s.aiAnalyseVideos !== false,
    analyseDocuments: s.aiAnalyseDocuments !== false,
    transcribeAudio: !!s.aiTranscribeAudio,
    topics: s.aiTopics !== false,
    embeddings: s.aiEmbeddings !== false,
    finals: s.aiFinals !== false,
    // Off unless the owner asked for it: the words of a document stay on this PC.
    sendDocumentText: s.aiSendDocumentText === true,
    capabilities: cap,
    ...state,
    jobs: counts,
    queuedByType: ai.queuedByType(),
    spendThisMonth: ai.spendSince(monthStart.getTime()),
    // What the cap is actually counting — the same number unless a model with
    // no published price was used, in which case it is the dearest-rate guess.
    budgetUsed: ai.spendCapSince(monthStart.getTime()),
    budget: s.aiMonthlyBudget || 0,
    groups: { media: ai.listGroups('media').length, chat: ai.listGroups('chat').length, topic: ai.listGroups('topic').length },
    counts: {
      labels: { image: ai.labelCount('image'), video: ai.labelCount('video'), document: ai.labelCount('document'), audio: ai.labelCount('audio'), chat: ai.labelCount('chat') },
      topics: ai.topicCount(),
      embeddings: ai.embeddingCount(),
      finalsSuggested: typeof ai.finalSetCount === 'function' ? ai.finalSetCount('suggested') : ai.listFinalSets('suggested').length,
      finalsKept: typeof ai.finalMarkCount === 'function' ? ai.finalMarkCount() : ai.allFinalMarks().length,
    },
    lastRun: ai.lastRun(),
    chainEnabled: !!s.aiChainEnabled,
    freePlans: limits.freePlans(),
    chain: chainProviders().filter(Boolean).map((who) => {
      const c = configFor(who);
      const rest = limits.restOf(who, c.model);
      const until = rest.until;
      const fb = (PRESETS[who] && PRESETS[who].fallbacks) || {};
      const models = [c.model, ...(fb.vision || []), ...(fb.text || [])].filter((m, i, a) => m && a.indexOf(m) === i).map((m) => {
        const r = limits.restOf(who, m);
        return { model: m, restingUntil: r.until > Date.now() ? r.until : null, why: r.until > Date.now() ? r.why : '' };
      });
      return {
        restWhy: until > Date.now() ? rest.why : '',
        models,
        provider: who,
        model: c.model,
        modelMode: c.openaiModelMode,
        hasKey: !hasKey(who) ? false : true,
        keyRequired: !!c.keyRequired,
        needsModel: !c.model,
        editableModel: who !== s.aiProvider,
        restingUntil: until > Date.now() ? until : null,
        blind: visionIsOff(c),
        audio: !!c.audioModel && !capIsOff(who + '|audio'),
        audioModel: c.audioModel || '',
        embeddings: !!c.embedModel && !capIsOff(who + '|embed'),
        embedModel: c.embedModel || '',
      };
    }),
  };
}

// What a full pass would cost, before a penny is spent. Token figures come from
// measured shapes: ~1.6k in / 800 out per detailed photo, ~1.1k in per video
// frame, ~1.6k in per scanned page plus ~2.5k for a document's facts, ~1.6k
// in / 150 out per chat, ~3.2k in / 450 out per stretch of conversation.
function estimate() {
  const s = settings.read();
  const c = census();
  const automatic = s.aiProvider === 'openai' && s.aiOpenaiModelMode === 'auto';
  const cfg = automatic ? { ...config(), model: autoPlan({ task: 'estimate', complex: true })[0]?.model || 'gpt-6.1-sol' } : config();
  const cap = capabilities();
  const imgTodo = c.images.todo;
  const vidTodo = c.videos.todo;
  const docTodo = c.documents.todo;
  const audTodo = c.audio ? c.audio.todo : 0;
  const chatTodo = c.chats.todo;

  let topicWindows = 0;
  if (s.aiTopics !== false) {
    try {
      const withText = messages.chatsWithText();
      for (const ch of messages.listChats()) if (withText.has(ch.chatId)) topicWindows += topics().pendingWindows(ch.chatId);
    } catch (_) {}
  }
  let embedTodo = 0;
  if (s.aiEmbeddings !== false && cap.embeddings) {
    const e = configFor(cap.embeddingsBy);
    try { embedTodo = embedMod().pending(e.embedModel, { keep: true }).length; } catch (_) {}
  }
  let finalsTodo = 0;
  try { finalsTodo = s.aiFinals !== false ? ai.listFinalSets('pending').length : 0; } catch (_) {}

  const frames = s.aiVideoFrames || 6, ocr = s.aiOcrPages || 4;
  // A document's words go to the provider (the facts call) only when the
  // owner switched that on; otherwise only its scanned pages are priced.
  const facts = s.aiSendDocumentText === true;
  // The arrange calls: one short line in for everything that has a label
  // (about 70 tokens), sent in batches of about 400, and its number back.
  const n = (b) => (b ? (b.labelled || 0) + (b.todo || 0) : 0);
  const arrangeItems = n(c.images) + n(c.videos) + n(c.documents) + (s.aiTranscribeAudio ? n(c.audio) : 0) + n(c.chats);
  const arrangeBatches = Math.max(3, Math.ceil(arrangeItems / 400));
  const tokensIn = imgTodo * 1600 + vidTodo * frames * 1100 + docTodo * (ocr * 1600 + (facts ? 2500 : 0)) + chatTodo * 1600
    + topicWindows * 3200 + embedTodo * 250 + finalsTodo * 2800 + Math.max(14000, arrangeItems * 70 + arrangeBatches * 1500);
  const tokensOut = imgTodo * 800 + vidTodo * 1600 + docTodo * (ocr * 1600 + (facts ? 300 : 0)) + chatTodo * 150
    + topicWindows * 450 + finalsTodo * 120 + Math.max(5000, arrangeItems * 12 + arrangeBatches * 1000);
  const cost = costOf(cfg.provider, cfg.model, tokensIn, tokensOut);
  // Audio is by the minute, on the provider that transcribes, and only when
  // asked for. The bytes say roughly how long it is.
  let audioSeconds = 0, audioCost = null;
  if (s.aiTranscribeAudio && cap.audio && c.audio) {
    audioSeconds = Math.round((c.audio.bytes || 0) / 2500 * (audTodo / Math.max(1, c.audio.count)));
    const a = configFor(cap.audioBy);
    audioCost = require('./presets').audioCostOf(a.provider, a.audioModel, audioSeconds);
    if (audioCost == null) audioCost = audioCapCostOf(a.provider, a.audioModel, audioSeconds);
  }

  return {
    census: c,
    todo: { images: imgTodo, videos: vidTodo, documents: docTodo, audio: s.aiTranscribeAudio ? audTodo : 0, chats: chatTodo, topicWindows, embeddings: embedTodo, finals: finalsTodo },
    tokensIn, tokensOut,
    cost,
    costKnown: cost !== null,
    audioSeconds, audioCost, audioBy: cap.audioBy, embeddingsBy: cap.embeddingsBy,
    model: automatic ? 'Auto (conservative estimate using ' + cfg.model + ')' : cfg.model,
    provider: cfg.provider,
    analyseImages: s.aiAnalyseImages !== false,
    analyseChats: s.aiAnalyseChats !== false,
    analyseVideos: s.aiAnalyseVideos !== false,
    analyseDocuments: s.aiAnalyseDocuments !== false,
    transcribeAudio: !!s.aiTranscribeAudio && cap.audio,
    audioUnavailable: !!s.aiTranscribeAudio && !cap.audio,
    embeddingsUnavailable: s.aiEmbeddings !== false && !cap.embeddings,
  };
}

// The census walks every record and every label; the dashboard asks for it
// every few seconds. Cached until a label changes or the library grows.
let censusCache = null;
const census = () => {
  const s = settings.read();
  const options = { analyseImages: s.aiAnalyseImages !== false, analyseVideos: s.aiAnalyseVideos !== false, analyseDocuments: s.aiAnalyseDocuments !== false, analyseChats: s.aiAnalyseChats !== false, transcribeAudio: !!s.aiTranscribeAudio };
  // What the library holds is named by its revision where the store gives
  // one; counting it meant sorting every record for each poll.
  const library = typeof store.catalogRevision === 'function' ? store.catalogRevision() : store.listRecords({}).length;
  const key = `${ai.revision()}:${library}:${JSON.stringify(options)}:${s.aiVideoFrames}:${s.aiDocumentPages}:${s.aiOcrPages}:${s.aiSendDocumentText === true}`;
  const age = censusCache ? Date.now() - censusCache.at : Infinity;
  // While a run is going every finished item changes the key; the figures
  // may trail it by a few seconds rather than be recounted each second.
  const fresh = censusCache && (censusCache.key === key ? age < 60000 : (state.running && age < 10000));
  if (!fresh) censusCache = { key, at: Date.now(), value: label.census(options) };
  return censusCache.value;
};

/* ---------------- queueing ---------------- */
const JOB_FOR_KIND = { image: 'label_image', video: 'label_video', document: 'label_document', audio: 'transcribe_audio' };
const MEDIA_JOBS = ['label_image', 'label_video', 'label_document', 'transcribe_audio'];
const kindOn = (s, kind) => kind === 'image' ? s.aiAnalyseImages !== false : kind === 'video' ? s.aiAnalyseVideos !== false : kind === 'document' ? s.aiAnalyseDocuments !== false : kind === 'audio' ? !!s.aiTranscribeAudio : true;

function queueBacklog(ids, { includeChats = true, yiddishId = null } = {}) {
  const s = settings.read();
  const jobs = [];
  // Same walk the estimate uses, so what gets queued is exactly what was priced.
  label.eachCandidate((rec, kind, reason) => {
    if (reason) return;
    if (ids && !ids.has(rec.id)) return;
    if (!ids && !kindOn(s, kind)) return;
    if (rec.id !== yiddishId && label.currentLabel(ai.labelMark(kind, rec.id), s)) return;
    jobs.push({ type: JOB_FOR_KIND[kind], refId: rec.id });
  });
  if (!ids && includeChats && (s.aiAnalyseChats !== false || s.aiTopics !== false)) {
    const withText = messages.chatsWithText();
    for (const c of messages.listChats()) {
      if (!withText.has(c.chatId)) continue;      // nothing to read, nothing to charge for
      if (s.aiAnalyseChats !== false && !ai.labelMark('chat', c.chatId)) jobs.push({ type: 'label_chat', refId: c.chatId });
      if (s.aiTopics !== false) { try { if (topics().pendingWindows(c.chatId) > 0) jobs.push({ type: 'topics_chat', refId: c.chatId }); } catch (_) {} }
    }
  }
  ai.enqueueMany(jobs);
  return jobs.length;
}

// Queue it, unless it is already waiting or has failed before. A finished or
// skipped job comes back (its label changed, so its vector is out of date);
// a failed one does not.
const enqueueUnfailed = (type, refId) => ai.db().prepare(`INSERT INTO ai_jobs (type, ref_id, state, updated_at) VALUES (?,?, 'queued', ?)
  ON CONFLICT(type, ref_id) DO UPDATE SET state = 'queued', attempts = 0, error = NULL, updated_at = excluded.updated_at
  WHERE ai_jobs.state IN ('done', 'skipped')`).run(type, refId, Date.now());

// A chat with a new message. A failed one stays failed, or the same refused
// or cut-off answer is bought again with every message: it gets one more try a
// week after it failed, three times at most, and then waits for Sort now. The
// attempts are kept, so they count those tries (a success starts over).
const CHAT_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
const enqueueChat = (type, chatId) => ai.db().prepare(`INSERT INTO ai_jobs (type, ref_id, state, updated_at) VALUES (?,?, 'queued', ?)
  ON CONFLICT(type, ref_id) DO UPDATE SET state = 'queued', attempts = CASE ai_jobs.state WHEN 'error' THEN ai_jobs.attempts ELSE 0 END, error = NULL, updated_at = excluded.updated_at
  WHERE ai_jobs.state IN ('done', 'skipped') OR (ai_jobs.state = 'error' AND ai_jobs.attempts <= ? AND ai_jobs.updated_at < ?)`)
  .run(type, chatId, Date.now(), MAX_ATTEMPTS, Date.now() - CHAT_RETRY_MS);

// After the labels: what can only be queued once something is known — sets
// of versions, and vectors for search by meaning.
//
// retryFailed: only a run the owner started puts failed work back. In the
// background a failure stays a failure. Queued again with a clean slate every
// ten minutes, one set of pictures that could not be judged was judged, and
// paid for, up to 144 times a day.
async function queueSecondPass({ retryFailed = false, finals: wantFinals = true, vectors: wantVectors = true, remake = false } = {}) {
  const s = settings.read();
  const cap = capabilities();
  const add = retryFailed ? ai.enqueue : enqueueUnfailed;
  let queued = 0;
  if (wantFinals && s.aiFinals !== false) {
    try {
      const sets = await finals().detectSets({ onlyNew: true });
      for (const set of sets) {
        const had = ai.getFinalSet(set.setKey);
        if (!had) ai.putFinalSet({ ...set, status: 'pending' });
        // A set that is already there and has changed is looked at again; its
        // row is left as it is until the new answer arrives.
        else if (had.status === 'suggested' || had.status === 'not_versions') ai.decideFinalSet(had.id, 'pending', null);
        add('finals_set', set.setKey); queued++;
      }
      if (retryFailed) { for (const set of ai.listFinalSets('failed')) ai.decideFinalSet(set.id, 'pending', null); }
      // Sets found earlier and never judged (a run that stopped) come back too.
      for (const set of ai.listFinalSets('pending')) add('finals_set', set.setKey);
    } catch (e) { console.warn('[ai] finals detection failed:', e.message); }
  }
  if (wantVectors && s.aiEmbeddings !== false && cap.embeddings) {
    const e = configFor(cap.embeddingsBy);
    try { for (const p of embedMod().pending(e.embedModel, { keep: !remake })) { add('embed', p.kind + ':' + p.refId); queued++; } } catch (err) { console.warn('[ai] embedding census failed:', err.message); }
  }
  return queued;
}

// Called by the capture path when something new arrives.
const importSources = new Set(['gmail', 'googlephotos', 'pcloud', 'googledrive', 'dropbox']);
function noteNewMedia(rec) {
  const s = settings.read();
  if (!s.aiEnabled || !s.aiConsent || s.aiPaused || s.aiMode === 'manual' || store.isImportHeld?.(rec)) return;
  const kind = label.kindOf(rec);
  if (s.aiMode === 'imports') {
    if (!importSources.has(rec.source)) return;
    // Leave documents to the local reader unless sharing has been enabled.
    if (kind !== 'image' && kind !== 'video' && !(kind === 'document' && s.aiSendDocumentText)) return;
  }
  if (!kindOn(s, kind)) return;
  if (kind === 'image') {
    const digest = rec.hash || rec.contentHash;
    if (digest && paidScreenFailures.has(digest)) return;
    if (digest && screened.has(digest)) {
      try { if (rememberImportLabel(rec, screened.get(digest))) return; }
      catch (_) { return; } // The paid result remains available if the index was temporarily busy.
    }
    if (digest && ai.isLabelled('image', rec.id, label.imageHash(digest))) return;
  }
  if (label.unreadReason(rec)) return;
  ai.enqueue(JOB_FOR_KIND[kind], rec.id);
  kick();
}

// Chat jobs that are out right now, and whether a message came in meanwhile:
// the request already left without it, and a running job cannot be queued.
const chatsOut = new Map();
function noteNewMessages(chatId) {
  const s = settings.read();
  if (!s.aiEnabled || !s.aiConsent || s.aiPaused || s.aiMode === 'manual' || s.aiMode === 'imports') return;
  for (const [type, on] of [['label_chat', s.aiAnalyseChats !== false], ['topics_chat', s.aiTopics !== false]]) {
    if (!on) continue;
    if (chatsOut.has(type + ':' + chatId)) chatsOut.set(type + ':' + chatId, true);
    else enqueueChat(type, chatId);
  }
  kick();                     // as noteNewMedia does; otherwise it waits for the 60s timer
}

/* ---------------- the runner ---------------- */
// A queued job can survive an item being set aside. Re-check visibility
// when the runner takes the job, before any provider gets the file.
const recordById = (id) => {
  const rec = store.get(id);
  return rec && !rec.purged && !rec.hidden && !store.isHidden?.(id) && !store.isImportHeld?.(rec) ? rec : null;
};
const heldMember = set => set?.members?.some(id => store.isImportHeld?.(store.get(id)));

const needsOf = (job) => {
  const context = { task: job.type, record: recordById(job.ref_id) };
  if (job.type === 'label_document' && context.record) context.complex = /contract|agreement|reconcil|audit/i.test(context.record.docName || context.record.filename || '') || Number(context.record.size) > 2 * 1024 * 1024;
  // How many pictures the job sends, so Auto's cost reserve fits its size.
  if (job.type === 'label_video') context.frameCount = Number(settings.read().aiVideoFrames) || 6;
  if (job.type === 'label_document') context.imageCount = Math.max(0, Number(settings.read().aiOcrPages) || 0);
  if (job.type === 'label_image' || job.type === 'label_video' || job.type === 'label_document') return { ...context, needsVision: true };
  if (job.type === 'transcribe_audio') return { ...context, needsAudio: true };
  if (job.type === 'embed') return { ...context, needsEmbed: true };
  if (job.type === 'finals_set') { const set = ai.getFinalSet(job.ref_id); return { ...context, needsVision: !!set && set.kind === 'image' }; }
  return context;
};

// Runs one job against the chain: the first provider that can take it, then
// the next if that one refuses for a reason another provider might not share.
// Errors that are about the item rather than the provider (a corrupt file, a
// reply that isn't JSON) are not worth walking the chain for, and are thrown.
async function runJobOnChain(job, forceYiddish = false) {
  await prepareAutoRouting();
  let needs = needsOf(job);
  const item = job.type + ':' + job.ref_id;
  const tried = [];
  let slow = 0, lastSlow = null;
  // The failure of this very call that made a model rest (too slow, cut off,
  // a server error). With nobody left to ask, that is what the job reports:
  // it spends one of its tries and ends after three. Handed back as a wait
  // instead, the same item came back first every time and held the whole
  // queue behind it, for good.
  let own = null;
  let textOnly = false;
  // Providers that gave this very item no answer at all: see gotNoAnswer.
  const silent = new Set();
  let lastSilent = null;
  const wait = (next) => Object.assign(waitError(next, needs), silent.size ? { unanswered: lastSilent, unansweredBy: silent } : {});
  for (;;) {
    // Each timeout costs up to 90 s; after two models have been too slow for
    // this item, it is the item (a long document, say) and it takes its normal
    // retries instead of waiting through every model in the chain.
    if (slow >= 2 && lastSlow) throw lastSlow;
    const cfg = pickProvider(needs);
    if (!cfg) {
      if (own) throw own;
      // Nothing can take it right now. If something could later — a quota
      // that resets, a model that is only busy — that is a wait, not a
      // failure: the job goes back in the queue untouched. Only a job nothing
      // in the chain could ever do is skipped.
      const next = nextAvailable(needs);
      if (!next) {
        if (needs.needsAudio) return { skipped: 'no provider in the chain can transcribe audio (OpenAI or Groq can)' };
        if (needs.needsEmbed) return { skipped: 'no provider in the chain makes embeddings (Gemini or OpenAI can)' };
        // There are models with a key, but none of them can read pictures.
        // That is not something to wait for: a document is read for its
        // words alone, and photos and videos are skipped with the reason.
        if (needs.needsVision && candidates(needs).length) {
          if (job.type === 'label_document' && !textOnly) { textOnly = true; needs = { ...needs, needsVision: false }; continue; }
          state.message = 'The model could not read pictures. Photos and videos are skipped for now - press Test connection in AI settings, or run the sorting again later.';
          return { skipped: NO_EYES };
        }
      }
      throw wait(next);
    }
    const lane = cfg.provider + '|' + cfg.restModel;
    if (cfg.automatic) lastAutoChoice = { model: cfg.model, role: cfg.autoRole, reason: cfg.autoReason, task: job.type, at: Date.now() };
    if (tried.includes(lane)) { if (own) throw own; throw wait(nextAvailable(needs)); }
    tried.push(lane);
    let hadUsage = false;
    // "Paid for" means money: a receipt of $0 (a free plan, a local model)
    // leaves the job free to rest and come back like any other. Counted as
    // paid, a free-plan job that was rate-limited after its first of several
    // calls failed for good instead of waiting for the quota.
    const onUsage = (receipt) => { recordUsage(receipt); settleCost(item); if ((receipt.costCap || receipt.cost || 0) > 0) hadUsage = true; };
    // The cap is looked at before every single request, not only between
    // batches: a job of many calls stops at the first one over it.
    const beforeCall = async (most) => {
      await clearToSend(item, most);
      // A file can be set aside while decoding or waiting for the provider.
      if ((MEDIA_JOBS.includes(job.type) && !recordById(job.ref_id)) ||
          (job.type === 'finals_set' && heldMember(ai.getFinalSet(job.ref_id)))) {
        throw new AiError('File is no longer in the Library.', { kind: 'hidden' });
      }
    };
    const jobCfg = { ...cfg, onUsage, beforeCall };
    // A voice note is two calls: speech to text, then a summary by a chat
    // model - whichever one in the chain is free to take it, not only the
    // chat model of the provider that transcribes.
    if (needs.needsAudio) jobCfg.textCfg = () => { const c = pickProvider({ task: 'label_chat' }); return c ? { ...c, onUsage, beforeCall } : null; };
    // The summary was refused after a new transcript was kept: the job ends
    // well, so the chat model that said no is rested here, not in the catch.
    if (needs.needsAudio) {
      if (yiddishToolsKey && cfg.provider !== 'demo' && !cfg.local) {
        const apiKey = yiddishToolsKey;
        jobCfg.forceYiddish = forceYiddish;
        jobCfg.transcribeYiddish = options => require('./yiddish-tools').transcribeYiddish({
          ...options, apiKey,
          beforeSend() {
            if (stopAsked() || apiKey !== yiddishToolsKey || (!settings.read().aiTranscribeAudio && !askedFor.has(job.ref_id))) {
              throw new AiError('Yiddish transcription paused.', { kind: 'paused' });
            }
            return beforeCall();
          },
        });
      }
      jobCfg.onSummaryError = (e, sumCfg) => {
        if (!e || !sumCfg) return;
        try { limits.restAfter(e, { ...sumCfg, provider: e.askedProvider || sumCfg.provider, restModel: e.model || sumCfg.model, item }); } catch (_) {}
      };
    }
    try {
      const r = await runOneJob(jobCfg, job, textOnly ? { noScans: true } : {});
      if (needs.needsAudio && !r.skipped && !r.cached) capOk(cfg.provider + '|audio');
      return { ...r, provider: cfg.provider };
    } catch (e) {
      const status = e instanceof AiError ? e.status : 0;
      const kind = e instanceof AiError ? e.kind : '';
      if (kind === 'hidden') return { skipped: e.message };
      // Over the cap: nothing more is asked. The job is handed back as it was.
      if (kind === 'budget') throw e;
      // Who refused, when it was not the model the job started on (the chat
      // model that summarises a voice note): that is the one that rests.
      const refused = { ...cfg, provider: e.askedProvider || cfg.provider, restModel: e.model || cfg.restModel, item };
      if (hadUsage) { e.usageCharged = true; e.retryable = false; }
      if (e.usageCharged) {
        // Paid for, so never asked for again. The model that refused the
        // later step still rests, or the next item walks into the same wall.
        try { limits.restAfter(e, refused); } catch (_) {}
        e.provider = cfg.provider; e.cfgUsed = cfg; throw e;
      }
      // A missing audio or embeddings endpoint is that provider's gap, not
      // the chain's: note it and let the next one take the job. A request it
      // merely refused (400) is about that file - unless a second, different
      // file is refused straight after.
      if (needs.needsAudio || needs.needsEmbed) {
        const capKey = cfg.provider + (needs.needsAudio ? '|audio' : '|embed');
        const mine = e.endpoint === (needs.needsAudio ? 'audio' : 'embed');
        if (mine && ((kind === 'model' || status === 404) ? (capOff.set(capKey, Date.now()), true) : (status === 400 && capStrike(capKey, job.ref_id)))) {
          console.warn(`[ai] ${cfg.provider} cannot ${needs.needsAudio ? 'transcribe audio' : 'make embeddings'} (${e.message}); trying the next provider`);
          continue;
        }
      }
      // Quota, a refused key, no credit, a busy or missing model, answers cut
      // off, nothing listening, no connection: the provider's problem, not
      // the item's. It rests for as long as its refusal says, and the next
      // one is asked.
      try { e.provider = cfg.provider; e.cfgUsed = cfg; } catch (_) {}
      if (kind === 'timeout') { slow++; lastSlow = e; }
      if (limits.restAfter(e, refused)) {
        if (kind === 'timeout' || kind === 'length' || (kind === 'network' && status >= 500)) own = e;
        if (kind === 'down' || (kind === 'network' && !status)) { silent.add(refused.provider); lastSilent = e; }
        continue;
      }
      // About the item rather than the provider. It says who was asked, so a
      // refusal can be pinned on the right one further up.
      throw e;
    } finally { settleCost(item); }
  }
}

async function runOneJob(cfg, job, opts = {}) {
  const s = settings.read();
  const off = { label_image: 'image', label_video: 'video', label_document: 'document', transcribe_audio: 'audio' }[job.type];
  if (off && !kindOn(s, off) && !askedFor.has(job.ref_id)) return { skipped: 'This content type is switched off in AI settings.' };
  if (job.type === 'label_chat' && s.aiAnalyseChats === false) return { skipped: 'This content type is switched off in AI settings.' };
  if (job.type === 'topics_chat' && s.aiTopics === false) return { skipped: 'Topics are switched off in AI settings.' };
  if (job.type === 'label_image') {
    if (visionIsOff(cfg)) return { skipped: 'this model cannot read images' };
    const rec = recordById(job.ref_id);
    if (!rec) return { skipped: 'record no longer exists' };
    state.current = 'photo from ' + (rec.chat || '');
    return label.labelImage(cfg, rec);
  }
  if (job.type === 'label_video') {
    const rec = recordById(job.ref_id);
    if (!rec) return { skipped: 'record no longer exists' };
    state.current = 'video from ' + (rec.chat || '');
    return label.labelVideo(cfg, rec);
  }
  if (job.type === 'label_document') {
    const rec = recordById(job.ref_id);
    if (!rec) return { skipped: 'record no longer exists' };
    state.current = 'document ' + (rec.docName || '');
    // noScans: no model can read pictures, so only the words are read and
    // scanned pages are left for a later run.
    return opts.noScans ? label.labelDocument(cfg, rec, { noScans: true }) : label.labelDocument(cfg, rec);
  }
  if (job.type === 'transcribe_audio') {
    const rec = recordById(job.ref_id);
    if (!rec) return { skipped: 'record no longer exists' };
    state.current = 'voice note from ' + (rec.chat || '');
    return label.labelAudio(cfg, rec);
  }
  if (job.type === 'label_chat') {
    const chat = messages.listChats().find((c) => c.chatId === job.ref_id);
    if (!chat) return { skipped: 'chat no longer exists' };
    state.current = 'chat ' + (chat.chatName || '');
    return label.labelChat(cfg, chat);
  }
  if (job.type === 'topics_chat') {
    const chat = messages.listChats().find((c) => c.chatId === job.ref_id);
    if (!chat) return { skipped: 'chat no longer exists' };
    state.current = 'topics in ' + (chat.chatName || '');
    return topics().extractTopics(cfg, job.ref_id, { chatName: chat.chatName, failures: job.attempts });
  }
  if (job.type === 'finals_set') {
    const set = ai.getFinalSet(job.ref_id);
    if (!set) return { skipped: 'set no longer exists' };
    if (set.status !== 'pending') return { cached: true };
    if (heldMember(set)) return { skipped: 'A file in this set is awaiting import review.' };
    state.current = 'versions in ' + (set.chat || '');
    const r = await finals().judgeSet(cfg, set);
    // Its files are gone: the set leaves "waiting to be judged", or it would
    // be looked at again on every pass.
    if (r && r.skipped === 'set no longer exists') { try { ai.decideFinalSet(set.id, 'not_versions', null); } catch (_) {} }
    return r;
  }
  return { skipped: 'unknown job type' };
}

// Each paid response is booked as it arrives — including the pages of a
// document that later fails — so a restart cannot reset the budget.
function recordUsage(r) {
  if (state.running && monthOf(bookedAt) !== monthOf(Date.now())) bookInNewMonth();
  if (r.usage) { state.tokensIn += r.usage.in || 0; state.tokensOut += r.usage.out || 0; }
  state.cost += r.cost || 0;
  state.costCap += r.costCap || 0;
  if (state.runId) ai.updateRun(state.runId, { tokens_in: state.tokensIn, tokens_out: state.tokensOut, cost_usd: state.cost, cost_cap_usd: state.costCap });
}

// The ledger counts a run in the month its row began. A run that goes on into
// a new month gets a new row there, or what it spends from then on would be
// missing from that month's budget. One that had spent nothing is re-dated.
const monthOf = (ms) => { const d = new Date(ms); d.setDate(1); d.setHours(0, 0, 0, 0); return d.getTime(); };
let bookedAt = 0;                                     // when the row of the run under way began
let counted = { done: 0, failed: 0, skipped: 0 };     // items already on an earlier row of this run
const openBooks = () => { bookedAt = Date.now(); counted = { done: 0, failed: 0, skipped: 0 }; };
function bookInNewMonth() {
  bookedAt = Date.now();
  if (!state.cost && !state.costCap && !state.tokensIn && !state.tokensOut) { ai.updateRun(state.runId, { started_at: bookedAt }); return; }
  ai.updateRun(state.runId, { ...runRow(), finished_at: bookedAt });
  const { kind, model, provider } = ai.db().prepare('SELECT kind, model, provider FROM ai_runs WHERE id = ?').get(state.runId);
  state.runId = ai.startRun(kind, model, provider);
  counted = { done: state.done, failed: state.failed, skipped: state.skipped };
  state.cost = 0; state.costCap = 0; state.tokensIn = 0; state.tokensOut = 0;
}
function runRow() {
  const ok = state.done - counted.done, failed = state.failed - counted.failed, skipped = state.skipped - counted.skipped;
  return { items: ok + failed + skipped, ok, failed, skipped, tokens_in: state.tokensIn, tokens_out: state.tokensOut, cost_usd: state.cost, cost_cap_usd: state.costCap };
}
// What counts against this month's cap: every row but the one of the run
// under way, whose spend is taken from memory.
function spentThisMonth() {
  const month = monthOf(Date.now());
  const own = state.running && monthOf(bookedAt) !== month ? 0 : Math.max(state.cost || 0, state.costCap || 0);
  return ai.spendCapSince(month, state.running ? state.runId : -1) + own;
}

// The cap has to bite even when the model has no published price, or picking an
// unlisted model would quietly buy an unlimited budget. Unpriced work is
// charged against the cap at the dearest rate we know; what gets *reported* as
// spent stays honest and only counts what we can actually price.
function budgetExceeded() {
  const s = settings.read();
  if (!s.aiMonthlyBudget) return false;
  const remaining = s.aiMonthlyBudget - spentThisMonth();
  return remaining <= 0 || (s.aiProvider === 'openai' && s.aiOpenaiModelMode === 'auto' && remaining < 0.005);
}

// Requests that are out have cost nothing yet as far as the ledger knows, so
// several at once would each find room for itself under the cap. What each may
// cost is held against it until the receipt is in: a request that would only
// fit if the others came back free waits for them. One on its own is sent as
// long as anything is left.
const openCosts = new Map();              // who sent it -> the most it may cost
function reservedCost() {
  let total = 0;
  for (const amount of openCosts.values()) total += amount;
  return total;
}
let costWaiters = [];
function settleCost(who) {
  if (!openCosts.delete(who)) return;
  const waiting = costWaiters; costWaiters = [];
  for (const go of waiting) go();
}
async function clearToSend(who, most = 0) {
  settleCost(who);
  for (;;) {
    if (budgetExceeded()) throw new AiError('The monthly budget cap was reached.', { kind: 'budget', retryable: true });
    const others = reservedCost();
    const room = remainingBudget();
    if (!others || (room >= others + most && room > others)) break;
    await new Promise((resolve) => costWaiters.push(resolve));
  }
  if (most > 0) openCosts.set(who, most);
}

const persistRun = () => { if (state.runId) ai.updateRun(state.runId, runRow()); };
// A run for some files or for vectors leaves a paused queue paused, so the
// setting is not touched: written off for the time of the run, it stayed off
// when the app was closed meanwhile. For that run an older pause is no order
// to stop; pressing Pause still is (cancelRequested).
let pausedBefore = false;
const pausedNow = (s = settings.read()) => { if (!s.aiPaused) pausedBefore = false; return !!s.aiPaused && !pausedBefore; };
const stopAsked = () => { if (cancelRequested) return true; const s = settings.read(); return pausedNow(s) || !s.aiEnabled || !s.aiConsent; };

// An item whose request got no answer at all: the line went dead on it. Once
// says nothing about the item, because with the internet gone nobody gets an
// answer. So it is put behind the others, and it costs one of its tries only
// when it is cut off again although the same provider has answered others
// since. With no others to go by - it is the last one, or the only one - the
// provider's address is asked whether anybody is there; twice, because the
// line may come back between the request and the question. After that the item is
// looked at again once others were answered, or a quarter of an hour later;
// until then it holds up neither the queue nor the end of a run. During an
// outage nobody is answered, so nothing is charged.
const unanswered = new Map();             // job id -> { by: providers, n: times, there, othersAnswered, own: it is the item, until }
const answeredAt = new Map();             // provider -> when it last answered anything
const SET_ASIDE_MS = 15 * 60 * 1000;
async function whoIsThere(providers) {
  const s = settings.read();
  if (typeof reachable !== 'function' || !s.aiEnabled || !s.aiConsent) return '';
  for (const p of providers) if (await reachable(configFor(p))) return p;
  return '';
}
// It was the item: the rest its provider was given is lifted for the others.
function notAnOutage(provider) {
  if (limits.restOf(provider).why === 'could not be reached') limits.clearWide(provider);
  limits.noteSuccess(provider);
}
async function gotNoAnswer(job, e) {
  const had = unanswered.get(job.id), n = (had ? had.n : 0) + 1, by = e.unansweredBy;
  let charged = !!(had && had.othersAnswered);
  // Several items cut off and nobody answered lately looks like an outage even
  // when the address answers, so those get a few tries more.
  const alone = ![...unanswered.keys()].some((id) => id !== job.id);
  const few = alone || [...by].some((p) => Date.now() - (answeredAt.get(p) || 0) < SET_ASIDE_MS) ? 2 : 4;
  const there = charged ? '' : await whoIsThere(by);
  if (there && had && had.there && n >= few) { charged = true; notAnOutage(there); }
  unanswered.set(job.id, { by, n, there: !!there, othersAnswered: false, own: charged || !!(had && had.own), until: Date.now() + SET_ASIDE_MS });
  return charged;
}
function gotAnswer(job, provider) {
  unanswered.delete(job.id);
  answeredAt.set(provider, Date.now());
  for (const u of unanswered.values()) if (u.by.has(provider)) u.othersAnswered = true;
}
const setAside = () => [...unanswered].filter(([, u]) => u.own && !u.othersAnswered && u.until > Date.now()).map(([id]) => id);

// Everyone is resting: keep the queue, say when work resumes, and sleep in
// short steps so Pause still works. Returns false if a stop was asked for.
// It also ends when `ready` says there is something else to do meanwhile.
//
// A run that only waits holds up nobody: another one takes its place, and it
// goes on after that one where it was. There is never more than one at work.
let stepAside = '';                       // who wants the place: 'run' (the owner) or 'kick' (the background)
let gaveWay = false;                      // the run at work ended for that
let waitingFor = [];                      // the kinds of work it sleeps for
let atWork = null;                        // the owner's run that is going (see run)
let interrupted = [];                     // the owner's runs that gave way
const isWaiting = () => state.running && state.phase === 'waiting';
async function takePlace(who) {
  stepAside = who;
  for (let i = 0; i < 60 && state.running && stepAside; i++) await new Promise((r) => setTimeout(r, 50));
  if (stepAside && stepAside !== who) return false;             // the owner came in between
  stepAside = '';
  return !state.running;
}
const allAskedFor = (ids = []) => new Set([...interrupted.flatMap((p) => p.options.ids || []), ...ids]);
// At the end of a run. Pressing Pause meanwhile was meant for all of them.
function goOn(stopped) {
  if (stopped) interrupted = [];
  while (!stepAside && !state.running && interrupted.length) {
    const next = interrupted.shift();
    // Its files may have been done by the run in between.
    if (next.narrow && !ai.claimable(next.selection)) continue;
    run(next.options, next).catch((e) => console.warn('[ai] a run could not go on:', e.message));
  }
}
async function waitForQuota(until, message, ready) {
  state.phase = 'waiting';
  state.waitingUntil = until;
  state.message = message;
  state.current = '';
  console.log('[ai] ' + message);
  persistRun();
  const seen = limits.changes();
  while (Date.now() < until) {
    if (stopAsked() || stepAside) { gaveWay = !stopAsked(); state.waitingUntil = null; return false; }
    if (limits.changes() !== seen) break;          // a rest was lifted (a new key, say): look again now
    if (ready && ready()) break;
    await new Promise((r) => setTimeout(r, Math.max(50, Math.min(1000, until - Date.now()))));
  }
  state.phase = 'labelling';
  state.waitingUntil = null;
  state.message = '';
  return true;
}

// A model said to be unable to read pictures. Said in the queue's own words
// too, so the owner knows why photos stopped.
function markBlind(c) {
  noteVisionOff(c);
  state.message = 'A model in the chain could not read pictures. Photos go to the next model that can. If there is none they are skipped for now - press Test connection in AI settings to check again.';
}
// Two different photos were refused in a row. Before the model is called
// blind it is shown a plain red square: a model that names the colour can
// see, and the two photos were simply bad files. At most once per model in
// half an hour, and booked like any other call.
async function checkEyes(c) {
  if (typeof probeMod.probeVision !== 'function') { markBlind(c); return; }
  const k = visionKey(c);
  if (!lapsed(eyesChecked, k, VISION_OFF_MS)) return;
  eyesChecked.set(k, Date.now());
  if (budgetExceeded()) return;
  try {
    const r = await probeMod.probeVision({ ...c, onUsage: recordUsage });
    if (r && r.visionVerdict === 'no') markBlind(c);
  } catch (_) {}
}

// A file that cannot be reached right now: missing from its folder, or the
// reader gave up waiting for it.
const fileUnavailable = (e) => !!e && !(e instanceof AiError) && (e.code === 'FILE_UNAVAILABLE' || e.code === 'MISSING'
  || /^File is missing or its drive is disconnected|^File reading timed out/i.test(String(e.message || '')));
// A file that can never be read as it is: asking again changes nothing.
const hopeless = (e) => !!e && !(e instanceof AiError) && ['UNSUPPORTED', 'TOO_LARGE', 'MISSING'].includes(e.code);
const cloudAway = () => !!(appConfig && appConfig.CLOUD_CONFIGURED && !appConfig.CLOUD_AVAILABLE);
// Set aside, no failure counted, until the cloud drive is back (see unpark).
let parkedSome = true;                    // not known at start: look once
function parkJob(job) {
  const why = 'waiting for the cloud drive';
  if (typeof ai.parkJob === 'function') ai.parkJob(job.id, why);
  else ai.db().prepare(`UPDATE ai_jobs SET state = 'parked', error = ?, updated_at = ? WHERE id = ?`).run(why, Date.now(), job.id);
  parkedSome = true;
  state.message = 'Some files are on the cloud drive, which is not connected. They wait until it is back.';
}
function unpark() {
  if (cloudAway()) return 0;
  try {
    const n = typeof ai.unpark === 'function' ? ai.unpark()
      : ai.db().prepare(`UPDATE ai_jobs SET state = 'queued', attempts = 0, error = NULL, updated_at = ? WHERE state = 'parked'`).run(Date.now()).changes;
    parkedSome = false;
    return Number(n) || 0;
  } catch (_) { return 0; }
}

const vectorsOff = () => settings.read().aiEmbeddings === false;
function heldVector(job) {
  if (!store.isImportHeld) return false;
  const match = /^(?:image|video|document|audio):(.+)$/.exec(job.ref_id);
  return !!match && store.isImportHeld(store.get(match[1]));
}
// Vectors the owner asked for by name are made again even when they are there,
// whoever comes to do them; over the switch only if it was off at that time.
let vectorsAsked = new Set(), overSwitch = false;               // job ids
function endVector(job, how, why) {
  vectorsAsked.delete(job.id); unanswered.delete(job.id);
  ai.finishJob(job.id, how, why);
  state[how === 'error' ? 'failed' : how]++;
}
const halves = (jobs) => { const mid = Math.ceil(jobs.length / 2); return [jobs.slice(0, mid), jobs.slice(mid)]; };
let embedLost = 0, embedOk = 0;           // batches in a row without an answer or with a server error; batches made
let embedThere = false;                   // whether its provider was there at the last of those
// One text must not fail the 31 sent with it: a refused batch is tried once
// more as two halves. One the line or the server broke on twice running is
// halved until the text it breaks on is found, as long as others are answered:
// when none is, it is the service. Returns [{ jobs, r }] or [{ jobs, error }];
// `own` marks that one text.
async function embedParts(who, batch, remake) {
  const beforeCall = async (most) => {
    if (stopAsked() || (vectorsOff() && !(remake && overSwitch))) throw new AiError('Search by meaning was switched off.', { kind: 'paused' });
    await clearToSend('embed', most);
    if (batch.some(heldVector)) throw new AiError('A file was set aside before indexing.', { kind: 'paused' });
  };
  const send = (jobs) => embedMod().embedBatch({ ...who, onUsage: recordUsage, beforeCall }, jobs, { keep: !remake }).finally(() => settleCost('embed'));
  const made = (part) => !part.error && part.r.embedded !== 0;
  const ask = async (jobs) => {
    let part;
    try { part = { jobs, r: await send(jobs) }; } catch (error) { part = { jobs, error }; }
    if (made(part)) { embedLost = 0; embedOk++; }
    return part;
  };
  const lost = (part) => part.error instanceof AiError && part.error.kind === 'network';
  const whole = await ask(batch), e = whole.error;
  if (e instanceof AiError && e.status === 400 && batch.length > 1) { const [a, b] = halves(batch); return [await ask(a), await ask(b)]; }
  if (!lost(whole)) return [whole];
  const known = unanswered.get(batch[0].id), before = embedThere;
  embedThere = !!e.status || !!(await whoIsThere([who.provider]));
  if (!embedThere || (++embedLost < 2 || !before) && !known) return [whole];
  if (!e.status) notAnOutage(who.provider);
  if (batch.length === 1) return [{ ...whole, own: e.status ? !!known && embedOk > known.okBefore : true }];
  const out = [], todo = halves(batch);
  let works = false, misses = 0;
  while (todo.length && (works || misses < 7)) {
    const part = await ask(todo.shift());
    if (made(part)) works = true;
    if (!lost(part)) { out.push(part); if (part.error && ['budget', 'paused'].includes(part.error.kind)) break; continue; }
    misses++;
    if (part.jobs.length > 1) todo.unshift(...halves(part.jobs)); else out.push(part);
  }
  for (const part of out) if (lost(part)) part.own = works;
  if (todo.length) out.push({ jobs: todo.flat(), error: out.length && !lost(out.at(-1)) && out.at(-1).error || e });
  return out;
}

// leave: kinds of work not worth waiting for. When only those are left and
// their model rests, the drain is done and they stay in the queue.
async function drainQueue(cfg, selection = {}, { leave = [] } = {}) {
  state.phase = 'labelling';
  // Kinds of work no model can take before a certain moment. The others go
  // on; the queue only sleeps when nothing in it can be done.
  const waits = new Map();                // job type -> { until, why }
  let seen = limits.changes();
  const recheck = () => { if (limits.changes() !== seen) { waits.clear(); seen = limits.changes(); } };
  const waitFor = (type, until, why) => { recheck(); waits.set(type, { until, why }); };
  for (;;) {
    if (stopAsked()) return 'cancelled';
    if (budgetExceeded()) return 'budget';
    const profile = settings.read().performanceMode;
    const width = cfg && cfg.local ? LOCAL_CONCURRENCY : profile === 'fast' ? CONCURRENCY : profile === 'balanced' ? 2 : 1;
    recheck();
    for (const [type, w] of waits) if (w.until <= Date.now()) waits.delete(type);
    const types = [...waits.keys()];
    let batch = ai.claim(width, { ...selection, not: { types, jobs: [...unanswered.keys()] } });
    if (!batch.length && unanswered.size) batch = ai.claim(width, { ...selection, not: { types, jobs: setAside() } });
    if (!batch.length) {
      const next = [...waits].filter(([type]) => !leave.includes(type) && ai.claimable({ ...selection, types: [type], not: { jobs: setAside() } }))
        .map(([, w]) => w).sort((a, b) => a.until - b.until)[0];
      if (!next) return 'done';
      waitingFor = types;
      if (!(await waitForQuota(next.until, next.why, () => ai.claimable({ ...selection, not: { types, jobs: setAside() } })))) return 'cancelled';
      continue;
    }

    // Vectors go in one call for many items; take the whole run of them and
    // hand back anything else that was claimed alongside.
    if (batch[0].type === 'embed') {
      ai.releaseJobs(batch.filter((j) => j.type !== 'embed').map((j) => j.id));
      batch = batch.filter((j) => j.type === 'embed');
      // One the service broke on before is sent on its own.
      if (unanswered.has(batch[0].id)) ai.releaseJobs(batch.splice(1).map((j) => j.id));
      else batch = batch.concat(ai.claim(embedMod().BATCH - batch.length, { types: ['embed'], not: { jobs: [...unanswered.keys()] } }));
      const remake = vectorsAsked.has(batch[0].id);
      ai.releaseJobs(batch.filter((j) => vectorsAsked.has(j.id) !== remake).map((j) => j.id));
      batch = batch.filter((j) => vectorsAsked.has(j.id) === remake);
      // A queued embedding could still contain a previous image description.
      batch = batch.filter(j => {
        if (!heldVector(j)) return true;
        endVector(j, 'skipped', 'File is awaiting import review.');
        return false;
      });
      if (!batch.length) continue;
      state.current = 'embedding ' + batch.length + ' items';
      // Queued before search by meaning was switched off.
      const off = vectorsOff() && !(remake && overSwitch);
      const who = off ? null : pickProvider({ needsEmbed: true });
      const later = who || off ? null : nextAvailable({ needsEmbed: true });
      if (!who && later) {
        ai.releaseJobs(batch.map((j) => j.id));
        waitFor('embed', later.until, waitMessage(later));
        continue;
      }
      if (!who) {
        for (const j of batch) endVector(j, 'skipped', off ? 'Search by meaning is switched off in AI settings.' : 'no provider in the chain makes embeddings');
      } else {
        const capKey = who.provider + '|embed';
        let again = false, overBudget = false, pause = false;
        for (const part of await embedParts(who, batch, remake)) {
          const ids = part.jobs.map((j) => j.id);
          if (!part.error) {
            capOk(capKey);
            for (const j of part.jobs) {
              const out = part.r.results.get(j.id) || { skipped: 'nothing to embed' };
              if (out.skipped) endVector(j, 'skipped', out.skipped); else endVector(j, 'done');
            }
            continue;
          }
          const e = part.error;
          const kind = e instanceof AiError ? e.kind : '';
          if (kind === 'budget') { ai.releaseJobs(ids); overBudget = true; continue; }
          if (kind === 'paused') { ai.releaseJobs(ids); again = true; continue; }
          if (part.own) {
            const j = part.jobs[0];
            if (j.attempts + 1 < MAX_ATTEMPTS) {
              ai.retryJob(j.id, e.message);
              unanswered.set(j.id, { by: new Set([who.provider]), n: 2, othersAnswered: false, own: true, okBefore: embedOk, until: Date.now() + SET_ASIDE_MS });
            } else endVector(j, 'error', e.message);
            continue;
          }
          // No such endpoint or model here: that provider's gap. The items go
          // back untouched for the next provider that makes vectors.
          if (e.endpoint === 'embed' && (kind === 'model' || e.status === 404)) { noteEmbedMissing(who); ai.releaseJobs(ids); again = true; continue; }
          // Refused as sent: these items fail, and only a second refusal in a
          // row, of other items, says the endpoint itself is the problem.
          if (e.endpoint === 'embed' && e.status === 400) capStrike(capKey, ids[0]);
          else if (limits.restAfter(e, who)) { ai.releaseJobs(ids); again = true; continue; }
          for (const j of part.jobs) {
            if ((e instanceof AiError ? e.retryable : true) && j.attempts + 1 < MAX_ATTEMPTS) ai.retryJob(j.id, e.message);
            else endVector(j, 'error', e.message);
          }
          pause = true;
        }
        if (overBudget) { persistRun(); return 'budget'; }
        if (pause && !again) await new Promise((r) => setTimeout(r, 2000));
      }
      state.total = state.done + state.failed + state.skipped + ai.jobCounts().queued;
      persistRun();
      continue;
    }
    // Vectors claimed next to other work go back for a batch of their own.
    // (Run one by one here they were finished as "unknown job type".)
    if (batch.some((j) => j.type === 'embed')) {
      ai.releaseJobs(batch.filter((j) => j.type === 'embed').map((j) => j.id));
      batch = batch.filter((j) => j.type !== 'embed');
    }

    let waiting = false, overBudget = false;
    await Promise.all(batch.map(async (job) => {
      const chatJob = job.type === 'label_chat' || job.type === 'topics_chat' ? job.type + ':' + job.ref_id : '';
      if (chatJob) chatsOut.set(chatJob, false);
      try {
        const r = await runJobOnChain(job, [selection, ...interrupted.map((p) => p.selection)].some((x) => x.yiddishId === job.ref_id));
        if (chatJob && (r.cached || r.skipped || r.windows === 0)) upToDate[r.skipped ? 'skipped' : 'done']++;
        if (r.cached || r.skipped) unanswered.delete(job.id); else gotAnswer(job, r.provider);
        if (r.skipped) { ai.finishJob(job.id, 'skipped', r.skipped); state.skipped++; }
        else {
          ai.finishJob(job.id, 'done');
          state.done++;
          if (job.type === 'label_image' && !r.cached) { imageRejects = 0; lastRejected = ''; }
          // A long chat is read a stretch at a time: there is more, so it
          // goes back in the queue. (After finishJob: a running job cannot be queued.)
          // One that needed shorter stretches goes on in shorter stretches.
          if (job.type === 'topics_chat' && r.more) {
            ai.enqueue('topics_chat', job.ref_id);
            if (job.attempts) ai.db().prepare('UPDATE ai_jobs SET attempts = ? WHERE id = ?').run(job.attempts, job.id);
          }
        }
      } catch (e) {
        // Everyone resting: back in the queue as it was, no attempt spent.
        if (e instanceof AiError && e.kind === 'wait') {
          if (e.until > Date.now()) { waiting = true; waitFor(job.type, e.until, e.message); }
          if (!e.unanswered || !(await gotNoAnswer(job, e))) { ai.releaseJobs([job.id]); return; }
          if (job.attempts + 1 < MAX_ATTEMPTS) { ai.retryJob(job.id, e.unanswered.message); return; }
          e = Object.assign(e.unanswered, { retryable: false });
        }
        // The cap was reached in the middle of the batch: handed back as it was.
        if (e instanceof AiError && e.kind === 'budget') { ai.releaseJobs([job.id]); overBudget = true; return; }
        // Its file sits on a cloud drive that is not connected: nothing is
        // wrong with the item. Set aside, so other work goes on and it is
        // not the first thing picked up again; it comes back with the drive.
        if (fileUnavailable(e) && cloudAway()) { parkJob(job); return; }
        // A reply that was paid for is never asked for again, whatever kind of
        // error followed it (a plain Error from validating the reply used to
        // slip past this and was replayed, and paid for, three times). A file
        // that cannot be read as it is does not get better by asking again.
        const retryable = e.usageCharged || hopeless(e) ? false : (e instanceof AiError ? e.retryable : true);
        unanswered.delete(job.id);
        if (retryable && job.attempts + 1 < MAX_ATTEMPTS) {
          ai.retryJob(job.id, e.message);
          await new Promise((r) => setTimeout(r, 1500 * (job.attempts + 1)));
        } else {
          ai.finishJob(job.id, 'error', e.message);
          state.failed++;
          // A set of versions that could not be judged is marked so, with the
          // reason. Left "waiting to be judged" it looked unfinished for ever.
          if (job.type === 'finals_set') {
            try { ai.db().prepare(`UPDATE ai_finals SET status = 'failed', reason = ?, updated_at = ? WHERE set_key = ? AND status = 'pending'`).run(String(e.message || '').slice(0, 300), Date.now(), job.ref_id); } catch (_) {}
          }
          // An auth problem, a certificate problem or a model name the service
          // doesn't recognise will fail every remaining item the same way —
          // stop rather than burn the queue down. With a chain, a single
          // provider refusing is not the end of the run: runJobOnChain has
          // already benched it and moved on, and only reaches here when every
          // provider has been tried.
          if (e instanceof AiError && (e.kind === 'auth' || e.kind === 'cert' || e.kind === 'model')) {
            state.error = e.message;
            if (chainProviders().length <= 1) cancelRequested = true;
          }
          // A model that cannot read pictures refuses all of them, but one
          // refused photo is far more often one bad file. Only photos count
          // (a video's empty frame says nothing about the model), and only
          // these: a refusal that says outright the model takes no pictures,
          // or two different photos refused in a row - and then the model is
          // first shown a picture it cannot fail to read (checkEyes).
          if (job.type === 'label_image' && e instanceof AiError && [400, 413, 415, 422].includes(e.status)) {
            const used = e.cfgUsed || (e.provider ? configFor(e.provider) : cfg);
            if (NO_IMAGE_INPUT.test(e.message || '')) markBlind(used);
            else if (lastRejected !== job.ref_id) {
              lastRejected = job.ref_id;
              if (++imageRejects >= 2) { imageRejects = 0; await checkEyes(used); }
            }
          }
        }
      } finally {
        if (chatJob) { const more = chatsOut.get(chatJob); chatsOut.delete(chatJob); if (more) enqueueChat(job.type, job.ref_id); }
      }
    }));
    state.total = state.done + state.failed + state.skipped + ai.jobCounts().queued;
    // Persist completed work during long runs; a restart must not reset the budget.
    persistRun();
    if (overBudget) return 'budget';
    if (waiting) continue;
    // Give capture, search and UI requests a turn between batches.
    await new Promise((resolve) => setTimeout(resolve, settings.read().performanceMode === 'quiet' ? 250 : 20));
  }
}

// Only what the arrange prompt reads. A document's label carries the whole
// text of its pages; thousands of those were held, and measured, at once.
const ARRANGE_FIELDS = ['title', 'caption', 'summary', 'doc_type', 'tags', 'topics', 'text_in_image'];
function slimLabel(l) {
  const out = {};
  for (const k of ARRANGE_FIELDS) if (l && l[k] != null) out[k] = typeof l[k] === 'string' ? l[k].slice(0, 400) : l[k];
  return out;
}
function entriesFor(kind, { slim = false } = {}) {
  const out = [];
  const lab = slim ? slimLabel : (l) => l;
  if (kind === 'media') {
    const byId = new Map(store.listRecords({}).map((r) => [r.id, r]));
    for (const e of ai.labelsOfKinds(['image', 'video', 'document', 'audio'])) {
      const rec = byId.get(e.refId);
      if (!rec) continue;
      out.push({ kind: e.kind, refId: e.refId, label: lab(e.label), chat: rec.chat, when: new Date(rec.ts).toISOString().slice(0, 7) });
    }
  } else if (kind === 'topic') {
    return topics().entries();
  } else {
    const names = new Map(messages.listChats().map((c) => [c.chatId, c.chatName]));
    for (const e of ai.labelsOfKinds(['chat'])) {
      out.push({ kind: 'chat', refId: e.refId, label: lab(e.label), chat: names.get(e.refId) || '', when: '' });
    }
  }
  return out;
}

// About what the list of items weighs as a prompt, in tokens, from the lines
// that will be sent - not from the labels behind them.
function arrangeTokens(entries) {
  let chars = 0;
  if (typeof arrange.factLine === 'function') { for (let i = 0; i < entries.length; i++) chars += arrange.factLine(i + 1, entries[i]).length + 1; }
  else chars = entries.length * 200;
  return Math.ceil(chars / 3) + 800;
}
// Everything that already sits in an album, project or theme.
const placedKeys = () => new Set(ai.db().prepare(`SELECT kind || ':' || ref_id AS k FROM ai_group_members`).all().map((r) => r.k));

// Albums, projects and themes: three passes, each on its own. One failing
// (a library too large for one request, a provider that refuses) leaves the
// other two to run, and each walks the chain like any other job: a model
// that is resting is not asked, one that refuses rests and the next is tried.
// onlyNew: place what has no group yet and leave the existing groups alone
// (the background pass), where the arrange module can do that.
async function arrangeAll(cfg, s, { onlyNew = false } = {}) {
  await prepareAutoRouting();
  const notes = [], failed = [];
  let attempted = 0, firstError = '';
  const passes = [
    ['media', s.aiAnalyseImages !== false || s.aiAnalyseDocuments !== false || s.aiAnalyseVideos !== false, 'albums'],
    ['chat', s.aiAnalyseChats !== false, 'projects'],
    ['topic', s.aiTopics !== false, 'themes'],
  ];
  try {
    for (const [kind, on, word] of passes) {
      if (!on || stopAsked()) continue;
      // Each arrange is among the largest calls of the run; the cap is checked
      // before every one, not only before the first.
      if (budgetExceeded()) { notes.push('Stopped: the monthly budget cap was reached.'); break; }
      state.phase = 'arranging';
      state.current = word;
      try {
        let entries = entriesFor(kind, { slim: true });
        const place = onlyNew && typeof arrange.placeNew === 'function';
        if (place) {
          const placed = placedKeys();
          entries = entries.filter((e) => !placed.has(e.kind + ':' + e.refId));
          if (!entries.length) continue;
        }
        const needs = { task: 'arrange', complex: entries.length > 40, estimatedInputTokens: arrangeTokens(entries) };
        const tried = new Set();
        let r = null;
        for (;;) {
          const chosen = pickProvider(needs);
          const lane = chosen ? chosen.provider + '|' + chosen.restModel : '';
          if (!chosen || tried.has(lane)) break;
          tried.add(lane);
          if (chosen.automatic) lastAutoChoice = { model: chosen.model, role: chosen.autoRole, reason: chosen.autoReason, task: 'arrange', at: Date.now() };
          attempted++;
          try {
            // Pause and the monthly cap are looked at between the parts of a
            // large arrange; a stop leaves the albums as they were.
            r = await (place ? arrange.placeNew : arrange.arrange)({ ...chosen, onUsage: recordUsage, beforeCall: (most) => clearToSend('arrange', most) }, kind, entries, { shouldStop: () => stopAsked() || budgetExceeded() });
            break;
          } catch (e) {
            // The model that refused rests. A reply that was paid for is not
            // asked for again from another model.
            const rested = limits.restAfter(e, { ...chosen, restModel: e.model || chosen.restModel, item: 'arrange:' + kind });
            if (rested && !e.usageCharged) continue;
            throw e;
          } finally { settleCost('arrange'); }
        }
        if (!r) { notes.push(`${word}: no AI model is free right now`); continue; }
        console.log(`[ai] ${word}: ${r.groups} groups, ${r.coverage || 0}% of items placed${r.note ? ' — ' + r.note : ''}`);
        { const n = r.note ? `${word}: ${r.note}` : `${r.groups} ${word}`; if (!notes.includes(n)) notes.push(n); }
      } catch (e) {
        if (e instanceof AiError && e.kind === 'budget') { notes.push('Stopped: the monthly budget cap was reached.'); break; }
        failed.push(word);
        if (!firstError) firstError = String((e && e.message) || e);
        console.warn(`[ai] ${word} could not be arranged: ${firstError}`);
      }
    }
  } finally {
    // What this arrange left without an album is the new baseline, whether it
    // worked or not: see kick(). Without it a failed arrange was sent again
    // on every background pass.
    if (attempted) { try { settings.write({ aiArrangedUnplaced: countUnplaced() }); } catch (_) {} }
  }
  if (failed.length) {
    state.error = `Could not arrange the ${failed.join(' and the ')} this time. ${firstError}`;
    notes.push(`${failed.join(', ')} left as they were`);
  }
  return { message: notes.join(' · '), failed };
}

// Labels that sit in no album. An arrange leaves some there on purpose, so
// this number alone cannot be what calls for the next arrange.
const countUnplaced = () => ai.db().prepare(`SELECT COUNT(*) c FROM ai_labels l
  LEFT JOIN ai_group_members m ON m.kind = l.kind AND m.ref_id = l.ref_id
  WHERE m.ref_id IS NULL`).get().c;

// vectorsOnly: make the vectors for search by meaning and nothing else. No
// file is read again and nothing is re-sorted; it is what Ask anything starts
// when the archive has labels but no vectors yet.
//
// again: this run gave way to another one before. What it had queued is in the
// queue, and nothing that failed since is brought back.
async function run(options = {}, again = null) {
  let { arrangeOnly = false, indexOnly = false, vectorsOnly = false, ids = null, asYiddish = false } = options;
  requeueStranded();
  try { if (documents().status().running) return { ok: false, message: 'Local document indexing is finishing. Please try again when it completes.' }; } catch (_) {}
  if (state.running && !isWaiting()) return { ok: false, message: 'Already running.' };
  const s = settings.read();
  if (!s.aiEnabled) return { ok: false, message: 'AI sorting is switched off.' };
  if (!s.aiConsent) return { ok: false, message: 'The AI notice has not been accepted yet.' };
  const cfg = config();
  if (cfg.keyRequired && !hasKey()) return { ok: false, message: 'No API key has been set.' };
  if (vectorsOnly && !capabilities().embeddings) return { ok: false, message: 'No provider in the AI chain makes vectors. OpenAI and Gemini do.' };
  if (vectorsOnly) { arrangeOnly = false; indexOnly = true; ids = null; }
  const selection = { ids: ids ? new Set(ids) : null, types: vectorsOnly ? ['embed'] : indexOnly || ids ? MEDIA_JOBS : null };
  if (asYiddish) {
    if (arrangeOnly || ids?.length !== 1 || recordById(ids[0])?.kind !== 'voice') return { ok: false, message: 'Choose one saved voice note.' };
    if (!hasYiddishToolsKey()) return { ok: false, message: 'Add a Yiddish Tools key in AI settings first.' };
    const cap = capabilities();
    if (!cap.audio || cap.audioBy === 'demo') return { ok: false, message: 'Set up OpenAI or Groq for voice notes first.' };
    selection.yiddishId = ids[0];
  }
  if (state.running) {
    const stopping = cancelRequested;
    if (!(await takePlace('run'))) return { ok: false, message: 'Already running.' };
    if (cancelRequested && !stopping) return { ok: false, message: 'Paused. Queued work is saved for Resume.' };
  }
  // A run narrowed to some files, to reading files or to vectors is not
  // "resume": a queue the owner had paused stays paused.
  const narrow = !!ids || indexOnly;
  const plan = again || { options, selection, narrow, queued: false, second: false, arranged: null };
  if (!narrow && !arrangeOnly) interrupted = interrupted.filter((p) => p.narrow);      // this one does all of theirs
  askedFor = allAskedFor(ids || []);
  if (!again) unanswered.clear();
  pausedBefore = narrow && !!settings.read().aiPaused;

  cancelRequested = false; gaveWay = false;
  // Everything that can fail comes before the "running" mark. A write that
  // threw after it (a locked database) left the runner saying "Already
  // running." until the app was restarted.
  let runId;
  try {
    if (!narrow) settings.write({ aiPaused: false });
    runId = ai.startRun('full', cfg.model, cfg.provider);
  } catch (e) {
    pausedBefore = false;
    return { ok: false, message: 'Could not start: ' + ((e && e.message) || 'the database is busy') + ' Try again in a moment.' };
  }
  if (parkedSome) unpark();
  state = {
    running: true, phase: 'labelling', done: 0, total: 0, failed: 0, skipped: 0,
    cost: 0, costCap: 0, tokensIn: 0, tokensOut: 0, message: '', error: null, startedAt: Date.now(), runId, current: '', outcome: '',
  };
  openBooks();
  atWork = plan;
  let outcome = 'done';
  // Vectors that wait for their provider are no reason to go on: the run ends,
  // says until when, and the minute timer makes them. Unless there is no timer.
  const vectorsLater = () => (timerRuns() ? { leave: ['embed'] } : {});
  const stillWaiting = () => {
    const next = ai.claimable({ types: ['embed'], not: { jobs: setAside() } }) && !pickProvider({ needsEmbed: true }) && nextAvailable({ needsEmbed: true });
    return next ? waitMessage(next) : '';
  };

  (async () => {
    try {
      if (vectorsOnly) {
        state.phase = 'finals';
        state.current = 'making vectors for search by meaning';
        if (!plan.queued) {
          overSwitch = vectorsOff();
          await queueSecondPass({ retryFailed: true, finals: false, remake: true });
          vectorsAsked = new Set(ai.db().prepare(`SELECT id FROM ai_jobs WHERE state = 'queued' AND type = 'embed'`).all().map((r) => r.id));
          plan.queued = true;
        }
        state.total = ai.jobCounts().queued;
        console.log(`[ai] search by meaning: ${vectorsAsked.size} vectors to make`);
        const why = await drainQueue(cfg, selection, vectorsLater());
        if (why === 'budget') { state.message = 'Stopped: the monthly budget cap was reached.'; outcome = 'budget'; }
        else if (why === 'cancelled') { state.message = state.error || 'Paused. Queued work is saved for Resume.'; outcome = 'paused'; }
        else state.message = stillWaiting() || 'Search by meaning is ready.';
      } else if (!arrangeOnly && plan.arranged == null) {
        const queued = plan.queued ? 0 : queueBacklog(selection.ids, { includeChats: !indexOnly, yiddishId: selection.yiddishId });
        plan.queued = true;
        state.total = ai.jobCounts().queued;
        console.log(`[ai] reading ${state.total} items (${queued} newly queued) with ${cfg.provider}/${cfg.model}`);
        let why = await drainQueue(cfg, selection, { leave: ['embed'] });
        if (why === 'done' && !indexOnly && !ids && !plan.second) {
          // What can only be known once the labels are in: sets of versions,
          // and vectors for search by meaning.
          state.phase = 'finals';
          state.current = 'looking for versions of the same thing';
          const more = await queueSecondPass({ retryFailed: true });
          plan.second = true;
          if (more) {
            state.total += more;
            console.log(`[ai] second pass: ${more} items (versions to judge, vectors to make)`);
            why = await drainQueue(cfg, selection, { leave: ['embed'] });
          }
        }
        if (why === 'budget') { state.message = 'Stopped: the monthly budget cap was reached.'; outcome = 'budget'; }
        if (why === 'cancelled') { state.message = state.error || 'Paused. Queued work is saved for Resume.'; outcome = 'paused'; }
      }
      if (!indexOnly && !ids && !gaveWay) {
        if (plan.arranged != null) state.message = plan.arranged;
        else if (!stopAsked() && !budgetExceeded()) plan.arranged = state.message = (await arrangeAll(cfg, s)).message;
        else if (budgetExceeded()) { state.message = 'Stopped: the monthly budget cap was reached.'; outcome = 'budget'; }
        // Vectors whose allowance is spent come last: nothing above needs them.
        if (!arrangeOnly && outcome === 'done' && !stopAsked() && ai.claimable({ types: ['embed'] })) {
          const said = state.message, why = await drainQueue(cfg, selection, vectorsLater());
          if (why === 'budget') { state.message = 'Stopped: the monthly budget cap was reached.'; outcome = 'budget'; }
          else if (why === 'cancelled') { state.message = state.error || 'Paused. Queued work is saved for Resume.'; outcome = 'paused'; }
          else state.message = [said, stillWaiting()].filter(Boolean).join(' · ');
        }
      }
    } catch (e) {
      state.error = e.message;
      console.error('[ai] run failed:', e.message);
    } finally {
      // How it ended, in one word, so the screen need not read it out of the message.
      state.outcome = state.error ? 'error' : outcome;
      if (typeof process !== 'undefined' && process.parentPort) {
        const { report } = require('../desktop-events');
        if (state.failed || state.error || outcome === 'budget') report('issueAI');
        if (state.done) report('indexed', state.done);
      }
      ai.updateRun(state.runId, { ...runRow(), finished_at: Date.now(), error: state.error });
      // Clear the run's spend from shared state, exactly as kick() does. Left
      // set, budgetExceeded() would add this run's cost on top of the ledger row
      // it just wrote — double-counting it and wedging the next background kick.
      state.cost = 0; state.costCap = 0; state.tokensIn = 0; state.tokensOut = 0;
      state.running = false;
      state.phase = 'idle';
      state.current = '';
      askedFor = new Set();
      atWork = null;
      const stopped = stopAsked();
      pausedBefore = false;
      if (gaveWay) interrupted.push(plan);
      goOn(stopped);
    }
  })();

  return { ok: true, started: true };
}

// Pausing finishes the item in hand and keeps the queue for Resume.
const cancel = () => {
  // Nothing running and nothing waiting: there is nothing to pause. Setting
  // the pause anyway quietly switched automatic sorting off.
  if (!state.running && !ai.jobCounts().queued && !screenController) return { ok: true, idle: true, message: 'Nothing is running.' };
  screenController?.abort();
  cancelRequested = true; settings.write({ aiPaused: true }); state.message = 'Paused. The current item finishes; queued work is kept for Resume.'; return { ok: true };
};

// Background trickle for newly captured items in assist/auto mode.
//
// It takes the same `state.running` lock a manual run does. Without that, a
// drain started by the 60-second timer and a run started by the Sort now button
// would both be reading the queue, and both would rewrite the albums — the
// second one snapshotting the user's manual placements after the first had
// already overwritten them.
// "Test every provider": each one in the chain with its own saved key, at its
// own saved address (the same rule as the single test: a key never travels
// anywhere it was not saved for). A pass lifts that provider's rests; a
// refusal is read like any other and rests it for as long as it says.
async function probeChain() {
  await prepareAutoRouting();
  const out = [];
  for (const who of chainProviders()) {
    if (!who) continue;
    const base = configFor(who);
    if (base.keyRequired && !hasKey(who)) { out.push({ provider: who, model: base.model, missingKey: true }); continue; }
    // Its first model that is not resting: a spent daily quota is already
    // known, and testing the spare says whether this provider still has work in it.
    // Walk its models the way the runner does: past a spent or missing one to
    // the next, until one answers and reads a photo, or none is left.
    const mine = candidates({ needsVision: true }).filter((x) => x.provider === who);
    let best = null, tried = 0;
    for (const c of mine) {
      if (limits.restingUntil(who, c.model) > Date.now()) continue;
      if (tried++ >= 6) break;
      let r;
      if (budgetExceeded()) { best = { provider: who, model: c.model, reachable: { ok: false, detail: 'The monthly AI budget is reached.' }, errorKind: 'budget' }; break; }
      const meter = require('./request-meter').createRequestMeter({ store: ai, kind: 'probe', provider: who, model: c.model });
      try { r = await probe({ ...c, onUsage: meter.onUsage }); } catch (e) { r = { reachable: { ok: false, detail: e.message } }; Object.defineProperty(r, 'error', { value: e, enumerable: false }); }
      finally { meter.finish({ ok: !!(r?.reachable?.ok && r?.json?.ok) }); }
      if (r.visionVerdict === 'yes') noteVisionOk(c); else if (r.visionVerdict === 'no') noteVisionOff(c);
      if (r.reachable && r.reachable.ok) limits.clearWide(who);
      else if (r.error) limits.restAfter(r.error, c);
      if (r.visionError) limits.restAfter(r.visionError, c);
      const rest = limits.restOf(who, c.model);
      const row = {
        provider: who, model: c.model, fallback: !!c.fallback,
        reachable: r.reachable, json: r.json, vision: r.vision, errorKind: r.errorKind || '',
        restingUntil: rest.until > Date.now() ? rest.until : null, why: rest.until > Date.now() ? rest.why : '',
      };
      if (!best || (row.reachable && row.reachable.ok && !(best.reachable && best.reachable.ok))) best = row;
      if (r.visionVerdict === 'yes') { best = row; break; }
      // A refused key or an empty account is the same for every model.
      if (r.error && (r.error.kind === 'auth' || r.error.kind === 'billing')) break;
    }
    if (best) { out.push(best); continue; }
    const soon = mine.map((x) => limits.restOf(who, x.model)).sort((a, b) => a.until - b.until)[0] || { until: 0, why: '' };
    out.push({ provider: who, model: base.model, allResting: true, restingUntil: soon.until || null, why: soon.why });
  }
  return out;
}

let kicking = false;
let secondPassAt = 0;

// Before resting worked, a moment when every provider was out of quota failed
// the whole queue in seconds ("No provider is available…" on 3,288 items on
// 2026-10-12). Those items did nothing wrong; once per start they go back in
// the queue, attempts and all, and now wait properly instead.
let strandedChecked = false;
function requeueStranded() {
  if (strandedChecked) return 0;
  strandedChecked = true;
  try {
    let n = ai.db().prepare(`UPDATE ai_jobs SET state = 'queued', error = NULL, attempts = 0, updated_at = ?
      WHERE state IN ('error', 'skipped') AND (error LIKE 'No provider is available%' OR error LIKE 'no provider left%'
        OR error LIKE '%is rate-limiting this key%' OR error LIKE 'Waiting for free AI quota%'
        OR error LIKE '%Thinking level%not supported%')`).run(Date.now()).changes;
    // The same for what an evening without internet, a provider's bad hour
    // or a disconnected cloud drive failed: three tries in a few seconds
    // each, then failed for good. Those now wait instead. Once per
    // installation, the last 30 days, and only items that used up all their
    // tries - one that failed after a paid reply stopped at its first.
    if (!settings.read().aiOutageRequeued) {
      const since = Date.now() - 30 * 24 * 60 * 60 * 1000;
      n += ai.db().prepare(`UPDATE ai_jobs SET state = 'queued', error = NULL, attempts = 0, updated_at = ?
        WHERE state = 'error' AND attempts >= ? AND updated_at >= ? AND (error LIKE 'Could not reach %' OR error LIKE '% had a server error.'
          OR error LIKE 'File is missing or its drive is disconnected%' OR error LIKE 'File reading timed out%')`).run(Date.now(), MAX_ATTEMPTS, since).changes;
      settings.write({ aiOutageRequeued: true });
    }
    if (n) console.log(`[ai] ${n} item${n === 1 ? '' : 's'} that failed only because every provider was resting ${n === 1 ? 'is' : 'are'} back in the queue`);
    return n;
  } catch (e) { console.warn('[ai] could not requeue stranded items:', e.message); return 0; }
}

// What the second pass looks at. While none of it has changed since the last
// pass that finished, there is nothing new to find - and proving that meant
// walking the whole library every ten minutes on the engine's only thread.
// Versions depend on photo and document labels; vectors on every label and
// topic. (A chat label is written every few messages, so the plain revision
// alone would have the versions looked for again each time.)
const libraryStamp = () => { try { return typeof store.catalogRevision === 'function' ? store.catalogRevision() : store.listRecords({}).length; } catch (_) { return ''; } };
const finalsStamp = (s) => [typeof ai.kindRevision === 'function' ? ai.kindRevision(['image', 'document']) : ai.revision(), libraryStamp(), s.aiFinals !== false].join('|');
const vectorStamp = (s) => [ai.revision(), libraryStamp(), ai.topicCount(), s.aiEmbeddings !== false, capabilities().embeddingsBy || ''].join('|');
const passed = { finals: null, vectors: null };
const DAY = 24 * 60 * 60 * 1000;

const timerRuns = (s = settings.read()) => !s.aiPaused && !!s.aiEnabled && !!s.aiConsent && (s.aiMode !== 'manual' || !!s.aiResumeOnLaunch);

async function kick() {
  requeueStranded();
  if (parkedSome) unpark();
  const s = settings.read();
  let docsBusy = false; try { docsBusy = documents().status().running; } catch (_) {}
  if (kicking || stepAside || docsBusy || !timerRuns(s)) return;
  // One file, or some, waiting for a model that can read them: other work that
  // can be done takes that place, and those files with it.
  if (state.running && !(atWork && atWork.narrow && isWaiting() && !budgetExceeded() && !(config().keyRequired && !hasKey())
    && ai.claimable({ not: { types: waitingFor, jobs: setAside() } }) && (await takePlace('kick')))) return;
  if (kicking || state.running || stepAside || !timerRuns()) return goOn(stopAsked());
  // Versions and vectors for what trickled in, at most every ten minutes -
  // and only when something they depend on has changed.
  const due = s.aiMode !== 'manual' && s.aiMode !== 'imports' && Date.now() - secondPassAt > 10 * 60 * 1000 && (ai.labelCount('image') + ai.labelCount('document') > 0);
  const fStamp = due ? finalsStamp(s) : null, vStamp = due ? vectorStamp(s) : null;
  const wantFinals = due && fStamp !== passed.finals, wantVectors = due && vStamp !== passed.vectors;
  const wantSecond = wantFinals || wantVectors;
  if (!ai.claimable({ not: { jobs: setAside() } }) && !wantSecond) return goOn(false);
  const cfg = config();
  if ((cfg.keyRequired && !hasKey()) || budgetExceeded()) return goOn(false);
  kicking = true;
  cancelRequested = false; gaveWay = false;
  askedFor = allAskedFor();
  upToDate = { done: 0, skipped: 0 };
  // What the last run said stays on screen unless this pass has something
  // of its own to say (see the end).
  const before = { message: state.message, error: state.error, outcome: state.outcome };
  let runId = null;
  try {
    // Background work spends real money, so it gets a real row in the ledger.
    runId = ai.startRun('background', cfg.model, cfg.provider);
  } catch (e) { kicking = false; console.warn('[ai] background pass could not start:', e.message); goOn(false); return; }
  state = {
    running: true, phase: 'labelling', done: 0, total: ai.jobCounts().queued, failed: 0, skipped: 0,
    cost: 0, costCap: 0, tokensIn: 0, tokensOut: 0, message: '', error: null, startedAt: Date.now(), runId, current: '', outcome: '',
  };
  openBooks();
  try {
    let why = await drainQueue(cfg, {}, { leave: ['embed'] });
    if (why === 'done' && wantSecond) {
      secondPassAt = Date.now();
      const more = await queueSecondPass({ retryFailed: false, finals: wantFinals, vectors: wantVectors });
      if (more) { state.total += more; why = await drainQueue(cfg, {}, { leave: ['embed'] }); }
      if (why === 'done') { if (wantFinals) passed.finals = fStamp; if (wantVectors) passed.vectors = vStamp; }
    }
    // A full re-arrange waits until enough new items have piled up to be
    // worth the call: 25 more without an album than the last arrange left.
    // (It used to ask only whether 25 were without an album. An arrange
    // always leaves some unsorted, so in "fully automatic" every background
    // pass — each ten minutes, each new message — re-arranged the whole
    // library: up to three whole-library calls a time, albums rebuilt.)
    // One that failed is not tried again for a day.
    const unplaced = countUnplaced();
    const now = settings.read();
    let arrangedAt = Number(now.aiArrangedUnplaced) || 0;
    if (unplaced < arrangedAt) { arrangedAt = unplaced; settings.write({ aiArrangedUnplaced: unplaced }); }   // labels were wiped or sorted by hand
    const failedAt = Number(now.aiArrangeFailedAt) || 0;
    if (why === 'done' && unplaced - arrangedAt >= 25 && s.aiMode === 'auto' && Date.now() - failedAt > DAY && !stopAsked() && !budgetExceeded()) {
      const r = await arrangeAll(cfg, s, { onlyNew: true });
      if (r.failed.length) settings.write({ aiArrangeFailedAt: Date.now() });
      else if (failedAt) settings.write({ aiArrangeFailedAt: 0 });
    }
    if (why === 'done' && ai.claimable({ types: ['embed'] })) why = await drainQueue(cfg);      // vectors that still wait for their allowance
    if (why === 'budget' && typeof process !== 'undefined' && process.parentPort) require('../desktop-events').report('issueAI');
  } catch (e) {
    if (typeof process !== 'undefined' && process.parentPort) require('../desktop-events').report('issueAI');
    console.warn('[ai] background pass stopped:', e.message);
  } finally {
    const empty = !(state.done - upToDate.done + state.failed + state.skipped - upToDate.skipped) && !state.cost && !state.costCap && !state.tokensIn && !state.tokensOut;
    try {
      // A pass that found nothing to do leaves no row behind: 144 empty
      // "background" rows a day were written to the spend table.
      if (empty) { ai.updateRun(runId, { items: 0, ok: 0, skipped: 0 }); if (typeof ai.dropEmptyRun === 'function') ai.dropEmptyRun(runId); else ai.db().prepare('DELETE FROM ai_runs WHERE id = ?').run(runId); }
      else ai.updateRun(state.runId, { ...runRow(), finished_at: Date.now() });
    } catch (e) { console.warn('[ai] could not close the background run:', e.message); }
    if (!empty && typeof process !== 'undefined' && process.parentPort) {
      const { report } = require('../desktop-events');
      if (state.failed || state.error) report('issueAI');
      if (state.done > upToDate.done) report('indexed', state.done - upToDate.done);
    }
    if (empty && !state.message && !state.error) { state.message = before.message; state.error = before.error; state.outcome = before.outcome; }
    state.cost = 0; state.costCap = 0; state.tokensIn = 0; state.tokensOut = 0;
    kicking = false;
    state.running = false;
    state.phase = 'idle';
    state.current = '';
    askedFor = new Set();
    goOn(stopAsked());
  }
}

// Importers may be scanning several sources at once. Allow one extra image
// request across all of them, sharing the runner's pacing and reservations.
// No Library label is stored until the caller keeps the original.
const screened = new Map(), paidScreenFailures = new Set();
let screenController = null, screenTail = Promise.resolve(), screeningClosed = false;
function rememberImportLabel(rec, result) {
  if (!rec?.id || rec.kind !== 'image' || store.isImportHeld?.(rec) || !result?.label || result.provider === 'demo' ||
      !/^[a-f0-9]{64}$/.test(result.hash) || result.hash !== (rec.hash || rec.contentHash)) return false;
  const contentHash = label.imageHash(result.hash);
  if (!ai.isLabelled('image', rec.id, contentHash)) {
    ai.putLabel({ kind: 'image', refId: rec.id, contentHash, label: result.label,
      model: result.model, provider: result.provider, usage: result.usage, cost: result.cost });
  }
  screened.delete(result.hash);
  return true;
}
function screeningOn() {
  const s = settings.read();
  return !screeningClosed && s.importScreening === true && s.aiEnabled && s.aiConsent &&
    !s.aiPaused && s.aiAnalyseImages !== false && ['imports', 'assist', 'auto'].includes(s.aiMode);
}
async function screenImportImage({ file, expectedHash, signal, canSend } = {}) {
  if (!file || signal?.aborted || !screeningOn()) return null;
  const controller = screenController ||= new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const allowed = () => !combined.aborted && screeningOn() && (!canSend || canSend() === true);
  const task = screenTail.then(async () => {
    if (!allowed()) return null;
    const { prepare, protect } = require('./import-image');
    const prepared = await prepare(file, combined);
    if (!prepared || !allowed()) return null;
    const { hash } = prepared;
    // A Takeout path can be replaced between deduplication and this read.
    // Match the exact bytes held by the decoder before any cache or AI use.
    if (expectedHash !== undefined && expectedHash !== hash) return null;
    if (paidScreenFailures.has(hash)) return null;
    if (screened.has(hash)) return screened.get(hash);
    const saved = ai.labelByHash('image', label.imageHash(hash));
    if (saved?.label && saved.provider !== 'demo') {
      return { hash, label: protect(saved.label), model: saved.model, provider: saved.provider, cost: 0, cached: true };
    }
    if (budgetExceeded()) return null;
    await prepareAutoRouting();
    if (!allowed()) return null;
    const request = label.imageRequest(await prepared.pixels(), null, combined);
    const needs = { task: 'label_image', needsVision: true, request };
    const tried = new Set();
    while (allowed() && !budgetExceeded()) {
      const cfg = pickProvider(needs);
      if (!cfg || cfg.provider === 'demo' || (!priceFor(cfg.provider, cfg.model) && !limits.onFreePlan(cfg.provider))) return null;
      const lane = cfg.provider + '|' + cfg.model;
      if (tried.has(lane)) return null;
      tried.add(lane);
      const meter = require('./request-meter').createRequestMeter({ store: ai, kind: 'import', model: cfg.model, provider: cfg.provider });
      let answered = false, received = false, reserve = 0;
      const beforeCall = most => {
        // Pacing can take time. Confirm the same consent, key, endpoint and
        // model are still selected immediately before releasing the pixels.
        const current = allowed() && pickProvider(needs);
        if (!current || ['provider','model','apiKey','baseUrl'].some(k => current[k] !== cfg[k]) ||
            !Number.isFinite(most) || most < 0 || budgetExceeded() || !(remainingBudget() >= reservedCost() + most)) {
          throw new AiError('Import image analysis unavailable.', { kind: 'paused' });
        }
        reserve = most;
        if (reserve > 0) openCosts.set(request, reserve);
        if (cfg.automatic) lastAutoChoice = { model: cfg.model, role: cfg.autoRole, reason: cfg.autoReason, task: needs.task, at: Date.now() };
      };
      const onUsage = receipt => {
        if (received) return;
        received = true;
        // A missing token count on a paid model must not quietly reopen its
        // budget. Keep reported costs separate from this provisional cap.
        meter.onUsage(reserve && !receipt.costCap && !receipt.cost && !receipt.freePlan
          ? { ...receipt, costCap: reserve } : receipt);
        settleCost(request);
      };
      try {
        const response = await require('./provider').complete({ ...cfg, beforeCall, onUsage }, request);
        onUsage(response);
        const result = { hash, label: protect(label.imageLabel(response.json, true)),
          provider: cfg.provider, model: cfg.model, usage: response.usage, cost: response.cost };
        answered = true;
        // Covers concurrent copies and a recently held image later released.
        // Never retain pixels or persist a discarded image in the search index.
        if (screened.size >= 128) screened.delete(screened.keys().next().value);
        screened.set(hash, result);
        return allowed() ? result : null;
      } catch (error) {
        if (received || error.usageCharged || error.paidResponse) {
          if (paidScreenFailures.size >= 2048) paidScreenFailures.delete(paidScreenFailures.values().next().value);
          paidScreenFailures.add(hash);
          return null;
        }
        if (combined.aborted || error.kind === 'paused' || !limits.restAfter(error, cfg)) return null;
      } finally {
        settleCost(request);
        meter.finish({ ok: answered });
      }
    }
    return null;
  }).catch(() => null);
  screenTail = task;
  try { return await task; }
  finally { if (screenTail === task) screenController = null; }
}
async function shutdown() {
  screeningClosed = true;
  screenController?.abort();
  await screenTail;
  screened.clear(); paidScreenFailures.clear();
}

// One text call for the search box ("interpret with AI"), on whichever
// provider will take it, booked on the ledger like everything else.
let searching = false;
async function searchCompletion(request) {
  // Looked at again when the request goes out: a paced provider can wait first.
  const beforeCall = (most) => {
    const s = settings.read();
    if (!s.aiEnabled || !s.aiConsent) throw new Error('Enable AI and accept its notice in Settings to interpret natural language.');
    if (budgetExceeded() || (most > 0 && reservedCost() + most > remainingBudget())) throw new Error('The monthly AI budget is reached.');
    if (most > 0) openCosts.set(request, most);
  };
  beforeCall();
  if (searching) throw new Error('Another AI search is finishing.');
  searching = true;
  const tried = new Set();
  try {
    await prepareAutoRouting();
    for (;;) {
      const cfg = pickProvider({ task: request.schemaName === 'search_concepts' ? 'search_concepts' : 'archive_answer', complex: request.schemaName !== 'search_concepts', request });
      if (!cfg) {
        const next = nextAvailable({});
        throw new Error(next ? `Every AI provider is resting — ${next.provider} is back around ${clock(next.until)} (${next.why}). Searching on this PC still works.` : 'No configured AI provider is available. Check AI settings.');
      }
      const lane = cfg.provider + '|' + cfg.restModel;
      if (tried.has(lane)) throw new Error('No configured AI provider is available. Check AI settings.');
      tried.add(lane);
      if (cfg.automatic) lastAutoChoice = { model: cfg.model, role: cfg.autoRole, reason: cfg.autoReason, task: request.schemaName || 'search', at: Date.now() };
      const meter = require('./request-meter').createRequestMeter({ store: ai, kind: 'search', model: cfg.model, provider: cfg.provider });
      let answered = false;
      try {
        const r = await require('./provider').complete({ ...cfg, beforeCall, onUsage: meter.onUsage }, request);
        answered = true;
        return r;
      } catch (e) {
        if (e.usageCharged) throw e;
        if (limits.restAfter(e, cfg)) continue;
        throw e;
      } finally { meter.finish({ ok: answered }); settleCost(request); }
    }
  } finally { searching = false; }
}

// One AI step of an Ask-anything search (src/find): reading the request,
// checking the best findings, answering. Unlike searchCompletion above these
// may overlap - the answer to one request and the reading of the next - so
// nothing here waits for another. `task` and `complex` pick the model the way
// every other job does. Why a step cannot run is on the error as `why`:
// 'off', 'budget', 'resting' or 'none'.
const refuseFind = (message, why) => Object.assign(new Error(message), { why });
async function findCompletion(request, { task = 'find_plan', complex = false, canSendImages } = {}) {
  const needsVision = !!request.images?.length;
  // A paced provider can wait before sending. Recheck the owner's choices,
  // the records and this search at that instant too, including on fallback.
  const beforeCall = (most) => {
    const s = settings.read();
    if (request.signal?.aborted) throw refuseFind('Search cancelled.', 'cancelled');
    if (!s.aiEnabled || !s.aiConsent) throw refuseFind('AI is switched off.', 'off');
    if (needsVision && (s.aiAnalyseImages === false || !canSendImages?.(s))) throw refuseFind('Picture review is unavailable.', 'off');
    if (budgetExceeded() || (most > 0 && reservedCost() + most > remainingBudget())) throw refuseFind('The monthly AI budget is reached.', 'budget');
    if (most > 0) openCosts.set(request, most);         // the queue leaves room for it
  };
  beforeCall();
  const tried = new Set();
  await prepareAutoRouting();
  for (;;) {
    const needs = { task, complex, request, needsVision };
    const cfg = pickProvider(needs);
    if (!cfg) {
      const next = nextAvailable(needs);
      throw next ? refuseFind(`Every AI provider is resting - ${next.provider} is back around ${clock(next.until)}.`, 'resting') : refuseFind('No AI provider is set up.', 'none');
    }
    const lane = cfg.provider + '|' + cfg.restModel;
    if (tried.has(lane)) throw refuseFind('No AI provider could take this search.', 'resting');
    tried.add(lane);
    if (cfg.automatic) lastAutoChoice = { model: cfg.model, role: cfg.autoRole, reason: cfg.autoReason, task, at: Date.now() };
    const meter = require('./request-meter').createRequestMeter({ store: ai, kind: 'find', model: cfg.model, provider: cfg.provider });
    let answered = false;
    try {
      const r = await require('./provider').complete({ ...cfg, beforeCall, onUsage: meter.onUsage }, request);
      answered = true;
      return { ...r, provider: cfg.provider, model: cfg.model };
    } catch (e) {
      // A search the owner typed over is not the provider's failure.
      if (e.why || e.usageCharged || (request.signal && request.signal.aborted)) throw e;
      if (limits.restAfter(e, cfg)) continue;
      throw e;
    } finally { meter.finish({ ok: answered }); settleCost(request); }
  }
}

// A spoken request as text. The recording goes to the first provider in the
// chain that writes out speech, and is kept nowhere. When Yiddish Tools is
// connected and the first pass hears Yiddish, that service writes it out
// instead: the general speech models are poor at it.
async function transcribeQuery({ bytes, mimetype, filename, signal } = {}) {
  const beforeCall = () => {
    const s = settings.read();
    if (!s.aiEnabled || !s.aiConsent) throw refuseFind('AI is switched off.', 'off');
    if (budgetExceeded()) throw refuseFind('The monthly AI budget is reached.', 'budget');
  };
  beforeCall();
  const tried = new Set();
  for (;;) {
    const cfg = pickProvider({ needsAudio: true, task: 'transcribe_audio' });
    if (!cfg) {
      const next = nextAvailable({ needsAudio: true });
      throw next ? refuseFind(`The speech model is resting - ${next.provider} is back around ${clock(next.until)}.`, 'resting') : refuseFind('No provider in the AI chain writes out speech.', 'none');
    }
    const lane = cfg.provider + '|' + cfg.restModel;
    if (tried.has(lane)) throw refuseFind('No speech model could take the recording.', 'resting');
    tried.add(lane);
    const meter = require('./request-meter').createRequestMeter({ store: ai, kind: 'find', model: cfg.audioModel, provider: cfg.provider });
    let answered = false;
    try {
      // A voice request recorded by the dashboard runs about 4 KB a second.
      const first = await require('./provider').transcribe({ ...cfg, beforeCall, onUsage: meter.onUsage }, { bytes, mimetype, filename, seconds: Math.max(1, Math.round(bytes.length / 4000)) });
      answered = true;
      let out = { text: String(first.text || '').trim(), language: first.language || '', provider: cfg.provider, model: cfg.audioModel };
      if (yiddishToolsKey && cfg.provider !== 'demo' && !cfg.local && require('./yiddish-detection').isYiddish({ text: out.text, language: out.language })) {
        try {
          // Asked before the upload only: what was uploaded is waited for.
          let uploaded = false;
          const beforeSend = () => { if (!uploaded) beforeCall(); uploaded = true; };
          const better = await require('./yiddish-tools').transcribeYiddish({ bytes, mimetype, filename, apiKey: yiddishToolsKey, signal, maxWaitMs: 30000, beforeSend });
          if (better && better.text) out = { ...out, text: better.text, language: 'yi', provider: 'yiddish-tools' };
        } catch (_) { /* the first pass stands */ }
      }
      return out;
    } catch (e) {
      if (e.usageCharged) throw e;
      if (limits.restAfter(e, cfg)) continue;
      throw e;
    } finally { meter.finish({ ok: answered }); }
  }
}

// A configuration for the provider that can embed, for searches - or null
// when a search must stay on this PC. Typing in the search box may only reach
// the AI service when the owner switched AI on, accepted its notice, left
// search by meaning on, has budget left, and there are vectors to compare
// the question with. (It used to be sent whenever a key was saved.)
function embedConfig() {
  const s = settings.read();
  if (!s.aiEnabled || !s.aiConsent || s.aiEmbeddings === false) return null;
  let model = null;
  try { model = embedMod().bestModel(); } catch (_) { return null; }
  if (!model) return null;                      // nothing is embedded yet: nothing to compare with
  if (budgetExceeded()) return null;
  const cap = capabilities();
  if (!cap.embeddings) return null;
  // Searches must use the model the library is embedded in.
  let c = vectorHome();
  if (!c) {
    const who = chainProviders().find((w) => w && configFor(w).embedModel === model && (!configFor(w).keyRequired || hasKey(w)));
    if (!who) return null;
    c = configFor(who);
  }
  if (embedMissing.has(c.provider + '|embed') && capIsOff(c.provider + '|embed')) return null;
  // Resting (out of quota, unreachable): the search answers from this PC now
  // instead of waiting on a provider that will refuse.
  if (limits.restingUntil(c.provider, c.embedModel) > Date.now()) return null;
  return c;
}

module.exports = {
  screenImportImage, rememberImportLabel, shutdown,
  setYiddishToolsKey, hasYiddishToolsKey,
  setKey, setKeys, forgetKey, hasKey, config, configFor, status, estimate, census, chainProviders, capabilities, embedConfig, vectorCount, pickProvider, prepareAutoRouting, autoRoutingStatus, remainingBudget,
  listModels: (options = {}) => {
    const who = options.provider || 'openai';
    const cfg = configFor(who);
    return require('./models').getModels({ provider: who, apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, force: options.force === true });
  },
  run, cancel, kick, queueBacklog, queueSecondPass, noteNewMedia, noteNewMessages, requeueStranded, nextAvailable, probeChain, limits,
  progress, unpark,
  // Testing the connection is also how the runner finds out whether it may
  // send photos at all — a probe here saves a queue of doomed calls later.
  //
  // The saved key is only ever sent to the saved address. A caller that wants
  // to test a different endpoint has to supply its own key, so no request can
  // talk this into posting the user's Anthropic key at an address it chose.
  probe: async (override) => {
    const saved = config();
    const o = { ...(override || {}) };
    const target = o.provider ? configFor(o.provider) : saved;
    // Only a custom or a local provider has an address of its own (configFor).
    // For any other, the saved address is not what the runner uses, so it is
    // not what is tested either: an old address still saved in the box made
    // the test go out without the saved key and fail, while sorting worked.
    // (Any other typed address still has to bring its own key.)
    const who = o.provider || target.provider;
    const ownAddress = who === 'custom' || !PRESETS[who] || !!PRESETS[who].local;
    if (o.baseUrl && !ownAddress && String(o.baseUrl).trim() === String(settings.read().aiBaseUrl || '').trim()) delete o.baseUrl;
    const elsewhere = !!(o.baseUrl && o.baseUrl !== target.baseUrl);
    let cfg = {
      ...target,
      ...(o.provider ? { provider: o.provider } : {}),
      ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}),
      ...(o.model ? { model: o.model } : {}),
      ...(['auto', 'responses', 'chat'].includes(o.openaiApiMode) ? { openaiApiMode: o.openaiApiMode } : {}),
      ...(['auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(o.openaiReasoningEffort) ? { openaiReasoningEffort: o.openaiReasoningEffort } : {}),
      apiKey: elsewhere ? (o.key || '') : target.apiKey,
    };
    if (cfg.provider === 'openai' && o.openaiModelMode === 'auto' && !elsewhere) {
      await prepareAutoRouting(false, true);
      const task = ['label_image', 'label_video', 'archive_answer'].includes(o.task) ? o.task : 'label_image';
      const choice = autoPlan({ task, complex: task === 'archive_answer' })[0];
      if (!choice) return { reachable: { ok: false, detail: autoAvailability.notice || 'No available Auto model has enough budget headroom.' }, errorKind: 'model' };
      cfg = { ...cfg, model: choice.model, openaiApiMode: 'auto', openaiReasoningEffort: 'auto' };
      lastAutoChoice = { model: choice.model, role: choice.role, reason: choice.reason, task: 'probe:' + task, at: Date.now() };
    }
    if (typeof cfg.model !== 'string' || !cfg.model.trim() || cfg.model.length > 1024 || /^sk-/i.test(cfg.model)) return { reachable: { ok: false, detail: 'Enter a model ID, not an API key.' }, errorKind: 'model' };
    if (cfg.provider === 'openai') {
      const classification = require('./models').classifyModel(cfg.model);
      if (!classification || !classification.selectable) return { provider: cfg.provider, model: cfg.model, reachable: { ok: false, detail: classification?.reason || 'Enter a valid OpenAI model ID.' }, errorKind: 'model' };
    }
    if (budgetExceeded()) return { reachable: { ok: false, detail: 'The monthly AI budget is reached.' }, errorKind: 'budget' };
    const meter = require('./request-meter').createRequestMeter({ store: ai, kind: 'probe', provider: cfg.provider, model: cfg.model });
    let r;
    try { r = await probe({ ...cfg, onUsage: meter.onUsage }); }
    finally { meter.finish({ ok: !!(r?.reachable?.ok && r?.json?.ok) }); }
    if (r.visionVerdict === 'yes') noteVisionOk(cfg); else if (r.visionVerdict === 'no') noteVisionOff(cfg);
    if (!elsewhere) {
      if (r.error) limits.restAfter(r.error, cfg); else if (r.visionError) limits.restAfter(r.visionError, cfg);
    }
    return r;
  },
  // A large initial photo import can keep the background queue busy for
  // hours. Local document extraction uses a separate job and no provider.
  backgroundPhotosOnly: () => kicking && state.running && state.phase === 'labelling' &&
    Object.keys(ai.queuedByType()).every(type => type === 'label_image' || type === 'label_video'),
  entriesFor, searchCompletion, findCompletion, transcribeQuery,
  store: ai, arrange, PRESETS,
  get topics() { return topics(); }, get finals() { return finals(); }, get embed() { return embedMod(); },
};

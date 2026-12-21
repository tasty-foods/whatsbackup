'use strict';
// The engine outlives the dashboard. Batch bursts before crossing into Electron.
// Never forward a chat, filename, exception, contact, account or message.
// A single allowlist for both sides of the bridge. Dynamic strings never
// cross it, including accidentally passing a file path as the event name.
const types = {
  message: ['notifyMessages', 'convo', 'message saved', 'messages saved'],
  file: ['notifyArrivals', 'media', 'file saved', 'files saved'],
  copied: ['notifyBackups', 'storage', 'file copied', 'files copied'],
  archive: ['notifyBackups', 'storage', 'archive backup finished', 'archive backups finished'],
  import: ['notifySources', 'connection', 'import finished', 'imports finished'],
  indexed: ['notifyTasks', 'ai', 'item processed', 'items processed'],
  status: ['notifyStatus', 'status', 'WhatsApp status posted', 'WhatsApp statuses posted'],
  statusSkipped: ['notifyStatus', 'status', 'scheduled status skipped', 'scheduled statuses skipped'],
  issueStatus: ['notifyStatus', 'status', 'Check Status Studio before retrying'],
  issueCopy: ['notifyOnProblem', 'storage', 'Check storage and copies'],
  issueMessages: ['notifyOnProblem', 'storage', 'Check conversation storage'],
  issueImport: ['notifyOnProblem', 'connection', 'Check your import sources'],
  issueAI: ['notifyOnProblem', 'ai', 'Check AI settings and budget'],
};
function addCount(pending, kind, count) {
  if (typeof kind !== 'string' || !Object.hasOwn(types, kind) || !Number.isSafeInteger(count) || count < 1) return;
  const total = (pending.get(kind) || 0) + count;
  if (Number.isSafeInteger(total)) pending.set(kind, total);
}
const pending = new Map();
let timer;
function report(kind, count = 1) {
  if (!process.parentPort) return;
  addCount(pending, kind, count);
  if (!timer && pending.size) timer = setTimeout(() => {
    timer = null;
    const counts = Object.fromEntries(pending);
    pending.clear();
    try { process.parentPort.postMessage({ type: 'archive-activity', counts }); } catch (_) {}
  }, 1200).unref();
}
module.exports = { report, types, addCount };

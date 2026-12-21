'use strict';
// Only aggregate counts, in memory, for the most recent 12 hourly intervals.
const buckets = new Map();
const hour = 3600000;
const slot = at => Math.floor(at / hour);
function record(kind, count, at = Date.now()) {
  if (!['photos','copies'].includes(kind) || !Number.isSafeInteger(count) || count < 1) return;
  const key = slot(at);
  if (!buckets.has(key)) buckets.set(key, { photos:0, copies:0 });
  buckets.get(key)[kind] += count;
  while (buckets.size > 12) buckets.delete(buckets.keys().next().value);
}
function series(now = Date.now()) {
  const end = slot(now);
  const start = Math.max(end-11,slot(now - process.uptime()*1000));
  return Array.from({length: Math.max(1,end-start+1)},(_,i)=>({
    at:(start+i)*hour, photos:0, copies:0, ...buckets.get(start+i),
  }));
}
module.exports = { record, series };

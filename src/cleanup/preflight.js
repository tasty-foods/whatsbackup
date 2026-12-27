'use strict';
// No network or disk access. The model learns locally from this archive's
// Gmail graphics and explicit Keep choices. No sender or subject leaves it.
const { normal, important, classifyImport, extraFile } = require('./import-review');
const path = require('node:path');
const graphic = /\b(?:logo|companylogo|brandlogo|signature|footer|spacer|badge|facebook|instagram|linkedin|social|icon|pixel|tracker|tracking|transparent)\d*\b/;
const valuable = /\b(?:artwork|die cut|dieline|sample|mockup|packaging|passport|statement|pay slip|proof|shipping|reservation|booking|school report|medical|insurance|hospital|confirmation|estimate|order number|invoice|bill|credit note|cv|resume|tax|certificate|id card|order form|delivery|payment|balance|contract|policy|approval|barcode|qr code|family|personal)\b|תעודה|הזמנה לחתונה|חתונה|קבלה|חשבון|חתימה/;
const marketing = /\b(?:newsletter|flyer|flier|poster|circular|bulletin|advertisement|special offer|nieuwsbrief|advertentie|reclame|promotion|promotional|discount|sale|coupon|brochure)\b|פלייר|מודעה|ניוזלעטער|מבצע/;
const adLanguage = /\b(?:unsubscribe|manage preferences|afmelden|uitschrijven|se desabonner|אנמעלדן)\b/i;
const purchase = /\b(?:shop now|buy now|use (?:code|coupon)|order now|bestel nu|koop nu|achetez maintenant|discount code|coupon code|limited time offer|special offer)\b|\d+ ?% (?:off|korting|de reduction)\b/;
const clean = s => normal(String(s || '').slice(0,4000));
const stem = c => clean(path.parse(c.name || '').name);
const safe = s => important.test(s) || valuable.test(s);
const protect = c => safe(stem(c) + ' ' + clean(c.subject));
const risk = c => marketing.test(stem(c) + ' ' + clean(c.subject)) ||
  c.kind === 'image' && c.source === 'gmail' && c.inline && (graphic.test(stem(c)) || c.bulk && c.size < 65536);
const keep = () => ({ action:'keep' });
const skip = (reason, evidence='metadata') => ({action:'skip', reason, evidence});
const review = (reason, evidence='metadata') => ({action:'review', reason, evidence});
const media = c => /^(?:image\/(?:png|gif|jpe?g|webp))$/i.test(c.mime || '');
const senderKey = value => String(value || '').toLowerCase().match(/[^\s<>"@]+@[^\s<>"@]+/)?.[0] || '';
const smallInline = c => c.kind === 'image' && c.source === 'gmail' && c.inline === true &&
  media(c) && c.size > 0 && c.size <= 49152;
const key = c => JSON.stringify([String(c.account||'').toLowerCase(), senderKey(c.sender), stem(c), c.mime, c.size]);
function features(c) {
  return ['sender:' + senderKey(c.sender), 'name:' + stem(c), 'type:' + c.mime,
    'bytes:' + c.size, 'shape:' + stem(c).replace(/\d+/g,'#'), 'bucket:' + Math.floor(Math.log2(c.size || 1))];
}
// Binary naive Bayes with Laplace smoothing. A high probability on its own
// never discards a new file. The exact sender, account, type, size and name
// must also match a previously verified recurring decoration.
function train(examples) {
  const counts = [0,0], freq = new Map(), known = new Map(), protectedKeys = new Set();
  for (const {candidate:c, junk, kept, repetitions} of examples) {
    if (!smallInline(c) || !senderKey(c.sender) || !c.account) continue;
    const k = key(c), y = Number(!!junk && !kept);
    if (kept || !y) protectedKeys.add(k);
    const weight = y ? Math.min(12, Math.max(1, Number(repetitions) || 1)) : 1;
    if (y && repetitions >= 3) known.set(k, c.reason);
    counts[y] += weight;
    for (const token of features(c)) {
      const row = freq.get(token) || [0,0]; row[y] += weight; freq.set(token,row);
    }
  }
  return c => {
    if (!smallInline(c)) return null;
    const k = key(c);
    if (protectedKeys.has(k)) return { protected:true };
    if (!known.has(k)) return null;
    const logOdds = counts.map((n,i) => Math.log(n+1) + features(c).reduce((s,t) => s +
      Math.log(((freq.get(t)?.[i] || 0)+1)/(n+2)),0));
    return { probability:1/(1+Math.exp(logOdds[0]-logOdds[1])), reason:known.get(k) };
  };
}

function before(c, prediction, localOnly = false) {
  if (['gmail','googledrive','pcloud','dropbox'].includes(c.source) && c.kind === 'document' &&
      extraFile(c.name) && !protect(c)) return skip('A folder display file, Office lock file or unfinished download.');
  if (localOnly || c.source !== 'gmail') return null;
  if (!smallInline(c) || prediction?.protected || protect(c)) return null;
  if (c.size <= 160 && /^(?:tracking pixel|email tracker|tracker|tracking|pixel|track|1x1|transparent|spacer)\d*$/.test(stem(c)))
    return skip('A tiny inline email tracking or spacing image.');
  if (prediction?.probability >= 0.985 && /^(?:logo|signature|pixel)$/.test(prediction.reason))
    return skip('Matches a repeated email graphic from this sender by name, type and size.', 'learned');
  return null;
}

function documentDecision(c, data) {
  const chunks = data?.chunks || [];
  const text = clean(chunks.map(x=>x?.text||'').join(' ').slice(0,4000));
  if (protect(c) || chunks.some(x=>safe(normal((x.text||'').slice(0,30000))))) return keep();
  const strong = purchase.test(text) && adLanguage.test(text);
  if (strong && !data?.truncated && !data?.partial && !data?.unreadable && c.source === 'gmail' && (c.bulk || marketing.test(stem(c))) &&
      (!data.totalPages || data.totalPages <= 3)) return skip('A bulk sales mailing with purchase and unsubscribe links.', 'text');
  const tip = classifyImport({id:c.id, source:c.source, kind:'document', originalFilename:c.name, subject:c.subject}, {chunks});
  if (tip?.reason || strong || risk(c)) return review(tip?.extra?.why || 'This may be a mailing or an announcement worth saving.', text ? 'text' : 'metadata');
  return keep();
}

function imageDecision(c, label) {
  if (protect(c) || label?.cleanupHint === 'keep' || label?.people > 0 || label?.reference_numbers?.length ||
      ['photo','selfie','product','receipt','map','chart','screenshot'].includes(label?.kind) ||
      safe(clean(label?.caption)+' '+clean(label?.text_in_image))) return keep();
  const hint = label?.cleanupHint, sure = Number.isFinite(label?.cleanupConfidence) &&
    label.cleanupConfidence >= 0.97 && label.cleanupConfidence <= 1;
  const tip = classifyImport({id:c.id,source:c.source,kind:'image',originalFilename:c.name,subject:c.subject,
    gmailInline:c.inline,size:c.size},label);
  if (tip?.protected) return keep();
  if (hint === 'review') return review('AI found signs of a mailing or graphic but could not decide.', 'ai');
  if (sure && c.source === 'gmail' && c.inline && hint === 'logo' && c.size <= 49152 &&
      (graphic.test(stem(c)) || c.asset?.reason)) return skip('AI recognized a small embedded email logo or signature.', 'ai');
  if (sure && hint === 'promotion' && c.source === 'gmail' &&
      (c.bulk || c.inline) && (purchase.test(clean(label.text_in_image)) || marketing.test(stem(c))))
    return skip('AI recognized an advertisement with matching email or offer details.', 'ai');
  if (sure && hint === 'promotion' && c.source !== 'gmail' && marketing.test(stem(c)) &&
      purchase.test(clean(label.text_in_image)) && adLanguage.test(clean(label.text_in_image)))
    return skip('AI recognized an advertising image with offer and unsubscribe text.', 'ai');
  if (tip?.reason) return review(tip.extra.why, tip.extra.evidence);
  if (risk(c)) return review('This may be a mailing or an email graphic. Check the preview.');
  return keep();
}

module.exports = { train, key, smallInline, before, documentDecision, imageDecision, protect, risk, skip, review, keep };

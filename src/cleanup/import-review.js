'use strict';

// Review uses private labels and attachment facts that already exist. Nothing
// here opens a file, schedules analysis, changes a record or contacts a model.
const group = (label, detail) => ({ label, detail, sure: 'optional', review: true });
const REASONS = {
  'import-uncertain': group('Needs your decision', 'These files are waiting outside the Library. Keep the ones you want or skip them.'),
  'import-held': group('Gmail images awaiting review', 'These images are saved outside the main Library view. Keep any you want to include.'),
  'import-logo': group('Logos and email signatures', 'Small graphics often accompany emails. Check for artwork you want to keep.'),
  'import-newsletter': group('Newsletters', 'Look through these mailings for editions worth keeping.'),
  'import-promotion': group('Ads and offers', 'Check whether any offers or product details are still useful.'),
  'import-flyer': group('Event flyers', 'Review the announcements for events or communities you follow.'),
  'import-file': group('Email and folder extras', 'These may be email decorations or files that an app created to display a folder.'),
};
const sources = new Set(['gmail', 'pcloud', 'googledrive', 'dropbox', 'googlephotos', 'whatsapp']);
const hints = new Map([
  ['logo', 'AI identified a logo or signature graphic.'],
  ['newsletter', 'AI identified a newsletter.'],
  ['promotion', 'AI identified an advertisement or sales offer.'],
  ['flyer', 'AI identified an event or community flyer.'],
]);
const excluded = rec => !rec.id || rec.purged || rec.hidden || rec.sample || rec.localPreview || rec.importKept === true;
const clean = value => typeof value === 'string' ? value.slice(0, 3000) : '';
const normal = value => value.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}%]+/gu, ' ').trim();
const strings = list => Array.isArray(list) ? list.slice(0, 20).map(clean).join(' ') : '';
const nameOf = rec => clean(rec.originalFilename || rec.docName || rec.filename).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200);
const advice = (reason, rec, why, evidence) => ({
  reason: 'import-' + reason, extra: { why, evidence, held: reason === 'held', originalFilename: nameOf(rec) },
});
function assetReason(asset) {
  const count = Number.isSafeInteger(asset?.inlineMessages) ? asset.inlineMessages : 0;
  const repeated = count > 1 ? ' Appears inline in ' + count + ' emails.' : '';
  switch (asset?.reason) {
    case 'pixel': return 'A tiny email image, possibly a tracking pixel.' + repeated;
    case 'logo': return 'This email image looks like a logo.' + repeated;
    case 'signature': return 'This looks like part of an email signature.' + repeated;
    default: return 'Gmail marked this embedded image for review.' + repeated;
  }
}

// Never use a mention of a logo, a marketing footer or a newsletter subject
// to recommend removing correspondence, financial records or personal photos.
const important = /\b(?:invoice|factuur|facturen|facture|rekening|receipt|recu|bonnetje|betaling|payment|paiement|purchase order|order confirmation|bestelling|commande|quotation|quote|offerte|devis|price list|prijslijst|bank statement|iban|contract|contrat|agreement|overeenkomst|signatory|passport|paspoort|passeport|identity card|boarding pass|ticket|certificate|medical|prescription|payroll|tax return|delivery note|packing slip|signed|approved|final version|business card|portrait|family photo|selfie)\b|חשבונית|קבלה|תשלום|הסכם|דרכון|אינווייס/u;
const newsletter = /\b(?:newsletter|nieuwsbrief|infolettre|lettre d information|weekly bulletin|monthly bulletin)\b|ניוזלטר|ניוזלעטער/;
const promo = /\b(?:promotional (?:flyer|offer|poster|banner|advertisement)|advertisement|advertising (?:flyer|poster|banner)|sales? ad|advertentie|reclamefolder|publicite|special offer|limited time offer|discount code|kortingscode|offre speciale)\b|מבצע מיוחד/;
const offer = /\b(?:shop now|buy now|order now|use code|bestel nu|koop nu|achetez maintenant|profitez de|coupon code)\b|\d+ ?% (?:off|korting|de reduction)\b/;
const flyer = /\b(?:flyer|flier|poster|affiche|leaflet|handbill|event announcement|community notice)\b|פלייר|מודעה/;
const event = /\b(?:concert|event|community|fundraiser|public lecture|class schedule|seminar|workshop|open day|festival|evenement|bijeenkomst|conference|shiur)\b|שיעור|כינוס|מעמד|אסיפה/;
const emailLogo = /\b(?:logo|email signature|signature (?:graphic|image)|social media icon|tracking pixel)\b/;
const shield = { protected: true };

function classifyImport(rec, label, held = false) {
  if (excluded(rec)) return shield;
  if (held && rec.importScreen?.action === 'skip') return shield;
  if (held && rec.importScreen?.action === 'review') {
    const tip = advice('uncertain', rec, rec.importScreen.reason, rec.importScreen.evidence);
    tip.extra.held = true;
    return tip;
  }
  if (held) return advice('held', rec, assetReason(rec.gmailAsset), 'metadata');
  if (rec.alsoFrom && Object.keys(rec.alsoFrom).length) return shield;
  const source = rec.source || 'whatsapp', gmail = source === 'gmail', image = rec.kind === 'image';
  if ((!image && rec.kind !== 'document') || !sources.has(source) || rec.generated) return null;
  if (rec.dir === 'out' || label?.cleanupHint === 'keep' || label?.people > 0 ||
      ['photo', 'selfie', 'product', 'receipt', 'map', 'chart', 'screenshot'].includes(label?.kind) ||
      label?.partial || label?.truncated || label?.unreadable || label?.reference_numbers?.length) return shield;
  if (label?.doc_type && !['other', 'newsletter', 'promotion', 'advertisement', 'flyer', 'poster'].includes(label.doc_type)) return shield;

  const filename = nameOf(rec), name = normal(filename);
  // Keep extracted text distinct from AI descriptions. A document caption
  // can be nothing more than its first few locally extracted words.
  const description = normal([
    image ? clean(label?.caption) : clean(label?.doc_type), clean(label?.summary), clean(label?.scene),
    strings(label?.tags), strings(label?.subjects), strings(label?.details),
  ].join(' '));
  const chunks = Array.isArray(label?.chunks) ? label.chunks.slice(0, 20).map(c => clean(c?.text)).join(' ') : '';
  const text = normal([clean(label?.text_in_image), clean(label?.text_excerpt), chunks, image ? '' : clean(label?.caption)].join(' '));
  if (important.test(name + ' ' + description + ' ' + text)) return shield;
  if (gmail && image && ['logo', 'signature', 'pixel'].includes(rec.gmailAsset?.reason)) {
    return advice('logo', rec, assetReason(rec.gmailAsset), 'metadata');
  }
  if (important.test(normal(clean(rec.subject || rec.caption)))) return shield;
  if (hints.has(label?.cleanupHint)) return advice(label.cleanupHint, rec, hints.get(label.cleanupHint), 'ai');
  if (newsletter.test(description)) return advice('newsletter', rec, hints.get('newsletter'), 'ai');
  if (promo.test(description)) return advice('promotion', rec, hints.get('promotion'), 'ai');
  if (flyer.test(description) && event.test(description + ' ' + text)) return advice('flyer', rec, hints.get('flyer'), 'ai');
  if (newsletter.test(text) && (newsletter.test(name) || /\b(?:unsubscribe|afmelden|uitschrijven|desabonner|manage preferences)\b/.test(text))) {
    return advice('newsletter', rec, 'Indexed text identifies a newsletter or mailing.', 'text');
  }
  if (promo.test(text) && offer.test(text)) return advice('promotion', rec, 'Indexed text includes a promotion and a shopping offer.', 'text');
  if (flyer.test(text) && event.test(text)) return advice('flyer', rec, 'Indexed text describes a flyer and an event.', 'text');
  if (source === 'whatsapp') return null;
  if (gmail && image && rec.size > 0 && rec.size <= 96 * 1024) {
    if (emailLogo.test(description) && (rec.gmailInline || emailLogo.test(name) || rec.gmailAsset?.inlineMessages > 1)) {
      return advice('logo', rec, 'AI recognized a small logo or signature in an email.', 'ai');
    }
    if (emailLogo.test(name) && (rec.gmailInline || rec.gmailAsset?.inlineMessages > 1)) {
      return advice('logo', rec, 'An embedded image has a logo or signature filename.', 'metadata');
    }
  }
  if (newsletter.test(name) && newsletter.test(normal(clean(rec.subject || rec.caption))) && gmail) {
    return advice('newsletter', rec, 'Both the attachment name and email subject mention a newsletter.', 'metadata');
  }
  if (!image && (/^(?:thumbs\.db|desktop\.ini|\.ds_store)$/i.test(filename) ||
      (gmail && /^(?:email[-_ ]?signature|mail[-_ ]?footer|tracking[-_ ]?pixel)\.html?$/i.test(filename)))) {
    return advice('file', rec, 'The filename matches an email decoration or folder display file.', 'metadata');
  }
  return null;
}

// The image label is shared with the existing near-identical shot check.
// Reading it twice can stall capture while a large Library is being reviewed.
async function suggestImports({ all, held, claimed, isProtected, labelOf, breathe, put, onImage }) {
  const protectedIds = new Set();
  for (const rec of held) {
    const tip = classifyImport(rec, null, true);
    if (tip.reason) put(tip.reason, rec, null, tip.extra);
  }
  for (const rec of all) {
    await breathe();
    if (excluded(rec) || isProtected(rec)) { protectedIds.add(rec.id); continue; }
    if (claimed.has(rec.id) || !['image', 'document'].includes(rec.kind)) continue;
    const label = labelOf(rec.kind, rec.id);
    const tip = classifyImport(rec, label);
    if (tip?.protected) protectedIds.add(rec.id);
    else if (tip) put(tip.reason, rec, null, tip.extra);
    else if (rec.kind === 'image' && label?.caption) onImage(rec, label);
  }
  return protectedIds;
}

module.exports = { REASONS, classifyImport, suggestImports, important, normal };

'use strict';

// The Library and the cloud folder use the same saved evidence. These helpers
// also work before a file has been indexed, without opening it or calling AI.
const ContentNaming = (() => {
  const media = { image: 'Photo', sticker: 'Sticker', video: 'Video', voice: 'Voice note', audio: 'Recording', document: 'Document' };
  const types = new Map(Object.entries({
    invoice: 'Invoices', receipt: 'Receipts', quote: 'Quotes', order: 'Orders',
    contract: 'Contracts', price_list: 'Price lists', menu: 'Menus', letter: 'Letters', report: 'Reports',
    spreadsheet: 'Spreadsheets', presentation: 'Presentations', form: 'Forms', cv: 'CVs', manual: 'Manuals',
    artwork: 'Designs', design: 'Designs', screenshot: 'Screenshots', product: 'Products',
    selfie: 'Portraits', meme: 'Memes', chart: 'Charts', map: 'Maps',
  }));
  const subjects = [
    ['Invoices', /\b(?:invoices?|factur(?:e|es|en)|factuur|credit ?notes?|creditnota)\b|חשבונית/i],
    ['Receipts', /\b(?:receipts?|kassaticket|re[cç]u)\b|קבלה/iu],
    ['Quotes', /\b(?:quotation[s]?|quotes?|offerte[s]?|devis)\b/i],
    ['Deliveries and shipping', /\b(?:shipping|shipments?|bill of lading|deliver(?:y|ies)|packing list|levering|leverbon|vrachtbrief|livraison|douane|douanedocument)\b/i],
    ['Orders', /\b(?:purchase orders?|sales orders?|orders?|bestelling(?:en)?|commande[s]?)\b/i],
    ['Contracts', /\b(?:contracts?|agreements?|overeenkomst|contrat[s]?)\b/i],
    ['Price lists', /\b(?:price[ -]?lists?|prijslijst(?:en)?|liste de prix)\b/i],
    ['Reports', /\b(?:reports?|rapport(?:en|s)?)\b/i],
    ['Forms', /\b(?:forms?|formulier(?:en)?|formulaire[s]?|opdrachtenblad)\b/i],
    ['Manuals', /\b(?:manuals?|handleiding(?:en)?|mode d'emploi)\b/i],
    ['Presentations', /\b(?:presentation[s]?|presentatie[s]?|présentation[s]?)\b/iu],
    ['Menus', /\b(?:menus?|menukaart)\b/i],
    ['Recipes', /\b(?:recipes?|recepten?|recept|recettes?)\b/i],
    ['Meetings', /\b(?:meetings?|vergadering(?:en)?|réunion[s]?)\b/iu],
    ['Celebrations', /\b(?:weddings?|birthdays?|anniversar(?:y|ies)|bruiloft|verjaardag|mariage|anniversaire)\b/i],
    ['Travel', /\b(?:vacation|holiday trip|boarding pass|itinerary|vakantie|voyage)\b/i],
    ['Products', /\b(?:products?|packaging|verpakking|produits?|emballage)\b/i],
    ['Designs', /\b(?:artwork|posters?|flyers?|logos?|affiche[s]?)\b/i],
    ['Equipment', /\b(?:equipment|machinery|machines?|repair|reparatie)\b/i],
  ];
  const genericName = /^(?:(?:img|image|dscn?|pxl|vid|mvimg|ptt|aud|dcim|wp|wa|pic|scan(?:ned document)?|camscanner|photo|video|audio|voice(?: note)?|recording|screenshot|screen shot|whatsapp (?:image|video|audio|document)|doc(?:ument)?|file|attachment|download|untitled|signal)(?:[- _().\d]|at|wa|burst|edited|hdr|mp|original|e)*|[0-9a-f]{12,}|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|[\d _.-]+)$/i;
  const generatedArchive = /^\d{8}[-\d]+__(?:in|out|googlephotos|googlephotos-picker|gmail|googledrive|dropbox|pcloud|photofolder|chatgpt|gemini|keyphone)__/i;
  const blandText = /^(?:other|unknown|unsorted|miscellaneous|none|unreadable|no (?:speech could be made out|readable text|description available)\b.*|media omitted|image omitted|video omitted|audio omitted|document omitted)$/i;

  function text(value) {
    if (typeof value !== 'string') return '';
    const s = value.slice(0, 900).trim();
    if (/^(?:data:[^,]*;base64,|\/9j\/|iVBORw0KGgo|R0lGOD)/i.test(s)) return '';
    return s;
  }

  function segment(value, limit) {
    let s = text(value).normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f<>:"/\\|?*]/g, ' ')
      .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\ud800-\udfff]/gu, '')
      .replace(/\s+/g, ' ').trim().replace(/^[. ]+|[. ]+$/g, '');
    if (s.length > limit) {
      const part = s.slice(0, limit).replace(/[\ud800-\udbff]$/, '');
      const space = part.lastIndexOf(' ');
      s = space >= limit * 0.65 ? part.slice(0, space) : part;
    }
    s = s.replace(/[. ,;!–—-]+$/u, '').trim();
    if (/^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(s)) s = '_' + s;
    return s;
  }

  function meaningful(value) {
    const s = segment(value, 90);
    const stem = s.replace(/\.(?:pdf|docx?|xlsx?|jpe?g|png|gif|heic|webp|tiff?|mp4|mov|ogg|opus)$/i, '');
    return /\p{L}/u.test(stem) && !genericName.test(stem) && !blandText.test(stem) && !generatedArchive.test(stem) ? s : '';
  }

  const extension = value => /(?:\.tar\.(?:gz|bz2|xz)|\.[\p{L}\p{N}]{1,16})$/iu.exec(text(value))?.[0] || '';

  function downloadName(rec, title, suffix = '') {
    const ext = extension(rec.filename);
    const stem = ext && title.toLowerCase().endsWith(ext.toLowerCase()) ? title.slice(0, -ext.length) : title;
    // A title may itself end in ".exe". Only the archived file gets to
    // supply an extension, including .download on an inert attachment.
    const safeExt = ext || (extension(stem) ? '.bin' : '');
    return (stem || asKind(rec)) + suffix + safeExt;
  }

  function original(rec) {
    const filename = text(rec.docName || rec.originalFilename || rec.filename).split(/[\\/]/).pop();
    const ext = extension(filename);
    const stem = ext ? filename.slice(0, -ext.length) : filename;
    if (generatedArchive.test(stem)) return '';
    return meaningful(stem.replace(/[-_][a-f\d]{8,32}$/i, '').replace(/[_]+/g, ' '));
  }

  function headline(value) {
    const line = text(value).split(/[\r\n]+/).find(part => meaningful(part) && !/^\s*(?:page|bladzijde)\s+\d+(?:\s*(?:of|sur|van|\/)\s*\d+)?\s*$/i.test(part));
    return meaningful(line);
  }

  const first = list => Array.isArray(list) ? list.slice(0, 4).map(meaningful).find(Boolean) || '' : '';
  const asKind = rec => Object.hasOwn(media, rec.kind) ? media[rec.kind] : 'File';
  // Older video labels sometimes describe a chat without having seen a frame.
  const usableLabel = (rec, label) => (rec.kind === 'video' && label?.visual === false) ? {} : label || {};

  function titleFor(rec, label = {}, album = '') {
    label = usableLabel(rec, label);
    const name = original(rec);
    const attached = headline(rec.caption || rec.subject);
    let title;
    if (rec.kind === 'document') {
      // The local text reader sets title to the original filename. Its first
      // readable heading is more useful than a camera/scan filename.
      const knownTitle = text(label.title);
      const fact = knownTitle && ![rec.filename, rec.docName, rec.originalFilename].includes(knownTitle) ? headline(knownTitle) : '';
      title = fact || name || headline(label.caption) || headline(label.text_excerpt) || attached || headline(label.summary);
      if (fact) {
        const reference = Array.isArray(label.reference_numbers) ? segment(label.reference_numbers[0], 24) : '';
        for (const detail of [first(label.parties), reference]) {
          if (detail && !title.toLowerCase().includes(detail.toLowerCase())) title += ' - ' + detail;
        }
      }
    } else if (rec.kind === 'voice' || rec.kind === 'audio') {
      title = headline(label.summary) || headline(label.transcript) || attached || name || first(label.topics);
    } else {
      title = headline(label.caption) || attached || name || first(label.subjects) || headline(label.text_in_image) || headline(label.scene);
    }
    if (title) return segment(title, 90);
    const origin = segment(album || rec.chat, 48);
    const date = new Date(rec.ts || rec.importedAt || NaN);
    const day = Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '';
    return [asKind(rec), origin && !blandText.test(origin) ? origin : '', day].filter(Boolean).join(' - ');
  }

  function folderFor(rec, label = {}, album = '') {
    label = usableLabel(rec, label);
    const group = meaningful(album);
    if (group) return segment(group, 52);
    const docType = text(label.doc_type).toLowerCase();
    const cue = [meaningful(label.title), original(rec), text(rec.caption), text(label.caption), text(label.summary), text(label.text_in_image),
      first(label.subjects), first(label.topics), first(label.tags), text(label.transcript)].join(' ').replace(/[_-]/g,' ');
    // A file may be both a spreadsheet and a price list, or a screenshot of
    // a receipt. Prefer specific facts and subjects over general formats.
    if (!['other','spreadsheet','form','presentation'].includes(docType) && types.has(docType)) return types.get(docType);
    if (label.kind === 'receipt') return 'Receipts';
    const matched = subjects.find(([, pattern]) => pattern.test(cue));
    if (matched) return matched[0];
    const subject = types.get(docType) || types.get(label.kind) || first(label.topics) || first(label.subjects) || first(label.tags) || headline(label.scene);
    if (subject) return segment(subject.charAt(0).toUpperCase() + subject.slice(1), 52);
    return 'To identify';
  }

  return { titleFor, folderFor, downloadName };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = ContentNaming;

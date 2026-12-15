'use strict';

// Whisper can return a language name or a code. Some providers also use the
// older code ji and the Eastern/Western Yiddish codes ydd and yih.
const YIDDISH = new Set(['yi', 'ji', 'yid', 'ydd', 'yih', 'yiddish', 'yidish', 'jiddisch', 'יידיש', 'אידיש']);
const UNCERTAIN = new Set(['', 'und', 'unknown', 'undetermined', 'auto', 'he', 'heb', 'iw', 'hebrew', 'עברית']);

// Yiddish and Hebrew share a script. Require a distinctive word and a second,
// different piece of evidence before sending an uncertain note to another service.
const DISTINCTIVE = new Set([
  'וואס', 'וועמען', 'ווען', 'וויפיל', 'ווייל', 'פארוואס', 'אזוי', 'אבער', 'אדער', 'אויך', 'נישט',
  'וויל', 'ווילסט', 'וועל', 'וועט', 'וועלן', 'האב', 'האסט', 'האט', 'האבן', 'געווען',
  'זענען', 'זענן', 'זאל', 'זאלסט', 'קענסט', 'קענען', 'דארף', 'דארפן', 'גייט', 'גיין', 'געקומען',
  'מאכן', 'געמאכט', 'געזאגט', 'זאג', 'שיקן', 'געשיקט', 'געגעבן', 'לאזן', 'ארבעט', 'ביטע',
  'דאס', 'דעם', 'דיין', 'מיין', 'מיך', 'אייך', 'אונדז', 'אונז', 'זייער', 'היינט', 'שוין', 'אויף',
  'אויס', 'נאך', 'צוריק', 'איינער', 'גוטן', 'גיטן', 'גוטע', 'גרויסן', 'טאג', 'פרייטאג', 'איצט', 'יעצט',
]);
const SUPPORTING = new Set([
  'איך', 'דו', 'ער', 'מיר', 'איר', 'זיי', 'עס', 'דער', 'די', 'א', 'און', 'איז', 'בין', 'צו', 'דיר',
  'ווי', 'גוט', 'מארגן', 'נאכט', 'דאנק',
]);

function normalize(value) {
  return value.normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/װ/g, 'וו').replace(/ױ/g, 'וי').replace(/ײ/g, 'יי');
}

function isYiddish(result) {
  const language = normalize(String(result?.language || '')).trim().toLowerCase().split(/[-_]/, 1)[0];
  if (YIDDISH.has(language)) return true;
  if (!UNCERTAIN.has(language) || typeof result?.text !== 'string') return false;

  const words = normalize(result.text.slice(0, 4096)).match(/\p{L}+/gu) || [];
  const marker = words.find(word => DISTINCTIVE.has(word));
  if (!marker) return false;
  const hits = words.filter(word => DISTINCTIVE.has(word) || SUPPORTING.has(word));
  // A few quoted Yiddish words in a longer passage are inconclusive.
  return hits.length >= words.length / 5 && hits.some(word => word !== marker);
}

module.exports = { isYiddish };

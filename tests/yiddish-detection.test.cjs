const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isYiddish } = require('../src/ai/yiddish-detection');

test('Yiddish language metadata routes even very short recordings', () => {
  for (const language of ['yi', ' Yi-US ', 'yi_Hebr', 'Yiddish', 'YID', 'ji', 'ydd', 'yih', 'ייִדיש', 'אידיש']) {
    assert.equal(isYiddish({ language, text: 'יא' }), true, language);
  }
});

test('clear Yiddish in Hebrew or undetermined results allows ordinary and pointed spelling', () => {
  for (const language of ['he', 'he-IL', 'heb', 'Hebrew', 'עברית', 'und', 'auto', null, undefined]) {
    assert.equal(isYiddish({ language, text: 'איך וועל דיר שיקן די פרייז מארגן.' }), true, language);
  }
  assert.equal(isYiddish({ text: 'װאָס מאַכסטו הײַנט?' }), true);
  assert.equal(isYiddish({ text: 'איך װיל' }), true);
  assert.equal(isYiddish({ text: 'וויאַזוי גייט עס?' }), true);
  assert.equal(isYiddish({ text: 'אַ גוטן!' }), true);
});

test('Hebrew script, ambiguous words, repetition or a language mention alone do not trigger a paid reroute', () => {
  for (const text of ['שלום עליכם', 'איך אני יכול לשלם על זה?', 'אני מדבר יידיש', 'איך היה בין החגים?', 'נישט נישט נישט', 'Yes, I speak Yiddish.', '']) {
    assert.equal(isYiddish({ language: 'he', text }), false, text);
  }
  assert.equal(isYiddish({ language: 'he', text: 'הוא אמר איך וועל אבל אנחנו מצפים לקבל את ההודעה ביום שני בבוקר הקרוב' }), false);
  assert.equal(isYiddish({ language: 'en', text: 'His exact words were איך וועל' }), false);
  assert.equal(isYiddish({ text: 'Someone asked me to translate the phrase איך וועל for the recording today.' }), false);
  assert.equal(isYiddish({ language: 'yesterday', text: 'yes' }), false);
  assert.equal(isYiddish(null), false);
});

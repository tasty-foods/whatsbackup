'use strict';
const { normalize } = require('../content/search');
const { current } = require('./scan');
const filler = new Set('please show find search me my all pictures photos images photo picture image of with the a an in at on by is was who and for where there are person people face'.split(' '));
const action = word => {
  if (['sit', 'sits', 'seated', 'sat', 'sitting', 'zittend', 'zit', 'assis', 'assise'].includes(word)) return 'sitting';
  if (['stand', 'stands', 'stood', 'standing', 'staat', 'staand', 'debout'].includes(word)) return 'standing';
  return word;
};
const words = text => normalize(text).split(' ').filter(Boolean).map(action);

function parse(query, rows) {
  if (!rows.length) return null;
  const text = normalize(query);
  // Explicit sender, chat and non-photo requests still use archive search.
  if (!/^person: */i.test(query) && /\b(from|messages?|chats?|emails?|documents?|files?|videos?|contacts?|sent|phone)\b/.test(text)) return null;
  const names = [...new Set(rows.map(f => f.name))].sort((a,b) => b.length - a.length);
  const source = ' ' + text + ' ';
  const name = names.find(n => source.includes(' ' + normalize(n) + ' '));
  if (!name) return null;
  const rest = source.replace(' ' + normalize(name) + ' ', ' ');
  const terms = words(rest).filter(w => !filler.has(w));
  return { name, terms, rows: rows.filter(f => f.name === name) };
}

function context(rec) {
  let label;
  try { label = require('../ai/store').getLabel('image', rec.id)?.label; } catch { /* descriptions are optional */ }
  return [rec.caption, label?.caption, label?.scene, label?.subjects, label?.details, label?.tags].flat().filter(Boolean).join(' ');
}

function search({ name, terms, rows }, db) {
  const results = new Map();
  const count = db.prepare('SELECT count(*) AS n FROM face WHERE id=?');
  for (const row of rows) {
    const rec = current(row.id, row.stamp);
    if (!rec || results.has(rec.id)) continue;
    const notes = words(row.note);
    let description;
    const matches = terms.every(word => {
      const pose = word === 'sitting' || word === 'standing';
      if (pose && row.pose) return word === row.pose;
      if (notes.includes(word)) return true;
      if (pose && notes.some(w => w === 'sitting' || w === 'standing')) return false;
      // A group caption doesn't tell us which person is seated.
      if (pose && count.get(rec.id).n > 1) return false;
      description ??= context(rec);
      return words(description).includes(word);
    });
    if (!matches) continue;
    const text = [name, row.pose, row.note, description].filter(Boolean).join(' · ');
    results.set(rec.id, {
      id: rec.id, key: 'media:' + rec.id, type: 'image', rec, ts: rec.ts, rel: 1, picture: true,
      passage: { text, evidence: row.box ? 'Named face' : 'Named photo' },
    });
  }
  return { name, terms, hits: [...results.values()] };
}

module.exports = { normalize, parse, search };

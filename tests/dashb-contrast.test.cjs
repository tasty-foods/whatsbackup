'use strict';
// The dashboard's colour tokens must stay readable in both themes: text at
// least 4.5:1 on the page and panel backgrounds, control outlines at least
// 3:1, and button labels readable on the primary button colour.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const PUBLIC = path.join(__dirname, '..', 'public');
const css = fs.readFileSync(path.join(PUBLIC, 'workspace.css'), 'utf8');

function block(selector) {
  const at = css.indexOf(selector + ' {');
  assert.ok(at >= 0, 'token block ' + selector + ' not found');
  const body = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at));
  const vars = {};
  for (const m of body.matchAll(/--([\w-]+)\s*:\s*([^;]+);?/g)) vars[m[1]] = m[2].trim();
  return vars;
}
function rgb(hex) {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.slice(0, 6);
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255);
}
function luminance(hex) {
  const [r, g, b] = rgb(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const light = block(':root');
const dark = { ...light, ...block('html[data-theme="dark"]') };
const lightbox = { ...dark, ...block('.lightbox') };

for (const [name, theme] of [['light', light], ['dark', dark], ['viewer', lightbox]]) {
  test(`${name} theme: text tokens are readable on the page and on panels`, () => {
    for (const token of ['text', 'muted', 'accent', 'warn', 'bad', 'ok', 'text-dim']) {
      for (const ground of ['bg', 'panel']) {
        const r = ratio(theme[token], theme[ground]);
        assert.ok(r >= 4.5, `--${token} ${theme[token]} on --${ground} ${theme[ground]} is ${r.toFixed(2)}:1`);
      }
    }
  });
  test(`${name} theme: primary buttons and control outlines are visible`, () => {
    assert.ok(theme['on-accent'], '--on-accent is defined');
    const label = ratio(theme['on-accent'], theme.accent2);
    assert.ok(label >= 4.5, `--on-accent on --accent2 is ${label.toFixed(2)}:1`);
    assert.ok(theme['stroke-control'], '--stroke-control is defined');
    for (const ground of ['bg', 'panel']) {
      const r = ratio(theme['stroke-control'], theme[ground]);
      assert.ok(r >= 3, `--stroke-control on --${ground} is ${r.toFixed(2)}:1`);
    }
  });
}

test('no stylesheet colours text with the old low-contrast warning and error colours', () => {
  const offenders = [];
  for (const file of fs.readdirSync(PUBLIC).filter((f) => f.endsWith('.css'))) {
    const text = fs.readFileSync(path.join(PUBLIC, file), 'utf8');
    for (const m of text.matchAll(/(?:^|[;{\s])color\s*:\s*(#f5a623|#ff7a7a|#ff8b8b)\b/gi)) offenders.push(file + ': ' + m[0].trim());
  }
  assert.deepStrictEqual(offenders, []);
});

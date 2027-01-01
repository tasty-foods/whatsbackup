'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const PreviewFormat = require('../public/preview-format');

test('video attachments with a filename or only a MIME type use the poster reader', () => {
  for (const ext of ['3GP', 'avi', 'mkv', 'wmv', 'mpeg', 'mpg']) {
    assert.equal(PreviewFormat.of({ docName: 'film.' + ext }), 'video');
  }
  for (const mime of ['3gpp', 'x-msvideo', 'x-matroska', 'x-ms-wmv', 'mpeg']) {
    assert.equal(PreviewFormat.of({ mimetype: 'video/' + mime }), 'video');
  }
  assert.equal(PreviewFormat.of({ mimetype: 'audio/mpeg' }), 'audio');
});

function fixture() {
  const node = tag => ({
    tag, isConnected: true, children: [], classList: { add() {} }, addEventListener() {},
    querySelector(selector) { return this.children.find(child => '.' + child.className === selector); },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
  });
  const requests = [];
  let observe;
  const env = {
    PreviewFormat, LibraryOrder: { filename: r => r.filename }, fmtBytes: n => n + ' B',
    document: { createElement: node, getElementById: node }, window: node(),
    thumbUrl: r => '/thumb/' + r.id,
    requestJson: url => new Promise(resolve => requests.push({ url, resolve })),
    IntersectionObserver: class {
      constructor(cb) { observe = cb; }
      observe() {} unobserve() {} disconnect() {}
    },
  };
  const code = fs.readFileSync(path.join(__dirname, '../public/file-previews.js'), 'utf8');
  const cards = vm.runInNewContext(code + '\nFilePreviews', env);
  const draw = (r, label) => {
    const tile = node('div'), surface = node('div');
    surface.className = 'filetile';
    tile.append(surface);
    cards.decorateCard(tile, r, label);
    return surface;
  };
  const visible = (surfaces, isIntersecting = true) => observe(surfaces.map(target => ({target, isIntersecting})));
  return { cards, draw, requests, visible };
}

test('transcripts, real duration, plain text and file types appear without fetching originals', () => {
  const { draw, requests, cards } = fixture();
  const voice = draw({ kind: 'voice', filename: 'note.ogg' }, { transcript: '<plain text>', seconds: 72 });
  assert.equal(voice.children[0].textContent, 'OGG · 1:12 · Transcript');
  assert.equal(voice.children[1].children[0].textContent, '<plain text>');
  assert.equal(draw({ kind: 'document', filename: 'parcel.zip', size: 87 }).children[0].textContent, 'ZIP · 87 B');
  const clip = { kind: 'document', id: 'clip', filename: 'film.3gp', serve: '/original/clip' };
  const thumbnail = draw(clip).children.at(-1);
  assert.equal(thumbnail.src, '/thumb/clip');
  assert.equal(thumbnail.loading, 'lazy');
  assert.equal(cards.documentViewer(clip).children[0].poster, '/thumb/clip');
  assert.equal(requests.length, 0);
});

test('only visible files need readers, passing files are skipped, and revisiting a card uses its small excerpt', async () => {
  const { draw, requests, visible } = fixture();
  const docs = Array.from({length: 15}, (_, i) => ({ kind: 'document', id: 'd' + i, filename: 'sample.docx' }));
  const surfaces = docs.map(doc => draw(doc, { summary: 'Saved summary' }));
  assert.equal(surfaces[0].children[1].children[0].textContent, 'Saved summary');
  assert.equal(requests.length, 0);
  visible(surfaces);
  assert.equal(requests.length, 3);
  const hover = draw(docs[0]);
  visible([hover]);
  assert.equal(requests.length, 3, 'the hover preview shares the tile reader');
  visible(surfaces.slice(3), false);
  for (const { url, resolve } of requests) {
    assert.match(url, /document-preview\?compact=1$/);
    resolve({ chunks: [{text: 'Opening words'}] });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 3);
  assert.equal(hover.children[1].children[0].textContent, 'Opening words');
  assert.equal(draw(docs[0]).children[1].children[0].textContent, 'Opening words');
  assert.equal(requests.length, 3);
});

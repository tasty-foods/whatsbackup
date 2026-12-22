'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createWorkspaceTrail } = require('../public/navigation');

test('Back keeps the last Library filters and skips repeated renders', () => {
  const trail = createWorkspaceTrail();
  const filters = { q: 'garden', exact: 'image', favorite: false };
  trail.visit('search');
  trail.visit('media', filters);
  filters.exact = 'document';
  trail.visit('media', filters);
  filters.favorite = true;
  trail.visit('favourites', filters);
  filters.exact = 'voice';
  trail.visit('convo');
  assert.equal(trail.previous().key, 'favourites');
  assert.deepEqual(trail.back().filters, { q: 'garden', exact: 'document', favorite: true });
  assert.deepEqual(trail.back().filters, { q: 'garden', exact: 'document', favorite: false });
  assert.equal(trail.back().key, 'search');
  assert.equal(trail.previous(), undefined);
  assert.equal(trail.back(), undefined);
});

test('the window trail has a fixed limit and no shared history', () => {
  const trail = createWorkspaceTrail();
  for (let i = 0; i < 100; i++) trail.visit(i % 2 ? 'contacts' : 'keyphone');
  assert.equal(createWorkspaceTrail().previous(), undefined);
  for (let i = 98; i >= 60; i--) assert.equal(trail.back().key, i % 2 ? 'contacts' : 'keyphone');
  assert.equal(trail.back(), undefined);
});

test('the website, dashboard and install icons use the shared artwork and native sizes', () => {
  const read = file => fs.readFileSync(file, 'utf8').replace(/\r\n/g,'\n');
  for (const alias of ['public/wb-monogram.svg', 'docs/assets/archive-mark.svg', 'docs/assets/icon.svg']) {
    assert.equal(read(alias), read('docs/assets/wb-monogram.svg'), 'Run npm run icons');
  }
  assert.equal(read('public/orbit.js'), read('docs/assets/orbit.js'));
  const sizes = file => {
    const data = fs.readFileSync(file);
    assert.equal(data.readUInt16LE(2), 1);
    return Array.from({ length: data.readUInt16LE(4) }, (_, i) => data[6 + i * 16] || 256);
  };
  assert.deepEqual(sizes('icon.ico'), [16,20,24,32,40,48,64,128,256]);
  assert.deepEqual(sizes('docs/favicon.ico'), [16,32,48]);
});

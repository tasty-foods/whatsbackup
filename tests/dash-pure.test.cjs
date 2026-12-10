'use strict';
// The page-free helpers at the top of public/app.js, loaded from between their
// markers so the rest of the browser script is not needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadPure() {
  const text = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const start = text.indexOf('/* dash-pure:start');
  const end = text.indexOf('/* dash-pure:end */');
  assert.ok(start >= 0 && end > start, 'dash-pure markers present in public/app.js');
  const block = text.slice(start, end);
  return vm.runInNewContext(block + '\nDashPure;', {});
}
const P = loadPure();

test('diffCatalog: identical lists are the same', () => {
  const a = [{ id: 'a', ts: 2 }, { id: 'b', ts: 1 }];
  const d = P.diffCatalog(a, a.map((r) => ({ ...r })));
  assert.equal(d.same, true);
});

test('diffCatalog: new rows at the head are additions only', () => {
  const old = [{ id: 'a', ts: 2 }, { id: 'b', ts: 1 }];
  const d = P.diffCatalog(old, [{ id: 'c', ts: 3 }, ...old]);
  assert.deepEqual([...d.added.map((r) => r.id)], ['c']);
  assert.equal(d.changed.length, 0);
  assert.equal(d.removed.length, 0);
  assert.equal(d.reordered, false);
  assert.equal(d.same, false);
});

test('diffCatalog: removals, changes and reordering are reported', () => {
  const old = [{ id: 'a', chat: 'x' }, { id: 'b', chat: 'y' }, { id: 'c', chat: 'z' }];
  const d = P.diffCatalog(old, [{ id: 'c', chat: 'z' }, { id: 'a', chat: 'renamed' }]);
  assert.deepEqual([...d.removed], ['b']);
  assert.deepEqual([...d.changed.map((r) => r.id)], ['a']);
  assert.equal(d.reordered, true);
});

test('labelSignature: same visible label gives the same signature', () => {
  const row = { groupId: 1, groupName: 'Trips', label: { caption: 'Beach', chunks: ['x'] } };
  assert.equal(P.labelSignature(row), P.labelSignature({ ...row, label: { caption: 'Beach', chunks: ['y'] } }));
  assert.notEqual(P.labelSignature(row), P.labelSignature({ ...row, groupName: 'Holidays' }));
  assert.equal(P.labelSignature(null), '');
});

test('captureProblem: ready or switched off is no problem', () => {
  assert.equal(P.captureProblem({ state: { status: 'ready' } }), null);
  assert.equal(P.captureProblem({ state: { status: 'error', link: { status: 'error', disabled: true } }, polls: 9 }), null);
});

test('captureProblem: an unlinked phone is shown at once', () => {
  const p = P.captureProblem({ state: { status: 'error', needsRelink: true } });
  assert.equal(p.kind, 'relink');
  assert.equal(p.action, 'connection');
  assert.equal(P.captureProblem({ state: { status: 'qr', needsRelink: true } }).action, 'qr');
});

test('captureProblem: a QR screen is a problem only when the archive was linked before', () => {
  assert.equal(P.captureProblem({ state: { status: 'qr' }, linkedBefore: false }), null);
  assert.equal(P.captureProblem({ state: { status: 'qr' }, linkedBefore: true }).kind, 'qr');
});

test('captureProblem: a dropped link waits for two checks or a minute', () => {
  const state = { status: 'disconnected' };
  assert.equal(P.captureProblem({ state, polls: 1, downMs: 5000 }), null);
  assert.equal(P.captureProblem({ state, polls: 2, downMs: 10000 }).kind, 'down');
  assert.equal(P.captureProblem({ state, polls: 1, downMs: 61000 }).kind, 'down');
  // Once shown it stays until the link is back.
  assert.equal(P.captureProblem({ state, polls: 0, sticky: true }).kind, 'down');
});

test('captureProblem: connecting is given five minutes', () => {
  const state = { status: 'starting' };
  assert.equal(P.captureProblem({ state, polls: 10, downMs: 60000 }), null);
  assert.equal(P.captureProblem({ state, polls: 60, downMs: 300000 }).tone, 'warn');
});

test('captureProblem: an app that does not answer', () => {
  assert.equal(P.captureProblem({ state: null, polls: 1 }), null);
  assert.equal(P.captureProblem({ state: null, polls: 2 }).kind, 'engine');
});

test('keepDismissed: a dismissed kind stays hidden until it changes or goes away', () => {
  const down = { kind: 'down' };
  assert.equal(P.keepDismissed('down', down), 'down');
  assert.equal(P.keepDismissed('down', { kind: 'relink' }), null);
  assert.equal(P.keepDismissed('down', null), null);
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const order = require('../public/library-order');

const samples = [
  { id: 'b', ts: '2025-02-03T10:00:00Z', docName: 'Plan 10.pdf', chat: 'Studio', size: 25 },
  { id: 'a', ts: Date.parse('2025-02-03T10:00:00Z'), filename: 'plan 2.pdf', chat: 'Studio', size: 25 },
  { id: 'old', ts: 'bad', importedAt: '2021-03-01T08:00:00Z', filename:'quote.pdf', chat: 'Accounts', size: 12 },
  { id: 'unknown' },
];
const score = id => id === 'old' ? 8 : 1;
const sorted = (records, mode) => records.slice().sort(order.compare(mode, score)).map(r => r.id);

test('library date order handles ISO strings, fallback dates, unknown dates and equal timestamps', () => {
  for (const rows of [samples, samples.slice().reverse()]) {
    assert.deepEqual(sorted(rows, 'new'), ['a','b','old','unknown']);
    assert.deepEqual(sorted(rows, 'old'), ['old','a','b','unknown']);
  }
  assert.equal(order.time({ts: -86400000}), -86400000);
  assert.equal(order.time({ts: null}), null);
});

test('explicit relevance, file name, size and chat each produce a useful, deterministic order', () => {
  for (const [mode, result] of Object.entries({
    match: ['old','a','b','unknown'], name: ['a','b','old','unknown'],
    chat: ['old','a','b','unknown'], big: ['a','b','old','unknown'], small: ['old','a','b','unknown'],
  })) {
    assert.deepEqual(sorted(samples, mode), result);
    assert.deepEqual(sorted(samples.slice().reverse(), mode), result);
  }
});

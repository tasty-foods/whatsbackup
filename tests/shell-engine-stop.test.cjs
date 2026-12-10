'use strict';
// The engine answers "ready to stop" only after every part closed its browser,
// or after the deadline when one hangs, and never does the work twice.
const { test } = require('node:test');
const assert = require('node:assert/strict');

function freshShell() {
  delete require.cache[require.resolve('../src/shell')];
  return require('../src/shell');
}

test('prepareStop waits for every part, then closes the database, once', async () => {
  const shell = freshShell();
  const order = [];
  let shutdowns = 0;
  const slow = () => new Promise(resolve => setTimeout(() => { shutdowns++; order.push('slow'); resolve(); }, 20));
  const failing = () => { shutdowns++; order.push('failing'); return Promise.reject(new Error('gone')); };
  const throwing = () => { shutdowns++; order.push('throwing'); throw new Error('sync'); };
  const finish = () => order.push('close');
  const first = shell.prepareStop([slow, failing, throwing, null], { finish });
  const second = shell.prepareStop([slow], { finish });
  assert.equal(first, second);
  assert.equal(await first, 'done');
  assert.equal(shutdowns, 3);
  assert.equal(order.at(-1), 'close');
  assert.equal(order.filter(step => step === 'close').length, 1);
});

test('prepareStop gives up on a part that never finishes at the deadline', async () => {
  const shell = freshShell();
  let fire;
  const setTimer = fn => { fire = fn; return { unref() {} }; };
  let closed = false;
  const pending = shell.prepareStop([() => new Promise(() => {})], { timeoutMs: 10000, setTimer, clearTimer() {}, finish: () => { closed = true; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  fire();
  assert.equal(await pending, 'timeout');
  assert.equal(closed, true);
});

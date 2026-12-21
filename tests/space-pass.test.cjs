'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPass } = require('../electron/space-pass');

function fixture() {
  const f = { account:true, ids:['one','two','three'], root:'drive', clock:1, open:true, moved:[] };
  f.request = createPass({
    get: async url => { assert.equal(url,'/api/pcloud-cache'); return {ids:f.ids, bytes:30}; },
    now: () => f.clock, isOpen: () => f.open, settings:{read:()=>({cloudRoot:f.root})},
    links:{request:async action=>{assert.equal(action,'state');return {connected:f.account};}},
    trashItem: id => f.moved.push(id), releaseCopy: async ({id,trashItem}) => {
      await f.delay?.();
      if (id === f.skip || id.startsWith('excluded-')) return {ok:false,code:'ineligible'};
      if (id === f.fail) return {ok:false,code:'verification',error:'Server offline.'};
      trashItem(id);
      return {ok:true,bytes:10};
    }
  }).request;
  f.idle = async () => { await new Promise(resolve => setImmediate(resolve)); return f.request('status'); };
  return f;
}
test('space saving is off until a linked, reviewed PC batch is approved', async () => {
  const f = fixture();
  assert.equal((await f.request('status')).phase,'idle');
  f.account = false;
  assert.equal((await f.request('plan')).phase,'connect');
  f.account = true;
  f.skip = 'two';
  const plan = await f.request('plan');
  assert.equal(plan.count,3);
  f.ids.push('new');
  assert.ok((await f.request('start','other')).error);
  assert.deepEqual(f.moved,[]);
  await f.request('start',plan.token);
  const result = await f.idle();
  assert.deepEqual(f.moved,['one','three']);
  assert.equal(result.released,20);
  assert.equal(result.skipped,1);
  assert.equal(result.phase,'done');
  assert.ok((await f.request('start',plan.token)).error);
});
test('an expired plan, closed app or changed drive requires fresh review', async () => {
  for (const change of [{clock:310000},{root:'other'},{open:false}]) {
    const f = fixture(), plan = await f.request('plan');
    Object.assign(f,change);
    assert.ok((await f.request('start',plan.token)).error);
    assert.deepEqual(f.moved,[]);
  }
});
test('stopping during verification and server failure protect all further PC copies', async () => {
  const f = fixture();
  let finish;
  f.delay = () => new Promise(resolve => {finish=resolve;});
  await f.request('start',(await f.request('plan')).token);
  await f.request('stop');
  finish();
  assert.equal((await f.idle()).phase,'stopped');
  assert.deepEqual(f.moved,[]);
  f.delay = null;
  f.fail = 'two';
  await f.request('start',(await f.request('plan')).token);
  assert.equal((await f.idle()).phase,'stopped');
  assert.deepEqual(f.moved,['one']);
});

test('older offline-only candidates do not block following verified copies', async () => {
  const f = fixture();
  f.ids = [...Array.from({length:6}, (_,i) => 'excluded-'+i), 'available'];
  await f.request('start',(await f.request('plan')).token);
  const result = await f.idle();
  assert.deepEqual(f.moved,['available']);
  assert.equal(result.skipped,6);
  assert.equal(result.phase,'done');
});

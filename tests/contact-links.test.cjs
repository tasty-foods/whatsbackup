'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { combine } = require('../public/contact-list');
const { createLinks } = require('../electron/contact-links');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-contact-links-'));
  t.after(() => {
    assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
    fs.rmSync(home, {recursive:true, force:true});
  });
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: text => Buffer.from(text).reverse(),
    decryptString: bytes => bytes.reverse().toString(),
  };
  const open = () => createLinks({home, safeStorage});
  return { ...open(), open, safeStorage, file:path.join(home, 'contact-links.bin') };
}
const number = '+12025550122', second = '+12025550123';
const card = (accountId, id, name, numbers = [], emails = []) => ({accountId, id, name, numbers, emails});
const phone = card('phone', '0', 'A. Green', [number]);
const work = card('work', 'id-a', 'Alex Green', [number, second], ['alex@example.test']);
const chat = card('whatsapp', number, 'Alex', [number]);
const keyOf = (people, accountId) => people.find(p => p.accounts.includes(accountId)).key;
const explain = err => !!err.display && err.display === err.message;

test('one local view keeps every source, follows the main name, persists fingerprints only and unlinks', t => {
  const f = fixture(t), cards = [phone, work, chat, card('home','id-x','Ada',[second])];
  const people = combine(cards), before = structuredClone(people);
  const keys = ['whatsapp','work','phone'].map(id => keyOf(people, id));
  const p = f.preview(people, 'work', keys);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(p.name, 'Alex Green');
  assert.deepEqual(p.names, ['Alex Green','Alex','A. Green']);
  assert.deepEqual(p.cards, [chat,work,phone]);
  assert.deepEqual(p.numbers, [number,second]);
  assert.deepEqual(p.emails, ['alex@example.test']);
  assert.deepEqual(p.accounts, ['whatsapp','work','phone']);
  assert.deepEqual(p.linkKeys, keys);
  assert.ok(p.linked && !p.duplicate && !p.other && !p.conflict && p.key.length <= 128);
  assert.deepEqual(f.apply(people, 'work', keys, false), p);
  assert.deepEqual(people, before);
  const saved = fs.readFileSync(f.file);
  assert.throws(() => JSON.parse(saved.toString()));
  const plain = f.safeStorage.decryptString(saved);
  assert.doesNotMatch(plain, /Alex|Green|example|120255|id-a|work|phone|whatsapp/);
  const {groups} = JSON.parse(plain);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].length, 3);
  assert.ok(groups[0].every(id => /^[a-f0-9]{64}$/.test(id)));
  const fresh = f.open(), changed = combine(cards.toReversed(), {primary:'home'});
  const [ada, linked] = fresh.view(changed, 'home');
  assert.equal(ada.name, 'Ada');
  assert.equal(linked.name, 'Alex');
  assert.equal(linked.key, p.key);
  assert.deepEqual(linked.linkKeys, keys);
  assert.throws(() => fresh.apply(changed, 'home', keys.slice(1), true), explain);
  assert.deepEqual(fresh.preview(changed, 'home', keys, true), linked);
  assert.deepEqual(fresh.apply(changed, 'home', keys.toReversed(), true), linked);
  assert.deepEqual(f.open().view(changed, 'home'), changed);
  assert.throws(() => fresh.apply(changed, 'home', keys, true), explain);
});

test('only one exact shared field can link the entire selection, with no suggestions, chains or overlap', t => {
  const f = fixture(t);
  const rows = combine([phone, work, chat, card('home','id-x','Beth',[second]),
    {...card('guest','id-y','Customer',[number]), other:true}]);
  const [a,b,c,d,e] = ['phone','work','whatsapp','home','guest'].map(id => keyOf(rows, id));
  for (const keys of [null, [a], [a,a], [a,b,d], [a,e], [a,'missing'], Array.from({length:11}, (_,i) => String(i))]) {
    assert.throws(() => f.preview(rows, '', keys), explain);
    assert.throws(() => f.apply(rows, '', keys), explain);
  }
  assert.equal(fs.existsSync(f.file), false);
  f.apply(rows, '', [a,c]);
  assert.throws(() => f.apply(rows, '', [a,b]), explain);
  assert.throws(() => f.apply(rows, '', [a,b,c]), explain);
  const visible = f.view(rows, '');
  assert.equal(visible.filter(p => p.linked).length, 1);
  assert.equal(visible.filter(p => p.other).length, 1);
  f.apply(rows, '', [b,d]);
  assert.equal(f.open().view(rows, '').filter(p => p.linked).length, 2);
});

test('explicit links can share a folded name or normalized email even if numbers differ', t => {
  const f = fixture(t);
  const names = combine([card('a','1','Ｌee  Smith',[number]), card('b','2','lee smith',[second])]);
  const emails = combine([card('a','3','Joe',[],['USER@example.test']), card('b','4','Jim',[],['user@EXAMPLE.test'])]);
  for (const rows of [names,emails]) {
    const keys = rows.map(p => p.key);
    assert.equal(rows.length, 2);
    f.apply(rows, 'b', keys);
    assert.equal(f.open().view(rows, 'b').length, 1);
  }
  assert.equal(f.view([...names, ...emails], '').length, 2);
});

test('missing or edited source cards split immediately, even if a renderer key is reused', t => {
  const f = fixture(t), rows = combine([phone, work]);
  const keys = rows.map(p => p.key);
  f.apply(rows, 'work', keys);
  assert.deepEqual(f.view(rows.slice(0,1), 'work'), rows.slice(0,1));
  const inconsistent = combine([phone, work, {...work,name:'Ambiguous'}]);
  assert.deepEqual(f.view(inconsistent, 'work'), inconsistent);
  assert.throws(() => f.preview(inconsistent, 'work', inconsistent.map(p => p.key)), explain);
  for (const changes of [{name:'Renamed'}, {id:'replacement'}, {accountId:'different'},
    {emails:['changed@example.test']}, {numbers:[number]}, {copies:2}]) {
    const latest = combine([phone, {...work, ...changes}]);
    latest.find(p => !p.accounts.includes('phone')).key = keyOf(rows, 'work');
    assert.deepEqual(f.view(latest, 'work'), latest);
    assert.throws(() => f.apply(latest, 'work', keys, true), explain);
  }
  const reordered = combine([{...phone,id:'43'}, {...work,numbers:[second,number]}]);
  const [linked] = f.view(reordered, 'work');
  assert.ok(linked.linked);
  assert.deepEqual(new Set(linked.linkKeys), new Set(reordered.map(p => p.key)));
  f.apply(reordered, 'work', linked.linkKeys, true);
  assert.deepEqual(f.view(rows, 'work'), rows);
});

test('inaccessible or corrupt link storage never replaces prior choices or hides raw contacts', t => {
  const f = fixture(t), rows = combine([phone,work]), keys = rows.map(p => p.key);
  f.safeStorage.isEncryptionAvailable = () => false;
  assert.throws(() => f.apply(rows, '', keys), explain);
  assert.equal(fs.existsSync(f.file), false);
  f.safeStorage.isEncryptionAvailable = () => true;
  f.apply(rows, '', keys);
  const previous = fs.readFileSync(f.file);
  f.safeStorage.isEncryptionAvailable = () => false;
  assert.deepEqual(f.view(rows, ''), rows);
  f.safeStorage.isEncryptionAvailable = () => true;
  f.safeStorage.encryptString = () => { throw new Error('storage unavailable'); };
  assert.throws(() => f.apply(rows, '', keys, true), explain);
  assert.deepEqual(fs.readFileSync(f.file), previous);
  fs.writeFileSync(f.file, 'damaged');
  assert.deepEqual(f.view(rows, ''), rows);
  assert.throws(() => f.apply(rows, '', keys), explain);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'damaged');
});

'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const directory = require('../public/phone-directory');
const contacts = require('../public/contact-list');
const { createService } = require('../electron/keyphone-service');
const { postCard } = require('../electron/contact-books');

const FAMILY = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467} Example', PERSIAN = '\u0639\u0644\u06cc\u200c\u0631\u0636\u0627';

test('direction marks are dropped and joiners kept, other invisible characters still refuse a name', () => {
  for (const [raw, name] of [
    ['\u05e9\u05dc\u05d5\u05dd\u200f', '\u05e9\u05dc\u05d5\u05dd'], ['\u200eExample\u200e ', 'Example'], ['\u061c\u0633\u0627\u0631\u0629', '\u0633\u0627\u0631\u0629'],
    [FAMILY, FAMILY], [PERSIAN, PERSIAN], ['  Plain name ', 'Plain name'], ['x'.repeat(100), 'x'.repeat(100)],
    ['A\u202eB', ''], ['A\u202aB\u202c', ''], ['A\u2066B', ''], ['A\u200bB', ''], ['A\ufeffB', ''], ['A\u00adB', ''], ['A\nB', ''], ['A\ud800', ''],
    ['\u200f', ''], ['\u200d', ''], [' \u200c \u200d ', ''], ['', ''], [null, ''], ['x'.repeat(101), ''],
  ]) assert.equal(directory.safeName(raw), name, JSON.stringify(raw));
});

test('the same person with a marked name in one book is one contact, not a conflict', () => {
  const rows = directory.group([{ Name: '\u05e9\u05dc\u05d5\u05dd\u200f', Address: '+12025550121' }], [{ name: '\u05e9\u05dc\u05d5\u05dd', number: '+12025550121' }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].conflict, false);
  assert.deepEqual(rows[0].sources, ['Phone', 'Google']);
  const [person] = contacts.combine([{ accountId: 'phone', id: 1, name: FAMILY, numbers: ['+12025550122'], emails: [] }], {});
  assert.equal(person.name, FAMILY);
});

test('sharing a contact with the phone and copying it to Google use the cleaned name', async () => {
  const number = '+12025550121';
  // Never started: valid fields only get as far as the missing service.
  const service = createService({ root: '', platform: 'linux', env: {} }, () => assert.fail('No process in tests'));
  const refused = async name => /Invalid/.test((await service.request('sendContact', { name, number })).error);
  for (const name of [FAMILY, PERSIAN, 'Example']) assert.equal(await refused(name), false, JSON.stringify(name));
  for (const name of ['A\u202eB', 'A\u200fB', 'A\u200bB', 'A\nB', '\u200d', ' ', '']) assert.equal(await refused(name), true, JSON.stringify(name));
  let sent;
  await postCard({ accessToken: 'fake', name: ' \u05e9\u05dc\u05d5\u05dd\u200f', numbers: [number],
    fetchImpl: async (url, options) => { sent = JSON.parse(options.body); return Response.json({ resourceName: 'people/1' }); } });
  assert.deepEqual(sent.names, [{ givenName: '\u05e9\u05dc\u05d5\u05dd' }]);
});

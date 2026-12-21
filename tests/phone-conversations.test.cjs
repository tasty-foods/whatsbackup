'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-conversations-'));
process.env.WB_HOME = home;
process.env.WB_NO_WHATSAPP = '1';
delete process.env.WA_CLOUD_DIR;
const messages = require('../src/messages');
const ts = Date.parse('2026-12-15T12:00Z');
const chatId = '32470000001@c.us';
let server, base;
before(async () => {
  require('../src/store').ensureDirs();
  require('../src/settings').write({ setupComplete: true, uiStartView: 'media' });
  messages.addMany([
    { id: 'wa1', chatId, chatName: 'Mira Cohen', ts, body: 'I can collect the prints at two.' },
    { id: 'wa2', chatId, chatName: 'Mira Cohen', ts: ts + 120000, body: 'I’ll bring the receipt.', fromMe: true },
    { id: 'wa3', chatId: '12025550125@c.us', chatName: 'Noah Klein', ts: ts - 1000, body: 'See you soon.' },
    ...Array.from({length:205}, (_,i) => ({ id: 'old' + i, chatId: '12025550124@c.us', chatName: 'Lena',
      ts: ts - 400000 + i * 1000, body: 'Saved ' + i })),
  ]);
  messages.upsertContacts([
    { id: chatId, name: 'Mira Cohen', number: '32470000001', isMyContact: true },
    { id: '1688@g.us', name: 'A group', isGroup: true },
  ]);
  server = require('../src/web')().listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});
after(() => {
  server?.close();
  server?.closeAllConnections();
  messages.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test('local WhatsApp directory is same-origin, minimal and not cached', async () => {
  const directory = origin => fetch(base + '/api/contacts/directory', { method: 'POST', headers: { Origin: origin } });
  assert.equal((await directory('http://127.0.0.1:123')).status, 403);
  const response = await directory(base);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const result = await response.json();
  assert.equal(result.length, 1);
  assert.equal(result[0].name, 'Mira Cohen');
  assert.equal(result[0].updated_at, undefined);
});

if (process.env.WB_TEST_CITATION_CHROME) test('Windows Conversations merges SMS, preserves paging and isolates search and draft from HTTP', async () => {
  const browser = await require('puppeteer').launch({ executablePath: process.env.WB_TEST_CITATION_CHROME, headless: true });
  const page = await browser.newPage();
  const errors = [], leaks = [];
  const capture = async name => {
    if (process.env.WB_CONVO_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.WB_CONVO_SCREENSHOTS, name + '.png') });
  };
  page.setDefaultTimeout(6500);
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => {
    if (/sms%3A|secretfixture|draftfixture|sms:|8850/i.test(r.url() + (r.postData() || ''))) leaks.push(new URL(r.url()).pathname);
  });
  try {
    await page.setViewport({ width: 1236, height: 842 });
    await page.evaluateOnNewDocument(ts => {
      const text = (Id, Address, Body, offset, Direction = 'inbox', Name = '') =>
        ({ Id, Address, Body, Time: new Date(ts + offset).toISOString(), Direction, Name });
      window.smsRows = [
        text('1', '0470 00 00 01', 'Yes, that works for me.', 60000, 'sent'),
        text('2', '+32470000001', 'The shop closes at three.', 240000),
        text('3', '8850', 'Your parcel is ready for pickup.', 0),
        text('4', '+12025550124', 'earlier SMS', -410000),
        ...Array.from({ length: 46 }, (_, i) => text('s' + i, 'Delivery', 'Update ' + i, -i * 10000)),
        text('51', '0032-470-000001', 'Are you free this afternoon?', -60000),
        text('52', '+12025550122', 'secretfixture <img src=x>', -180000, 'inbox', 'Luca'),
      ];
      window.calls = [];
      window.contactActions = [];
      window.phoneLoaded = false;
      window.smsRows[0].Delivery = 'delivered';
      window.desktop = {
        keyphone: async (action, data) => {
          if (action === 'syncContacts') window.phoneLoaded = true;
          if (action === 'state' || action === 'syncContacts') return { paired: true, smsUpload: true, messages: window.smsRows.length,
            deviceName:'Sample phone', contacts:window.phoneLoaded ? 2 : 0, phonebook:true, contactPush:true, contactsAt:window.phoneLoaded ? new Date().toISOString() : null };
          if (action === 'contacts') return [{ Name:'Mira Cohen', Address:'+32470000001' }, { Name:'Simon', Address:'+12025550197' }];
          if (action === 'sendContact') { window.contactActions.push([action,data.number]); return {offered:true}; }
          if (action === 'messages') return window.smsRows.slice(data.offset, data.offset + 51);
          throw Error('Unexpected action');
        },
        phoneContacts: async (action,data) => {
          if (action === 'state') return {configured:true,connected:true};
          if (action === 'list') return {items:[{name:'Mira Cohen',number:'+32470000001'},{name:'Joel',number:'+12025550180'}]};
          if (action === 'add') { window.contactActions.push([action,data.number]); return {added:true}; }
          throw Error('Unexpected contacts action');
        },
      };
    }, ts);
    // Use the real gesture guard with a synthetic IPC destination. No
    // Bluetooth, account, native window or carrier is involved.
    const preload = fs.readFileSync(path.resolve(__dirname, '../electron/preload.js'), 'utf8');
    await page.evaluateOnNewDocument('((require) => {' + preload + '\n})(() => ({' +
      'contextBridge: { exposeInMainWorld: (key, api) => { if(key==="desktop") window.desktop.sendSms=api.sendSms; } },' +
      'ipcRenderer: { invoke:async (action,data) => { if(action!=="wb:sendSms") throw Error("Unexpected IPC");' +
      'window.calls.push([data.recipient,data.text]); return window.calls.length === 1 ? {cancelled:true} : {submitted:true}; } } }))');
    await page.goto(base);
    const click = async selector => { await page.waitForSelector(selector, {visible:true}); await page.click(selector); };
    const open = id => click('#chats [data-chat="' + id + '"]');
    const ids = () => page.$$eval('#thread-body .bubble', list => list.map(b => b.dataset.messageId));
    await click('[data-v=convo]');
    await page.waitForSelector('#chats .source-text');
    await open(chatId);
    await page.waitForSelector('.bubble.sms.out');
    assert.deepEqual(await ids(), ['sms:51','wa1','sms:1','wa2','sms:2']);
    assert.equal(await page.$$eval('#thread-body .day-sep', rows => rows.length), 1);
    assert.equal(await page.$eval('.sms.out .sms-check', e => e.title), 'Delivered');
    await capture('mixed');
    assert.equal(await page.$eval('#sms-recipient', e => e.textContent), '+32470000001');
    await click('#sms-text');
    await page.type('#sms-text', 'Great, I’ll be there at two.');
    await capture('keyphone-conversation');
    await page.keyboard.down('Shift');
    await page.keyboard.press('Enter');
    await page.keyboard.up('Shift');
    assert.ok((await page.$eval('#sms-text', e => e.value)).endsWith('\n'));
    await page.keyboard.down('Control');
    await page.keyboard.press('a');
    await page.keyboard.up('Control');
    await page.type('#sms-text', 'draftfixture');
    await capture('compose');
    assert.deepEqual(await page.evaluate(() => window.calls), []);
    assert.ok(await page.evaluate(async () => (await window.desktop.sendSms('+32470000001','draftfixture')).cancelled));
    await page.keyboard.press('Enter');
    assert.match(await page.$eval('#sms-result', e => e.textContent), /No text sent/);
    assert.deepEqual(await page.evaluate(() => window.calls), [['+32470000001','draftfixture']]);
    assert.equal(await page.$eval('#sms-text', e => e.value), 'draftfixture');
    await click('#sms-new');
    await page.type('#sms-to', 'Noah');
    await click('#sms-suggestions button');
    assert.equal(await page.$eval('#sms-recipient', e => e.textContent), '+12025550125');
    assert.equal(await page.$eval('#sms-text', e => e.value), '');
    await click('#sms-text');
    await page.type('#sms-text', 'draftfixture');
    await click('#sms-review');
    await page.waitForSelector('.bubble.sms[data-message-id^="sms:submitted-"]');
    assert.match(await page.$eval('.sms .sms-check', e => e.title), /Submitted/);
    assert.equal(await page.$eval('#sms-text', e => e.value), '');
    await page.evaluate(() => {
      window.smsRows.unshift({ Id: 'saved', Address: '+12025550125', Direction: 'sent', Time: new Date().toISOString(), Body: 'draftfixture' });
      Convo.refreshChats();
    });
    await page.waitForSelector('[data-message-id="sms:saved"]');
    assert.deepEqual(await ids(), ['wa3','sms:saved']);
    assert.match(await page.$eval('.sms.out .sms-check', e => e.title), /Sent/);
    await open(chatId);
    assert.equal(await page.$eval('#sms-text', e => e.value), 'draftfixture');
    await click('[data-channel=sms]');
    await page.waitForSelector('.bubble.sms.out');
    assert.equal(await page.$eval('#sms-text', e => e.value), 'draftfixture');
    await click('[data-channel=all]');
    await page.waitForSelector('[data-message-id="wa2"]');
    await click('#sms-new');
    await page.type('#sms-to', '+12025550126');
    await click('#sms-open');
    await page.waitForFunction(() => document.getElementById('sms-recipient').textContent === '+12025550126');
    assert.equal(await page.$eval('#sms-text', e => e.value), '');
    await open('12025550124@c.us');
    await page.waitForSelector('[data-message-id="old204"]');
    assert.ok(!(await ids()).includes('sms:4'));
    await page.$eval('#thread-body', el => { el.scrollTop = 0; });
    await page.waitForSelector('[data-message-id="sms:4"]');
    assert.equal((await ids()).length, 206);
    await click('[data-channel=whatsapp]');
    await page.waitForFunction(() => !document.querySelector('#chats .ci-channel') && !document.querySelector('.bubble.sms'));
    await open(chatId);
    await page.waitForSelector('[data-message-id="wa2"]');
    assert.equal(await page.$eval('#sms-reply', e => e.hidden), true);
    assert.equal(await page.$eval('#sms-new', e => e.hidden), true);
    await click('#nav-keyphone');
    await capture('phone-settings');
    await click('[data-kp-view=contacts]');
    await page.waitForSelector('#kp-directory article');
    await click('#kp-read');
    await page.waitForFunction(() => document.querySelectorAll('#kp-directory article').length === 3);
    await capture('phone-contacts');
    assert.equal(await page.$$eval('#kp-directory article button', nodes => nodes.length), 2);
    await click('#kp-directory [aria-label^="Send contact"]');
    await page.waitForFunction(() => document.querySelector('#kp-directory').textContent.includes('Card offered'));
    await click('#kp-directory [aria-label^="Add Simon"]');
    assert.deepEqual(await page.evaluate(() => window.contactActions), [['sendContact','+12025550180'],['add','+12025550197']]);
    await click('#kp-messages');
    await page.waitForSelector('[data-channel=sms][aria-pressed=true]');
    await open(chatId);
    assert.deepEqual(await ids(), ['sms:51', 'sms:1', 'sms:2']);
    assert.equal(await page.$('#th-sync-btn'), null);
    await open('sms:3');
    assert.equal(await page.$eval('#sms-reply', e => e.hidden), true);
    await page.type('#convo-search', 'secretfixture');
    await click('#chats .projecthead + .chatitem');
    await page.waitForSelector('.sms.search-hit');
    assert.equal(await page.$('.sms img'), null);
    await page.evaluate(() => {
      window.smsRows.unshift({ ...window.smsRows.at(-1), Id: 'new', Body: 'Fresh SMS', Time: new Date().toISOString() });
      Convo.refreshChats();
    });
    await page.waitForSelector('[data-message-id="sms:new"]');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-channel=whatsapp][aria-pressed=true]');
    assert.equal(await page.$('.sms'), null);
    assert.equal(await page.evaluate(() => window.calls.length), 2);
    assert.deepEqual(errors, []);
    assert.deepEqual(leaks, []);
  } catch (error) {
    await capture('failed');
    console.log('Page errors', errors);
    throw error;
  } finally { await browser.close(); }
});

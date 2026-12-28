'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const contacts = require('../public/contact-list');
const read = name => fs.readFileSync(path.join(__dirname, '../public', name), 'utf8');
const script = read('unified-contacts.js');
const comparisons = vm.runInNewContext(script + '\ncontactComparisons');
const phone = '+12025550123';
const shared = 'team@example.test';
const card = (name, numbers = [], emails = [], accountId = 'home') => ({name, numbers, emails, accountId});
const cards = [
  card('Ada', [phone], [], 'phone'),
  card('Ben', ['001 202 555 0123'], [shared]),
  card('Chris Lane', ['+12025550124'], ['TEAM@example.test']),
  card('CHRIS  LANE', ['+12025550125']),
  {...card('Suggestion', [phone], [shared]), other:true},
  {...card('Zed', ['+12025550126'], [], 'phone'), copies:2},
];

test('review follows a single exact address or folded name, without transitive matches or suggestions', () => {
  const people = contacts.combine(cards);
  const before = JSON.stringify(people);
  const index = comparisons(people);
  const find = name => people.find(p => p.name === name);
  const match = (name, type) => index.get(find(name)).find(group => group.type === type);
  const names = group => Array.from(group.people, p => p.name).sort();
  assert.deepEqual(names(match('Ada', 'number')), ['Ada', 'Ben']);
  assert.equal(match('Ada', 'number'), match('Ben', 'number'));
  assert.equal(match('Ada', 'number').value, phone);
  assert.equal(match('Ada', 'email'), undefined);
  assert.deepEqual(names(match('Ben', 'email')), ['Ben', 'Chris Lane']);
  assert.equal(match('Ben', 'email').value, shared);
  assert.deepEqual(names(match('Chris Lane', 'name')), ['CHRIS  LANE', 'Chris Lane']);
  assert.equal(index.has(find('Suggestion')), false);
  assert.equal(index.has(find('Zed')), false);
  assert.equal(JSON.stringify(people), before);
  assert.deepEqual(contacts.plan(people, 'third').ready, []);
});

test('a large shared mailbox is indexed once and the same set is reused for each row', () => {
  const people = contacts.combine(Array.from({length:3000}, (_,i) => card('Person ' + i, [], [shared])));
  const index = comparisons(people);
  assert.equal(index.size, people.length);
  const [first] = index.get(people[0]);
  assert.equal(first.people.length, 3000);
  assert.ok(people.every(p => index.get(p)[0] === first));
});

if (process.env.WB_TEST_CITATION_CHROME) test('comparison restores filters and focus, pages a mailbox and keeps names separate', async () => {
  const browser = await require('puppeteer').launch({executablePath:process.env.WB_TEST_CITATION_CHROME, headless:true});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    const html = read('index.html');
    const fragment = html.slice(html.indexOf('<div id="kp-book"'), html.indexOf('<div id="kp-legacy-contacts"'));
    await page.setContent('<!doctype html><main class="kp">' + fragment + '<div id="kp-legacy-contacts"></div></main>');
    for (const file of ['styles.css', 'workspace.css', 'keyphone.css']) await page.addStyleTag({content:read(file)});
    await page.addScriptTag({content:script});
    const people = contacts.combine([...cards, ...Array.from({length:50}, (_, i) => card('Team ' + i, [], [shared]))]);
    await page.evaluate(async people => {
      window.calls = [];
      window.desktop = {contactBooks:async action => {
        window.calls.push(action);
        return {people, primary:'home', accounts:[{id:'home', email:'home@example.test'}], phone:{}, errors:[]};
      }};
      window.panel = createUnifiedContacts(() => { throw new Error('Unexpected phone action'); });
      await panel.open();
    }, people);
    const click = async selector => { await page.waitForSelector(selector, {visible:true}); await page.click(selector); };
    const size = () => page.$$eval('#book-list > *', rows => rows.length);
    const text = selector => page.$eval(selector, el => el.textContent);
    const find = value => page.$eval('#book-find', (el, value) => { el.value = value; el.dispatchEvent(new Event('input')); }, value);
    const snap = async name => {
      assert.ok(await page.$eval('#kp-book', el => el.scrollWidth <= el.clientWidth));
      if (process.env.WB_CONVO_SCREENSHOTS) await page.screenshot({path:path.join(process.env.WB_CONVO_SCREENSHOTS, name + '.png')});
    };
    await click('#book-review');
    assert.match(await text('.book-flag'), /Possible duplicate/);
    await page.select('#book-source', 'phone');
    await find('Ada');
    await click('.book-summary');
    await click('[data-compare=number]');
    assert.equal(await size(), 2);
    assert.match(await text('#book-help'), /2 contacts share \+12025550123/);
    await snap('review-pair');
    await click('#book-compare-back');
    assert.equal(await size(), 1);
    assert.equal(await page.$eval('#book-find', el => el.value), 'Ada');
    assert.equal(await page.$eval('#book-source', el => el.value), 'phone');
    assert.equal(await page.$eval('.book-summary', el => el === document.activeElement), true);
    await page.setViewport({width:390,height:844});
    await click('#book-review');
    await find('Ben');
    await click('.book-summary');
    await page.waitForSelector('[data-compare=email]', {visible:true});
    await snap('review-options');
    await click('[data-compare=email]');
    assert.equal(await size(), 50);
    assert.match(await text('#book-help'), /52 contacts share team@example.test/);
    await snap('review-mailbox');
    await click('#book-more');
    assert.equal(await size(), 52);
    await click('#book-compare-back');
    await find('Chris');
    await click('.book-summary');
    await click('[data-compare=name]');
    assert.equal(await size(), 2);
    assert.match(await text('#book-help'), /Different people/);
    await page.evaluate(() => window.panel.close());
    assert.doesNotMatch(await text('#kp-book'), /Chris|example\.test|\+1202555/i);
    assert.deepEqual(await page.evaluate(() => window.calls), ['state','list']);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});

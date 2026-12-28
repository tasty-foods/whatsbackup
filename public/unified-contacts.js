'use strict';

// Review compares one shared field at a time. A shared name is only a clue,
// and following a chain of shared numbers could mix unrelated households.
function contactComparisons(people) {
  const groups = new Map(), matches = new Map();
  const add = (person, type, value, key = value) => {
    const id = type + ':' + key;
    if (!groups.has(id)) groups.set(id, {type, value, people:[]});
    groups.get(id).people.push(person);
  };
  for (const person of people) {
    if (person.other || !person.conflict) continue;
    for (const number of person.numbers) add(person, 'number', number);
    for (const email of person.emails) add(person, 'email', email);
    if (person.names.length) add(person, 'name', person.name,
      person.name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' '));
  }
  for (const group of groups.values()) {
    if (group.people.length < 2) continue;
    for (const person of group.people) {
      if (!matches.has(person)) matches.set(person, []);
      matches.get(person).push(group);
    }
  }
  return matches;
}

// Contact data stays in this panel. Only the desktop bridge can read or
// change an address book, and only a reviewed set of keys can be copied.
function createUnifiedContacts(call) {
  const field = id => document.getElementById('book-' + id);
  const list = field('list'), search = field('find'), source = field('source');
  const status = field('status'), warnings = field('errors'), settings = field('settings');
  const confirm = field('confirm'), book = document.getElementById('kp-book');
  const approve = document.getElementById('contact-approve');
  document.getElementById('kp-legacy-contacts').hidden = true;
  book.hidden = false;
  const node = (tag, text = '', cls = '') => {
    const el = document.createElement(tag);
    el.textContent = text;
    el.className = cls;
    return el;
  };
  const button = (label, action) => {
    const b = node('button', label, 'btn small');
    b.type = 'button';
    b.onclick = action;
    return b;
  };
  const icon = name => {
    const paths = {
      phone: 'M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2ZM11 18h2',
      whatsapp: 'M4 17a9.5 9.5 0 1 1 3 3L2 22ZM8 10h8m-8 4h5',
      google: 'M8 20v-1a4 4 0 0 1 8 0v1M12 7a3 3 0 1 0 .01 0ZM5 3h14a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H5ZM3 8h3m-3 8h3',
      expand: 'm8 5 7 7-7 7',
      refresh: 'M20 11a8 8 0 1 0-2 6M20 5v6h-6',
      check: 'M12 3 2 20h20ZM12 9v4m0 3v.1',
      person: 'M4 21a8 8 0 0 1 16 0M12 3a4 4 0 1 0 .01 0Z',
    };
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    path.setAttribute('d', paths[name]);
    svg.append(path);
    return svg;
  };
  let data = {}, mode = 'all', plan = null, limit = 50, busy = false, generation = 0;
  let comparisons = new Map(), comparing = null, approval = null, visible = [];
  const target = field('target');
  const selected = new Set(), offered = new Set();
  const verified = () => (data.accounts || []).filter(a => a.email && !a.legacy);
  const primary = () => data.accounts?.find(a => a.id === data.primary && a.email && !a.legacy);
  const account = id => data.accounts?.find(a => a.id === id)?.email || 'Google Contacts';
  const label = id => id === 'phone' ? 'Keyphone' : id === 'whatsapp' ? 'WhatsApp' : account(id);
  const review = person => person.conflict || person.duplicate || !person.names.length;
  const count = num => num.toLocaleString() + (num === 1 ? ' contact' : ' contacts');
  const values = item => [...(item.numbers || []), ...(item.emails || [])].join(' · ');
  const sourcesOf = p => p.accounts.filter(id => p.other || p.cards.some(c => c.accountId === id && !c.other));
  const reason = group => ({number:'Shared number', email:'Shared email', name:'Same name'})[group.type];
  const returnToList = button('', () => {
    const {query, scope, pageSize, position} = comparing;
    comparing = null;
    search.value = query;
    source.value = scope;
    limit = pageSize;
    render();
    const previous = list.children[position];
    if (previous) previous.open = true;
    previous?.querySelector('summary')?.focus();
  });
  returnToList.id = 'book-compare-back';
  returnToList.hidden = true;
  returnToList.setAttribute('aria-describedby', 'book-help');
  field('tip').prepend(returnToList);
  function compare(group, row) {
    if (plan || busy || comparing) return;
    const previous = {query:search.value, scope:source.value, pageSize:limit,
      position:Array.from(list.children).indexOf(row)};
    resetFilter();
    comparing = {group, ...previous, chosen:new Set(group.people.length === 2 ? group.people.map(p => p.key) : [])};
    render();
    returnToList.focus();
  }
  function firstRead() {
    field('first-read').hidden = !settings.hidden || !!plan || !!comparing || !data.phone?.paired ||
      !!data.phone.contactsAt || data.phone.phonebook === false;
  }
  const showSettings = visible => {
    settings.hidden = !visible;
    firstRead();
    field('manage').setAttribute('aria-expanded', String(visible));
  };
  const lock = () => {
    for (const el of book.querySelectorAll('button, input, select')) el.disabled = busy;
    field('stop').disabled = false;
    field('connect').disabled = busy || !data.configured;
    field('read').disabled = busy || !data.phone?.paired || data.phone.phonebook === false;
    field('read-now').disabled = field('read').disabled;
    field('auto').disabled = busy || (!data.auto && field('read').disabled);
    for (const b of field('accounts').querySelectorAll('[data-main]')) {
      b.disabled = busy || (!!data.auto && data.autoAccount !== b.dataset.main);
    }
    for (const b of field('accounts').querySelectorAll('[data-unlink]')) {
      b.disabled = busy || (!!data.auto && data.autoAccount === b.dataset.unlink);
    }
    field('check').disabled = busy || !selected.size;
    field('check').textContent = selected.size ? 'Review ' + count(selected.size) : 'Review selection';
    for (const box of list.querySelectorAll('input')) box.disabled = busy || (!box.checked &&
      (comparing ? comparing.chosen.size >= 10 : selected.size >= 50));
    field('select').disabled = busy || selected.size >= 50 || visible.every(p => selected.has(p.key));
    field('clear').disabled = busy || !selected.size;
    field('limit').textContent = plan ? selected.size + ' of 50 selected' : '';
    for (const b of field('match').querySelectorAll('button')) b.disabled = busy || comparing?.chosen.size < 2;
  };
  async function api(action, input = {}) {
    const result = await window.desktop.contactBooks(action, input);
    if (!result || result.error) throw Error(result?.error || 'Could not open contacts. Try Refresh.');
    return result;
  }
  async function run(note, task, reload = true) {
    if (busy) return;
    const ticket = ++generation;
    busy = true;
    lock();
    status.textContent = note;
    status.classList.remove('kp-failed');
    try {
      const done = await task();
      if (ticket !== generation) return;
      if (reload) {
        const updated = await api('list', reload === 'refresh' ? {refresh:true} : {});
        if (ticket !== generation) return;
        data = updated;
        update();
      }
      status.textContent = done || '';
    } catch (err) {
      if (ticket !== generation) return;
      field('auto').checked = !!data.auto;
      status.classList.add('kp-failed');
      status.textContent = err.message || 'Could not update contacts. Try Refresh.';
    } finally {
      if (ticket === generation) {
        busy = false;
        field('stop').hidden = true;
        lock();
      }
    }
  }
  function change(action, input, note) {
    return run('Updating accounts…', async () => { await api(action, input); return note; });
  }
  function sourceSummary() {
    const main = primary();
    field('destination').textContent = main ? 'Main account · ' + main.email :
      data.accounts?.length ? 'No main account yet. Choose one in Accounts.' : 'Connect Google or read your Keyphone in Accounts.';
  }
  function update() {
    const {accounts, people, phone, errors = []} = data;
    comparing = null;
    comparisons = contactComparisons(people);
    const destination = primary();
    const counts = (tab, n, name) => {
      field(tab).hidden = n === 0;
      field(tab).textContent = name + ' ' + n.toLocaleString();
      if (!n && mode === tab) mode = 'all';
    };
    counts('review', people.filter(p => review(p) && !p.other).length, 'Review');
    counts('suggestions', people.filter(p => p.other).length, 'Suggestions');
    field('title').textContent = count(people.filter(p => !p.other).length);
    sourceSummary();
    field('plan').hidden = !destination;
    field('setup').hidden = !!data.configured;
    field('auto-label').hidden = !destination && !data.auto;
    field('auto').checked = !!data.auto;
    field('auto').dataset.account = data.auto ? data.autoAccount : data.primary;
    field('auto-label').querySelector('span').textContent = 'Copy new phone contacts every 15 minutes to ' + account(data.auto ? data.autoAccount : data.primary);
    field('auto-help').hidden = !data.auto;
    const totals = new Map();
    for (const p of people) for (const c of p.cards) {
      if (!c.other) totals.set(c.accountId, (totals.get(c.accountId) || 0) + (c.copies || 1));
    }
    const saved = id => errors.some(e => e.accountId === id) ? 'Unavailable' : count(totals.get(id) || 0);
    field('whatsapp').textContent = saved('whatsapp') + ' · Read only. Edit these in your phone’s address book.';
    field('phone').textContent = !phone.paired ? 'Pair a phone in Bluetooth settings.' :
      phone.phonebook === false ? 'This phone does not share contacts.' :
      phone.contactsAt ? saved('phone') + ' · Last read ' + new Date(phone.contactsAt).toLocaleString() +
        (phone.contactPush ? ' · Accept cards on the phone.' : phone.contactPush === false ? ' · Read only on this phone.' : '') : 'Allow contact access on your phone.';
    const previous = source.value;
    const available = new Set(people.flatMap(sourcesOf));
    target.replaceChildren(...verified().map(a => new Option(a.email + (a === destination ? ' (main)' : ''), a.id)));
    if (destination) target.value = destination.id;
    source.replaceChildren(new Option('All sources', ''));
    for (const id of ['phone', 'whatsapp']) {
      if (available.has(id)) source.add(new Option(label(id), id));
    }
    field('accounts').replaceChildren();
    for (const a of accounts) {
      const name = account(a.id), row = node('div', '', 'book-line'), text = node('div');
      const active = destination === a;
      if (available.has(a.id)) source.add(new Option(name, a.id));
      text.append(node('strong', name), node('p', !a.email || a.legacy ? 'Reconnect to verify your email before copying.' :
        (active ? 'Main account · ' : '') + saved(a.id) + (a.separate ? ' · Separate sign-in' : '') + (a.other ? ' · Gmail suggestions on' : '')));
      row.append(text);
      if (!active && a.email && !a.legacy) {
        const choose = button('Make main', () => change('primary', {accountId:a.id}));
        choose.dataset.main = a.id;
        row.append(choose);
      }
      if (a.email && !a.legacy) {
        row.append(button('Merge & fix', () => googleMerge(a.id)));
        row.append(button(a.other ? 'Hide suggestions' : 'Include suggestions', () =>
          connect({loginHint:a.email, other:!a.other})));
      } else {
        row.append(button('Reconnect', () => connect({other:field('other').checked})));
      }
      const disconnect = button('Disconnect', () => change('disconnect', {accountId:a.id}, 'Disconnected. Your Google contacts are unchanged.'));
      disconnect.dataset.unlink = a.id;
      row.append(disconnect);
      for (const b of row.querySelectorAll('button')) b.setAttribute('aria-label', b.textContent + ' ' + name);
      field('accounts').append(row);
    }
    for (const a of verified()) {
      if (!errors.some(e => e.accountId === a.id)) source.add(new Option('Missing from ' + a.email, 'missing:' + a.id));
    }
    if (phone.contactsAt && !errors.some(e => e.accountId === 'phone')) source.add(new Option('Missing on Keyphone', 'missing'));
    if (people.some(p => p.linked)) source.add(new Option('Merged on this PC', 'linked'));
    source.hidden = source.options.length <= 2;
    if (!source.hidden && Array.from(source.options).some(o => o.value === previous)) source.value = previous;
    if (!people.length && !destination) showSettings(true);
    warnings.textContent = [...errors.map(e => label(e.accountId) + ' · ' + e.error),
      data.syncError || (data.needsReview && 'Some Keyphone contacts were left out. Check Review or Compare & sync.')].filter(Boolean).join('  ');
    render();
  }

  function entry(p) {
    // Collapsed rows show the combined result. Opening a row shows each
    // source separately, especially when an identifier belongs to two names.
    const picking = plan || comparing;
    const row = node(plan ? 'label' : 'details', '', 'book-entry');
    const summary = node(plan ? 'div' : 'summary', '', 'book-summary');
    const name = p.names.length ? p.name : 'Unnamed contact';
    if (picking) {
      const choice = comparing ? comparing.chosen : selected;
      const box = node('input');
      box.type = 'checkbox';
      box.setAttribute('aria-label', 'Select ' + name + ' ' + values(p));
      box.checked = choice.has(p.key);
      box.onchange = () => {
        if (box.checked && choice.size < (comparing ? 10 : 50)) choice.add(p.key);
        else { box.checked = false; choice.delete(p.key); }
        if (comparing) matchActions();
        lock();
      };
      summary.append(box);
    } else {
      const initial = node('span', '', 'book-initial');
      if (p.names.length) initial.textContent = Array.from(name)[0].toUpperCase();
      else initial.append(icon('person'));
      initial.setAttribute('aria-hidden', 'true');
      summary.append(initial);
    }
    const person = node('div', '', 'book-person'), sources = node('div', '', 'book-sources');
    person.append(node('bdi', name), node('p', values(p.expected || p)));
    if (plan) person.append(node('p', p.extra ? 'Add ' + values(p.extra) : 'New contact', 'book-delta'));
    if (p.linked) sources.append(node('span', 'Merged on this PC', 'book-delta'));
    for (const id of sourcesOf(p)) {
      const badge = node('span', label(id));
      badge.prepend(icon(id === 'phone' || id === 'whatsapp' ? id : 'google'));
      sources.append(badge);
    }
    const groups = comparisons.get(p) || [];
    if (!comparing && review(p)) {
      const shared = comparing?.group || groups.find(g => g.type !== 'name') || groups[0];
      const why = p.duplicate ? 'Possible duplicate' :
        shared ? reason(shared) + ' · ' + shared.people.length.toLocaleString() :
        !p.names.length ? 'Missing name' : !values(p) ? 'Check number or email' : 'Check details';
      const flag = node('span', why, 'book-flag');
      flag.prepend(icon('check'));
      sources.append(flag);
    }
    summary.append(person, sources);
    row.append(summary);
    if (plan) return row;
    summary.append(icon('expand'));
    const details = node('div', '', 'book-details');
    for (const card of p.cards) {
      const sourceLine = node('div');
      sourceLine.append(node('strong', label(card.accountId) + (card.other ? ' · Suggestion' : card.accountId === data.primary ? ' · Main' : '') +
        (card.copies > 1 ? ' · ' + card.copies + ' copies' : '')),
      node('p', [card.name, values(card)].filter(Boolean).join(' · ')));
      details.append(sourceLine);
    }
    const phone = data.phone;
    if (p.linked) {
      details.append(button('Separate on this PC', () => singlePreview('local-unlink', p.linkKeys)));
    } else if (groups.length) {
      // Only create the comparison controls when a row is opened. Large
      // shared mailboxes otherwise repeat the same controls on every row.
      if (!comparing) row.ontoggle = () => {
        if (!row.open) return;
        row.ontoggle = null;
        for (const group of groups) {
          const line = node('div', '', 'book-line');
          const action = button('Compare ' + count(group.people.length), () => compare(group, row));
          action.dataset.compare = group.type;
          action.disabled = busy;
          action.setAttribute('aria-label', action.textContent + ' · ' + reason(group) + ' ' + group.value);
          line.append(action, node('bdi', group.value));
          details.append(line);
        }
      };
    }
    else if (p.conflict) details.append(node('p', 'Check the name, phone number and email in the original address book.'));
    else if (!p.other && !review(p) && phone.paired && phone.contactPush && phone.contactsAt) {
      for (const number of missingNumbers(p)) {
        if (offered.has(number)) { details.append(node('p', 'Card offered · ' + number)); continue; }
        const send = button(p.numbers.length === 1 ? 'Send to phone' : 'Send ' + number + ' to phone', () =>
          run('Accept the contact card on your phone.', async () => {
            const ticket = generation;
            const result = await call('sendContact', {name:p.name, number});
            if (ticket === generation && result.offered) {
              offered.add(number);
              send.replaceWith(node('p', 'Card offered · ' + number));
            }
            return 'Save the card on your phone, then read the phonebook again.';
          }, false));
        details.append(send);
      }
    }
    if (!p.linked && !p.other && !review(p) && primary()) {
      for (const a of verified()) {
        const card = p.cards.find(c => c.accountId === a.id && !c.other);
        if (card && (!card.name || (p.numbers.every(n => card.numbers.includes(n)) && p.emails.every(e => card.emails.includes(e))))) continue;
        const quick = button((card ? 'Merge details into ' : 'Copy to ') + a.email, () => singlePreview(a.id, null, p.key));
        quick.classList.add('book-quick');
        details.append(quick);
      }
    }
    row.append(details);
    return row;
  }
  function missingNumbers(p) {
    const onPhone = new Set(p.cards.filter(c => c.accountId === 'phone')
      .flatMap(c => c.numbers.map(n => typeof PhoneDirectory === 'undefined' ? n : PhoneDirectory.normalize(n) || n)));
    return p.numbers.filter(n => /^\+[1-9]\d{7,14}$/.test(n) && !onPhone.has(n));
  }
  function matchActions() {
    const bar = field('match');
    bar.replaceChildren();
    bar.hidden = !comparing;
    if (!comparing) return;
    const keys = [...comparing.chosen];
    const link = button('Merge on this PC', () => singlePreview('local-link', keys));
    link.classList.add('primary');
    bar.append(node('span', keys.length + ' selected'), link);
    if (primary() && keys.length >= 2 && comparing.group.type !== 'name') {
      for (const a of verified()) {
        if (window.ContactList?.mergeDetails(data.people, a.id, keys)) {
          bar.append(button('Merge details into ' + a.email, () => singlePreview(a.id, keys)));
        }
      }
    }
  }
  function render() {
    const q = search.value.toLocaleLowerCase().trim(), digits = q.replace(/\D/g, '');
    const scope = source.value;
    const rows = (plan?.ready || comparing?.group.people || data.people || []).filter(p => {
      if (!plan && (p.other !== (mode === 'suggestions') || (mode === 'review' && !review(p)))) return false;
      if (scope === 'missing' ? !missingNumbers(p).length :
          scope === 'linked' ? !p.linked :
          scope.startsWith('missing:') ? p.other || p.cards.some(c => c.accountId === scope.slice(8) && !c.other) :
          scope && !p.cards.some(c => c.accountId === scope && (p.other || !c.other))) return false;
      const numberMatch = n => typeof n === 'string' && n.replace(/\D/g, '').includes(digits);
      return !q || [...p.names, ...p.emails].some(v => v.toLocaleLowerCase().includes(q)) ||
        (digits && /^[\d+().\s-]+$/.test(q) && (p.numbers.some(numberMatch) || p.cards.some(c => c.numbers?.some(numberMatch))));
    });
    for (const id of ['all','review','suggestions']) {
      field(id).classList.toggle('active', mode === id);
      field(id).setAttribute('aria-pressed', String(mode === id));
    }
    field('heading').hidden = !!plan;
    firstRead();
    field('tabs').hidden = !!plan || (field('review').hidden && field('suggestions').hidden);
    field('copy').hidden = !plan;
    field('tip').hidden = !!plan || (!comparing && mode === 'all');
    field('merge').hidden = !!comparing || mode !== 'review' || !primary();
    field('merge').textContent = 'Merge & fix in ' + account(data.primary);
    matchActions();
    returnToList.hidden = !comparing;
    returnToList.textContent = mode === 'review' ? 'Back to Review' : 'Back to contacts';
    const help = field('help');
    if (comparing) {
      const {type, value, people} = comparing.group;
      help.replaceChildren(count(people.length) + (type === 'name' ? ' named ' : ' share '), node('bdi', value),
        type === 'name' ? '. Different people can have the same name. Only group them if you’re sure.' : '. Select up to 10 cards for the same person.');
    } else help.textContent = mode === 'review' ? 'Open a match to compare it. For duplicates within one Google account, use Merge & fix.' :
      'Gmail’s Other contacts stay separate. Save a suggestion in Google Contacts to include it here.';
    field('count').textContent = rows.length ? (q || scope ? count(rows.length) : '') :
      q || scope ? 'No matches. ' :
      plan ? 'No missing contacts or details ready to save.' : 'No contacts yet. Connect an account or read the phonebook.';
    if (!rows.length && (q || scope)) field('count').append(button('Clear filters', () => {
      search.value = source.value = '';
      search.oninput();
      search.focus();
    }));
    const rank = p => mode === 'review' && !comparing ? (p.duplicate ? 0 : comparisons.has(p) ? 1 : 2) : 0;
    rows.sort((a,b) => rank(a) - rank(b) || Number(!a.names.length) - Number(!b.names.length));
    visible = rows.slice(0, limit);
    field('batch').hidden = !plan || !plan.ready.length;
    list.replaceChildren(...visible.map(entry));
    field('more').hidden = rows.length <= limit;
    lock();
  }
  function resetFilter() {
    comparing = null;
    search.value = source.value = '';
    limit = 50;
  }
  for (const id of ['all','review','suggestions']) field(id).onclick = () => {
    mode = id;
    resetFilter();
    render();
  };
  search.oninput = source.onchange = () => { limit = 50; render(); };
  field('more').onclick = () => {
    const previous = limit;
    limit += 50;
    render();
    list.children[previous]?.querySelector('summary, input')?.focus();
  };
  field('manage').onclick = () => showSettings(settings.hidden);
  field('refresh').prepend(icon('refresh'));
  field('refresh').onclick = () => run('Refreshing sources…', () => '', 'refresh');
  field('read-now').onclick = field('read').onclick = () => run('Reading phonebook… Allow access on your phone.', async () => {
    await call('syncContacts');
    offered.clear();
  });
  const googleMerge = accountId => run('Opening Google Contacts…', async () => {
    await api('merge', {accountId});
    return 'Check that Google shows ' + account(accountId) + ' before merging. Refresh here when done.';
  }, false);
  field('merge').onclick = () => googleMerge(data.primary);
  field('stop').onclick = () => api('cancel').catch(() => {});
  function connect(input) {
    return run('Choose a Google account in your browser.', async () => {
      field('stop').hidden = false;
      const ticket = generation, copied = data.auto;
      const result = await api('connect', input);
      if (result.cancelled) return 'Sign-in cancelled.';
      if (ticket === generation) {
        field('other').checked = field('personal-other').checked = false;
        field('personal').open = false;
      }
      // Replacing an unreadable account list switches copying off.
      return copied && result.auto === false ? 'Google Contacts connected. Automatic copying is now off.' : 'Google Contacts connected.';
    });
  }
  field('connect').onclick = () => connect({other:field('other').checked});
  field('personal-setup').onclick = () => run('Opening Google Cloud…', async () => {
    await api('setupPersonal');
    return 'Choose Use desktop JSON after downloading the file.';
  }, false);
  field('personal-connect').onclick = () => connect({separate:true, other:field('personal-other').checked});
  field('auto').onchange = () => run(data.auto ? 'Stopping automatic copies…' : 'Reading your phonebook to check for future additions…', async () => {
    await api('auto', {enabled:field('auto').checked, accountId:data.auto ? data.autoAccount : data.primary});
  });

  function clearApproval() {
    approval = null;
    delete approve.dataset.token;
    delete approve.dataset.keys;
    field('selected').replaceChildren();
    field('confirm-title').textContent = field('confirm-note').textContent = '';
  }
  function clearPlan() {
    plan = null;
    selected.clear();
    clearApproval();
    field('copy-title').textContent = field('copy-help').textContent = '';
    resetFilter();
  }
  const compareTo = accountId => run('Comparing contacts with ' + account(accountId) + '…', async () => {
    const ticket = generation;
    // Switching books invalidates the old token even when a fresh scan fails.
    clearPlan();
    render();
    const preview = await api('plan', {accountId});
    if (ticket !== generation) return;
    if (preview.email && preview.email !== account(accountId)) throw Error('Account changed. Refresh contacts.');
    plan = { ...preview, accountId };
    target.value = accountId;
    showSettings(false);
    mode = 'all';
    const updates = preview.ready.filter(p => p.extra).length;
    field('copy-title').textContent = 'Compare & sync';
    field('copy-help').textContent = (preview.ready.length - updates).toLocaleString() + ' new · ' +
      updates.toLocaleString() + ' with missing details · ' + preview.present.length.toLocaleString() +
      ' up to date · ' + preview.review.length.toLocaleString() + ' need review';
    render();
    field('copy-title').focus();
  }, false);
  field('plan').onclick = () => compareTo(source.value.startsWith('missing:') ? source.value.slice(8) : data.primary);
  target.onchange = () => compareTo(target.value);
  field('select').onclick = () => {
    for (const p of visible) if (selected.size < 50) selected.add(p.key);
    render();
  };
  field('clear').onclick = () => { selected.clear(); render(); };
  field('back').onclick = () => { clearPlan(); render(); field('plan').focus(); };
  function reviewChanges(token, rows, accountId) {
    const local = accountId === 'local-link' || accountId === 'local-unlink';
    const split = accountId === 'local-unlink';
    approval = {token, keys:rows.map(p => p.key)};
    field('confirm-title').textContent = local ? (split ? 'Separate contacts on this PC?' : 'Merge on this PC?') :
      'Save ' + count(rows.length) + ' to ' + account(accountId) + '?';
    field('confirm-note').textContent = local ?
      (split ? 'Show each contact separately again. All originals stay unchanged.' :
        'Only merge cards for the same person. This changes your Contacts view only. You can separate them later.') :
      'Only the additions below go to this Google account. Anyone with access can see them. Existing names and details stay in place.';
    approve.textContent = local ? (split ? 'Separate contacts' : 'Merge on this PC') : 'Save to Google';
    field('selected').replaceChildren(...rows.map(p => {
      const line = node('li');
      line.append(node('strong', p.name));
      if (!local) {
        if (p.expected) line.append(node('p', 'Saved · ' + values(p.expected)));
        line.append(node('p', (p.extra ? 'Add · ' : 'New contact · ') + values(p.extra || p), 'book-delta'));
      }
      for (const card of p.cards.filter(c => !c.other && c.accountId !== accountId)) {
        line.append(node('p', [label(card.accountId), card.name, values(card)].filter(Boolean).join(' · ')));
      }
      return line;
    }));
    approve.dataset.token = token;
    approve.dataset.keys = JSON.stringify(approval.keys);
    confirm.showModal();
    field('selected').scrollTop = 0;
  }
  function singlePreview(accountId, keys, personKey) {
    return run('Checking the selected contacts…', async () => {
      const ticket = generation;
      const preview = await api('plan', {accountId, ...(keys && {keys})});
      if (ticket !== generation) return;
      const rows = personKey ? preview.ready.filter(p => p.key === personKey) : preview.ready;
      if (rows.length !== 1 || (preview.email && preview.email !== account(accountId)))
        throw Error('These contacts changed. Refresh and compare again.');
      reviewChanges(preview.token, rows, accountId);
    }, false);
  }
  field('check').onclick = () => {
    if (!plan || !selected.size || busy) return;
    reviewChanges(plan.token, plan.ready.filter(p => selected.has(p.key)), plan.accountId);
  };
  confirm.onclose = () => { if (!confirm.open) clearApproval(); };
  field('cancel').onclick = () => confirm.close();
  approve.onclick = () => {
    if (!confirm.open || busy || !approval) return;
    const input = approval;
    confirm.close();
    run('Saving selected contacts…', async () => {
      const ticket = generation;
      const result = await window.desktop.contactBooks('apply', input).catch(() =>
        ({error:'Save not confirmed. Check the destination before trying again.'}));
      if (ticket !== generation) return;
      clearPlan();
      render();
      if (result.linked || result.unlinked) {
        mode = 'all';
        return result.linked ? 'Merged on this PC. Open the contact to separate it.' : 'Contacts separated on this PC.';
      }
      if (result.error) status.classList.add('kp-failed');
      return [result.added ? count(result.added) + ' added to Google.' : '',
        result.updated ? count(result.updated) + ' updated in Google.' : '',
        result.skipped ? result.skipped + ' skipped. Refresh and compare again.' : '', result.error].filter(Boolean).join(' ');
    });
  };
  function close() {
    generation++;
    if (!field('stop').hidden) field('stop').click();
    if (confirm.open) confirm.close();
    data = {};
    comparisons.clear();
    returnToList.hidden = true;
    field('help').textContent = '';
    mode = 'all';
    busy = false;
    offered.clear();
    clearPlan();
    showSettings(false);
    field('personal').open = false;
    field('other').checked = field('personal-other').checked = field('auto').checked = false;
    delete field('auto').dataset.account;
    field('stop').hidden = field('plan').hidden = true;
    field('copy').hidden = true;
    field('heading').hidden = false;
    source.replaceChildren();
    target.replaceChildren();
    list.replaceChildren();
    visible = [];
    field('match').replaceChildren();
    field('merge').textContent = 'Google Merge & fix';
    for (const id of ['tip','review','suggestions','more','auto-label','auto-help','batch','match']) field(id).hidden = true;
    field('review').textContent = 'Review';
    field('suggestions').textContent = 'Suggestions';
    for (const id of ['accounts','title','destination','phone','whatsapp','status','errors','count','limit']) field(id).textContent = '';
    field('auto-label').querySelector('span').textContent = '';
  }
  return {
    open: () => run('Checking contacts…', async () => {
      const ticket = generation;
      field('title').textContent = 'Contacts';
      // Local account settings are quick even when a large Google book takes time.
      const state = await api('state').catch(() => null);
      if (ticket !== generation || !state) return;
      data = {...state, people:[], phone:{}};
      sourceSummary();
      status.textContent = 'Reading contact lists…';
    }),
    close,
    get connecting() { return !field('stop').hidden; },
  };
}

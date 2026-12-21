'use strict';

// Render only while Phone > Contacts is open. Use text nodes for every
// address-book value, including names received over Bluetooth.
function createContactPanel(call) {
  if (window.desktop?.contactBooks) return createUnifiedContacts(call);
  const el = key => document.getElementById('kp-' + key);
  const panel = el('contacts'), status = el('contact-status'), target = el('directory');
  let serial = 0, busy = false, rows = [], phone = {}, google = {}, limit = 50;
  const offered = new Set();
  const node = (tag, text) => { const n = document.createElement(tag); n.textContent = text; return n; };
  const reviewBar = document.createElement('div'), reviewHelp = document.createElement('p');
  const count = document.createElement('strong'), review = document.createElement('button');
  const merge = node('button', 'Open Google Merge & fix');
  reviewBar.className = 'kp-address-actions';
  reviewBar.hidden = reviewHelp.hidden = true;
  count.setAttribute('role', 'status');
  review.type = merge.type = 'button';
  review.className = merge.className = 'btn small';
  review.setAttribute('aria-controls', 'kp-directory');
  reviewBar.append(count, review, merge);
  status.after(reviewBar, reviewHelp);
  let counts = PhoneDirectory.reviewCounts([]);
  async function cloud(action, data) {
    if (!window.desktop?.phoneContacts) return {};
    const res = await window.desktop.phoneContacts(action, data);
    if (res?.error) throw new Error(res.error);
    return res || {};
  }
  function controls() {
    for (const b of panel.querySelectorAll('button, input[type="checkbox"]')) b.disabled = busy;
    el('stop').disabled = false;
    el('read').disabled = busy || !phone.paired || phone.phonebook === false;
    el('google').hidden = !window.desktop?.phoneContacts;
    el('google').textContent = google.connected ? 'Disconnect Google' : 'Connect Google Contacts';
    el('refresh').hidden = !google.connected;
    el('auto-label').hidden = !google.connected || (!phone.contactsAt && !google.auto);
    el('auto-contacts').checked = !!google.auto;
  }
  async function run(fn) {
    if (busy) return;
    const id = ++serial;
    busy = true;
    controls();
    status.textContent = 'Checking contacts…';
    try {
      const note = await fn(id);
      if (id !== serial) return;
      const [p, g, addressBook] = await Promise.all([
        call('state'), cloud('state'), requestJson('/api/contacts/directory', {method:'POST'}),
      ]);
      if (id !== serial) return;
      let trouble = '';
      const [local,remote] = await Promise.all([
        PhoneDirectory.phonebook(call, p),
        g.connected ? cloud('list').catch(e => { trouble = e.message; return {}; }) : {},
      ]);
      if (id !== serial) return;
      phone = p; google = g;
      rows = PhoneDirectory.group(local, remote.items || [], PhoneThreads.recipients([], addressBook));
      counts = PhoneDirectory.reviewCounts(rows);
      status.textContent = trouble || note || (p.contactsAt ? 'Phonebook · ' + new Date(p.contactsAt).toLocaleString() :
        !p.paired ? 'Pair your phone to compare contacts.' : p.phonebook === false ? 'This phone does not share its phonebook.' : 'Allow contact access on your phone when asked.');
      if (g.syncError) status.textContent += ' Auto-copy paused. ' + g.syncError;
      else if (g.auto && g.lastAuto) status.textContent += ' Last check · ' + new Date(g.lastAuto).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'});
      if (g.needsReview) status.textContent += ' Review contacts before copying.';
      render();
    } catch (e) {
      if (id === serial) status.textContent = e.message || 'Could not check contacts.';
    } finally {
      if (id === serial) {
        busy = false;
        el('stop').hidden = true;
        controls();
      }
    }
  }
  function renderReview(reviewing) {
    const { repeated, other } = counts;
    reviewBar.hidden = !reviewing && !(repeated || other);
    count.textContent = repeated.toLocaleString() + (repeated === 1 ? ' repeated number' : ' repeated numbers') +
      (other ? ' · ' + other.toLocaleString() + ' more to check' : '');
    review.textContent = reviewing ? 'Show all contacts' : 'Review contacts';
    review.setAttribute('aria-pressed', String(reviewing));
    merge.hidden = !google.connected || !(counts.Google || reviewing);
    const notes = [];
    if (!merge.hidden) notes.push('Check the Google account and its suggestions. Choose Merge all only if every suggestion is correct, then refresh Google here.');
    if (reviewing && counts.Phone) notes.push('Check repeated entries on your phone, then select Read phonebook.');
    if (reviewing && counts.WhatsApp) notes.push('Edit WhatsApp contacts in the linked phone’s address book.');
    if (reviewing && other) notes.push('A shared name or number can belong to different people.');
    reviewHelp.textContent = notes.join(' ');
    reviewHelp.hidden = !notes.length;
  }
  review.onclick = () => {
    el('scope').value = el('scope').value === 'review' ? '' : 'review';
    el('find').value = '';
    limit = 50;
    render();
  };
  merge.onclick = async () => {
    if (busy || !google.connected) return;
    const id = ++serial;
    busy = true;
    controls();
    try {
      await cloud('merge');
      if (id === serial) status.textContent = 'Google Contacts opened in your browser. Select Refresh Google after reviewing the suggestions.';
    } catch (e) {
      if (id === serial) status.textContent = e.message;
    } finally {
      if (id === serial) { busy = false; controls(); }
    }
  };
  function render() {
    const q = el('find').value.trim().toLowerCase(), source = el('scope').value;
    renderReview(source === 'review');
    const visible = rows.filter(r => {
      if (source === 'missing' ? r.sources.includes('Phone') : source === 'review' ? !(r.conflict || r.duplicate) :
          source && !r.sources.includes(source)) return false;
      return !q || r.names.some(n => n.toLowerCase().includes(q)) || r.display.includes(q.replace(/[ ().-]/g,''));
    });
    if (source === 'review') visible.sort((a,b) => Number(b.duplicate) - Number(a.duplicate));
    el('contact-counts').textContent = visible.length.toLocaleString() + (visible.length === 1 ? ' number' : ' numbers');
    const list = document.createDocumentFragment();
    for (const r of visible.slice(0, limit)) {
      const article = document.createElement('article');
      const contact = document.createElement('div');
      contact.append(node('bdi', r.names.join(' / ')), node('p', r.display));
      const sources = r.sources.map(s => r.counts[s] > 1 ? s + ' (' + r.counts[s].toLocaleString() + ')' : s);
      article.append(contact, node('span', sources.join(' · ')));
      const actions = document.createElement('div');
      actions.className = 'kp-actions';
      if (r.conflict) actions.append(node('span', r.names.length > 1 ? 'Check names' : 'Check numbers'));
      else if (!r.number) actions.append(node('span', 'Check country code'));
      else if (source === 'review' && r.duplicate) actions.append(node('span', 'Repeated number'));
      else {
        if (google.connected && !r.sources.includes('Google')) {
          const add = node('button', '+ Google');
          add.className = 'btn small';
          add.setAttribute('aria-label', 'Add ' + r.name + ' to Google Contacts');
          add.onclick = () => run(async () => {
            const result = await cloud('add', { name:r.name, number:r.number });
            return result.existing ? 'Already in Google Contacts.' : 'Added to Google Contacts.';
          });
          actions.append(add);
        }
        if (!r.sources.includes('Phone') && phone.contactPush && phone.contactsAt) {
          if (offered.has(r.number)) actions.append(node('span', 'Card offered'));
          else {
            const push = node('button', 'Send to phone');
            push.className = 'btn small';
            push.setAttribute('aria-label', 'Send contact card for ' + r.name + ' to phone');
            push.onclick = () => run(async id => {
              status.textContent = 'Accept the contact card on your phone.';
              const sent = await call('sendContact', {name:r.name, number:r.number});
              if (id === serial && sent.offered) offered.add(r.number);
              return 'Check the phone to save the card, then read the phonebook again.';
            });
            actions.append(push);
          }
        }
      }
      article.append(actions);
      list.append(article);
    }
    target.replaceChildren(list);
    el('more').hidden = visible.length <= limit;
    controls();
  }
  el('read').onclick = () => run(async () => {
    status.textContent = 'Reading phonebook… Allow access on your phone.';
    await call('syncContacts');
    offered.clear();
  });
  el('google').onclick = () => run(async () => {
    if (google.connected) { await cloud('disconnect'); return 'Disconnected. Saved contacts are unchanged.'; }
    if (!google.configured) return 'Set up a Google desktop client in Sources & imports first.';
    status.textContent = 'Allow Google Contacts in your browser.';
    el('stop').hidden = false;
    await cloud('connect');
  });
  el('stop').onclick = () => cloud('cancel').catch(() => {});
  el('refresh').onclick = () => run(async () => { await cloud('list', {refresh:true}); });
  el('auto-contacts').onchange = event => {
    const enabled = event.target.checked;
    run(async () => {
      await cloud('auto', {enabled});
      return enabled ? 'New, unambiguous contacts will copy to Google. Existing contacts stay unchanged.' : 'Automatic copying is off.';
    });
  };
  el('more').onclick = () => { limit += 50; render(); };
  el('find').oninput = el('scope').onchange = () => { limit = 50; render(); };
  function close() {
    serial++;
    if (!el('stop').hidden) cloud('cancel').catch(() => {});
    busy = false; rows = []; phone = {}; google = {};
    counts = PhoneDirectory.reviewCounts([]);
    reviewBar.hidden = reviewHelp.hidden = true;
    count.textContent = reviewHelp.textContent = '';
    limit = 50;
    el('stop').hidden = true;
    status.textContent = el('contact-counts').textContent = el('scope').value = el('find').value = '';
    target.replaceChildren();
  }
  return { open: () => run(async () => ''), close };
}

'use strict';

// Only the Windows dashboard can read or compose texts. Keep each snapshot
// in this view and release it on hide, navigation or a source change.
function createPhoneView(openRecipient, onSubmitted) {
  const el = id => document.getElementById(id);
  const channels = el('convo-channels'), notice = el('convo-notice');
  const compose = el('sms-compose'), start = el('sms-new');
  const enabled = typeof window.desktop?.keyphone === 'function';
  let info = null, revision = '', snapshot = [], contacts = [], recipients = [], book = [];
  let generation = 0, pending, directoryAt = 0;

  function clear(keepSms) {
    generation++;
    hide(keepSms);
    pending = null;
    revision = '';
    directoryAt = 0;
    snapshot = []; contacts = []; recipients = []; book = [];
    notice.hidden = true;
  }

  function channelUi(channel) {
    channels.hidden = !enabled || (!info?.paired && !info?.messages && channel === 'all');
    for (const button of channels.querySelectorAll('button')) {
      const selected = button.dataset.channel === channel;
      button.setAttribute('aria-pressed', String(selected));
      button.classList.toggle('active', selected);
    }
    start.hidden = channel === 'whatsapp' || !info?.paired || info.smsUpload !== true || !window.desktop?.sendSms;
    el('convo-search').placeholder = channels.hidden || channel === 'whatsapp'
      ? 'Search chats and messages' : 'Name, number or message';
  }

  function load(channel) {
    if (!enabled || document.hidden) return Promise.resolve();
    if (pending) return pending;
    const ticket = generation;
    pending = refresh(ticket, channel).finally(() => { if (ticket === generation) pending = null; });
    return pending;
  }

  async function refresh(ticket, channel) {
    const current = () => ticket === generation && !document.hidden;
    let problem = '';
    try {
      const state = await window.desktop.keyphone('state');
      if (!current()) return;
      if (!state || state.error) throw new Error();
      info = state;
      channelUi(channel);
      const next = String(state.messages) + '/' + state.lastSync;
      if (channel !== 'whatsapp' && revision !== next) {
        const rows = [];
        // Each 51st row is the next page's first row. Publish only complete
        // snapshots so a backup finishing mid-read cannot drop a conversation.
        for (let offset = 0; offset < state.messages; offset += 50) {
          const page = await window.desktop.keyphone('messages', { offset, query: '' });
          if (!current()) return;
          if (!Array.isArray(page)) throw new Error();
          rows.push(...page.slice(0, 50));
          if (page.length <= 50) break;
        }
        if (rows.length !== state.messages || new Set(rows.map(m => m.Id)).size !== rows.length) throw new Error();
        reconcile(rows);
        snapshot = rows;
        revision = next;
      }
      if (channel !== 'whatsapp' && (state.paired || state.messages) && Date.now() - directoryAt > 60000) {
        try {
          const directory = await requestJson('/api/contacts/directory', { method: 'POST', timeoutMs: 8000 });
          if (!current()) return;
          contacts = directory;
          const local = await PhoneDirectory.phonebook((cmd, data) => window.desktop.keyphone(cmd, data), state);
          if (!current()) return;
          // Slow or offline Google access must not hold up saved messages.
          const unified = window.desktop.contactBooks;
          const google = unified || window.desktop.phoneContacts ? await Promise.race([
            unified ? unified('sms') : window.desktop.phoneContacts('list'),
            new Promise(resolve => setTimeout(() => resolve({ deferred:true }), 1200)),
          ]) : {};
          if (!current()) return;
          book = unified && google.items ? google.items :
            PhoneDirectory.group(local, google.items || []).filter(row => row.number && !row.conflict);
          directoryAt = google.deferred || google.error ? 0 : Date.now();
        } catch (_) { problem = 'Some contact names are unavailable. Trying again shortly.'; }
      }
    } catch (_) {
      if (info || channel === 'sms') problem = 'Could not refresh SMS. Check the backup in Phone.';
    }
    if (!current()) return;
    notice.textContent = problem;
    notice.hidden = !problem;
  }

  // A submitted bubble is temporary. Only the next actual KP1 backup
  // supplies an archived copy. No message is written to the WhatsApp store.
  let recipient = null, busy = false, newChat = null;
  const submitted = [], drafts = new Map(), notices = new Map();
  const form = el('sms-reply'), to = el('sms-to'), message = el('sms-text'), review = el('sms-review');
  const result = el('sms-result'), choices = el('sms-suggestions'), openButton = el('sms-open');
  const validNumber = value => /^\+[1-9]\d{7,14}$/.test(value);
  const number = () => to.value.trim().replace(/[ ().-]/g, '').replace(/^00/, '+');
  function reconcile(rows) {
    if (!submitted.length) return;
    const sent = PhoneThreads.combine([], contacts, rows.filter(m => m.Direction === 'sent'), 'sms');
    const consumed = new Set();
    for (const receipt of [...submitted]) {
      const texts = sent.find(c => c.phoneNumber === receipt.Address)?.sms;
      const match = texts?.find(m => !receipt.known.has(m.id) && !consumed.has(m.id) &&
        m.body.replace(/\r\n/g, '\n') === receipt.Body && Math.abs(m.ts - Date.parse(receipt.Time)) < 3600000);
      if (match) {
        consumed.add(match.id);
        submitted.splice(submitted.indexOf(receipt), 1);
      }
    }
    for (const receipt of submitted) for (const id of consumed) receipt.known.add(id);
  }

  function combine(chats, channel) {
    if (!enabled || channel === 'whatsapp') return chats;
    const rows = PhoneThreads.combine(chats, contacts, submitted.length ? [...snapshot, ...submitted] : snapshot, channel, book);
    if (!start.hidden) {
      recipients = PhoneThreads.recipients(chats, contacts);
      const preferred = new Map(book.map(p => [p.number, p.name]));
      for (const row of recipients) if (preferred.has(row.number)) row.name = preferred.get(row.number);
      const numbers = new Set(recipients.map(r => r.number));
      for (const person of book) {
        if (numbers.has(person.number)) continue;
        recipients.push({name:person.name, number:person.number, chatId:null});
        numbers.add(person.number);
      }
      for (const chat of rows) {
        if (!chat.chatId.startsWith('sms:') || !validNumber(chat.phoneNumber)) continue;
        if (!numbers.has(chat.phoneNumber)) {
          recipients.push({ name: chat.chatName, number: chat.phoneNumber, chatId: chat.chatId });
          numbers.add(chat.phoneNumber);
        }
      }
    }
    if (newChat) {
      if (rows.some(c => c.phoneNumber === newChat.phoneNumber)) newChat = null;
      else return [newChat, ...rows];
    }
    return rows;
  }

  function personFor(chat) {
    if (!chat || start.hidden || !info?.paired || info.smsUpload !== true) return null;
    if (chat.chatId.startsWith('sms:') && validNumber(chat.phoneNumber))
      return { number: chat.phoneNumber, name: chat.chatName };
    return recipients.find(r => r.chatId === chat.chatId && (!chat.phoneNumber || r.number === chat.phoneNumber));
  }
  function updateDraft() {
    const count = message.value.length;
    el('sms-count').textContent = count ? count + ' / 480' : '';
    review.disabled = busy || !recipient || !message.value.trim();
    message.style.height = 'auto';
    message.style.height = Math.min(124, message.scrollHeight + 2) + 'px';
  }
  function bind(chat) {
    const person = personFor(chat);
    if (person && recipient && recipient.number === person.number && recipient.chatId === chat.chatId) return;
    recipient = person ? { ...person, chatId: chat.chatId } : null;
    form.hidden = !recipient;
    message.value = recipient ? drafts.get(recipient.number) || '' : '';
    el('sms-recipient').textContent = recipient?.number || '';
    result.textContent = recipient ? notices.get(recipient.number) || '' : '';
    message.disabled = busy;
    updateDraft();
  }
  function hide(keepSms) {
    if (compose.open) compose.close();
    bind(null);
    if (keepSms) return;
    newChat = null;
    drafts.clear();
    notices.clear();
    submitted.length = 0;
  }

  function pick(person) {
    if (busy || !validNumber(person.number)) return;
    compose.close();
    const stub = { chatId: 'sms:new:' + crypto.randomUUID(), smsOnly: true, sms: [],
      phoneNumber: person.number, chatName: person.name || person.number, lastBody: '', cnt: 0 };
    newChat = openRecipient(person, stub) ? stub : null;
    message.focus();
  }
  to.oninput = () => {
    const q = to.value.trim().toLowerCase();
    const digits = q.replace(/\D/g, '').replace(/^00/, '');
    const matches = recipients.filter(r => !q || r.name.toLowerCase().includes(q) ||
      (digits && /^[+()\d .-]+$/.test(q) && (r.number.includes(digits) ||
        (r.number.startsWith('+32') && ('0' + r.number.slice(3)).startsWith(digits))))).slice(0, 12);
    choices.replaceChildren();
    for (const person of matches) {
      const option = document.createElement('button');
      option.type = 'button';
      const name = document.createElement('bdi'), phone = document.createElement('span');
      name.textContent = person.name;
      phone.textContent = person.number;
      option.append(name, phone);
      option.onclick = () => pick(person);
      choices.append(option);
    }
    const exact = recipients.find(r => r.number === number());
    choices.hidden = !matches.length || !!exact;
    openButton.disabled = !validNumber(number());
    el('sms-person').textContent = exact ? exact.name : q && !matches.length && openButton.disabled ?
      'No matching contact. Enter the full number, including + and the country code.' : '';
  };
  start.onclick = () => {
    if (busy || start.hidden || compose.open) return;
    to.value = '';
    to.oninput();
    compose.showModal();
    to.focus();
  };
  el('sms-cancel').onclick = () => compose.close();
  compose.onclose = () => {
    to.value = el('sms-person').textContent = '';
    choices.replaceChildren();
    choices.hidden = true;
  };
  compose.querySelector('form').onsubmit = event => {
    event.preventDefault();
    if (compose.open && validNumber(number()))
      pick(recipients.find(r => r.number === number()) || { name: number(), number: number() });
  };
  message.oninput = () => {
    if (!recipient) return;
    if (message.value) drafts.set(recipient.number, message.value);
    else drafts.delete(recipient.number);
    notices.delete(recipient.number);
    result.textContent = '';
    updateDraft();
  };
  message.onkeydown = event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (!event.repeat && !review.disabled) form.requestSubmit();
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy || review.disabled || !recipient || form.hidden || document.hidden || !message.value.trim()) return;
    const target = recipient, text = message.value, ticket = generation;
    const known = new Set(snapshot.map(m => 'sms:' + m.Id));
    busy = true;
    start.disabled = message.disabled = review.disabled = true;
    result.textContent = 'Sending…';
    const unknown = 'No reply from the phone. Check Sent on the phone before sending again.';
    let response;
    try { response = await window.desktop.sendSms(target.number, text); }
    catch (_) { response = { error: unknown }; }
    busy = start.disabled = message.disabled = false;
    const ok = response?.submitted === true;
    const status = ok ? '' : response?.cancelled ? 'No text sent. Check the number and try again.' : response?.error || unknown;
    if (generation === ticket) {
      if (ok) {
        drafts.delete(target.number);
        submitted.push({ Id: 'submitted-' + crypto.randomUUID(), Address: target.number, Direction: 'sent',
          Time: new Date().toISOString(), Name: target.name, Body: text, Submitted: true, known });
      }
      notices.set(target.number, status);
    }
    if (generation === ticket && recipient?.number === target.number) {
      if (ok) message.value = '';
      result.textContent = status;
      message.focus();
    } else {
      window.Workspace?.toast(ok ? 'SMS submitted to phone.' : status);
    }
    updateDraft();
    if (ok && generation === ticket) onSubmitted(target.number);
  };
  const hasData = () => Boolean(info?.paired || info?.messages);
  return { load, clear, combine, channelUi, bind, hasData };
}

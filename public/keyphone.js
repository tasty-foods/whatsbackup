'use strict';

// Both source panels operate the same background importer, independently of
// whether a phone is plugged in or the Bluetooth helper is connected.
const KeyphonePhotos = (() => {
  const el = id => document.getElementById('kp-' + id);
  const toggles = document.querySelectorAll('[data-kp-import]');
  const checks = document.querySelectorAll('[data-kp-check]');
  const labels = [el('import-status'), el('source-status')];
  let source, busy = false, watching = false, settingsOpen = false, timer, serial = 0;

  function render(error) {
    const on = !!source?.enabled;
    const running = !!source?.running;
    const total = source?.total || 0;
    const count = total.toLocaleString() + (total === 1 ? ' photo in Library' : ' photos in Library');
    const note = !source?.available ? 'Open the installed Windows app to import photos.' :
      !on ? count + (total ? ' · Import off. Saved copies are kept.' : ' · Import off') :
      running ? count + ' · Checking backups…' :
      source.failed ? count + ' · Could not import all photos. Check your storage and try again.' :
      !total ? 'Waiting for pictures from USB or Bluetooth.' :
      count + (source.lastCheck ? ' · Checked ' + new Date(source.lastCheck).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}) : '');
    for (const label of labels) {
      if (label.textContent !== (error || note)) label.textContent = error || note;
      label.classList.toggle(label === labels[0] ? 'kp-failed' : 'bad-text', !!error || (on && !!source?.failed));
    }
    for (const button of toggles) {
      button.disabled = busy || !source?.available;
      if (button.getAttribute('role') === 'switch') {
        button.setAttribute('aria-checked', String(on));
        button.querySelector('span').textContent = on ? 'On' : 'Off';
      } else {
        button.textContent = on ? 'Turn off photo import' : 'Turn on photo import';
        button.classList.toggle('primary', !on);
      }
    }
    for (const button of checks) {
      button.hidden = !on;
      button.disabled = busy || running;
    }
    el('preview').hidden = on || !source?.available;
  }
  async function refresh(enabled) {
    clearTimeout(timer);
    const manual = typeof enabled === 'boolean';
    if (busy) return;
    const ticket = ++serial;
    if (manual) { busy = true; render(); }
    let error = '';
    try {
      const result = await requestJson('/api/keyphone/import', manual ? {
        method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({enabled}),
      } : {});
      if (ticket !== serial) return;
      const changed = source && (source.total !== result.total || (source.running && !result.running && result.saved));
      source = result;
      if (changed) {
        window.refreshKeyphoneLibrary().catch(() => {});
        if (settingsOpen) fillSourceWhere();
      }
    } catch {
      error = 'Could not check photo import. Reopen Phone to try again.';
    } finally {
      if (ticket === serial) {
        busy = false;
        render(error);
        if ((watching || settingsOpen) && !document.hidden) timer = setTimeout(refresh, source?.running ? 800 : 5000);
      }
    }
  }
  function watch(target, open) {
    if (target === 'settings') settingsOpen = open;
    else watching = open;
    clearTimeout(timer);
    if (watching || settingsOpen) refresh();
  }
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (!document.hidden && (watching || settingsOpen)) refresh();
  });
  for (const button of toggles) button.onclick = () => refresh(!source.enabled);
  for (const button of checks) button.onclick = () => refresh(true);
  el('source-library').onclick = () => { if (closeSettings()) window.openKeyphoneLibrary(); };
  el('source-device').hidden = !window.desktop?.keyphone;
  el('source-device').onclick = () => { if (closeSettings()) setView('keyphone'); };
  SourceCards.push({ start: () => watch('settings', true), stop: () => watch('settings', false), refresh: () => refresh() });
  return { watch };
})();

// The Windows preload keeps the private archive off the web server.
(() => {
  if (typeof window.desktop?.keyphone !== 'function') return;
  const root = document.getElementById('view-keyphone');
  const byId = name => document.getElementById('kp-' + name);
  const action = name => root.querySelector('[data-kp="' + name + '"]');
  const query = byId('query');
  const nav = document.getElementById('nav-keyphone');
  const shortcut = document.getElementById('open-contact-list');
  if (shortcut && window.desktop.contactBooks) {
    shortcut.hidden = false;
    shortcut.onclick = () => {
      setView('keyphone');
      changePage('contacts', true);
      window.scrollTo(0,0);
    };
  }
  nav.hidden = false;
  let active = false, state = null, busy = false, polling = false, page = 'overview';
  let refreshTimer, searchTimer, offset = 0, request = 0, generation = 0;
  const time = date => date ? new Date(date).toLocaleString(undefined, { dateStyle:'medium', timeStyle:'short' }) : '';
  const count = n => Number(n || 0).toLocaleString();
  const toggle = ['usb', 'automatic', 'whatsbackup'];
  const needsPair = ['automatic', 'receive', 'sync'];
  const contacts = createContactPanel(send);
  const picker = byId('picker');
  byId('picker-close').onclick = () => picker.close();
  async function chooseDevice(usb) {
    const list = byId('choices');
    list.replaceChildren();
    notify(byId('picker-title'), usb ? 'Choose a USB phone' : 'Choose a Bluetooth phone');
    notify(byId('picker-note'), 'Looking for phones…');
    picker.showModal();
    try {
      const devices = await send(usb ? 'usbDevices' : 'devices');
      if (!picker.open) return;
      notify(byId('picker-note'), devices.length ? 'Choose the phone to back up.' :
        usb ? 'Connect a data cable and choose File transfer on your phone.' : 'Pair a phone in Windows Bluetooth settings first.');
      for (const device of devices) {
        const button = part('button', device.name);
        button.className = 'btn';
        button.onclick = () => { picker.close(); update(usb ? 'usb' : 'enroll', device.id); };
        list.append(button);
      }
    } catch (e) { notify(byId('picker-note'), e.message); }
  }

  function notify(element, value) {
    if (element.textContent !== value) element.textContent = value;
  }
  function error(message = '') {
    notify(byId('error'), message);
    byId('error').hidden = !message;
  }
  function disable() {
    for (const button of root.querySelectorAll('[data-kp]')) {
      button.disabled = busy || !state || (needsPair.includes(button.dataset.kp) && !state.paired);
    }
  }

  function renderBackup(next) {
    const old = state;
    state = next;
    const usb = state.usbStatus || {};
    byId('main').hidden = false;
    notify(byId('title'), state.deviceName || 'Your phone');
    notify(byId('device'), state.paired ? 'Paired via Bluetooth' : 'For SMS and Bluetooth files, pair in Windows and choose Connect phone.');
    action('sync').closest('.kp-line').hidden = !state.paired && !state.working && !state.failed && !state.messages;
    action('receive').closest('.kp-line').hidden = !state.paired && !state.receiving && !state.transfer;
    notify(byId('contact-count'), !window.desktop.contactBooks && state.contacts ? count(state.contacts) : '');
    action('enroll').hidden = state.paired;
    for (const name of toggle) {
      const button = action(name);
      button.setAttribute('aria-checked', String(!!state[name]));
      notify(button.querySelector('span'), state[name] ? 'On' : 'Off');
    }
    notify(byId('message-count'), count(state.messages));
    notify(byId('file-count'), count(state.files));
    notify(byId('usb-last'), usb.lastSync ? 'Last backup ' + time(usb.lastSync) + ' · ' + count(usb.lastCount) + (usb.lastCount === 1 ? ' file' : ' files') + ' checked' : '');
    notify(byId('usb-state'), usb.detail || (!state.usb ? 'Use a data cable and select File transfer on your phone.' : ''));
    byId('usb-state').classList.toggle('kp-failed', ['error','partial','other'].includes(usb.status));
    action('usbscan').hidden = !state.usb || !['done','partial','error'].includes(usb.status);
    notify(action('sync'), state.working ? 'Cancel backup' : 'Back up SMS');
    notify(byId('sms-last'), state.lastSync ? 'Last backup ' + time(state.lastSync) : '');
    notify(byId('sms-capability'), !state.paired ? '' : state.smsUpload === true ?
      'SMS sending available' : state.smsUpload === false ? 'Backup only' : '');
    notify(byId('sms-state'), state.working ? (state.progress ? 'Saving texts… ' + count(state.progress) : 'Connecting to your phone…') :
      (state.result || '') + (state.failed && state.automatic ? ' Retrying automatically.' : ''));
    byId('sms-state').classList.toggle('kp-failed', !!state.failed);
    notify(action('receive'), state.receiving ? 'Stop receiving' : 'Receive files');
    notify(byId('bt-note'), state.receiving ? 'Choose files on your phone, then use Share → Bluetooth → ' + state.pc + '.' :
      'Receive individual files you share from your phone.');
    notify(byId('bt-state'), state.transfer || '');
    byId('library').hidden = page !== 'overview';
    disable();
    if (old && page === 'files' && old[page] !== state[page] && !offset && !query.value) {
      list();
    }
  }

  async function send(name, data = {}) {
    let result;
    try { result = await window.desktop.keyphone(name, data); }
    catch { throw new Error('The phone service did not respond. Try again or restart WhatsBackUp.'); }
    if (!result || result.error) throw new Error(result?.error || 'Could not open the phone backup. Try again.');
    return result;
  }

  async function update(name = 'state', device) {
    const manual = name !== 'state';
    if (!active || document.hidden || busy || (!manual && polling)) return;
    clearTimeout(refreshTimer);
    const ticket = ++generation;
    if (manual) {
      busy = true;
      error();
      disable();
    } else polling = true;
    const data = {};
    if (device) data.device = device;
    if (toggle.includes(name)) data.enabled = !state[name];
    if (name === 'receive') data.enabled = !state.receiving;
    if (name === 'sync' && state.working) name = 'cancel';
    try {
      const response = await send(name, data);
      if (name === 'whatsbackup') refreshKeyphone();
      if (ticket !== generation || !active) return;
      if (!state) error();
      renderBackup(response);
    } catch (e) {
      if (active && ticket === generation) {
        if (!state) notify(byId('device'), 'Checking the connection to the phone service…');
        error(e.message);
      }
    } finally {
      if (manual) busy = false;
      else polling = false;
      if (active && !document.hidden) {
        disable();
        const urgent = state?.working || state?.receiving || ['checking','working','locked'].includes(state?.usbStatus?.status);
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => update(), urgent ? 1200 : 4500);
      }
    }
  }

  function part(tag, value) {
    const node = document.createElement(tag);
    node.textContent = value;
    return node;
  }
  function file(item) {
    const row = document.createElement('article');
    const label = part('bdi', item.name);
    const size = item.size < 1024 ? item.size + ' bytes' : item.size < 1048576 ?
      Math.ceil(item.size / 1024) + ' KB' : (item.size / 1048576).toFixed(1) + ' MB';
    row.append(label, part('time', time(item.time)), part('p', item.folder + ' · ' + size));
    return row;
  }
  async function list() {
    if (!active || page === 'overview' || document.hidden) return;
    const ticket = ++request;
    const search = query.value.trim();
    notify(byId('results-status'), 'Loading…');
    try {
      const items = await send(page, { query: search, offset });
      if (ticket !== request) return;
      const rows = items.slice(0, 50).map(file);
      const empty = search ? 'No matches. Try another search.' :
        'No files saved yet. Connect your phone by USB or send a file over Bluetooth.';
      notify(byId('results-status'), rows.length ? 'Open the USB or Bluetooth folder to use these files.' : empty);
      byId('results').replaceChildren(...rows);
      byId('pager').hidden = !offset && items.length <= 50;
      byId('prev').disabled = offset === 0;
      byId('next').disabled = items.length <= 50;
      notify(byId('range'), rows.length ? (offset + 1) + '–' + (offset + rows.length) : '');
    } catch (e) {
      if (ticket !== request) return;
      byId('results').replaceChildren();
      notify(byId('results-status'), e.message);
    }
  }
  function changePage(next, focus = false) {
    request++;
    contacts.close();
    if (picker.open) picker.close();
    clearTimeout(searchTimer);
    offset = 0;
    query.value = '';
    page = next;
    const standalone = page === 'contacts' && !!window.desktop.contactBooks;
    if (shortcut && !shortcut.hidden) {
      for (const [item, current] of [[shortcut, active && standalone], [nav, active && !standalone]]) {
        item.classList.toggle('active', current);
        if (current) item.setAttribute('aria-current', 'page');
        else item.removeAttribute('aria-current');
      }
      root.querySelector('.kp-heading').hidden = standalone;
      root.querySelector('.kp-toolbar').hidden = standalone;
      root.querySelector('.kp-bottom').hidden = standalone;
      root.setAttribute('aria-labelledby', standalone ? 'book-title' : 'kp-title');
      if (active) window.Workspace?.scheduleLocation();
    }
    const privatePage = page !== 'overview';
    byId('results').replaceChildren();
    byId('pager').hidden = true;
    byId('controls').hidden = privatePage;
    byId('private').hidden = page !== 'files';
    byId('contacts').hidden = page !== 'contacts';
    byId('hide').hidden = !privatePage;
    byId('library').hidden = privatePage;
    action('usbfolder').hidden = action('folder').hidden = page !== 'files';
    for (const button of root.querySelectorAll('[data-kp-view]')) {
      const on = button.dataset.kpView === next;
      button.classList.toggle('active', on);
      button.setAttribute('aria-pressed', String(on));
    }
    if (page === 'contacts') {
      byId('main').hidden = false;
      contacts.open();
    } else if (privatePage) {
      query.placeholder = 'Search file names';
      query.setAttribute('aria-label', query.placeholder);
      list();
      if (focus) query.focus();
    } else if (focus) root.querySelector('[data-kp-view="overview"]').focus();
  }
  function setActive(open) {
    active = open;
    KeyphonePhotos.watch('phone', open);
    generation++;
    clearTimeout(refreshTimer);
    changePage('overview');
    if (open) {
      error();
      disable();
      update();
    }
  }
  for (const button of root.querySelectorAll('[data-kp]')) button.onclick = () => {
    const cmd = button.dataset.kp;
    if (cmd === 'enroll') return chooseDevice(false);
    if (cmd === 'usb' && !state.usb && !state.usbPaired) return chooseDevice(true);
    update(cmd);
  };
  for (const button of root.querySelectorAll('[data-kp-view]')) button.onclick = () => changePage(button.dataset.kpView, true);
  byId('hide').onclick = () => changePage('overview', true);
  query.oninput = () => {
    request++;
    clearTimeout(searchTimer);
    offset = 0;
    byId('pager').hidden = true;
    searchTimer = setTimeout(list, 180);
  };
  function move(amount) {
    offset = Math.max(0, offset + amount);
    list();
    query.focus();
    window.scrollTo(0,0);
  }
  byId('prev').onclick = () => move(-50);
  byId('next').onclick = () => move(50);
  byId('library').onclick = () => window.openKeyphoneLibrary();
  byId('messages').onclick = () => Convo.showSms();
  document.addEventListener('keydown', event => {
    if (!active || page === 'overview' || event.key !== 'Escape' || document.querySelector('dialog[open], [aria-modal="true"]:not(.hidden)')) return;
    if (event.target.matches?.('input[type="search"]') && event.target.value) return;
    event.preventDefault();
    changePage('overview', true);
  });
  document.addEventListener('visibilitychange', () => {
    if (active && !contacts.connecting) setActive(true);
  });
  window.addEventListener('pagehide', () => setActive(false));
  window.KeyphoneView = { setActive };
})();

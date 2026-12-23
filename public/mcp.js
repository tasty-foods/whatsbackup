'use strict';
(() => {
  const tab = document.getElementById('settab-mcp');
  if (!window.desktop?.mcp) { tab.remove(); return; }
  tab.hidden = false;
  const modal = document.getElementById('settings');
  const pane = document.getElementById('setpane-mcp');
  const el = id => document.getElementById('mcp-' + id);
  const form = el('form'), id = el('id'), key = el('key');
  const visible = () => !document.hidden && !modal.classList.contains('hidden') && !pane.classList.contains('hidden');
  let saved, editing, timer, ticket = 0, busy = false;
  let opened = false;   // the form was filled for this visit; hiding the window does not end it
  function notice(text) {
    el('error').textContent = text || '';
    el('error').hidden = !text;
  }
  function edit(on) {
    editing = on;
    el('fields').hidden = !on;
    el('tunnel').textContent = saved.tunnelId;
    el('tunnel').hidden = on || !saved.tunnelId;
    el('connect').hidden = !on;
    el('edit').hidden = !saved.saved;
    el('edit').textContent = on ? 'Cancel' : 'Edit access';
    el('disconnect').hidden = !saved.saved;
    el('connect').textContent = saved.saved ? 'Reconnect' : 'Start connection';
    id.value = saved.tunnelId;
    el('write').checked = saved.write;
    el('phone').checked = saved.phone;
    key.value = '';
    key.placeholder = saved.tunnelId ? 'Leave blank to keep the saved key' : '';
    id.oninput();
  }
  id.oninput = () => { key.required = !saved?.tunnelId || id.value.trim() !== saved.tunnelId; };
  function paint(state, reset) {
    if (!state.state) { notice(state.error); return; }
    const refresh = reset || !saved || saved.saved !== state.saved;
    saved = state;
    if (refresh) edit(!state.saved);
    el('state').textContent = { off: 'Off', waiting: 'Connecting…', ready: 'Tunnel ready', offline: 'Reconnecting…' }[state.state];
    el('state').classList.toggle('ok-text', state.state === 'ready');
    const access = [state.write ? 'Changes with approval' : 'Read only', state.phone && 'Phone access',
      state.count && state.count + ' tools', state.last && 'Last used ' + new Date(state.last.at).toLocaleString() + ' (' + state.last.name.replaceAll('_', ' ') + ')'];
    el('last').textContent = access.filter(Boolean).join(' · ');
    el('last').hidden = !state.saved || state.state === 'off';
    if (refresh || !editing) notice(state.error || (state.state === 'offline'
      ? 'Check your internet connection, tunnel ID and key permissions. The app will keep trying.' : ''));
  }
  async function refresh(reset = false) {
    clearTimeout(timer);
    if (!visible() || busy) return;
    const t = ++ticket;
    try {
      const state = await window.desktop.mcp('status');
      if (t === ticket) paint(state, reset);
    } catch { if (t === ticket) notice('Could not check the connection. Reopen Settings to try again.'); }
    if (t === ticket && visible()) timer = setTimeout(refresh, 4000);
  }
  async function change(action) {
    if (busy) return;
    busy = true;
    ticket++;
    clearTimeout(timer);
    const options = { tunnelId: id.value.trim(), key: key.value.trim(), write: el('write').checked, phone: el('phone').checked };
    key.value = '';
    notice('');
    for (const control of form.elements) control.disabled = true;
    try {
      const result = await window.desktop.mcp(action, action === 'connect' ? options : {});
      if (visible()) paint(result, true);
    } catch { notice('The app could not update the connection. Check Settings again.'); }
    finally {
      for (const control of form.elements) control.disabled = false;
      busy = false;
      if (visible()) timer = setTimeout(refresh, 1500);
      else opened = false;   // the outcome was not drawn: start afresh on return
    }
  }
  form.onsubmit = event => { event.preventDefault(); if (editing) change('connect'); };
  el('edit').onclick = () => { notice(''); edit(!editing); if (editing) id.focus(); };
  el('disconnect').onclick = () => {
    if (confirm('Disconnect ChatGPT access on this PC? The saved tunnel ID and key are removed. To connect again you would enter both again.')) change('disconnect');
  };
  function visibility() {
    ticket++;
    clearTimeout(timer);
    if (modal.classList.contains('hidden') || pane.classList.contains('hidden')) opened = false;
    if (visible()) {
      const first = !opened;
      opened = true;
      if (first) {
        tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        pane.parentElement.scrollTop = 0;
      }
      refresh(first);
    } else key.value = '';
  }
  const observer = new MutationObserver(visibility);
  window.addEventListener('resize', () => {
    if (visible()) tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  for (const node of [modal, pane]) observer.observe(node, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('visibilitychange', visibility);
})();

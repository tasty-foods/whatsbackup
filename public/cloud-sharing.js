'use strict';
window.CloudSharing = (() => {
  const select = document.querySelector('[data-file-action="pcloud"]');
  if (!window.desktop?.pcloudLinks) return {};
  if (select) select.hidden = false;
  const dialog = document.createElement('dialog');
  dialog.className = 'wb-action-dialog';
  dialog.setAttribute('aria-labelledby', 'pc-title');
  dialog.innerHTML = '<header><h2 id="pc-title">Share with pCloud</h2><button class="btn small" id="pc-close" aria-label="Close sharing">Close</button></header>' +
    '<div id="pc-files"></div>' +
    '<section id="pc-setup" hidden>' +
      '<p>To verify your files and create links, connect a pCloud app that can access your backed-up files.</p>' +
      '<label>pCloud app key<input id="pc-key" class="txt" type="text" autocomplete="off" maxlength="128"></label>' +
      '<details><summary>Get an app key</summary><p>Register an app with access to existing files. Add this redirect address and paste the app key above. Keep your secret private.</p>' +
      '<input id="pc-redirect" class="txt" aria-label="Redirect address" readonly><button class="btn small" id="pc-register">Open pCloud My Apps</button></details>' +
      '<button class="btn primary" id="pc-connect">Connect pCloud</button></section>' +
    '<section id="pc-options" hidden>' +
      '<fieldset><legend>Link type</legend>' +
      '<label><input name="pc-kind" type="radio" value="share" checked><span><b>Shared link</b><small>Open a pCloud preview page</small></span></label>' +
      '<label><input name="pc-kind" type="radio" value="direct"><span><b>Direct link</b><small>Download the original before the link expires</small></span></label></fieldset>' +
      '<div id="pc-protection"><label>Expires<select class="txt" id="pc-days"><option value="1">In 1 day</option><option value="7" selected>In 7 days</option><option value="30">In 30 days</option><option value="0">No expiry</option></select></label>' +
      '<label>Password (optional)<input class="txt" id="pc-password" type="password" maxlength="128" autocomplete="new-password"></label></div>' +
      '<p id="pc-access"></p><button class="btn primary" id="pc-create">Create link</button></section>' +
    '<div id="pc-status" role="status"></div><div id="pc-results" hidden></div>' +
    '<footer><button class="btn small" id="pc-drive">Show in pCloud Drive</button><button class="btn small" id="pc-disconnect" hidden>Disconnect pCloud</button></footer>' +
    '<small id="pc-hint">In Explorer, right-click the file and choose pCloud → Share.</small>';
  document.body.append(dialog);
  const field = id => dialog.querySelector('#pc-' + id);
  let ids, version = 0, pending = '', published = false;
  const say = text => { field('status').textContent = text; };
  const busy = action => {
    pending = action;
    for (const node of dialog.querySelectorAll('input,button,select')) node.disabled = !!action;
    field('close').disabled = action === 'create';
    field('close').textContent = action === 'connect' ? 'Cancel sign-in' : 'Close';
  };
  function mode() {
    const direct = dialog.querySelector('input[name="pc-kind"]:checked').value === 'direct';
    field('protection').hidden = direct;
    field('create').dataset.type = direct ? 'direct' : 'share';
    field('access').textContent = direct ? 'Anyone with a link can download the file until it expires.' :
      field('password').value ? 'Share the password separately from the link.' : 'Anyone with the link can view and download this file.';
    if (!direct && ids.length > 1 && !field('password').value) field('access').textContent = 'Each link gives access to one file. Anyone with it can view and download that file.';
  }
  function paint(state) {
    field('setup').hidden = !!state.connected;
    field('options').hidden = !state.connected || published;
    field('disconnect').hidden = !state.connected || published;
    field('key').value = state.clientId || field('key').value;
    field('redirect').value = state.redirectUri || '';
    if (!ids.length) {
      field('options').hidden = true;
      if (state.connected) { say('Connected. Close this window to review PC copies.'); return; }
    }
    mode();
  }
  async function call(action, input = {}) {
    if (pending) return;
    const epoch = version;
    busy(action);
    say(({create:'Checking files with pCloud…',connect:'Finish sign-in in your browser.',state:'Checking pCloud…'})[action] || '');
    try {
      const result = await window.desktop.pcloudLinks(action, input);
      if (epoch !== version) return;
      if (action === 'create') {
        if (result?.links?.length) output(result.links);
        say(result?.error || (published ? 'Links ready. Copy them to share.' : 'No links created.'));
      } else if (result?.error) {
        if (action === 'state') field('disconnect').hidden = false;
        say(result.error);
      }
      else {
        say('');
        if (action !== 'setup') paint(result || {});
      }
    } catch (_) {
      if (epoch === version) say('Could not reach pCloud. Check your drive and connection.');
    } finally {
      if (epoch === version) busy('');
    }
  }
  function output(links) {
    published = true;
    field('options').hidden = field('disconnect').hidden = field('results').hidden = true;
    field('results').replaceChildren();
    field('password').value = '';
    for (const link of links) {
      const row = document.createElement('label'), input = document.createElement('input');
      row.textContent = (link.name || 'Link') + (link.expires ? (field('create').dataset.type === 'share' ? ' · Expiry requested for ' : ' · Expires ') + new Date(link.expires).toLocaleString() : '');
      input.className = 'txt'; input.readOnly = true; input.value = link.url;
      input.onclick = () => input.select();
      row.append(input);
      field('results').append(row);
    }
    const copy = document.createElement('button');
    copy.className = 'btn primary'; copy.textContent = links.length === 1 ? 'Copy link' : 'Copy all links';
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(links.map(l => l.url).join('\r\n'));
        say(links.length === 1 ? 'Link copied.' : 'Links copied.');
      } catch (_) { say('Select the link and press Ctrl+C to copy.'); }
    };
    field('results').append(copy);
    field('results').hidden = false;
    copy.focus();
  }
  field('drive').onclick = async () => {
    const epoch = version;
    try {
      const where = await requestJson('/api/media/' + encodeURIComponent(ids[0]) + '/where');
      if (epoch !== version) return;
      if (!where.cloud || !await window.desktop.showInFolder(where.cloud)) say('No cloud copy found. Check Storage & copies.');
    } catch (_) { say('Check that pCloud Drive is connected.'); }
  };
  field('register').onclick = () => call('setup');
  field('redirect').onclick = () => field('redirect').select();
  field('connect').onclick = () => {
    if (!field('key').value.trim()) return say('Enter your pCloud app key first.');
    call('connect', {clientId:field('key').value.trim()});
  };
  field('disconnect').onclick = () => { if (confirm('Disconnect pCloud links on this PC? Existing links stay active.')) call('disconnect'); };
  field('close').onclick = () => dialog.close();
  dialog.oncancel = event => { if (pending === 'create') event.preventDefault(); };
  dialog.onclose = () => {
    version++;
    if (pending === 'connect') window.desktop.pcloudLinks('cancel').catch(() => {});
    busy('');
    field('password').value = field('key').value = '';
    field('files').replaceChildren(); field('results').replaceChildren();
    delete field('create').dataset.ids;
    ids = [];
  };
  for (const choice of dialog.querySelectorAll('[name="pc-kind"]')) choice.onchange = mode;
  field('password').oninput = mode;
  field('create').onclick = () => {
    const type = field('create').dataset.type;
    call('create', {ids, type, days: type === 'share' ? Number(field('days').value) : 0,
      password: type === 'share' ? field('password').value : ''});
  };
  function open(records, setupOnly = false) {
    if (dialog.open) return;
    if ((!setupOnly && !records.length) || records.length > 20) return window.Workspace?.toast('Select 1 to 20 backed-up files for pCloud links.');
    version++;
    ids = records.map(r => r.id);
    field('title').textContent = setupOnly ? 'Connect pCloud' : 'Share with pCloud';
    field('files').hidden = setupOnly;
    published = false;
    field('setup').hidden = field('options').hidden = field('results').hidden = field('disconnect').hidden = true;
    field('drive').hidden = field('hint').hidden = ids.length !== 1 || !window.desktop.showInFolder;
    field('days').value = '7';
    dialog.querySelector('[value="share"]').checked = true;
    field('create').dataset.ids = JSON.stringify(ids);
    field('create').textContent = ids.length === 1 ? 'Create link' : 'Create ' + ids.length + ' links';
    for (const record of records) {
      const name = document.createElement('bdi');
      name.textContent = record.filename || record.title || 'Selected file';
      field('files').append(name);
    }
    dialog.showModal();
    call('state');
  }
  return {open, setup:() => open([], true)};
})();

'use strict';
window.FileActions = (() => {
  const notify = text => window.Workspace?.toast(text);
  const locations = (id, query = '') => requestJson('/api/media/' + encodeURIComponent(id) + '/where' + query);
  const preferred = where => where.preferred || where.local || where.cloud;
  const label = { folder: 'Open folder', paths: 'Copy path', links: 'Copy local link', pcloud: 'pCloud link…', files: 'Copy for attachment' };
  const description = {
    folder: 'Open Explorer with this file selected',
    paths: 'Copy the full storage path',
    pcloud: 'Create a shared link or a temporary download link with pCloud',
    links: 'Copy a file:/// link. It works only on computers that can access the same path; it is not a public share link.',
    files: 'Copy original files, then press Ctrl+V in a chat, email or folder that accepts file attachments.',
  };
  async function resolveSelection(records, attachments = false) {
    if (!records.length) throw new Error('Select a file first.');
    if (records.length > 1000) throw new Error('Select 1,000 files or fewer at a time.');
    const result = [];
    // Bound filesystem work when a large selection lives on a mounted drive.
    for (let i = 0; i < records.length; i += 8) result.push(...await Promise.all(records.slice(i, i + 8).map(async record => {
      const where = await locations(record.id, attachments ? '?preferred=1' : '');
      if (!preferred(where)) throw new Error('A selected file is unavailable. Reconnect its drive and try again.');
      return where;
    })));
    return result;
  }
  async function perform(action, targets) {
    const paths = [...new Set(targets.map(preferred))];
    if (action === 'folder') {
      if (paths.length !== 1) throw new Error('Select one file to open its folder.');
      if (!bridge?.showInFolder) throw new Error('Open folder is available in the desktop app. Use Copy path in this browser.');
      if (!await bridge.showInFolder(paths[0])) throw new Error('Could not open this file’s folder. Check that its drive is connected.');
      return 'Folder opened with the file selected.';
    }
    const method = { paths: 'copyPaths', links: 'copyFileLinks', files: 'copyFiles' }[action];
    let count = paths.length;
    if (bridge?.[method]) {
      const result = await bridge[method](paths);
      if (!result?.ok) throw new Error(result?.error || 'Could not copy. Try again.');
      count = result.count ?? count;
    } else {
      if (action === 'files') throw new Error('Copy for attachment is available in the updated desktop app.');
      const text = action === 'links' ? targets.map(w => w.local ? w.localLink : w.cloudLink).join('\r\n') : paths.join('\r\n');
      if (!text) throw new Error('This file has no available path to copy.');
      await navigator.clipboard.writeText(text);
    }
    if (action === 'files') return `${count === 1 ? 'File' : count + ' files'} copied. Press Ctrl+V where you want to attach ${count === 1 ? 'it' : 'them'}.`;
    if (action === 'links') return 'File link copied. It requires access to the same storage path; it is not a public link.';
    return paths.length === 1 ? 'Full file path copied.' : paths.length + ' file paths copied.';
  }
  async function run(action, records, button) {
    if (button?.dataset.fileBusy === '1') return;
    if (action === 'share') return window.ShareFiles.open(records);
    if (action === 'pcloud') return window.CloudSharing.open(records);
    const original = button?.textContent;
    if (button) { button.dataset.fileBusy = '1'; button.disabled = true; button.textContent = 'Working…'; }
    try { notify(await perform(action, await resolveSelection(records, action === 'files'))); }
    catch (error) { notify(error.message); }
    finally { if (button?.isConnected) { delete button.dataset.fileBusy; button.textContent = original; button.disabled = false; if (button.dataset.fileAction) window.Workspace?.refreshFileActions(); } }
  }
  // A file drag must replace Chromium's default thumbnail/link drag. Only the
  // record ID lives in the page. The desktop rechecks every path before use.
  function enableDrag(element, record) {
    if (!bridge?.dragFiles || !element || !record?.id || DashPure.isKeyphonePreview(record)) return;
    element.dataset.fileDrag = record.id;
    element.draggable = true;
    if (!element.title) element.title = 'Drag to attach the original file';
  }
  if (bridge?.dragFiles) {
    let dragged = null;
    document.addEventListener('mousedown', () => { dragged = null; }, true);
    document.addEventListener('click', event => {
      // Releasing a cancelled HTML drag over its source can also fire a click.
      if (event.detail && dragged?.source.contains(event.target)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      dragged = null;
    }, true);
    document.addEventListener('dragstart', async event => {
      const source = event.target.closest('[data-file-drag]');
      if (!source) return;
      event.preventDefault();
      const attempt = dragged = { source };
      const id = source.dataset.fileDrag;
      const view = source.closest('#view-search') ? window.Find : window.Workspace;
      const ids = view.dragIds(id);
      try {
        const targets = await resolveSelection(ids.map(id => ({ id })), true);
        if (dragged !== attempt) return;
        const result = await bridge.dragFiles(targets.map(preferred));
        if (!result?.ok) notify(result?.error || 'Could not drag the files. Try Copy for attachment.');
      } catch (error) { if (dragged === attempt) notify(error.message); }
    });
  }
  document.addEventListener('keydown', event => {
    if (!bridge?.copyFiles || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'c' ||
        event.altKey || event.shiftKey || event.defaultPrevented || event.repeat ||
        event.target.closest('textarea, select, input:not([type=checkbox]), [contenteditable]') ||
        !window.getSelection().isCollapsed || document.querySelector('dialog[open], [aria-modal="true"]:not(.hidden), :popover-open')) return;
    const button = document.querySelector('#view-media:not(.hidden) [data-file-action="files"], #view-search:not(.hidden) #find-copy');
    if (button && !button.disabled && button.getClientRects().length) {
      event.preventDefault();
      button.click();
    }
  });
  async function viewer(record) {
    const host = document.getElementById('lb-file-actions');
    if (!host) return;
    host.textContent = 'Checking file locations…';
    try {
      const where = await locations(record.id, '?origin=1');
      if (!host.isConnected || lbId !== record.id) return;
      host.replaceChildren();
      if (where.origin?.id === record.id) {
        const { chatId, ts, chatName, id } = where.origin;
        const original = document.createElement('button');
        original.id = 'lb-original';
        original.type = 'button';
        original.className = 'btn primary';
        original.textContent = 'Show original message';
        original.addEventListener('click', () => {
          closeLightbox();
          setView('convo');
          document.getElementById('workspace-title').focus({ preventScroll: true });
          Convo.openAt(chatId, ts, chatName, id);
        });
        host.before(original);
      }
      const status = document.createElement('p'); status.className = 'file-location-status';
      status.textContent = where.local && where.cloud ? 'Saved on this PC and in the pCloud drive folder.'
        : where.local ? 'Saved on this PC.' : where.cloud ? 'Stored on the pCloud drive. No separate PC copy was found.'
          : 'File unavailable. Check that its storage drive is connected.';
      host.append(status);
      if(record.source==='gmail'){
        const origin=document.createElement('p');origin.textContent=`Gmail · ${record.sender||record.gmailAccount||''}${record.subject?' · '+record.subject:''}`;host.append(origin);
      }
      const details = document.createElement('details');
      if (preferred(where)) {
        const share = document.createElement('button');
        share.type = 'button'; share.id = 'lb-share'; share.className = 'btn small primary';
        share.textContent = 'Share'; share.setAttribute('aria-haspopup', 'dialog');
        share.addEventListener('click', () => run('share', [record]));
        host.append(share);
        const summary = document.createElement('summary');
        summary.textContent = 'File actions & location';
        details.append(summary);
        host.append(details);
        const buttons = document.createElement('div'); buttons.className = 'file-action-buttons';
        for (const action of ['folder', 'paths', 'files', 'pcloud', 'links']) {
          if (action === 'pcloud' && (!where.cloud || !bridge?.pcloudLinks)) continue;
          const button = document.createElement('button'); button.type = 'button'; button.className = 'btn small';
          button.textContent = label[action]; button.title = description[action];
          if (action === 'pcloud') button.classList.add('primary');
          button.addEventListener('click', () => run(action, [record], button)); buttons.append(button);
        }
        details.append(buttons);
        const hint = document.createElement('p'); hint.className = 'file-location-note'; hint.textContent = 'Local links require access to the same drive.'; details.append(hint);
      }
      for (const [key, name] of [['local', 'On this PC'], ['cloud', 'pCloud drive']]) {
        if (!where[key]) continue;
        const row = document.createElement('div'); row.className = 'file-location-row';
        const title = document.createElement('label'); title.textContent = name;
        const input = document.createElement('input'); input.className = 'txt'; input.readOnly = true; input.value = where[key]; input.setAttribute('aria-label', name + ' file path');
        input.title = where[key]; input.addEventListener('click', () => input.select()); title.append(input); row.append(title);
        if (where.local && where.cloud) {
          const open = document.createElement('button'); open.type = 'button'; open.className = 'btn small'; open.textContent = key === 'local' ? 'Open PC folder' : 'Open pCloud folder';
          open.onclick = async () => { try { notify(await perform('folder', [{ local: where[key] }])); } catch (e) { notify(e.message); } }; row.append(open);
        }
        details.append(row);
      }
      if (!where.cloud && where.cloudExpected && where.local) {
        const note = document.createElement('p'); note.className = 'file-location-note'; note.textContent = 'No pCloud drive copy found yet. Check Storage & copies.'; host.append(note);
      }
    } catch (_) { if (host.isConnected) host.textContent = 'Could not check file locations. Reconnect the storage drive and reopen this preview.'; }
  }
  return { run, viewer, enableDrag };
})();

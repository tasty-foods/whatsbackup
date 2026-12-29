'use strict';
window.ShareFiles = (() => {
  const dialog = document.createElement('dialog');
  dialog.id = 'share-files';
  dialog.className = 'wb-action-dialog';
  dialog.setAttribute('aria-labelledby', 'share-title');
  dialog.innerHTML = '<header><h2 id="share-title"></h2><button type="button" class="btn small" id="share-close">Close</button></header>' +
    '<div id="share-summary"></div><div id="share-choices"></div><div role="status" id="share-status"></div>' +
    '<button type="button" class="btn small" id="share-setup" hidden>Open Phone</button>' +
    '<button type="button" class="btn small" id="share-stop" data-share-via="stop" hidden>Stop transfer</button>';
  document.body.append(dialog);
  const field = name => dialog.querySelector('#share-' + name);
  const choices = field('choices'), status = field('status'), stop = field('stop');
  let busy = false, ids = [];
  field('close').onclick = () => dialog.close();
  dialog.oncancel = event => { if (busy) event.preventDefault(); };
  dialog.addEventListener('keydown', event => event.stopPropagation());
  field('setup').onclick = () => {
    dialog.close();
    if (lbId) closeLightbox();
    setView('keyphone');
  };
  stop.onclick = async () => {
    stop.disabled = true;
    status.textContent = 'Stopping the transfer…';
    try { await bridge.shareFiles('stop', ids); }
    catch { status.textContent = 'Could not confirm the stop. Check the phone.'; }
    finally { stop.disabled = false; }
  };
  bridge?.onShareProgress?.((done, total) => {
    if (!busy || !dialog.open) return;
    choices.hidden = true;
    stop.hidden = false;
    status.textContent = 'Sending ' + (done + 1) + ' of ' + total + ' via Bluetooth. Accept on your phone when prompted.';
    if (!done) stop.focus();
  });

  async function send(action) {
    busy = true;
    field('close').disabled = true;
    field('setup').hidden = true;
    for (const option of choices.children) option.disabled = true;
    status.textContent = 'Checking the original files…';
    try {
      const result = await bridge.shareFiles(action, ids);
      if (result.opened) return dialog.close();
      const count = result.count || 0;
      const sent = count === 1 ? '1 file accepted.' : count + ' files accepted.';
      field('setup').hidden = !result.setup;
      if (result.stopped) status.textContent = 'Stopped. ' + sent + ' Check the phone before sending again.';
      else if (result.error) {
        choices.hidden = count > 0;
        status.textContent = (count ? sent + ' ' : '') + result.error;
      }
      else if (result.cancelled) status.textContent = 'Cancelled. No files sent.';
      else if (result.copied) status.textContent = 'Copied. Choose a recipient and paste with Ctrl+V.';
      else if (result.ok) {
        choices.hidden = true;
        status.textContent = 'Bluetooth transfer complete. ' + sent;
      }
    } catch { status.textContent = 'Could not confirm the transfer. Check the destination before trying again.'; }
    finally {
      busy = false;
      stop.hidden = true;
      field('close').disabled = false;
      for (const option of choices.children) option.disabled = false;
      if (dialog.open) field('close').focus();
    }
  }

  function open(records) {
    if (busy || dialog.open) return;
    if (!records.length || records.length > 1000) return window.Workspace?.toast('Select between 1 and 1,000 files.');
    ids = records.map(record => record.id);
    stop.dataset.ids = JSON.stringify(ids);
    const single = records.length === 1;
    field('title').textContent = single ? 'Share file' : 'Share ' + records.length + ' files';
    const summary = field('summary');
    summary.replaceChildren();
    const name = record => record.filename || libraryTitle(record);
    if (single) summary.textContent = name(records[0]);
    else {
      const details = document.createElement('details');
      const label = document.createElement('summary');
      label.textContent = 'Review selected files';
      details.append(label);
      for (const item of records) {
        const row = document.createElement('div');
        row.textContent = name(item); row.dir = 'auto'; details.append(row);
      }
      summary.append(details);
    }
    choices.hidden = false;
    choices.replaceChildren();
    status.textContent = '';
    field('setup').hidden = true;
    function option(action, icon, title, hint, native = false) {
      const button = document.createElement('button');
      button.type = 'button';
      button.innerHTML = homeIcon(icon) + '<span><b></b><small></small></span>' + homeIcon('next');
      button.querySelector('b').textContent = title;
      button.querySelector('small').textContent = hint;
      if (native) {
        button.dataset.ids = stop.dataset.ids;
        button.dataset.shareVia = action;
        button.onclick = () => send(action);
      } else {
        button.onclick = () => { dialog.close(); window.FileActions.run(action, records); };
      }
      choices.append(button);
    }
    if (bridge?.shareFiles) {
      option('bluetooth', 'bluetooth', 'Keyphone via Bluetooth', 'Confirm on this PC, then accept on the phone.', true);
      option('windows', 'share', 'Windows Share', 'Choose an available app or nearby device.', true);
      option('whatsapp', 'whatsapp', 'WhatsApp Web', 'Copy and open WhatsApp. Paste in a chat with Ctrl+V.', true);
      option('email', 'gmail', 'Email', 'Copy and open a draft. Paste with Ctrl+V.', true);
    }
    if (bridge?.copyFiles) option('files', 'copy', 'Copy for attachment', 'Paste the original files into another app.');
    if (bridge?.pcloudLinks) option('pcloud', 'cloud', 'pCloud link', 'Review link access and expiry before sharing.');
    if (single && bridge?.showInFolder) option('folder', 'folder', 'Show in folder', 'Open the original in File Explorer.');
    if (!choices.childElementCount) option('paths', 'copy', 'Copy path', 'Requires access to the same storage location.');
    dialog.showModal();
    choices.firstElementChild.focus({ preventScroll: true });
    dialog.scrollTop = 0;
  }
  return { open };
})();

'use strict';
// The dashboard is served over http://127.0.0.1, so it can't touch Node. This
// is the only bridge: a fixed set of desktop actions, no arbitrary access.
const { contextBridge, ipcRenderer } = require('electron');

// A trusted click or Enter press is the entire SMS approval. Capture the
// visible draft in this isolated world before dashboard handlers run. Neither
// a scripted click nor a later IPC invocation can reuse a different draft.
let intent = null, shareIntent = null, spaceIntent = null, contactIntent = null;
let dragIntent = null, fileIntent = null;
function captureSms(event) {
  intent = null;
  if (!event.isTrusted || event.defaultPrevented || document.hidden) return;
  if (event.type === 'click') {
    if (!event.target?.closest?.('#sms-review:not(:disabled)')) return;
  } else if (event.target?.id !== 'sms-text' || event.key !== 'Enter' || event.shiftKey || event.repeat || event.isComposing) return;
  const field = document.getElementById('sms-text');
  const recipient = document.getElementById('sms-recipient');
  if (!field?.getClientRects().length || !recipient?.getClientRects().length || field.disabled) return;
  intent = { recipient: recipient.textContent, text: field.value, time: performance.now() };
}
if (typeof window !== 'undefined') {
  // Resolve file locations only for the current mouse gesture. A late reply
  // from a disconnected drive must not start a drag after the mouse is up.
  window.addEventListener('dragstart', event => {
    dragIntent = event.isTrusted && !document.hidden && event.target.closest?.('[data-file-drag]') ? performance.now() : null;
  }, true);
  for (const type of ['mousedown', 'mouseup', 'dragend', 'blur']) {
    window.addEventListener(type, () => { dragIntent = null; }, type !== 'blur');
  }
  window.addEventListener('blur', () => { contactIntent = null; fileIntent = null; });
  window.addEventListener('click', captureSms, true);
  window.addEventListener('click', event => {
    shareIntent = null;
    fileIntent = null;
    const file = event.target?.closest?.('button[data-share-via]:not(:disabled)');
    if (event.isTrusted && !event.defaultPrevented && !document.hidden && file?.getClientRects().length &&
        file.closest('dialog#share-files[open]'))
      fileIntent = { action: file.dataset.shareVia, ids: file.dataset.ids, at: performance.now() };
    spaceIntent = null;
    contactIntent = null;
    const office = event.target?.closest?.('#book-office-connect, #book-office-disconnect, #book-office-quick');
    if (event.isTrusted && !event.defaultPrevented && !document.hidden && office?.getClientRects().length && !office.disabled)
      contactIntent = { action:office.id === 'book-office-disconnect' ? 'officeDisconnect' : 'officeConnect', at:performance.now() };
    const save = event.target?.closest?.('#contact-approve:not(:disabled)');
    if (event.isTrusted && !event.defaultPrevented && !document.hidden &&
        save?.getClientRects().length && save.closest('dialog#book-confirm[open]'))
      contactIntent = { action:'apply', token:save.dataset.token, keys:save.dataset.keys, at:performance.now() };
    const auto = event.target?.closest?.('#book-auto:not(:disabled)');
    if (event.isTrusted && !document.hidden && auto?.getClientRects().length && auto.checked)
      contactIntent = { action:'auto', account:auto.dataset.account, at:performance.now() };
    const approve = event.target?.closest?.('#space-approve:not(:disabled)');
    if (event.isTrusted && !document.hidden && approve?.getClientRects().length && approve.closest('dialog[open]'))
      spaceIntent = { token:approve.dataset.token, at:performance.now() };
    const target = event.target?.closest?.('#pc-create:not(:disabled)');
    if (event.isTrusted && !document.hidden && target?.getClientRects().length && target.closest('dialog[open]'))
      shareIntent = { ids: target.dataset.ids, type: target.dataset.type, at: performance.now() };
  }, true);
  window.addEventListener('keydown', captureSms, true);
}

contextBridge.exposeInMainWorld('desktop', {
  available: true,
  onNotification: handler => { ipcRenderer.on('wb:notification', (_event, target) => handler(target)); },
  mcp: (action, input = {}) => ipcRenderer.invoke('wb:mcp', action, input),
  keyphone: (action, input = {}) => ipcRenderer.invoke('wb:keyphone', action, input),
  phoneContacts: (action, input = {}) => ipcRenderer.invoke('wb:phoneContacts', action, input),
  contactBooks: (action, input = {}) => {
    if (action === 'officeConnect' || action === 'officeDisconnect') {
      const click = contactIntent;
      contactIntent = null;
      if (!click || click.action !== action || document.hidden || performance.now() - click.at > 1000)
        return Promise.resolve({error:'Use the ControlGrid OS button in Contacts.'});
    }
    if (action === 'apply' || (action === 'auto' && input.enabled)) {
      const click = contactIntent;
      contactIntent = null;
      if (!click || !input || document.hidden || click.action !== action || performance.now() - click.at > 1000 ||
          (action === 'apply' ? !click.token || click.token !== input.token || click.keys !== JSON.stringify(input.keys)
            : !click.account || click.account !== input.accountId))
        return Promise.resolve({ error: 'Confirm the selected contacts and account on this PC.' });
    }
    return ipcRenderer.invoke('wb:contactBooks', action, input);
  },
  spacePass: (action, token) => {
    if (action === 'start') {
      const click = spaceIntent;
      spaceIntent = null;
      if (!click || !click.token || click.token !== token || performance.now() - click.at > 1000)
        return Promise.resolve({ error: 'Confirm the reviewed batch on this PC.' });
    }
    return ipcRenderer.invoke('wb:spacePass', action, token);
  },
  pcloudLinks: (action, input = {}) => {
    if (action === 'create') {
      const click = shareIntent;
      shareIntent = null;
      if (!click || click.ids !== JSON.stringify(input.ids) || click.type !== input.type || performance.now() - click.at > 1000)
        return Promise.resolve({ error: 'Choose Create link in the desktop app.' });
    }
    return ipcRenderer.invoke('wb:pcloudLinks', action, input);
  },
  sendSms: (recipient, text) => {
    const action = intent;
    intent = null;
    if (!action || action.recipient !== recipient || action.text !== text || performance.now() - action.time > 1000)
      return Promise.resolve({ cancelled: true });
    return ipcRenderer.invoke('wb:sendSms', { recipient, text });
  },
  configureGmail: options => ipcRenderer.invoke('wb:gmailConfigure', options || {}),
  connectDrive: source => ipcRenderer.invoke('wb:driveConnect', source),
  watchFolder: source => ipcRenderer.invoke('wb:watchFolder', source),
  connectGmail: () => ipcRenderer.invoke('wb:gmailConnect'),
  connectGooglePhotos:()=>ipcRenderer.invoke('wb:connectGooglePhotos'),
  chooseGooglePhotos:()=>ipcRenderer.invoke('wb:chooseGooglePhotos'),
  info: () => ipcRenderer.invoke('wb:info'),
  pickFolder: (opts) => ipcRenderer.invoke('wb:pickFolder', opts || {}),
  openPath: (target) => ipcRenderer.invoke('wb:openPath', target),
  showInFolder: (target) => ipcRenderer.invoke('wb:showInFolder', target),
  copyPaths: (targets) => ipcRenderer.invoke('wb:copyPaths', targets),
  copyFileLinks: (targets) => ipcRenderer.invoke('wb:copyFileLinks', targets),
  copyFiles: (targets) => ipcRenderer.invoke('wb:copyFiles', targets),
  onShareProgress: handler => { ipcRenderer.on('wb:shareProgress', (_event, done, total) => handler(done, total)); },
  shareFiles: (action, ids) => {
    const click = fileIntent;
    fileIntent = null;
    if (!click || click.action !== action || click.ids !== JSON.stringify(ids) || document.hidden ||
        performance.now() - click.at > 1000) return Promise.resolve({ cancelled: true });
    return ipcRenderer.invoke('wb:shareFiles', action, ids);
  },
  dragFiles: targets => {
    const started = dragIntent;
    dragIntent = null;
    if (started === null || performance.now() - started > 5000)
      return Promise.resolve({ ok: false, error: 'Drag again, or use Copy for attachment and paste with Ctrl+V.' });
    return ipcRenderer.invoke('wb:dragFiles', targets);
  },
  setStartup: (enabled) => ipcRenderer.invoke('wb:setStartup', !!enabled),
  getStartup: () => ipcRenderer.invoke('wb:getStartup'),
  restart: () => ipcRenderer.invoke('wb:restart'),
  checkUpdates: (quiet) => ipcRenderer.invoke('wb:checkUpdates', !!quiet),
  updateStatus: () => ipcRenderer.invoke('wb:updateStatus'),
  installUpdate: () => ipcRenderer.invoke('wb:installUpdate'),
  quit: () => ipcRenderer.invoke('wb:quit'),
  // The shell imports only the copy it found itself; pass { force: true } to
  // replace an archive that already has something in it.
  migrate: (options) => ipcRenderer.invoke('wb:migrate', options && typeof options === 'object' ? { force: options.force === true } : undefined),
  findOldInstall: () => ipcRenderer.invoke('wb:findOldInstall'),
  setAiKey: (key, provider) => ipcRenderer.invoke('wb:setAiKey', key, provider),
  hasAiKey: () => ipcRenderer.invoke('wb:hasAiKey'),
  setYiddishToolsKey: key => ipcRenderer.invoke('wb:setYiddishToolsKey', key),
  yiddishToolsKeyStatus: () => ipcRenderer.invoke('wb:yiddishToolsKeyStatus'),
  copyDiagnostics: () => ipcRenderer.invoke('wb:copyDiagnostics'),
  onMigrateProgress: (fn) => {
    const handler = (_e, m) => fn(m);
    ipcRenderer.on('wb:migrate-progress', handler);
    return () => ipcRenderer.removeListener('wb:migrate-progress', handler);
  },
});

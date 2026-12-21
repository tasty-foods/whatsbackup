'use strict';
// The dashboard is served over http://127.0.0.1, so it can't touch Node. This
// is the only bridge: a fixed set of desktop actions, no arbitrary access.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  available: true,
  mcp: (action, input = {}) => ipcRenderer.invoke('wb:mcp', action, input),
  keyphone: (action, input = {}) => ipcRenderer.invoke('wb:keyphone', action, input),
  sendSms: (recipient, text) => ipcRenderer.invoke('wb:sendSms', { recipient, text }),
  configureGmail: options => ipcRenderer.invoke('wb:gmailConfigure', options || {}),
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

const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('HandoffPreload', {
  start: () => ipcRenderer.invoke('handoff-start'),
  restart: () => ipcRenderer.invoke('handoff-restart'),
  stop: () => ipcRenderer.invoke('handoff-stop'),
  getQRCode: (url) => ipcRenderer.invoke('handoff-get-qr', url),
  openSaveFolder: () => ipcRenderer.invoke('handoff-open-folder'),
  getTheme: () => ipcRenderer.invoke('handoff-get-theme'),
  closeWindow: () => ipcRenderer.invoke('handoff-close'),
  onStatus: (callback) => {
    ipcRenderer.on('handoff-status', (event, data) => callback(data));
  }
});

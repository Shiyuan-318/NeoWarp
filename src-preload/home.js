const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('HomePreload', {
  getInfo: () => ipcRenderer.sendSync('home-get-info'),
  getTheme: () => ipcRenderer.invoke('home-get-theme'),
  themeApplied: (theme) => ipcRenderer.send('home-theme-applied', theme),
  onThemeChanged: (callback) => {
    ipcRenderer.on('home-theme-changed', (event, data) => callback(data));
  },
  onBrandingChanged: (callback) => {
    ipcRenderer.on('home-branding-changed', (event, data) => callback(data));
  },
  newScratchProject: () => ipcRenderer.invoke('home-new-scratch-project'),
  newExtension: () => ipcRenderer.invoke('home-new-extension'),
  openFromFile: () => ipcRenderer.invoke('home-open-file'),
  openCollabJoin: () => ipcRenderer.invoke('home-open-collab-join'),
  openCollabHostNew: () => ipcRenderer.invoke('home-open-collab-host-new'),
  openCollabHostFromFile: () => ipcRenderer.invoke('home-open-collab-host-file'),
  openImageEditor: () => ipcRenderer.invoke('home-open-image-editor'),
  // 主页内嵌「多设备协同」面板：接收手机上的 sb3 / js
  startHandoff: () => ipcRenderer.invoke('home-handoff-start'),
  restartHandoff: () => ipcRenderer.invoke('home-handoff-restart'),
  stopHandoff: () => ipcRenderer.invoke('home-handoff-stop'),
  getHandoffQRCode: (url) => ipcRenderer.invoke('home-handoff-get-qr', url),
  openHandoffFolder: () => ipcRenderer.invoke('home-handoff-open-folder'),
  onHandoffStatus: (callback) => {
    ipcRenderer.on('home-handoff-status', (event, data) => callback(data));
  },
  openSettings: () => ipcRenderer.invoke('home-open-settings'),
  openSolo: () => ipcRenderer.invoke('home-open-solo'),
  getRecentProjects: () => ipcRenderer.invoke('home-get-recent-projects'),
  openRecentProject: (filePath) => ipcRenderer.invoke('home-open-recent', filePath),
  getAvailableUpdate: () => ipcRenderer.invoke('home-get-available-update'),
  onUpdateAvailable: (callback) => {
    ipcRenderer.on('home-update-available', (event, data) => callback(data));
  },
  onRecentChanged: (callback) => {
    ipcRenderer.on('home-recent-changed', () => callback());
  }
});

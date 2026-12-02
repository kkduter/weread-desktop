const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('recovery', {
  status: () => ipcRenderer.invoke('recovery-status'),
  navigate: action => ipcRenderer.invoke('recovery-navigate', action)
})

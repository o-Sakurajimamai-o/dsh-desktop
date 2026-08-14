'use strict'

// Preload for the splash/boot window only. The main window that hosts the
// harness UI is created without a preload, so nothing here is reachable from
// pages served by the dsh web server.

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('dshBoot', {
  onStatus: (callback) => {
    ipcRenderer.on('boot:status', (_event, payload) => callback(payload))
  },
  retry: () => ipcRenderer.send('boot:retry'),
  openLogs: () => ipcRenderer.send('boot:open-logs'),
  quit: () => ipcRenderer.send('boot:quit'),
})

import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { Desktop, Event } from '@widixo/core/shared/bridge'

const desktop: Desktop = {
  invoke: (tool, args = {}) => ipcRenderer.invoke('command', tool, args),
  drop: (files) =>
    ipcRenderer.invoke(
      'drop',
      files.map((file) => webUtils.getPathForFile(file)),
    ),
  listen: (callback) => {
    const listener = (_: unknown, event: Event) => callback(event)
    ipcRenderer.on('change', listener)
    return () => {
      ipcRenderer.removeListener('change', listener)
    }
  },
  window: (action) => ipcRenderer.send('window', action),
}
contextBridge.exposeInMainWorld('widixo', desktop)

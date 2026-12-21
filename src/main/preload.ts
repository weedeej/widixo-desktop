import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { Desktop, Event } from '@widixo/core/shared/bridge'
import { editorIdle } from '@widixo/core/ui/browser'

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

if (!__WIDIXO_LOCAL__)
  window.addEventListener('focus', () => {
    if (!editorIdle()) return
    void desktop
      .invoke('desktop_check')
      .then((token) => {
        if (token) return desktop.invoke('desktop_apply', { token, idle: editorIdle() })
      })
      .catch(() => {
        // Profile changes replace the renderer and cancel its pending refresh.
      })
  })

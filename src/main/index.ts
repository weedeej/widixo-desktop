import { app, BrowserWindow, ipcMain, protocol, dialog, Menu } from 'electron'
import { join } from 'node:path'
import { existsSync, mkdirSync } from 'node:fs'
import { Store } from './store'
import { Controller } from './controller'
import { addDemo, serveMedia } from './media'
import { desktopHome } from './user-data'

app.setName('Widixo')
const profile = desktopHome(app.getPath('appData'))
mkdirSync(profile, { recursive: true })
app.setPath('userData', profile)
app.setPath('sessionData', profile)
const bundledModel = join(__dirname, 'assets', 'tiny.pt')
if (!process.env.WHISPER_MODEL && !process.env.WHISPER_PYTHON && existsSync(bundledModel))
  process.env.WHISPER_MODEL = bundledModel
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'cutline',
    privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true },
  },
])
if (!app.requestSingleInstanceLock()) app.quit()
else
  void app
    .whenReady()
    .then(start)
    .catch((e) => {
      dialog.showErrorBox('Could not open Widixo', String(e))
      app.quit()
    })

async function start() {
  Menu.setApplicationMenu(null)
  const store = new Store(join(app.getPath('userData'), 'projects'))
  const window = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#111216',
    frame: false,
    show: false,
    title: 'Widixo',
    icon: join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  app.on('second-instance', () => {
    if (window.isMinimized()) window.restore()
    window.focus()
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (e) => e.preventDefault())
  window.webContents.session.setPermissionRequestHandler((_wc, _type, callback) => callback(false))
  protocol.handle('cutline', (request) => serveMedia(store, request))
  const controller = new Controller(store, window)
  window.on('closed', () => controller.dispose())
  app.on('window-all-closed', () => app.quit())
  ipcMain.handle('command', (event, tool, args) => {
    if (event.sender !== window.webContents) throw new Error('Untrusted window')
    return controller.command(tool, args)
  })
  ipcMain.handle('drop', (event, paths) => {
    if (event.sender === window.webContents) return controller.import(paths)
  })
  ipcMain.on('window', (_event, action) => {
    if (action === 'close') window.close()
    if (action === 'minimize') window.minimize()
    if (action === 'maximize') window.isMaximized() ? window.unmaximize() : window.maximize()
  })
  await controller.prune().catch(console.warn)
  if (store.isNew) await addDemo(store, join(__dirname, 'assets', 'demo')).catch(console.warn)
  window.once('ready-to-show', () => window.show())
  await window.loadFile(join(__dirname, 'ui', 'index.html'))
}

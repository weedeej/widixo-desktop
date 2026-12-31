import { app, BrowserWindow, ipcMain, protocol, dialog, Menu } from 'electron'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { openWorkspace } from './workspace'
import { Controller } from './controller'
import { addDemo, serveMedia } from './media'
import { desktopHome } from './user-data'
import { configureMediaTools } from './dependencies/media'
import { Dependencies } from './dependencies/manager'
import { codexExecutable, installCodex } from './codex/install'

app.setName(__WIDIXO_LOCAL__ ? 'Widixo Local' : 'Widixo')
const profile = desktopHome(app.getPath('appData'), process.env, __WIDIXO_LOCAL__)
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
const tools = configureMediaTools(profile)
// Setup runs as the installing user, before publishing the staged files.
// Never open a project, acquire the editor lock or start an account session.
const preparing = process.argv.includes('--prepare-tools')
if (app.isPackaged && tools && (preparing || process.argv.includes('--install-codex'))) {
  void app
    .whenReady()
    .then(async () => {
      if (!preparing) return installCodex()
      await tools.prepare()
      await new Dependencies(profile).prepare('yt-dlp', AbortSignal.timeout(180000))
    })
    .then(
      // Only the interactive installer asks whether to show the optional step.
      () => app.exit(preparing && process.argv.includes('--check-codex') && !codexExecutable() ? 2 : 0),
      () => app.exit(1),
    )
} else if (!app.requestSingleInstanceLock()) app.quit()
else
  void app
    .whenReady()
    .then(start)
    .catch((e) => {
      dialog.showErrorBox('Could not open Widixo', String(e))
      app.quit()
    })

async function start() {
  if (process.platform === 'win32') app.setAppUserModelId(process.execPath)
  Menu.setApplicationMenu(null)
  const env = process.env.WIDIXO_ENV_FILE || join(__dirname, '..', '.env.local')
  if (existsSync(env)) {
    const config = parseEnv(readFileSync(env, 'utf8'))
    const keys = ['WIDIXO_COMPANION_WEB_ORIGIN']
    if (!__WIDIXO_LOCAL__) keys.push('WIDIXO_ACCOUNT_ORIGIN')
    for (const key of keys)
      if (config[key] && process.env[key] === undefined) process.env[key] = config[key]
  }
  const window = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#111216',
    frame: false,
    show: false,
    title: app.getName(),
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
  if (__WIDIXO_LOCAL__) window.on('page-title-updated', (event) => event.preventDefault())
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (e) => e.preventDefault())
  window.webContents.session.setPermissionRequestHandler((_wc, _type, callback) => callback(false))
  const workspace = await openWorkspace(
    profile,
    (store, client) => new Controller(store, window, client),
  )
  protocol.handle('cutline', (request) => serveMedia(workspace.controller.store, request))
  window.on('closed', () => workspace.close())
  app.on('window-all-closed', () => app.quit())
  ipcMain.handle('command', (event, tool, args) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error('Untrusted window')
    return workspace.command(tool, args)
  })
  ipcMain.handle('drop', (event, paths) => {
    if (event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame)
      return workspace.controller.import(paths)
  })
  ipcMain.on('window', (_event, action) => {
    if (action === 'close') window.close()
    if (action === 'minimize') window.minimize()
    if (action === 'maximize') window.isMaximized() ? window.unmaximize() : window.maximize()
  })
  const { store } = workspace.controller
  await workspace.controller.prune().catch(console.warn)
  if (store.isNew && !store.documents) {
    const demo = addDemo(
      store,
      join(__dirname, 'assets', 'demo'),
      () => !window.isDestroyed() && workspace.controller.store === store && !workspace.controller.busy,
    ).catch(console.warn)
    // A fresh portable copy can open immediately while its tools download.
    if (!tools?.needsSetup) await demo
  }
  window.once('ready-to-show', () => window.show())
  await window.loadFile(join(__dirname, 'ui', 'index.html'))
}

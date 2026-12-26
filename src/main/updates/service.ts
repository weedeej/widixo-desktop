import { app, dialog, shell, type BrowserWindow } from 'electron'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstatSync } from 'node:fs'
import { mkdir, mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { UpdateStatus } from '@widixo/core/shared/updates'
import { confirmStartup, DesktopUpdates, installRoot, launcherPath } from './desktop'
import { GitHubUnavailable, GitHubUpdates } from './github'
import { CompanionHostUpdates } from './host'
import { readKey } from './manifests'

// Setup and Portable share a payload. Only Setup installs its uninstaller
// alongside the editor in app/. Never offer a standalone update to Cutline.exe
// when somebody opens the Companion host without its launcher.
export function standalonePackage(executable: string, local: boolean) {
  if (basename(executable).toLowerCase() !== (local ? 'widixo local.exe' : 'widixo.exe')) return
  const dir = dirname(executable)
  const installed =
    basename(dir).toLowerCase() === 'app' &&
    lstatSync(join(dir, 'Uninstall.exe'), { throwIfNoEntry: false })?.isFile()
  return { edition: local ? 'Local' : 'Standard', kind: installed ? 'Setup' : 'Portable' } as const
}

export class UpdateService {
  private version = app?.getVersion() ?? '0.0.0'
  private local = typeof __WIDIXO_LOCAL__ !== 'undefined' && __WIDIXO_LOCAL__
  // The signed Companion host feed contains Standard builds only.
  private home = this.local ? undefined : installRoot(process.execPath, this.version)
  readonly standalone =
    app?.isPackaged && process.platform === 'win32' && !this.home
      ? standalonePackage(process.execPath, this.local)
      : undefined
  private desktop?: Promise<DesktopUpdates | CompanionHostUpdates>
  private github?: Promise<GitHubUpdates>
  private githubRelease() {
    const target = this.standalone
    if (!target) throw new Error('This update requires a standalone Windows installation.')
    return (this.github ??= readKey(join(__dirname, 'web-key.der')).then(
      (key) => new GitHubUpdates(this.version, target.edition, target.kind, key),
    ))
  }

  private release() {
    const home = this.home
    if (!home) throw new Error('Open Widixo through its desktop launcher to update.')
    return (this.desktop ??= readKey(join(__dirname, 'web-key.der')).then(
      (key) =>
        app?.isPackaged
          ? new CompanionHostUpdates(home, this.version, key)
          : new DesktopUpdates(home, this.version, key),
    ))
  }
  async ready() {
    if (!this.home) return
    const boot = process.env.CUTLINE_BOOT_FILE
    delete process.env.CUTLINE_BOOT_FILE
    if (boot) await confirmStartup(this.home, boot)
    const reason = process.env.CUTLINE_ROLLBACK
    delete process.env.CUTLINE_ROLLBACK
    return reason
  }
  async check(window: BrowserWindow, choose: boolean, manual = false): Promise<UpdateStatus> {
    if (this.standalone) {
      const github = this.standalone.kind
      try {
        const feed = await this.githubRelease()
        return { ...(await feed.check(manual)), github }
      } catch (error) {
        return {
          state: error instanceof GitHubUnavailable ? 'offline' : 'invalid',
          current: this.version,
          github,
        }
      }
    }
    if (!this.home) return { state: 'unmanaged', current: this.version }
    const release = await this.release()
    if (choose) {
      const result = await dialog.showOpenDialog(window, {
        title: 'Choose the folder containing cutline-update.json',
        properties: ['openDirectory'],
      })
      if (!result.canceled && result.filePaths[0]) {
        const status = await release.choose(result.filePaths[0])
        if (status) return status
      }
    }
    return release.check(manual)
  }
  async apply(
    version: string,
    signal: AbortSignal,
    progress: (n: number) => void,
    beginRestart: () => void,
  ) {
    if (this.standalone) {
      const feed = await this.githubRelease()
      const portable = this.standalone.kind === 'Portable'
      const root = app.getPath(portable ? 'downloads' : 'temp')
      await mkdir(root, { recursive: true })
      const folder = await mkdtemp(join(root, 'Widixo-'))
      let file: string | undefined
      try {
        file = await feed.download(version, folder, signal, progress)
        signal.throwIfAborted()
        if (portable) {
          shell.showItemInFolder(file)
          return { downloaded: true }
        }
        // Electron waits for this editor to exit before launching Setup. Do
        // not forward editor arguments or run the installer in silent mode.
        beginRestart()
        app.relaunch({ execPath: file, args: [] })
        app.quit()
        return
      } catch (error) {
        if (file) await unlink(file).catch(() => {})
        await rmdir(folder).catch(() => {})
        throw error
      }
    }
    const home = this.home
    if (!home) throw new Error('Open Widixo through its desktop launcher to update.')
    const staged = await (await this.release()).stage(version, signal, progress)
    const launcher = await launcherPath(home)
    signal.throwIfAborted()
    beginRestart()
    const child = spawn(launcher, ['--update', String(process.pid), staged], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: home,
    })
    await once(child, 'spawn')
    child.unref()
    app.quit()
  }
}

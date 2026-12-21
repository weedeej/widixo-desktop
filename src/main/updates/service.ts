import { app, dialog, type BrowserWindow } from 'electron'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import type { UpdateStatus } from '@widixo/core/shared/updates'
import { confirmStartup, DesktopUpdates, installRoot, launcherPath } from './desktop'
import { readKey } from './manifests'

export class UpdateService {
  private version = app?.getVersion() ?? '0.0.0'
  // The signed Companion host feed contains Standard builds only.
  private home =
    typeof __WIDIXO_LOCAL__ !== 'undefined' && __WIDIXO_LOCAL__
      ? undefined
      : installRoot(process.execPath, this.version)
  private desktop?: Promise<DesktopUpdates>
  private release() {
    const home = this.home
    if (!home) throw new Error('Open Widixo through its desktop launcher to update.')
    return (this.desktop ??= readKey(join(__dirname, 'web-key.der')).then(
      (key) => new DesktopUpdates(home, this.version, key),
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
  async check(window: BrowserWindow, choose: boolean): Promise<UpdateStatus> {
    if (!this.home) return { state: 'unmanaged', current: this.version }
    const release = await this.release()
    if (choose) {
      const result = await dialog.showOpenDialog(window, {
        title: 'Choose the folder containing cutline-update.json',
        properties: ['openDirectory'],
      })
      if (!result.canceled && result.filePaths[0]) await release.choose(result.filePaths[0])
    }
    return release.check()
  }
  async stage(version: string, signal: AbortSignal, progress: (n: number) => void) {
    return (await this.release()).stage(version, signal, progress)
  }
  async restart(version: string) {
    const home = this.home
    if (!home) throw new Error('Open Widixo through its desktop launcher to update.')
    const child = spawn(await launcherPath(home), ['--update', String(process.pid), version], {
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

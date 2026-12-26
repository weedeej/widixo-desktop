import { execFile } from 'node:child_process'
import type { KeyObject } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { UpdateStatus } from '@widixo/core/shared/updates'
import { DesktopUpdates } from './desktop'
import { companionRepo, GitHubUnavailable, GitHubUpdates } from './github'

// The host uses the existing launcher and signed version directories even
// when the distribution comes from GitHub. Never launch the downloaded EXE.
export class CompanionHostUpdates {
  private local: DesktopUpdates
  private localOffer?: string

  constructor(
    home: string,
    private version: string,
    key: KeyObject,
    private remote = new GitHubUpdates(version, 'Standard', 'Kit', key),
  ) {
    this.local = new DesktopUpdates(home, version, key)
  }

  private async checkFolder() {
    const status = await this.local.check()
    this.localOffer = status.state === 'available' ? status.latest : undefined
    return status
  }

  async choose(folder: string) {
    await this.local.choose(folder)
    return this.checkFolder()
  }

  async check(refresh = false): Promise<UpdateStatus> {
    this.localOffer = undefined
    const folder = 'https://github.com/' + companionRepo + '/releases/latest'
    try {
      return { ...(await this.remote.check(refresh)), folder }
    } catch (error) {
      // A bad signature must never redirect an update to another source.
      if (!(error instanceof GitHubUnavailable))
        return { state: 'invalid', current: this.version, folder }
      const local = await this.checkFolder()
      return local.state === 'available' ? local : { state: 'offline', current: this.version, folder }
    }
  }

  async stage(version: string, signal: AbortSignal, progress: (n: number) => void) {
    if (version === this.localOffer) return this.local.stage(version, signal, progress)
    const dir = await mkdtemp(join(tmpdir(), 'Widixo-kit-'))
    try {
      // download() rechecks the tag, signed ZIP digest and exact byte count.
      const zip = await this.remote.download(version, dir, signal, (n) => progress(n / 2))
      const host = 'Widixo-Host-' + version
      const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      await promisify(execFile)(
        tar,
        ['-xf', zip, '-C', dir, host + '/cutline-update.json', host + '/versions/' + version],
        { windowsHide: true, signal },
      )
      // Recheck the inner signed inventory and each file before switching.
      return await this.local.stage(version, signal, (n) => progress((1 + n) / 2), join(dir, host))
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}

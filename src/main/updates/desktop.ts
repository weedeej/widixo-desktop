import { createHash, randomUUID, type KeyObject } from 'node:crypto'
import { createReadStream, constants } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { desktopManifest, newer, signedFile, signedHostName, type DesktopManifest } from './manifests'
import { legacyProduct } from '../user-data'
import type { UpdateStatus } from '@widixo/core/shared/updates'

const marker = '.cutline-release.json'
type FileInfo = DesktopManifest['files'][number]
type Source = { manifest: DesktopManifest; bytes: Buffer; dir: string }
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
async function exists(path: string) {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (missing(error)) return false
    throw error
  }
}
async function regularDir(dir: string) {
  const info = await lstat(dir)
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error('Use a local Widixo installation without linked directories.')
}
async function matches(file: string, entry: FileInfo, signal: AbortSignal) {
  const info = await lstat(file)
  if (!info.isFile() || info.size !== entry.size) return false
  const hash = createHash('sha256')
  for await (const data of createReadStream(file, { signal })) hash.update(data)
  return hash.digest('hex') === entry.sha256
}
async function source(folder: string, key: KeyObject): Promise<Source> {
  const { bytes, body } = await signedFile(join(folder, 'cutline-update.json'), key)
  const manifest = desktopManifest.parse(body)
  // Either the parent release folder, or a single extracted distribution.
  for (const product of ['Widixo', legacyProduct]) {
    const dir = join(folder, product + '-Host-' + manifest.version, 'versions', manifest.version)
    if (await exists(dir)) return { manifest, bytes, dir }
  }
  return { manifest, bytes, dir: join(folder, 'versions', manifest.version) }
}
async function localIndex(current: string, key: KeyObject) {
  try {
    const { body } = await signedFile(join(current, marker), key)
    const { files } = desktopManifest.parse(body)
    return new Map(files.map((entry) => [entry.sha256, entry.path]))
  } catch {
    return new Map<string, string>()
  }
}

// The running version is immutable. A staging folder is only made visible
// when the entire candidate has been verified. The launcher verifies it
// again after the old process exits and owns the active version pointer.
export class DesktopUpdates {
  constructor(
    readonly home: string,
    readonly version: string,
    private key: KeyObject,
  ) {}
  private get current() {
    return join(this.home, 'versions', this.version)
  }
  private get config() {
    return join(this.home, 'updates.json')
  }
  private async folder() {
    try {
      const dir = JSON.parse(await readFile(this.config, 'utf8')).folder
      if (typeof dir === 'string' && isAbsolute(dir)) return dir
    } catch {}
    return dirname(this.home)
  }
  async choose(folder: string) {
    const selected = resolve(folder)
    await source(selected, this.key)
    const tmp = this.config + '.' + randomUUID()
    await writeFile(tmp, JSON.stringify({ folder: selected }), { flag: 'wx' })
    await rename(tmp, this.config)
  }
  async check(): Promise<UpdateStatus> {
    const folder = await this.folder()
    const base = { current: this.version, folder }
    if (!(await exists(join(folder, 'cutline-update.json')))) return { ...base, state: 'no-feed' }
    const { manifest, dir } = await source(folder, this.key)
    if (!newer(manifest.version, this.version)) return { ...base, state: 'current' }
    if (!(await exists(join(dir, signedHostName))))
      throw new Error(
        'The release folder is incomplete. Wait for the build to finish or choose the folder again.',
      )
    const known = await localIndex(this.current, this.key)
    const bytes = manifest.files.reduce((n, f) => (known.has(f.sha256) ? n : n + f.size), 0)
    return { ...base, state: 'available', latest: manifest.version, bytes }
  }
  async stage(requested: string, signal: AbortSignal, progress: (n: number) => void, folder?: string) {
    const { manifest, dir, bytes } = await source(folder ?? (await this.folder()), this.key)
    if (manifest.version !== requested || !newer(manifest.version, this.version))
      throw new Error('The available version changed. Check for updates again.')
    const versions = join(this.home, 'versions')
    const target = join(versions, requested)
    await regularDir(versions)
    const present = await exists(target)
    if (present) {
      await regularDir(target)
      const contents = await readFile(join(target, marker))
      if (!contents.equals(bytes))
        throw new Error('Another build already uses that version. Choose a newer release.')
    }
    const known = await localIndex(this.current, this.key)
    const stage = present ? target : await mkdtemp(join(versions, '.install-'))
    const size = manifest.files.reduce((n, f) => n + f.size, 0)
    let done = 0
    try {
      for (const file of manifest.files) {
        signal.throwIfAborted()
        const dest = join(stage, file.path)
        if (!present) {
          await mkdir(dirname(dest), { recursive: true })
          const existing = known.get(file.sha256)
          const local = existing && join(this.current, existing)
          // Fetch only changed bytes from the distribution. Clone locally
          // where supported and retain a separate, recoverable previous copy.
          const useLocal = local && (await matches(local, file, signal).catch(() => false))
          signal.throwIfAborted()
          const from = useLocal ? local : join(dir, file.path)
          await copyFile(from, dest, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
        }
        if (!(await matches(dest, file, signal)))
          throw new Error('The new host failed file verification. The current version is unchanged.')
        done += file.size
        progress(done / Math.max(1, size))
      }
      if (!present) {
        await writeFile(join(stage, marker), bytes, { flag: 'wx' })
        signal.throwIfAborted()
        await rename(stage, target)
      }
      return requested
    } catch (error) {
      if (!present) await rm(stage, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
      throw error
    }
  }
}
export function installRoot(executable: string, version: string, env: NodeJS.ProcessEnv = process.env) {
  const root = env.CUTLINE_INSTALL_DIR
  if (!root || !isAbsolute(root) || env.CUTLINE_ACTIVE_VERSION !== version) return
  if (relative(executable, join(root, 'versions', version, signedHostName)) !== '') return
  return root
}

export async function launcherPath(home: string) {
  // Signed version updates never replace the outer launcher on existing installs.
  const current = join(home, 'Widixo.exe')
  return (await exists(current)) ? current : join(home, signedHostName)
}

export async function confirmStartup(home: string, file?: string) {
  if (!file || dirname(file) !== home || !/^\.boot-[0-9a-f]{32}$/.test(basename(file))) return
  await writeFile(file, 'ready', { flag: 'wx', flush: true })
}

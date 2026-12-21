import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { release, type Dependency, type Release } from './registry'
import { sha256, verified } from './verification'

const selection = z.strictObject({
  path: z.string().refine(isAbsolute),
  size: z.int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
})
const settings = 'selected.json'

export async function downloadVerified(file: Release, destination: string, signal: AbortSignal) {
  const response = await fetch(file.url, { signal })
  const length = response.headers.get('content-length')
  if (!response.ok || !response.body || (length !== null && Number(length) !== file.size)) {
    await response.body?.cancel()
    throw new Error('Unexpected download response')
  }
  const reader = response.body.getReader()
  const output = await open(destination, 'wx', 0o700)
  let size = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > file.size) throw new Error('Download exceeds release size')
      await output.writeFile(value, { signal })
    }
  } finally {
    await reader.cancel().catch(() => {})
    await output.close()
  }
  if (!(await verified(destination, file, signal))) throw new Error('Checksum mismatch')
}

export class Dependencies {
  constructor(
    private readonly dataRoot: string,
    private readonly lookup = release,
    private readonly cacheRoot = dataRoot,
  ) {}

  private folder(name: Dependency) {
    return join(this.dataRoot, 'tools', name)
  }

  // The selection is local to this desktop. Neither project files nor
  // assistant/tool arguments can supply a path to execute.
  private async override(name: Dependency) {
    const json = await readFile(join(this.folder(name), settings), 'utf8').catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      },
    )
    if (json === undefined) return
    try {
      return selection.parse(JSON.parse(json))
    } catch {
      throw new Error('Reset ' + name + ' in Settings → Local processing.')
    }
  }

  async selected(name: Dependency) {
    return (await this.override(name))?.path ?? ''
  }

  async select(name: Dependency, path: string | undefined, signal: AbortSignal) {
    const folder = this.folder(name)
    const config = join(folder, settings)
    signal.throwIfAborted()
    if (!path) return rm(config, { force: true })
    const target = await realpath(path)
    const file = await stat(target)
    if (!file.isFile() || !file.size || file.size > 256 * 1024 * 1024)
      throw new Error('Choose an installed ' + name + ' executable.')
    const override = { path: target, size: file.size, sha256: await sha256(target, signal) }
    await mkdir(folder, { recursive: true })
    const temp = config + '.' + randomUUID()
    try {
      await writeFile(temp, JSON.stringify(override), { flag: 'wx', mode: 0o600, signal })
      signal.throwIfAborted()
      await rename(temp, config)
    } finally {
      await rm(temp, { force: true })
    }
  }

  async ensure(name: Dependency, signal: AbortSignal) {
    signal.throwIfAborted()
    const custom = await this.override(name)
    if (custom) {
      if (await verified(custom.path, custom, signal)) return custom.path
      throw new Error(
        'Your ' +
          name +
          ' changed or is missing. Choose it again or reset it in Settings → Local processing.',
      )
    }
    return this.prepare(name, signal)
  }

  // Setup only provisions the pinned release. A stale user override can
  // still be corrected in Settings after the application has been installed.
  async prepare(name: Dependency, signal: AbortSignal) {
    signal.throwIfAborted()
    const file = this.lookup(name)
    // Setup prepares one verified copy for the OS user. A manually selected
    // executable stays private to its Widixo account and always takes priority.
    const folder = join(this.cacheRoot, 'tools', name, file.version)
    const target = join(folder, file.filename)
    if (await verified(target, file, signal)) return target
    if (this.cacheRoot !== this.dataRoot) {
      const previous = join(this.folder(name), file.version, file.filename)
      if (await verified(previous, file, signal)) return previous
    }
    await mkdir(folder, { recursive: true })
    // Only verified complete files get an executable name. Separate partials
    // let callers cancel without deleting each other's downloads.
    const temp = join(folder, randomUUID() + '.part')
    try {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(180000)])
      await downloadVerified(file, temp, timeout)
      timeout.throwIfAborted()
      try {
        await rename(temp, target)
      } catch (error) {
        // Another caller may have installed and started it on Windows.
        if (!(await verified(target, file, signal))) throw error
      }
      signal.throwIfAborted()
      return target
    } catch (error) {
      signal.throwIfAborted()
      throw new Error(
        'Could not download and verify ' +
          name +
          '. Check your connection or choose an installed copy in Settings → Local processing.',
        { cause: error },
      )
    } finally {
      await rm(temp, { force: true })
    }
  }
}

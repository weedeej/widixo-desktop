import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
  libraryRequirementSchema,
  type LibraryItem,
  type LibrarySearchResult,
} from '@widixo/core/shared/extensions'
import { npmArgs, programs, runHost } from '../workshop/host'

// The bundler provides these singletons. An extension cannot replace them.
const pinned = new Set([
  'react',
  'react-dom',
  'remotion',
  '@remotion/studio',
  '@remotion/bundler',
  '@remotion/renderer',
])
export const libraryName = libraryRequirementSchema.shape.name
  .refine((name) => !pinned.has(name), 'This package is managed by the Remotion workspace.')
  .refine(
    (name) => !name.split('/').some((part) => /[.]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)),
    'Choose a package with a valid folder name.',
  )
export const libraryVersion = libraryRequirementSchema.shape.version
export const versionsError = 'Could not load versions. Check the npm package name and try again.'
const metadata = z.object({ name: libraryName, version: libraryVersion })
const result = metadata.extend({ description: z.string().optional() })
const catalog = z.array(metadata.strict().extend({ enabled: z.boolean(), folder: z.uuid() }))
type Entry = z.infer<typeof catalog>[number]

function item({ name, version, enabled }: Entry): LibraryItem {
  return { name, version, enabled }
}

async function registryJson(url: URL, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { signal, redirect: 'error' })
  if (response.ok) return response.json()
  await response.body?.cancel()
  throw new Error('Could not reach npm.')
}

async function searchRegistry(query: string, signal: AbortSignal): Promise<LibrarySearchResult[]> {
  const url = new URL('https://registry.npmjs.org/-/v1/search')
  url.searchParams.set('text', query)
  const { objects } = z
    .object({ objects: z.array(z.object({ package: z.unknown() })) })
    .parse(await registryJson(url, signal))
  return objects.flatMap((entry) => {
    const parsed = result.safeParse(entry.package)
    return parsed.success ? [parsed.data] : []
  })
}

async function exactPackage(query: string, signal: AbortSignal) {
  const separator = query.lastIndexOf('@')
  const name = separator > 0 ? query.slice(0, separator) : query
  const version = separator > 0 ? query.slice(separator + 1) : undefined
  if (
    !libraryName.safeParse(name).success ||
    (version !== undefined && !libraryVersion.safeParse(version).success)
  )
    return
  const url = new URL(
    'https://registry.npmjs.org/' + encodeURIComponent(name) + '/' + (version ?? 'latest'),
  )
  const entry = result.parse(await registryJson(url, signal))
  if (entry.name === name && (!version || entry.version === version)) return entry
}

// Packages live outside all projects and the pinned runtime. Each revision has
// its own npm dependency tree and becomes visible only after a catalog swap.
export class LibraryRegistry {
  private readonly base: string
  private readonly index: string
  private queue = Promise.resolve()
  constructor(root: string) {
    this.base = join(root, 'ui-libraries')
    this.index = join(this.base, 'library.json')
  }

  async search(query: string, signal: AbortSignal): Promise<LibrarySearchResult[]> {
    signal.throwIfAborted()
    const text = query.trim()
    if (!text) return []
    // Exact metadata is independent of npm's ranked index and its rate limit.
    const request = AbortSignal.any([signal, AbortSignal.timeout(20000)])
    const [exact, results] = await Promise.all([
      exactPackage(text, request).catch(() => undefined),
      searchRegistry(text, request).catch(() => undefined),
    ])
    signal.throwIfAborted()
    if (exact) return [exact, ...(results ?? []).filter((entry) => entry.name !== exact.name)]
    if (!results) throw new Error('Could not search npm. Check the desktop connection and try again.')
    return results
  }

  async versions(name: string, signal: AbortSignal): Promise<string[]> {
    signal.throwIfAborted()
    const url = new URL('https://registry.npmjs.org/' + encodeURIComponent(libraryName.parse(name)))
    const request = AbortSignal.any([signal, AbortSignal.timeout(20000)])
    try {
      const pack = z
        .object({
          name: z.literal(name),
          versions: z.record(z.string(), z.unknown()),
          'dist-tags': z.object({ latest: z.string().optional() }).optional(),
          time: z.record(z.string(), z.unknown()).optional(),
        })
        .parse(await registryJson(url, request))
      const latest = pack['dist-tags']?.latest
      // npm's latest tag may deliberately point to a stable release older
      // than a prerelease. Keep it first, then use publication order.
      const versions = Object.entries(pack.versions)
        .reverse()
        .flatMap(([version, entry]) => {
          const parsed = metadata.safeParse(entry)
          if (!parsed.success || parsed.data.name !== name || parsed.data.version !== version) return []
          const date = pack.time?.[version]
          return [{ version, published: typeof date === 'string' ? Date.parse(date) || 0 : 0 }]
        })
      if (!versions.length) throw new Error(versionsError)
      return versions
        .sort(
          (a, b) =>
            Number(b.version === latest) - Number(a.version === latest) || b.published - a.published,
        )
        .map(({ version }) => version)
    } catch {
      signal.throwIfAborted()
      throw new Error(versionsError)
    }
  }

  private async load() {
    try {
      if (!(await lstat(this.base)).isDirectory() || !(await lstat(this.index)).isFile())
        throw new Error()
      return catalog.parse(JSON.parse(await readFile(this.index, 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new Error('Could not read the desktop UI library catalog.')
    }
  }

  async list() {
    await this.queue
    return (await this.load()).map(item)
  }

  // Only the host renderer sees paths. Name, version and enabled are the
  // complete public record returned to the editor, assistant and companions.
  async imports() {
    await this.queue
    const entries = (await this.load()).filter((entry) => entry.enabled)
    // A damaged package should only prevent renders that actually import it.
    return Promise.all(
      entries.map(async (entry) => ({
        name: entry.name,
        version: entry.version,
        root: await this.check(entry).catch(() => null),
      })),
    )
  }

  private async check({ folder, name, version }: Entry) {
    const root = join(await realpath(this.base), folder)
    const file = join(root, 'node_modules', name, 'package.json')
    try {
      if ((await realpath(file)) !== file) throw new Error()
      const data = metadata.parse(JSON.parse(await readFile(file, 'utf8')))
      if (data.name !== name || data.version !== version) throw new Error()
      return root
    } catch {
      throw new Error('Reinstall ' + name + '@' + version + ' in UI Libraries.')
    }
  }

  private change<T>(signal: AbortSignal, edit: (items: Entry[]) => Promise<T>) {
    const task = this.queue.then(async () => {
      signal.throwIfAborted()
      await mkdir(this.base, { recursive: true })
      const items = await this.load()
      const before = new Set(items.map(({ folder }) => folder))
      const temporary = this.index + '.' + randomUUID()
      const discard = (folder: string) =>
        rm(join(this.base, folder), { recursive: true, force: true, maxRetries: 4 })
      let value: T
      try {
        value = await edit(items)
        await writeFile(temporary, JSON.stringify(items), { flag: 'wx', flush: true, signal })
        signal.throwIfAborted()
        await rename(temporary, this.index)
      } catch (error) {
        await rm(temporary, { force: true })
        for (const { folder } of items) if (!before.has(folder)) await discard(folder)
        throw error
      }
      for (const folder of before)
        if (!items.some((entry) => entry.folder === folder)) await discard(folder)
      return value
    })
    this.queue = task.then(
      () => {},
      () => {},
    )
    return task
  }

  async install(name: string, version: string, signal: AbortSignal) {
    const spec = metadata.parse({ name, version })
    return this.change(signal, async (items) => {
      const { node, npm } = programs()
      if (!npm) throw new Error('Install Node.js with npm on the desktop, then restart Widixo.')
      const index = items.findIndex((entry) => entry.name === spec.name)
      const entry = { ...spec, enabled: items[index]?.enabled ?? true, folder: randomUUID() }
      const cwd = join(this.base, entry.folder)
      await mkdir(cwd)
      items.splice(index < 0 ? items.length : index, 1, entry)
      const home = await mkdtemp(join(this.base, 'install-'))
      try {
        await writeFile(
          join(cwd, 'package.json'),
          JSON.stringify({ private: true, dependencies: { [spec.name]: spec.version } }),
          { flag: 'wx' },
        )
        await runHost(node, [npm, 'install', ...npmArgs, '--no-bin-links'], { cwd, home, signal }).catch(
          () => {
            signal.throwIfAborted()
            throw new Error(
              'Could not install ' +
                spec.name +
                '@' +
                spec.version +
                '. Check the version and the desktop connection to npm.',
            )
          },
        )
        await this.check(entry)
        return item(entry)
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 4 })
      }
    })
  }

  async toggle(name: string, enabled: boolean, signal: AbortSignal) {
    return this.change(signal, async (items) => {
      const entry = items.find((entry) => entry.name === name)
      if (!entry) throw new Error('This UI library is no longer installed.')
      if (enabled) await this.check(entry)
      entry.enabled = enabled
      return item(entry)
    })
  }

  async remove(name: string, signal: AbortSignal) {
    return this.change(signal, async (items) => {
      const index = items.findIndex((entry) => entry.name === name)
      if (index < 0) throw new Error('This UI library is no longer installed.')
      items.splice(index, 1)
    })
  }
}

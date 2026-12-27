import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { parseDocument } from 'yaml'
import { z } from 'zod'
import type { SkillItem } from '@widixo/core/shared/extensions'
import { downloadSkillPackage, readMarkdown, skillLimit, unpackSkill } from './skill-package'

const assets = process.versions.electron
  ? join(__dirname, 'assets')
  : resolve(__dirname, '../../../assets')
const guides = join(assets, 'reference')
const builtins = join(assets, 'skills')
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const catalog = z.strictObject({
  items: z.array(
    z.strictObject({
      id: z.uuid(),
      source: z.enum(['installed', 'custom']),
      name: z.string().max(64).regex(slug),
      description: z.string().min(1).max(1024),
      file: z.uuid(),
      category: z.string().max(48).optional(),
      archive: z.string().length(64).optional(),
      references: z.boolean().optional(),
    }),
  ),
  disabled: z.array(z.string()),
})
type Catalog = z.infer<typeof catalog>
export interface SkillGuide {
  name: string
  description: string
  content: string
  packageId?: string
  references?: Record<string, string>
}

function skillName(name: string) {
  const result = name
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '-')
  if (!slug.test(result) || result.length > 64)
    throw new Error('Use letters a–z, numbers and dashes for a skill name of up to 64 characters.')
  return result
}

function instructions(text: string) {
  if (Buffer.byteLength(text) > skillLimit) throw new Error('Keep each skill under 64 KiB.')
  if (!text.trim() || text.includes('\0'))
    throw new Error('Add readable Markdown instructions to this skill.')
  return text.trim()
}

function categoryName(category: string | undefined, source: 'custom' | 'installed') {
  const value = category?.trim().replace(/\s+/g, ' ')
  if (!value) return source === 'custom' ? 'Personal' : 'Installed'
  if (value.length > 48 || /[\p{C}]/u.test(value))
    throw new Error('Use up to 48 characters for the category.')
  return value
}

function describe(description: string) {
  const value = description.trim().replace(/\s+/g, ' ')
  if (!value || value.length > 1024)
    throw new Error('Describe when to use this skill in 1–1,024 characters.')
  return value
}

// Extract only the display fields here. The package runtime receives the original
// SKILL.md separately. Importing standalone Markdown never enables executable files.
function imported(text: string, filename: string) {
  let name: string | undefined
  let description: string | undefined
  if (/^---[ \t]*\n/.test(text)) {
    const block = text.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/)
    if (!block) throw new Error('Close the skill header with a line containing three dashes.')
    const header = parseDocument(block[1], { schema: 'failsafe', prettyErrors: false })
    if (header.errors.length || header.warnings.length)
      throw new Error('Check the YAML skill header. Quote values that contain a colon.')
    name = header.get('name') as string | undefined
    description = header.get('description') as string | undefined
    if (
      (name !== undefined && typeof name !== 'string') ||
      (description !== undefined && typeof description !== 'string')
    )
      throw new Error('Use text for the skill name and description.')
    text = text.slice(block[0].length)
  }
  const heading = text.match(/^#\s+(.+)/m)?.[1].trim()
  const title = filename.toLowerCase() === 'skill.md' ? heading : filename.slice(0, -3)
  return {
    name: name ?? title?.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '') ?? '',
    description: description ?? heading ?? 'Imported Markdown instructions',
    content: text,
  }
}

// Read only the heading for the picker. The complete guide is read only
// when needed for an edit, independently of the offline docs search.
async function bundled(directory: string, category: 'Remotion' | 'Media') {
  const remotion = category === 'Remotion'
  const files = (await readdir(directory, { withFileTypes: true })).filter(
    (f) => f.isFile() && /^[a-z0-9-]+\.md$/.test(f.name),
  )
  return Promise.all(
    files.map(async ({ name: file }) => {
      const topic = file.slice(0, -3)
      const name = !remotion || topic.startsWith('remotion-') ? topic : 'remotion-' + topic
      const handle = await open(join(directory, file), 'r')
      try {
        const { buffer, bytesRead } = await handle.read({ length: 256 })
        const description = buffer
          .toString('utf8', 0, bytesRead)
          .split('\n', 1)[0]
          .replace(/^# /, '')
          .trim()
        return {
          id: (remotion ? 'bundled:' : 'builtin:') + topic,
          name,
          category,
          description,
          source: 'bundled' as const,
        }
      } finally {
        await handle.close()
      }
    }),
  )
}
let bundledSkills: ReturnType<typeof bundled> | undefined

export class SkillLibrary {
  private readonly directory: string
  private readonly index: string
  private readonly active = new Map<string, AbortController>()

  signal(id: string) {
    let controller = this.active.get(id)
    if (!controller) {
      controller = new AbortController()
      this.active.set(id, controller)
    }
    return controller.signal
  }

  private queue = Promise.resolve()
  constructor(
    root: string,
    private readonly download = downloadSkillPackage,
  ) {
    this.directory = join(root, 'skills')
    this.index = join(this.directory, 'library.json')
  }

  private async load(): Promise<Catalog> {
    await mkdir(this.directory, { recursive: true })
    if (!(await lstat(this.directory)).isDirectory())
      throw new Error('Choose a skills folder without a directory link.')
    try {
      if (!(await lstat(this.index)).isFile()) throw new Error()
      return catalog.parse(JSON.parse(await readFile(this.index, 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { items: [], disabled: [] }
      throw new Error('The saved skill list could not be read. Restore the skills folder from a backup.')
    }
  }

  private async entries(data: Catalog): Promise<SkillItem[]> {
    const local = data.items.map(({ file, references, archive, ...item }) => ({
      ...item,
      category: categoryName(item.category, item.source),
    }))
    const stock = await (bundledSkills ??= Promise.all([
      bundled(builtins, 'Media'),
      bundled(guides, 'Remotion'),
    ]).then((lists) => lists.flat()))
    return [...local, ...stock].map((item) => ({
      ...item,
      enabled: !data.disabled.includes(item.id),
    }))
  }

  async list() {
    await this.queue
    return this.entries(await this.load())
  }

  private async lookup(data: Catalog, id: string) {
    const item = (await this.entries(data)).find((item) => item.id === id)
    if (!item) throw new Error('This skill is unavailable. Select a skill from the current list.')
    return item
  }

  // One writer at a time. A fresh body and an atomic catalog swap keep a
  // failed save from changing the last usable version of the skill.
  private change<T>(edit: (data: Catalog) => Promise<T>, signal?: AbortSignal) {
    const operation = this.queue.then(async () => {
      const data = await this.load()
      const before = data.items.map((item) => item.file)
      const temp = this.index + '.' + randomUUID()
      const discard = async (id: string) => {
        await unlink(join(this.directory, id + '.md')).catch(() => {})
        await unlink(join(this.directory, id + '.package.json')).catch(() => {})
        await unlink(join(this.directory, id + '.refs.json')).catch(() => {})
      }
      let result: T
      try {
        result = await edit(data)
        await writeFile(temp, JSON.stringify(data), { flag: 'wx', flush: true })
        signal?.throwIfAborted()
        await rename(temp, this.index)
      } catch (error) {
        await unlink(temp).catch(() => {})
        for (const { file } of data.items) if (!before.includes(file)) await discard(file)
        throw error
      }
      for (const [id, controller] of this.active) {
        if (
          data.disabled.includes(id) ||
          !data.items.some((item) => item.id === id && before.includes(item.file))
        ) {
          this.active.delete(id)
          controller.abort()
        }
      }
      for (const id of before) if (!data.items.some((item) => item.file === id)) await discard(id)
      return result
    })
    this.queue = operation.then(
      () => {},
      () => {},
    )
    return operation
  }

  async install(file: string) {
    const filename = basename(file)
    if (
      !isAbsolute(file) ||
      filename.startsWith('.') ||
      extname(file).toLowerCase() !== '.md' ||
      file.split(/[\\/]/).includes('..') ||
      filename.includes(':')
    )
      throw new Error('Choose a visible SKILL.md or Markdown file.')
    const raw = await readMarkdown(file).catch((error) => {
      if ((error as NodeJS.ErrnoException).code || error instanceof TypeError)
        throw new Error('Choose a readable UTF-8 Markdown file.')
      throw error
    })
    const skill = imported(raw, filename)
    return this.store('installed', skill.name, skill.description, skill.content)
  }

  async save(name: string, description: string, content: string, id?: string, category?: string) {
    return this.store('custom', name, description, content, id, category)
  }

  private store(
    source: 'custom' | 'installed',
    name: string,
    description: string,
    content: string,
    editId?: string,
    category?: string,
  ) {
    return this.change(async (data) => {
      const id = editId ?? randomUUID()
      name = skillName(name)
      description = describe(description)
      const body = instructions(content)
      const existing = data.items.find((item) => item.id === id)
      if (editId !== undefined && existing?.source !== 'custom')
        throw new Error('Choose an existing custom skill to edit.')
      if ((await this.entries(data)).some((item) => item.name === name && item.id !== id))
        throw new Error(
          'This skill name is already taken. Choose another name or edit the existing skill.',
        )
      const group = categoryName(category ?? existing?.category, source)
      const item = { id, name, description, source, file: randomUUID(), category: group }
      if (existing) Object.assign(existing, item)
      else data.items.push(item)
      await writeFile(join(this.directory, item.file + '.md'), body, { flag: 'wx', flush: true })
      return { id, name, description, source, enabled: !data.disabled.includes(id), category: group }
    })
  }

  async installPackage(input: string, signal: AbortSignal, category?: string) {
    const group = categoryName(category, 'installed')
    const skills = await this.download(input, signal)
    return this.change(async (data) => {
      const names = new Set((await this.entries(data)).map((item) => item.name))
      const installed: string[] = []
      const skipped: string[] = []
      for (const { text, folder, references, files } of skills) {
        signal.throwIfAborted()
        let name: string, description: string, body: string
        try {
          const raw = imported(text, 'SKILL.md')
          name = skillName(raw.name || folder)
          description = describe(raw.description)
          body = instructions(raw.content)
        } catch (error) {
          if (skills.length === 1) throw error
          skipped.push(folder)
          continue
        }
        if (names.has(name)) {
          skipped.push(name)
          continue
        }
        const file = randomUUID()
        const archive =
          files && JSON.stringify(Array.from(files, ([path, bytes]) => [path, bytes.toString('base64')]))
        if (archive) unpackSkill(archive)
        const hasFiles = Object.keys(references).length > 0
        data.items.push({
          id: randomUUID(),
          source: 'installed',
          file,
          name,
          description,
          category: group,
          archive: archive && createHash('sha256').update(archive).digest('hex'),
          references: hasFiles,
        })
        await writeFile(join(this.directory, file + '.md'), body, { flag: 'wx', flush: true })
        if (archive)
          await writeFile(join(this.directory, file + '.package.json'), archive, {
            flag: 'wx',
            flush: true,
          })
        if (hasFiles)
          await writeFile(join(this.directory, file + '.refs.json'), JSON.stringify(references), {
            flag: 'wx',
            flush: true,
          })
        names.add(name)
        installed.push(name)
      }
      signal.throwIfAborted()
      return { installed, skipped }
    }, signal)
  }

  async setCategory(id: string, category: string) {
    return this.change(async (data) => {
      const item = data.items.find((entry) => entry.id === id)
      if (!item) throw new Error('Select a saved or installed skill to change its category.')
      item.category = categoryName(category, item.source)
    })
  }

  async setEnabled(id: string, enabled: boolean) {
    return this.change(async (data) => {
      await this.lookup(data, id)
      data.disabled = data.disabled.filter((item) => item !== id)
      if (!enabled) data.disabled.push(id)
    })
  }

  async remove(id: string) {
    return this.change(async (data) => {
      if ((await this.lookup(data, id)).source === 'bundled')
        throw new Error('Turn off a bundled skill to hide it.')
      data.items = data.items.filter((item) => item.id !== id)
      data.disabled = data.disabled.filter((item) => item !== id)
    })
  }

  async readPackage(id: string) {
    await this.queue
    const data = await this.load()
    const item = data.items.find((entry) => entry.id === id)
    if (!item?.archive || item.source !== 'installed') throw new Error('Skill package unavailable.')
    if (data.disabled.includes(id)) throw new Error('Enable this skill in Settings before using it.')
    const signal = this.signal(id)
    // Allow for base64 expansion and escaped filenames.
    const raw = await readMarkdown(join(this.directory, item.file + '.package.json'), 2 * 24 * 1024 ** 2)
    signal.throwIfAborted()
    if (createHash('sha256').update(raw).digest('hex') !== item.archive)
      throw new Error('Skill package changed. Install it again.')
    return { name: item.name, files: unpackSkill(raw) }
  }

  async read(id: string) {
    return this.inspect(id, true)
  }

  async inspect(id: string, requireEnabled = false): Promise<SkillGuide> {
    await this.queue
    const data = await this.load()
    const item = await this.lookup(data, id)
    if (requireEnabled && !item.enabled)
      throw new Error('Enable this skill in Settings before using it.')
    const local = data.items.find((entry) => entry.id === item.id)
    const path = local
      ? join(this.directory, local.file + '.md')
      : join(item.id.startsWith('builtin:') ? builtins : guides, item.id.split(':')[1] + '.md')
    const content = await readMarkdown(path).catch(() => {
      throw new Error('Could not open this skill. Restore its Markdown file or install it again.')
    })
    const result = {
      name: item.name,
      description: item.description,
      content,
      ...(local?.archive && { packageId: id }),
    }
    if (!local?.references) return result
    const docs = await readMarkdown(join(this.directory, local.file + '.refs.json'), 12 * 1024 ** 2)
    const references = z.record(z.string(), z.string()).parse(JSON.parse(docs))
    return { ...result, references }
  }
}

import { z } from 'zod'
import type { Project } from '@widixo/core/shared/model'
import type { ExtensionCatalog, Reference } from '@widixo/core/shared/extensions'
import { parseReferences, referenceOptions } from '@widixo/core/shared/composer'
import { SkillLibrary } from './skills'
import { SkillRuntime } from './skill-runtime'
import { activateGuide } from './skill-reference'
import { ServerLibrary } from './servers'
import { McpTurn } from './mcp'
import { LibraryRegistry } from './libraries'
import type { ConfirmHost } from '../workshop/approvals'

const selection = z.array(
  z.strictObject({
    kind: z.enum(['skill', 'media', 'clip', 'server', 'library']),
    id: z.string().min(1).max(214),
    label: z.string().min(1).max(500),
  }),
)

export interface TurnExtensions {
  references: Reference[]
  guides: Awaited<ReturnType<SkillLibrary['read']>>[]
  runtime?: SkillRuntime
  mcp: McpTurn
}

// Remember only extension references. Old labels, model text and file
// references must never authorize a connection to another server.
export function extensionReferences(refs: Reference[] = []) {
  const selected = refs.filter((r) => r.kind === 'server' || r.kind === 'skill' || r.kind === 'library')
  return selected.length ? selected : undefined
}

export class Extensions {
  readonly skills: SkillLibrary
  readonly runtime: SkillRuntime
  readonly servers: ServerLibrary
  readonly libraries: LibraryRegistry
  constructor(root: string, confirm?: ConfirmHost, onChanged?: () => void) {
    this.skills = new SkillLibrary(root)
    this.runtime = new SkillRuntime(this.skills, confirm)
    this.servers = new ServerLibrary(root, undefined, undefined, confirm, onChanged)
    this.libraries = new LibraryRegistry(root)
  }
  async enabledLibraries() {
    return (await this.libraries.list()).filter((item) => item.enabled)
  }
  async catalog(phone = false): Promise<ExtensionCatalog> {
    const [skills, servers, libraries] = await Promise.all([
      this.skills.list(),
      this.servers.list(),
      this.libraries.list(),
    ])
    return phone
      ? {
          skills: skills.filter((s) => s.enabled),
          servers: servers.filter((s) => s.enabled),
          libraries: libraries.filter((s) => s.enabled),
        }
      : { skills, servers, libraries }
  }
  async prepare(
    project: Project,
    prompt: string,
    raw: unknown,
    signal: AbortSignal,
    attached?: ReadonlySet<string>,
  ): Promise<TurnExtensions | undefined> {
    // Only the composer supplies explicit mentions. Discovery is separate
    // and always resolves against the current enabled catalog.
    if (raw === undefined) return
    const picked = selection.safeParse(raw)
    if (!picked.success) throw new Error('Review the mentions in this message and try again.')
    const youtube = /\b(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/|youtube\b)/i.test(prompt)
    if (!picked.data.length && !youtube) return
    const catalog = await this.catalog()
    const references = parseReferences(prompt, referenceOptions(project, catalog), picked.data)
    if (references.some((r) => !picked.data.some((p) => p.id === r.id && p.kind === r.kind)))
      throw new Error('The mention list changed. Check your choices before sending.')
    const autoYoutube =
      youtube &&
      !references.some((r) => r.kind === 'skill' && r.id === 'builtin:youtube') &&
      catalog.skills.some((s) => s.id === 'builtin:youtube' && s.enabled)
    return this.load(references, signal, { attached, autoYoutube })
  }

  async load(
    references: Reference[],
    signal: AbortSignal,
    options: { attached?: ReadonlySet<string>; autoYoutube?: boolean; onDemand?: boolean } = {},
  ): Promise<TurnExtensions> {
    const mcp = new McpTurn()
    const guides = []
    try {
      if (options.autoYoutube) guides.push(await this.skills.read('builtin:youtube'))
      const multipleServers = references.filter((ref) => ref.kind === 'server').length > 1
      const mode = options.onDemand ? 'onDemand' : multipleServers ? 'multiple' : 'single'
      for (const ref of references) {
        signal.throwIfAborted()
        if (ref.kind === 'skill')
          guides.push(await activateGuide(this.runtime, await this.skills.read(ref.id), signal))
        if (ref.kind === 'server' && !options.attached?.has(ref.id))
          await this.servers.attach(mcp, ref.id, signal, mode)
      }
      return { references, guides, mcp, runtime: this.runtime }
    } catch (error) {
      await mcp.close()
      throw error
    }
  }
}

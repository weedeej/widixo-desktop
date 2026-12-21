import { readFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { z } from 'zod'
import { assistApi, CloudGuidance } from '@widixo/core/assistant/api/assistant'
import { catalog, inspectSample, type ApiTools } from '@widixo/core/assistant/api/catalog'
import { apiSession } from '@widixo/core/assistant/api/session'
import type { Event, Provider } from '@widixo/core/shared/bridge'
import { parseReferences, referenceOptions } from '@widixo/core/shared/composer'
import type { Command, Media } from '@widixo/core/shared/model'
import type { SkillLibrary } from '../extensions/skills'
import { SourceContext } from '../perception/context'
import { inspectFrames } from '../perception/frames'
import { acceptStory } from '../production'
import type { Store } from '../store'
import { Tools, type Result } from '../tools'
import type { ConfirmHost } from '../workshop/approvals'
import { desktopDecoder } from './api-media'
import type { DesktopProviders } from './providers'

// Use the native editor and renderer while exposing only the shared API
// catalog. The Codex workshop, external servers and host tools stay local.
export class ApiDesktopTools extends Tools implements ApiTools {
  inspect?: ApiTools['inspect']
  processing?: () => void
  allowSheets = true
  override startAgent() {
    if (!this.extractOnly) this.context = new SourceContext(this.store, () => this.production.pool, true)
  }

  private async samples(files: string[], signal: AbortSignal) {
    return Promise.all(
      files.map(async (file) => {
        // Only the editor's generated contact sheets and render frames can be sent.
        if (
          dirname(resolve(file)) !== resolve(this.store.cache) ||
          !/^(?:[a-f0-9]{64}|cutline-[a-f0-9-]{36})\.jpg$/.test(basename(file))
        )
          throw new Error('The sample is unavailable.')
        const data = await readFile(file, { signal })
        if (data[0] !== 255 || data[1] !== 216) throw new Error('The sample is unavailable.')
        return 'data:image/jpeg;base64,' + data.toString('base64')
      }),
    )
  }
  async frames(media: Media, times: number[], signal: AbortSignal) {
    return this.samples(await inspectFrames(media, this.store.cache, times, signal), signal)
  }

  override async execute(
    command: Command,
    signal: AbortSignal,
    progress: (fraction: number) => void = () => {},
  ): Promise<Result> {
    signal.throwIfAborted()
    const key = command.tool
    if (!Object.hasOwn(catalog, key)) throw new Error('Choose an available editor action.')
    const args = catalog[key].schema.parse(command.args) as Record<string, any>
    const observation =
      this.inspect && (key === 'inspect_audio' || key === 'inspect_ranges')
        ? await inspectSample(this, key, args, signal, progress)
        : undefined
    const result = observation ?? (await super.execute({ tool: key, args }, signal, progress))
    return result.images?.length
      ? { ...result, images: await this.samples(result.images, signal) }
      : result
  }
}

const mentions = z
  .array(
    z.object({
      kind: z.enum(['skill', 'clip', 'media']),
      id: z.string().min(1).max(128),
      label: z.string().min(1).max(500),
    }),
  )
  .max(24)

export class ApiEdit {
  private readonly guidance: CloudGuidance
  private readonly guides = new Map<string, { name: string; content: string }>()
  constructor(
    private readonly store: Store,
    private readonly skills: SkillLibrary,
  ) {
    this.guidance = new CloudGuidance(store, (_, refs) =>
      refs?.filter((r) => r.kind === 'skill').map((r) => this.guides.get(r.id)!),
    )
  }
  get steerId() {
    return this.guidance.steerId
  }
  answer(raw: unknown) {
    return this.guidance.answer(raw)
  }
  async steer(raw: Record<string, unknown>) {
    await this.prepare(raw)
    return this.guidance.steer(raw)
  }
  private async prepare(args: Record<string, unknown>) {
    if (!args.references) return
    const refs = mentions.safeParse(args.references)
    if (!refs.success)
      throw new Error(
        'API edits support media, clips and skills. Remove server mentions before sending.',
      )
    if (!refs.data.length) return
    const options = referenceOptions(this.store.project, {
      skills: await this.skills.list(),
      servers: [],
    })
    parseReferences(z.string().parse(args.prompt), options, refs.data)
    for (const ref of refs.data) {
      if (ref.kind !== 'skill') continue
      const { name, content } = await this.skills.read(ref.id)
      this.guides.set(ref.id, { name, content })
    }
  }

  async run(
    providers: DesktopProviders,
    args: Record<string, unknown>,
    signal: AbortSignal,
    emit: (event: Event) => void,
    update: (provider: Provider) => void,
    confirm: ConfirmHost,
    extractOnly = false,
  ) {
    const { store, guidance } = this
    if (!providers.id) throw new Error('Choose an API provider in Settings.')
    try {
      if (!extractOnly) await this.prepare(args)
      const session = await apiSession(providers.id, providers.request, signal, update, async (media) =>
        desktopDecoder(media, signal),
      )
      const edit = () =>
        assistApi({
          ...session,
          store,
          args,
          emit,
          signal,
          guidance,
          extractOnly,
          createTools: (selection, extract) => new ApiDesktopTools(store, selection, extract),
          confirmApply: (pending) =>
            confirm({ title: 'Apply reviewed cut?', detail: store.project.name }, pending),
          acceptStory: (revision) => acceptStory(store, revision),
        })
      const target = args.revision ? 'story' : args.selection ? 'empty' : 'project'
      return await (extractOnly ? edit() : store.withAgent(target, edit))
    } finally {
      guidance.end()
    }
  }
}

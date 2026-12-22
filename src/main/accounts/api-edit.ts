import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { z } from 'zod'
import { assistApi, CloudGuidance } from '@widixo/core/assistant/api/assistant'
import { catalog, inspectSample, type ApiTools } from '@widixo/core/assistant/api/catalog'
import { apiSession } from '@widixo/core/assistant/api/session'
import type { Event, Provider } from '@widixo/core/shared/bridge'
import { parseReferences, referenceOptions } from '@widixo/core/shared/composer'
import { templateTools, type ToolCatalog } from '@widixo/core/shared/editor-tools'
import type { Command, Media } from '@widixo/core/shared/model'
import type { Extensions } from '../extensions'
import { SourceContext } from '../perception/context'
import { inspectFrames } from '../perception/frames'
import { acceptStory } from '../production'
import type { Store } from '../store'
import { MissingLibraries, Tools, type Result } from '../tools'
import type { ConfirmHost } from '../workshop/approvals'
import { Workshop, workshopTools } from '../workshop/tools'
import { desktopDecoder } from './api-media'
import type { DesktopProviders } from './providers'

// The provider supplies one complete composition, never filesystem paths,
// arbitrary workspace commands, dependency changes or background jobs.
const composition = workshopTools.render_composition.schema
  .pick({ composition: true, name: true, preview: true })
  .extend({ content: workshopTools.write_script.schema.shape.content })
const compositionTools: ToolCatalog = {
  ...templateTools,
  render_composition: {
    description:
      'Render a self-contained Remotion TSX entry with registerRoot and a matching composition ID after desktop review. Use enabled UI library imports and frame-driven motion. Preview by default, or set preview=false to add to Media.',
    schema: composition,
  },
}
const editTools: ToolCatalog = { ...catalog, ...compositionTools }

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

  private async renderComposition(
    { content, ...settings }: z.infer<typeof composition>,
    signal: AbortSignal,
  ) {
    if (!this.context || this.extractOnly || !this.confirmHost)
      throw new Error('Start an editing assistant turn first.')
    // The normal workspace prompts show the entire file before saving, then
    // request render and import separately. API-generated code still needs
    // explicit desktop review when Codex has full workspace access.
    if (
      this.store.settings.hostAccess === 'full' &&
      !(await this.confirmHost(
        {
          title:
            settings.preview === false
              ? 'Save, run and import this API composition?'
              : 'Save and run this API preview?',
          detail: content,
        },
        signal,
      ))
    )
      throw new Error('Desktop approval declined.')
    signal.throwIfAborted()
    const workshop = new Workshop(this)
    const entry = 'composition-' + randomUUID() + '.tsx'
    await workshop.execute('write_script', { path: entry, content }, signal)
    const result = await workshop.execute('render_composition', { ...settings, entry }, signal)
    // Only the desktop UI gets the playable file. Return a contact sheet
    // for preview renders like the one already supplied for published media.
    const { path, ...data } = result.data as { path: string } & Pick<
      Media,
      'height' | 'width' | 'duration' | 'fps'
    >
    if (this.allowSheets && result.file && !result.images) {
      const preview: Media = {
        ...data,
        id: result.file,
        path: result.file,
        kind: 'video',
        name: 'Preview',
        hasAudio: true,
      }
      result.images = await inspectFrames(preview, this.store.cache, undefined, signal)
    }
    return { ...result, data }
  }

  override async execute(
    command: Command,
    signal: AbortSignal,
    progress: (fraction: number) => void = () => {},
  ): Promise<Result> {
    signal.throwIfAborted()
    const key = command.tool
    if (!Object.hasOwn(editTools, key)) throw new Error('Choose an available editor action.')
    let result: Result
    if (key === 'render_composition') {
      result = await this.renderComposition(composition.parse(command.args), signal)
    } else {
      const args = editTools[key].schema.parse(command.args) as Record<string, any>
      const observation =
        this.inspect && (key === 'inspect_audio' || key === 'inspect_ranges')
          ? await inspectSample(this, key, args, signal, progress)
          : undefined
      try {
        result = observation ?? (await super.execute({ tool: key, args }, signal, progress))
      } catch (error) {
        // The API path filter also redacts scoped npm names. Direct the model
        // to the validated template metadata instead of passing through paths.
        if (error instanceof MissingLibraries && error.message.includes('/'))
          throw new Error(
            'Use inspect_template and enable its exact versions in Settings > UI Libraries.',
          )
        throw error
      }
    }
    return result.images?.length
      ? { ...result, images: await this.samples(result.images, signal) }
      : result
  }
}

const mentions = z
  .array(
    z.object({
      kind: z.enum(['skill', 'clip', 'media', 'library']),
      id: z.string().min(1).max(214),
      label: z.string().min(1).max(500),
    }),
  )
  .max(24)

export class ApiEdit {
  private readonly guidance: CloudGuidance
  private readonly guides = new Map<string, { name: string; content: string }>()
  constructor(
    private readonly store: Store,
    private readonly extensions: Extensions,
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
        'API edits support media, clips, skills and UI libraries. Remove server mentions before sending.',
      )
    if (!refs.data.length) return
    const options = referenceOptions(this.store.project, {
      skills: await this.extensions.skills.list(),
      servers: [],
      libraries: await this.extensions.enabledLibraries(),
    })
    parseReferences(z.string().parse(args.prompt), options, refs.data)
    for (const ref of refs.data) {
      if (ref.kind !== 'skill') continue
      const { name, content } = await this.extensions.skills.read(ref.id)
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
      const libraries = extractOnly ? undefined : await this.extensions.enabledLibraries()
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
          httpRequests: !extractOnly,
          libraries,
          compositionTools: extractOnly ? undefined : compositionTools,
          createTools: (selection, extract) => {
            const tools = new ApiDesktopTools(store, selection, extract)
            if (!extract) {
              tools.libraries = libraries ?? []
              if (selection) tools.checkRequirements()
              tools.confirmHost = confirm
            }
            return tools
          },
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

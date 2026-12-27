import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { z } from 'zod'
import { MediaReplacement } from '@widixo/core/assistant/media-replacement'
import { assistApi, CloudGuidance } from '@widixo/core/assistant/api/assistant'
import { catalog, inspectSample, type ApiTools } from '@widixo/core/assistant/api/catalog'
import { apiSession } from '@widixo/core/assistant/api/session'
import type { Event, Provider } from '@widixo/core/shared/bridge'
import { parseReferences, referenceOptions } from '@widixo/core/shared/composer'
import { templateTools, type ToolCatalog } from '@widixo/core/shared/editor-tools'
import type { Command, Media } from '@widixo/core/shared/model'
import { importLink } from '../desktop-tools'
import type { Extensions } from '../extensions'
import type { SkillGuide } from '../extensions/skills'
import { activateGuide, skillTools, useSkill } from '../extensions/skill-reference'
import { SourceContext } from '../perception/context'
import { trackingTool, type ReadTrack } from '../perception/tracking'
import { sourceKey } from '../perception/coverage'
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
  track_object: trackingTool,
  render_composition: {
    description:
      'Render a self-contained Remotion TSX entry with registerRoot and a matching composition ID under the desktop access setting. Use enabled library imports and frame-driven motion. Preview by default, or set preview=false to add to Media.',
    schema: composition,
  },
}
const editTools: ToolCatalog = { ...catalog, ...compositionTools }

export class ApiDesktopTools extends Tools implements ApiTools {
  selectedSkills?: { runtime: Extensions['runtime']; guides: Map<string, SkillGuide> }
  inspect?: ApiTools['inspect']
  protected override readTrack(): ReadTrack | undefined {
    const { inspect, context } = this
    if (!inspect || !context) return
    return async (media, { time, duration, ...tracking }) => {
      const key = await sourceKey(media, this.store.documents?.sources)
      const reading = await inspect(media, { sourceIn: time, duration, tracking }, false).catch(
        () => undefined,
      )
      if (key !== (await sourceKey(this.media(media.id), this.store.documents?.sources)))
        throw new Error('The source changed. Inspect again.')
      if (!reading?.times.length) return
      try {
        const samples = new Set(reading.times)
        return {
          observation: JSON.parse(reading.observation),
          delivered: (times) => times.every((t) => samples.has(t)),
        }
      } catch {
        return
      }
    }
  }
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
    // Workshop enforces the desktop access setting on save, render and import.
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
    if (!this.extractOnly && this.selectedSkills && Object.hasOwn(skillTools, key)) {
      const { runtime, guides } = this.selectedSkills
      return useSkill(runtime, [...guides.values()], key, command.args, signal)
    }
    if (!Object.hasOwn(editTools, key)) throw new Error('Choose an available editor action.')
    let result: Result
    if (key === 'render_composition') {
      result = await this.renderComposition(composition.parse(command.args), signal)
    } else {
      const args = editTools[key].schema.parse(command.args) as Record<string, any>
      const observation =
        this.inspect && (key === 'inspect_audio' || key === 'inspect_ranges' || key === 'survey_sources')
          ? await inspectSample(this, key, args, signal, progress)
          : undefined
      try {
        result = observation ?? (await super.execute({ tool: key, args }, signal, progress))
      } catch (error) {
        // The API path filter also redacts scoped npm names. Direct the model
        // to the validated template metadata instead of passing through paths.
        if (error instanceof MissingLibraries && error.message.includes('/'))
          throw new Error('Use inspect_template and enable its exact versions in Settings > Libraries.')
        throw error
      }
    }
    return result.images?.length
      ? { ...result, images: await this.samples(result.images, signal) }
      : result
  }
}

const mentions = z.array(
  z.object({
    kind: z.enum(['skill', 'clip', 'media', 'library']),
    id: z.string().min(1).max(214),
    label: z.string().min(1).max(500),
  }),
)

export class ApiEdit {
  readonly mediaReplacement = new MediaReplacement()
  private readonly guidance: CloudGuidance
  private readonly guides = new Map<string, SkillGuide>()
  private readonly selected = new Map<string, SkillGuide>()
  private readonly corrections = new Map<string, Promise<boolean>>()
  private signal?: AbortSignal
  constructor(
    private readonly store: Store,
    private readonly extensions: Extensions,
  ) {
    this.guidance = new CloudGuidance(store, (_, refs) =>
      refs
        ?.filter((r) => r.kind === 'skill')
        .map(({ id }) => {
          const guide = this.guides.get(id)!
          this.selected.set(id, guide)
          return { name: guide.name, content: guide.content }
        }),
    )
  }
  get steerId() {
    return this.guidance.steerId
  }
  answer(raw: unknown) {
    return this.guidance.answer(raw)
  }
  async steer(raw: Record<string, unknown>) {
    if (!this.signal || !this.steerId || this.steerId !== raw.id)
      throw new Error('The edit has finished. Start a new message.')
    const requestId = z.uuid().parse(raw.requestId)
    const prior = this.corrections.get(requestId)
    if (prior) return prior
    // Retried companion requests may arrive while a hook awaits desktop approval.
    const accepted = this.prepare(raw, this.signal).then(() => this.guidance.steer(raw))
    this.corrections.set(requestId, accepted)
    try {
      return await accepted
    } catch (error) {
      this.corrections.delete(requestId)
      throw error
    }
  }
  private async prepare(args: Record<string, unknown>, signal: AbortSignal) {
    if (!args.references) return
    const refs = mentions.safeParse(args.references)
    if (!refs.success)
      throw new Error(
        'API edits support media, clips, skills and libraries. Remove server mentions before sending.',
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
      const guide = await this.extensions.skills.read(ref.id)
      this.guides.set(ref.id, await activateGuide(this.extensions.runtime, guide, signal))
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
      if (!extractOnly) {
        this.signal = signal
        await this.prepare(args, signal)
      }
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
          importMedia: extractOnly
            ? undefined
            : (url, pending, production) =>
                this.mediaReplacement.run(
                  url,
                  (link) =>
                    importLink({ store, production }, link, pending, (fraction) =>
                      emit({ type: 'progress', value: { label: 'Importing media', fraction } }),
                    ),
                  pending,
                  emit,
                ),
          httpRequests: !extractOnly,
          replacement: extractOnly ? undefined : this.mediaReplacement,
          httpWavImport: !extractOnly,
          fullAccess: store.settings.hostAccess === 'full',
          libraries,
          compositionTools: extractOnly ? undefined : compositionTools,
          skillTools: extractOnly ? undefined : skillTools,
          createTools: (selection, extract) => {
            const tools = new ApiDesktopTools(store, selection, extract)
            if (!extract) {
              tools.selectedSkills = { runtime: this.extensions.runtime, guides: this.selected }
              tools.libraries = libraries ?? []
              if (selection) tools.checkRequirements()
              tools.confirmHost = confirm
            }
            return tools
          },
          confirmApply: async (pending) =>
            store.settings.hostAccess === 'full' ||
            confirm({ title: 'Apply reviewed cut?', detail: store.project.name }, pending),
          acceptStory: (revision) => acceptStory(store, revision),
        })
      const target = args.revision ? 'story' : args.selection ? 'empty' : 'project'
      return await (extractOnly ? edit() : store.withAgent(target, edit))
    } finally {
      guidance.end()
      this.signal = undefined
    }
  }
}

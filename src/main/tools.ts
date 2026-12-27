import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import type { EditorView } from '@widixo/core/shared/bridge'
import {
  tool,
  toolDefinitions,
  type ToolCatalog,
  editorTools,
  templateTools,
  executeEditorTool,
  extraction,
  type Result,
} from '@widixo/core/shared/editor-tools'
import { acceptStory, lockScene } from './production'
import { toOtio } from '@widixo/core/shared/edit/otio'
import { join } from 'node:path'
import { z } from 'zod'
import { currentMusic, durationOf, type Command, type Media, type Project } from '@widixo/core/shared/model'
import { analyzeMusic, analyzeMotion, detectScenes, transcribe, inspectFrames } from './perception'
import { render } from './render'
import { generateMusic } from './music/generate'
import { codexTrackingTool, trackObject, type ReadTrack } from './perception/tracking'
import type { Store } from './store'
import { discover, discoveryTools, type MomentPage } from './perception/discovery'
import { SourceContext } from './perception/context'
import { inspectTimes } from './perception/frames'
import { Production } from './production'
import { unmetLibraries, type Selection } from '@widixo/core/shared/production'
import type { LibraryItem } from '@widixo/core/shared/extensions'
import { type Direction } from '@widixo/core/shared/direction'
import type { Workshop } from './workshop/tools'
import type { ConfirmHost } from './workshop/approvals'
import type { SpecialistSession } from './codex/specialists'

// esbuild replaces this flag in the cloud worker. Keep the require directly in
// the conditional so the whole desktop dependency tree is absent from that build.
declare const __WIDIXO_CLOUD__: boolean
const desktop: typeof import('./desktop-tools') | undefined =
  typeof __WIDIXO_CLOUD__ !== 'undefined' && __WIDIXO_CLOUD__ ? undefined : require('./desktop-tools')

const id = z.string().min(1)
const source = { mediaId: id }
const range = { time: z.number().nonnegative().optional(), duration: z.number().positive().optional() }
const catalog: ToolCatalog = {
  ...desktop?.assistantTools,
  ...discoveryTools,
  ...editorTools,
  ...templateTools,
  detect_scenes: tool('Detect visual cuts in source seconds.', source),
  analyze_motion: tool('Measure visual motion over time.', source),
  track_object: codexTrackingTool,
  transcribe: tool('Get time-coded speech with a locally configured Whisper model.', source),
  render_preview: tool('Render a review MP4 and see its storyboard.', range),
  render_final: tool('Save a full resolution MP4 to the local exports folder. Only on user request.'),
  set_renderer: tool('Choose quick or production rendering for this cut.', {
    renderer: z.enum(['quick', 'production']),
  }),
  lock_scene: tool('Lock or unlock one rough-cut shot by id as requested.', { id, locked: z.boolean() }),
  apply_storyboard: tool(
    'Apply the already reviewed rough cut only when this user request explicitly approves it. New or changed drafts need a fresh approval.',
  ),
  export_otio: tool('Export an OpenTimelineIO edit list to the host exports folder on user request.'),
  ...desktop?.onlineTools,
}
export function dynamicTools(extractOnly = false) {
  return toolDefinitions(catalog, extractOnly)
}
export { mediaSummary, type Result } from '@widixo/core/shared/editor-tools'
export class MissingLibraries extends Error {}

export class Tools {
  show?: (view: EditorView) => void
  private approvedCandidate?: string
  suggestion?: Direction
  workshop?: Workshop
  confirmHost?: ConfirmHost
  specialists?: SpecialistSession
  private readonly workers = desktop && new desktop.Subagents()
  get subagents() {
    if (!this.workers) throw new Error('Subagents are unavailable in this editor.')
    return this.workers
  }
  context?: SourceContext
  reviewedRange?: (media: Media, time: number, duration: number) => Promise<boolean>
  processing?: () => void
  protected readTrack(args: Record<string, any>): ReadTrack | undefined {
    const { context, reviewedRange } = this
    if (!context || !reviewedRange || !args.track) return
    return async (media, { time, duration }) => {
      if (!(await reviewedRange(media, time, duration))) return
      return {
        observation: { track: args.track, lostAt: args.lostAt },
        delivered: (times) => context.hasDelivered(media.id, times),
      }
    }
  }
  libraries: LibraryItem[] = []
  readonly production: Production
  constructor(
    readonly store: Store,
    selection?: Selection,
    readonly extractOnly = false,
  ) {
    this.production = new Production(store, selection)
  }
  checkRequirements(templateId?: string) {
    const { production, store } = this
    const pinned = production.active && store.story?.selection ? store.story.timeline : undefined
    const id = production.selection?.templateId ?? templateId
    const template = pinned ?? store.directions.find((item) => item.id === id)
    const missing = unmetLibraries(template?.requiredLibraries, this.libraries)
    if (missing.length)
      throw new MissingLibraries(
        'Install and enable ' +
          missing.map(({ name, version }) => name + '@' + version).join(', ') +
          ' in Settings > Libraries before using this template.',
      )
  }
  // Manual editing shares this tool catalog, but only the assistant must
  // demonstrate source inspection. Each assistant turn owns its review.
  startAgent() {
    if (!this.extractOnly) {
      if (this.store.story?.review && !this.production.active && !this.production.selection)
        this.approvedCandidate = this.store.story.revision
      this.context = new SourceContext(this.store, () => this.production.pool)
      if (desktop) this.workshop = new desktop.Workshop(this)
    }
  }
  media(id: string) {
    const media = this.production.pool.find((m) => m.id === id)
    if (!media) throw new Error('Unknown media ID')
    return media
  }
  async output(
    project: Project,
    kind: 'preview' | 'frame' | 'final',
    signal: AbortSignal,
    onProgress: (fraction: number) => void,
    options: { time?: number; duration?: number; output?: string; progressive?: boolean } = {},
  ) {
    const dir = kind === 'final' ? this.store.exports : this.store.cache
    const output =
      options.output ?? join(dir, 'cutline-' + randomUUID() + (kind === 'frame' ? '.jpg' : '.mp4'))
    await render(project, { ...options, kind, output, signal, onProgress })
    return output
  }

  async execute(
    command: Command,
    signal: AbortSignal,
    progress: (fraction: number) => void = () => {},
  ): Promise<Result> {
    signal.throwIfAborted()
    const { tool: key } = command,
      { store, production } = this,
      { project } = production
    if (!Object.hasOwn(catalog, key) || (this.extractOnly && !extraction.has(key)))
      throw new Error('Unknown tool: ' + key)
    const a = catalog[key].schema.parse(command.args) as Record<string, any>
    if (key === 'draft_storyboard' || key === 'draft_graphics') this.checkRequirements(a.templateId)
    const { context } = this
    if (
      desktop &&
      (Object.hasOwn(desktop.assistantTools, key) || Object.hasOwn(desktop.onlineTools, key))
    )
      return desktop.execute(this, key, a, signal, progress)
    if (Object.hasOwn(discoveryTools, key)) {
      if (key === 'discover_moments') {
        a.mediaIds ??= production.pool.map((m) => m.id)
        const allowed = new Set(production.pool.map((m) => m.id))
        if (a.mediaIds.some((source: string) => !allowed.has(source)))
          throw new Error('Choose sources in the selected pool.')
      } else this.media(a.mediaId)
      const result = await discover(store, { tool: key, args: a }, signal, progress)
      if (context && key === 'discover_moments' && 'images' in result && result.images?.length)
        return { ...result, ...(await context.discovery(result.data as MomentPage)) }
      return result
    }
    const result = await executeEditorTool(this, command, a, signal)
    if (result) return result
    switch (key) {
      case 'lock_scene':
        lockScene(store, store.requireStory().revision, a.id, a.locked)
        return { data: { locked: a.locked, revision: store.requireStory().revision } }
      case 'apply_storyboard':
        if (!this.approvedCandidate)
          throw new Error('Leave the reviewed preview for the user to approve in a new request.')
        await acceptStory(store, this.approvedCandidate)
        this.approvedCandidate = undefined
        return { data: { applied: true } }
      case 'export_otio': {
        const file = join(store.exports, 'cutline-' + randomUUID() + '.otio')
        await writeFile(file, JSON.stringify(toOtio(project), null, 2), { flag: 'wx', signal })
        return { file, data: { exported: true } }
      }
      case 'review_storyboard':
        return production.review(this, signal, progress, a.revision)
      case 'generate_music':
        return generateMusic(store, a, signal, progress)
      case 'inspect_frames': {
        const media = this.media(a.mediaId)
        const times = inspectTimes(media, a.times)
        const receipt = await context?.delivery(times.map((time) => ({ mediaId: media.id, time })))
        return {
          data: { mediaId: a.mediaId, times },
          images: await inspectFrames(media, store.cache, a.times, signal),
          ...receipt,
        }
      }
      case 'track_object':
        return {
          data: await trackObject(
            this.media(a.mediaId),
            { time: a.time, duration: a.duration, x: a.x, y: a.y, width: a.width, height: a.height },
            signal,
            this.readTrack(a),
            this.processing,
          ),
        }
      case 'detect_beats':
      case 'detect_downbeats':
      case 'analyze_music':
      case 'detect_scenes':
      case 'analyze_motion':
      case 'transcribe': {
        const m = this.media(a.mediaId)
        const field =
          key === 'detect_scenes'
            ? 'scenes'
            : key === 'analyze_motion'
              ? 'motion'
              : key === 'transcribe'
                ? 'transcript'
                : 'music'
        const run = {
          scenes: detectScenes,
          motion: analyzeMotion,
          transcript: transcribe,
          music: analyzeMusic,
        }[field]
        const cached = field === 'music' ? currentMusic(m) : m[field]
        const value = cached ?? (await run(m, signal))
        if (m[field] !== value) store.putMedia([{ ...m, [field]: value }])
        const music = this.media(m.id).music
        return {
          data:
            key === 'detect_beats'
              ? music?.beats
              : key === 'detect_downbeats'
                ? music?.downbeats
                : value,
        }
      }
      case 'render_frame':
        return {
          data: { time: a.time },
          images: [await this.output(project, 'frame', signal, progress, a)],
        }
      case 'render_final':
      case 'render_preview': {
        if (key === 'render_preview' && production.active && !a.time && !a.duration)
          return production.review(this, signal, progress)
        const kind = key === 'render_final' ? 'final' : 'preview'
        const file = await this.output(project, kind, signal, progress, {
          time: a.time,
          duration: a.duration,
        })
        const { width, height, fps } = project.timeline
        const duration = Math.min(a.duration ?? Infinity, durationOf(project.timeline) - (a.time ?? 0))
        return { file, data: { rendered: true, width, height, fps, duration } }
      }
      default:
        throw new Error('No handler for ' + key)
    }
  }
}

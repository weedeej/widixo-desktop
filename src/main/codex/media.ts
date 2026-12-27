import { inspectTimes } from '@widixo/core/shared/perception/times'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import type { Preferences, Provider } from '@widixo/core/shared/bridge'
import { mediaStrategy } from '@widixo/core/shared/capabilities'
import { toolDefinitions } from '@widixo/core/shared/editor-tools'
import type { Media } from '@widixo/core/shared/model'
import { contextTools } from '@widixo/core/shared/perception/context'
import { rangeTimes, sourceKey } from '../perception/coverage'
import { audioSample } from '../perception/audio-sample'
export { audioSample } from '../perception/audio-sample'
import { CodexClient } from './client'

// Use the same validated time units and duration bounds as inspect_ranges.
const audioRange = contextTools.inspect_ranges.schema.shape.ranges.element
type Range = z.infer<typeof audioRange>
const audioTools = toolDefinitions({
  inspect_audio: {
    description:
      'Listen to a source interval in original seconds. For music timing or speech placement still run music_map or transcribe.',
    schema: audioRange,
  },
})
const visualOnly = new Set([
  'inspect_frames',
  'inspect_ranges',
  'survey_sources',
  'record_context',
  'render_frame',
  'consult_specialists',
  'spawn_agent',
  'draft_storyboard',
])
type Part =
  | { type: 'inputImage'; imageUrl: string }
  | { type: 'inputAudio'; audioUrl: string }
  | { type: 'inputText'; text: string }

function sourceRef(response: any) {
  if (response?.isError) return
  const data =
    response?.structuredContent ??
    JSON.parse(response?.content?.find((c: { type: string }) => c.type === 'text')?.text ?? '{}')
  const ref = data?.source_ref
  if (typeof ref === 'string' && /^sediment:\/\/file_[a-zA-Z0-9_-]+$/.test(ref)) return ref
}

// No model turn is allowed on this auxiliary connection. The agent can ask
// for a project media ID, never a local file, upload handle, or MCP tool.
class VideoReader {
  private readonly refs = new Map<string, string | undefined>()
  private client?: CodexClient
  private session?: Promise<string | undefined>
  constructor(
    private cwd: string,
    private model: string,
    private signal: AbortSignal,
  ) {}
  private async open() {
    const client = (this.client = new CodexClient(this.cwd, false, 'media'))
    await client.connect()
    const { config } = await client.request('config/read')
    const disabled = Object.fromEntries(
      Object.keys(config.mcp_servers ?? {})
        .filter((key) => key !== 'codex_apps')
        .map((key) => ['mcp_servers.' + key + '.enabled', false]),
    )
    const { thread } = await client.request('thread/start', {
      cwd: this.cwd,
      model: this.model,
      ephemeral: true,
      environments: [],
      approvalPolicy: 'never',
      sandbox: 'read-only',
      config: disabled,
    })
    if (await client.videoAvailable(thread.id)) return thread.id as string
  }
  async read(media: Media, range: Range, audio: boolean, fps?: number): Promise<Part[]> {
    this.signal.throwIfAborted()
    const threadId = await (this.session ??= this.open())
    if (!threadId || !this.client) return []
    const key = await sourceKey(media)
    this.signal.throwIfAborted()
    if (!this.refs.has(key)) {
      // Never silently repeat a failed or timed-out upload in this turn.
      this.refs.set(key, undefined)
      const metadata = await this.client.videoCall(threadId, 'metadata', { path: media.path })
      this.refs.set(key, sourceRef(metadata))
    }
    const source_ref = this.refs.get(key)
    if (!source_ref) return []
    this.signal.throwIfAborted()
    const result = await this.client.videoCall(threadId, 'view', {
      source_ref,
      start: range.sourceIn,
      end: Math.min(media.duration, range.sourceIn + range.duration),
      fps,
      modalities: audio ? ['frames', 'audio'] : ['frames'],
    })
    if (result?.isError || !Array.isArray(result?.content)) return []
    const items: Part[] = []
    for (const part of result.content) {
      if (typeof part?.data !== 'string' || !part.data) continue
      if (part.type === 'image' && ['image/jpeg', 'image/png'].includes(part.mimeType))
        items.push({ type: 'inputImage', imageUrl: 'data:' + part.mimeType + ';base64,' + part.data })
      if (audio && part.type === 'audio' && ['audio/wav', 'audio/x-wav'].includes(part.mimeType))
        items.push({ type: 'inputAudio', audioUrl: 'data:audio/wav;base64,' + part.data })
    }
    return items
  }
  close() {
    this.client?.stop()
    this.refs.clear()
  }
}

export class CodexMedia {
  private readonly reviewed = new Map<string, Range[]>()
  async reviewedRange(media: Media, time: number, duration: number) {
    if (!this.canRead(media)) return false
    const ranges = this.reviewed.get(await sourceKey(media))
    return !!ranges?.some((r) => r.sourceIn <= time && r.sourceIn + r.duration >= time + duration)
  }
  private readonly reader: VideoReader
  readonly model: string
  readonly vision: boolean
  private readonly nativeVideo: boolean
  readonly audio: boolean
  readonly instructions: string
  constructor(
    cwd: string,
    settings: Preferences,
    provider: Provider | undefined,
    configured: string | undefined,
    private signal: AbortSignal,
    extractOnly = false,
  ) {
    const model = (this.model = settings.model || configured || provider?.defaultModel || '')
    const caps = provider?.capabilities?.[model]
    this.reader = new VideoReader(cwd, model, signal)
    signal.addEventListener('abort', () => this.reader.close(), { once: true })
    this.vision = caps?.vision !== 'unsupported'
    const sharing = !extractOnly && settings.shareAudio === true && settings.shareVideo === true
    const permissions = { vision: this.vision, audio: sharing, video: sharing }
    this.audio = mediaStrategy(caps, 'audio', permissions) === 'audio'
    this.nativeVideo = mediaStrategy(caps, 'video', permissions) === 'codex_video'
    this.instructions = [
      !this.vision &&
        'This model cannot see samples. Use measurements, transcripts or saved observations. Do not claim to see footage or draft from unreviewed sources. You can use draft_graphics and review_storyboard for a source-free title sequence.',
      this.audio &&
        'Prefer your native audio understanding through inspect_audio. For music, use music_map for the full recording and listen to excerpts around changes, including near the end. Infer meter from recurring accents and report uncertainty. Only describe sound within returned audio.',
      this.nativeVideo &&
        'Prefer your native video understanding through inspect_ranges. If native inspection fails, use the returned local sheets. Native overviews and suggested times alone cannot support a cut. Call inspect_frames at suggestedInspectFrameTimes before record_context.',
      this.nativeVideo &&
        'For tracking, inspect_ranges over the requested interval first. If native video succeeds, inspect_frames at the exact start and across the movement through the end. Pass observed normalized boxes and confidence in track_object.track at those displayed source times, starting with the requested box. Stop before disappearance and set lostAt to its first observed time. Omit track for local processing if native review failed or positions are uncertain.',
      this.vision &&
        !extractOnly &&
        'For record_context, match each observation to a displayed source sample time in seconds.',
    ]
      .filter(Boolean)
      .join('\n')
  }
  definitions<T extends { name: string }>(tools: T[]) {
    const allowed = this.vision ? tools : tools.filter((t) => !visualOnly.has(t.name))
    return this.audio ? [...allowed, ...audioTools] : allowed
  }
  canCall(tool: string) {
    return (tool !== 'inspect_audio' || this.audio) && (this.vision || !visualOnly.has(tool))
  }
  async listen(args: unknown, get: (mediaId: string) => Media) {
    if (!this.audio) throw new Error('Audio samples are disabled.')
    const range = audioRange.parse(args)
    const media = get(range.mediaId)
    return { range, audioUrl: await audioSample(media, range, this.signal) }
  }
  canRead(media: Media) {
    return (
      this.nativeVideo &&
      media.kind === 'video' &&
      media.duration > 0 &&
      isAbsolute(media.path) &&
      /\.(?:mp4|webm)$/i.test(media.path)
    )
  }

  async video(media: Media, range: Range, overview = false) {
    if (!this.canRead(media)) return []
    this.signal.throwIfAborted()
    try {
      const parts = await this.reader.read(
        media,
        range,
        !overview && this.audio && media.hasAudio,
        overview ? inspectTimes(media).length / media.duration : undefined,
      )
      this.signal.throwIfAborted()
      if (parts.some((part) => part.type === 'inputImage')) return parts
    } catch {
      this.signal.throwIfAborted()
    }
    return []
  }

  async inspect(
    args: unknown,
    get: (id: string) => Media,
    progress: (native: boolean) => void,
    local: (range: Range) => Promise<{ data: unknown; images: string[]; delivered?: () => void }>,
  ) {
    const { ranges } = contextTools.inspect_ranges.schema.parse(args)
    const requests = ranges.map((range) => {
      const media = get(range.mediaId)
      return { range, media, times: rangeTimes(media, range.sourceIn, range.duration) }
    })
    const contentItems: Part[] = []
    const receipts: (() => void)[] = []
    for (const { media, range, times } of requests) {
      this.signal.throwIfAborted()
      const audio = this.audio && media.hasAudio
      progress(this.canRead(media) || audio)
      const key = this.canRead(media) ? await sourceKey(media) : undefined
      const parts = await this.video(media, range)
      const native = parts.length > 0
      if (native && key) {
        receipts.push(() => {
          const ranges = this.reviewed.get(key) ?? []
          ranges.push(range)
          this.reviewed.set(key, ranges)
        })
        contentItems.push({
          type: 'inputText',
          text: JSON.stringify({ range, suggestedInspectFrameTimes: times }),
        })
      } else {
        progress(false)
        const sheet = await local(range)
        contentItems.push({ type: 'inputText', text: JSON.stringify(sheet.data) })
        for (const imageUrl of sheet.images) contentItems.push({ type: 'inputImage', imageUrl })
        if (sheet.delivered) receipts.push(sheet.delivered)
      }
      if (audio && !parts.some((p) => p.type === 'inputAudio')) {
        try {
          parts.push({ type: 'inputAudio', audioUrl: await audioSample(media, range, this.signal) })
          progress(true)
        } catch {
          this.signal.throwIfAborted()
        }
      }
      contentItems.push(...parts)
    }
    this.signal.throwIfAborted()
    for (const deliver of receipts) deliver()
    return contentItems
  }
}

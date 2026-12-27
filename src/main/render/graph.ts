import { resolve } from 'node:path'
import { audibleTracks, visibleTitles, visualSegments } from '@widixo/core/shared/edit'
import { epsilon, segments } from '@widixo/core/shared/edit/timing'
import { durationOf, titleLayout, type Clip, type Project } from '@widixo/core/shared/model'
import { decimal, tempo, titleFilter, visualFilters, type Canvas } from './filters'

export interface RenderRange {
  kind: 'frame' | 'preview' | 'final'
  time?: number
  duration?: number
}

const sampleRate = 48000
const stereo = `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=stereo`

class Graph {
  readonly lines: string[] = []
  readonly inputs: string[] = []
  readonly titles = new Map<string, string>()
  readonly sourceStarts: number[] = []

  filter(...parts: string[]): string {
    const label = `[f${this.lines.length}]`
    this.lines.push(parts.join('') + label)
    return label
  }

  input(path: string, seek: number, image: boolean, start: number): number {
    this.inputs.push('-threads', '1', '-protocol_whitelist', 'file')
    // Keep the preceding keyframe and let trim/atrim select exact output bounds,
    // including seeks where the audio continues after the last video frame.
    if (!image) this.inputs.push('-noaccurate_seek', '-ss', decimal(seek))
    this.inputs.push('-i', resolve(path))
    return this.sourceStarts.push(start) - 1
  }

  concatenate(labels: string[], visual: boolean): string {
    if (labels.length === 1) return labels[0]
    return this.filter(...labels, `concat=n=${labels.length}:` + (visual ? 'v=1:a=0' : 'v=0:a=1'))
  }
}

// Quantize absolute boundaries once. Rounding durations independently accumulates
// drift across cuts, especially on a beat grid or between different frame rates.
function bounds(project: Project, range: RenderRange) {
  const { width, height, fps } = project.timeline
  const total = durationOf(project.timeline)
  const time = range.time ?? 0
  if (!(total > 0)) throw new Error('Add a clip before rendering.')
  if (!(time >= 0 && time <= total)) throw new Error('Render start is outside the timeline.')
  const frame = range.kind === 'frame'
  const first = Math.min(Math.floor(time * fps + epsilon), Math.ceil(total * fps - epsilon) - 1)
  const start = frame ? first / fps : time
  const duration = frame ? 1 / fps : Math.min(total - start, range.duration ?? total)
  if (!(duration > 0)) throw new Error('Render duration must be positive.')
  const scale = range.kind === 'final' ? 1 : Math.min(1, 960 / Math.max(width, height))
  const scaled = (value: number) => Math.max(2, Math.round((value * scale) / 2) * 2)
  const canvas: Canvas = { width: scaled(width), height: scaled(height), fps, scale }
  const frameAt = (time: number) => Math.ceil((time - start) * fps - epsilon)
  const sampleAt = (time: number) => Math.round(time * sampleRate) - Math.round(start * sampleRate)
  if (!frame && sampleAt(start + duration) < 1)
    throw new Error('Render range is shorter than one audio sample.')
  return { start, end: start + duration, duration, frame, canvas, frameAt, sampleAt }
}

function audioFilters(
  clip: Clip,
  offset: number,
  trim: number,
  length: number,
  samples: number,
  speed: number,
) {
  const filters = [
    `atrim=start=${decimal(trim)}:end=${decimal(trim + length)}`,
    // Preserve a delayed audio stream's offset relative to its picture.
    `asetpts=PTS-${decimal(trim)}/TB`,
    `aresample=${sampleRate}:first_pts=0`,
    stereo,
    ...tempo(speed),
    // Tempo processing works in windows. Force exact sample counts at every cut.
    `apad=whole_len=${samples}`,
    `atrim=end_sample=${samples}`,
    `volume=${decimal(clip.volume)}`,
  ]
  // Each rate segment starts its own audio filter. Measure gain from the
  // original clip clock so a seek or rate change cannot restart the fade.
  const points = clip.envelope
  if (points?.length) {
    const terms = [decimal(points[0].gain)]
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]
      const b = points[i]
      const delta = decimal(b.gain - a.gain)
      const start = decimal((offset - a.time) * sampleRate)
      const span = decimal((b.time - a.time) * sampleRate)
      terms.push(`${delta}*clip((n+(${start}))/${span === '0' ? '0.000001' : span},0,1)`)
    }
    filters.push(`aeval=exprs='val(ch)*(${terms.join('+')})':c=same`, stereo)
  }
  const fade = clip.transition?.duration
  if (fade && offset < fade) {
    filters.push(`afade=t=in:d=${decimal(fade - offset)}:silence=${decimal(offset / fade)}`)
  }
  return filters.join(',')
}

/** Build one graph for the visible portion only. Video and audio lanes have
 * separate clocks, including explicit black/silence for the gaps on each lane. */
export function buildGraph(project: Project, range: RenderRange) {
  const { start, end, duration, frame, canvas, frameAt, sampleAt } = bounds(project, range)
  const { width, height, fps } = canvas
  const graph = new Graph()
  const sources = new Map(project.media.map((media) => [media.id, media]))
  const windows = visualSegments(project.timeline, start, end)
  const titles = visibleTitles(project.timeline).filter(
    (clip) => clip.start < end && clip.start + clip.duration > start,
  )
  const video: string[] = []
  const mix: string[] = []
  let lastFrame = 0
  function blackUntil(index: number) {
    if (index > lastFrame) {
      video.push(
        graph.filter(`color=black:s=${width}x${height}:r=${fps},trim=end_frame=${index - lastFrame}`),
      )
    }
  }

  // Picture and sound can have different cuts. Share a decoder whenever they
  // enter a rate segment at the same position, as on a plain continuous shot.
  const inputs = new Map<string, number>()
  function* slices(clip: Clip, left: number, right: number, picture: boolean) {
    const media = sources.get(clip.mediaId!)
    if (!media) throw new Error('A clip is missing its source media.')
    if (!picture && (!clip.volume || !media.hasAudio)) return
    const image = media.kind === 'image'
    for (const part of segments(clip)) {
      const partStart = clip.start + part.time
      const from = Math.max(partStart, left)
      const to = Math.min(partStart + part.duration, right)
      if (to <= from) continue
      const at = picture ? frameAt : sampleAt
      const count = at(to) - at(from)
      if (!count) continue

      const source = part.sourceIn + (from - partStart) * part.speed
      // Include the preceding source frame for non-frame-aligned seeks.
      const seek = Math.max(0, source - Math.max(0.1, 2 / (media.fps || fps)))
      const key = clip.id + ':' + from
      let input = inputs.get(key)
      if (input === undefined) {
        input = graph.input(media.path, seek, image, from)
        inputs.set(key, input)
      }
      yield { input, source, image, from, to, count, preRoll: source - seek, speed: part.speed }
    }
  }

  for (const window of windows) {
    const { clip } = window
    for (const { input, source, image, from, to, count: frames, preRoll, speed } of slices(
      clip,
      window.start,
      window.end,
      true,
    )) {
      blackUntil(frameAt(from))
      const first = start + frameAt(from) / fps
      const trim = preRoll + (first - from) * speed
      const timing = image
        ? ['trim=end_frame=1']
        : [
            `tpad=stop_mode=clone:stop_duration=${decimal(source + 1)}`,
            'settb=AVTB',
            // Allow half a millisecond for container timestamp rounding.
            // Otherwise 0.066667s misses frame 2 on a 30fps clock.
            `setpts=(PTS-${decimal(trim + 0.0005)}/TB)/${decimal(speed)}`,
            `fps=${fps}:start_time=0:round=up:eof_action=pass`,
            `tpad=stop_mode=clone:stop=${frames}`,
            `trim=end_frame=${frames}`,
          ]
      const filters = [
        ...timing,
        ...visualFilters(
          clip,
          canvas,
          Math.max(0, first - clip.start),
          image ? frames : undefined,
          project.timeline.renderer === 'production',
        ),
      ]
      video.push(graph.filter(`[${input}:V:0]`, filters.join(',')))
      lastFrame = frameAt(to)
    }
  }

  for (const track of frame ? [] : audibleTracks(project.timeline)) {
    const audio: string[] = []
    let lastSample = 0
    function silenceUntil(index: number) {
      if (index > lastSample) {
        audio.push(
          graph.filter(
            `anullsrc=r=${sampleRate}:cl=stereo,atrim=end_sample=${index - lastSample},${stereo}`,
          ),
        )
      }
    }

    for (const clip of track) {
      if (clip.start >= end || clip.start + clip.duration <= start) continue
      for (const { input, from, to, count, preRoll, speed } of slices(clip, start, end, false)) {
        silenceUntil(sampleAt(from))
        const filters = audioFilters(clip, from - clip.start, preRoll, (to - from) * speed, count, speed)
        audio.push(graph.filter(`[${input}:a:0]`, filters))
        lastSample = sampleAt(to)
      }
    }
    if (audio.length) {
      silenceUntil(sampleAt(end))
      mix.push(graph.filter(graph.concatenate(audio, false), 'asetpts=N/SR/TB'))
    }
  }

  blackUntil(frameAt(end))
  // Re-index after concat, including one-frame shots with no next timestamp.
  let visual = graph.filter(graph.concatenate(video, true), `settb=1/${fps},setpts=N`)
  // Production titles and transitions are composed over all visual layers.
  for (const clip of project.timeline.renderer === 'production' ? [] : titles) {
    // Wrap at project resolution so a scaled preview breaks at the same words.
    const { lines, top, lineHeight, fontSize } = titleLayout(clip, project.timeline)
    const first = frameAt(clip.start)
    const last = frameAt(clip.start + clip.duration)
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue
      const file = `title-${graph.titles.size}.txt`
      graph.titles.set(file, line)
      const center = (top + (index + 0.5) * lineHeight) * canvas.scale
      visual = graph.filter(
        visual,
        titleFilter(clip, file, fontSize * canvas.scale, center, clip.start - start, first, last),
      )
    }
  }
  const maps = ['-map', visual]
  if (!frame) {
    if (!mix.length)
      mix.push(graph.filter(`anullsrc=r=${sampleRate}:cl=stereo,atrim=end_sample=${sampleAt(end)}`))
    const audio = graph.filter(
      ...mix,
      `amix=inputs=${mix.length}:normalize=0,alimiter=limit=0.98:level=0:latency=1`,
    )
    maps.push('-map', audio)
  }
  return {
    graph,
    maps,
    start,
    duration,
    canvas,
    frames: frameAt(end),
    kind: range.kind,
    windows,
    titles,
  }
}

export type Plan = ReturnType<typeof buildGraph>

// Bound open decoders and the Windows process command line. Split near a cut
// on an output-frame boundary, carrying clip-local offsets into both halves.
export function partition(project: Project, plan: Plan): Plan[] {
  const {
    graph,
    start,
    duration,
    frames,
    canvas: { fps },
  } = plan
  if (graph.sourceStarts.length <= 48 && graph.inputs.join(' ').length < 28000) return [plan]
  if (frames < 2) throw new Error('Too many changes inside one frame. Simplify the speed ramp.')
  const times = graph.sourceStarts.sort((a, b) => a - b)
  const nearCut = Math.ceil((times[Math.floor(times.length / 2)] - start) * fps - epsilon)
  const cut = (nearCut > 0 && nearCut < frames ? nearCut : Math.floor(frames / 2)) / fps
  const left = buildGraph(project, { kind: plan.kind, time: start, duration: cut })
  const right = buildGraph(project, { kind: plan.kind, time: start + cut, duration: duration - cut })
  return [...partition(project, left), ...partition(project, right)]
}

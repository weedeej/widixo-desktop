import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { validateTimeline } from '@widixo/core/shared/edit/validation'
import type { Project } from '@widixo/core/shared/model'
import { run } from '../process'
import { decimal } from './filters'
import { buildGraph, partition, type Plan, type RenderRange } from './graph'
import { composite } from './production'

export interface RenderOptions extends RenderRange {
  output: string
  progressive?: boolean
  signal?: AbortSignal
  onProgress?: (fraction: number) => void
}

function progressParser(duration: number, report?: (fraction: number) => void) {
  let pending = ''
  return (chunk: Buffer) => {
    const lines = (pending + chunk.toString()).split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) {
      const match = /^out_time_us=(\d+)/.exec(line)
      if (match) report?.(Math.min(0.99, Number(match[1]) / 1e6 / duration))
    }
  }
}

function mp4(kind: RenderOptions['kind']): string[] {
  return [
    '-c:a',
    'aac',
    '-b:a',
    kind === 'preview' ? '128k' : '192k',
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
  ]
}

function encoder({ kind, canvas }: Plan, batch: boolean, production: boolean): string[] {
  if (kind === 'frame')
    return ['-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '2', '-update', '1', '-f', 'image2']
  const preview = kind === 'preview'
  return [
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-r',
    decimal(canvas.fps),
    '-crf',
    production ? (preview ? '17' : '12') : preview ? '24' : '18',
    '-preset',
    preview ? 'ultrafast' : production ? 'veryfast' : 'medium',
    ...(production ? ['-g', '24'] : []),
    // Encode audio once after joining. Separate AAC encoders add priming at every cut.
    ...(batch || production ? ['-c:a', 'pcm_s16le', '-f', 'mov'] : mp4(kind)),
  ]
}

async function verify(file: string, plan: Plan, signal?: AbortSignal) {
  const probe = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,width,height,nb_frames,duration',
      '-of',
      'json',
      '-i',
      file,
    ],
    { signal },
  )
  const { streams } = JSON.parse(probe.toString()) as {
    streams: { codec_type: string; width: number; height: number; nb_frames: string; duration: string }[]
  }
  const video = streams.find((s) => s.codec_type === 'video')
  const audio = streams.find((s) => s.codec_type === 'audio')
  if (video?.width !== plan.canvas.width || video.height !== plan.canvas.height) {
    throw new Error('Rendered picture does not match the timeline size.')
  }
  if (plan.kind === 'frame') return
  if (Number(video.nb_frames) !== plan.frames) {
    throw new Error(
      `Expected ${plan.frames} frames, received ${video.nb_frames}. Check the source files.`,
    )
  }
  if (!audio || !(Math.abs(Number(audio.duration) - plan.duration) < 0.05)) {
    throw new Error('Rendered audio does not match the timeline duration.')
  }
}

async function encode(plan: Plan, project: Project, cwd: string, options: RenderOptions) {
  const { signal, onProgress, kind } = options
  const parts = partition(project, plan)
  const batch = parts.length > 1
  const production = project.timeline.renderer === 'production'
  const file = kind === 'frame' ? 'output.jpg' : production ? 'base.mov' : 'output.mp4'
  const manifest: string[] = []
  const flags = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror', '-progress', 'pipe:1']
  let previous = -1
  function report(fraction: number) {
    if (fraction <= previous) return
    previous = fraction
    onProgress?.(fraction * (production ? 0.25 : 1))
  }
  report(0)
  const share = batch ? 0.95 : 0.99
  let filterOption = '-/filter_complex'
  for (const [index, part] of parts.entries()) {
    signal?.throwIfAborted()
    const { graph, duration, maps } = part
    const name = batch ? `part-${index}.mov` : file
    // Text stays out of the filter language, including delimiters and percent escapes.
    await writeFile(join(cwd, 'filters.txt'), graph.lines.join(';\n'))
    for (const [title, text] of graph.titles) {
      await writeFile(join(cwd, title), text)
    }
    const args = () => [
      ...flags,
      ...graph.inputs,
      '-filter_complex_threads',
      '4',
      filterOption,
      'filters.txt',
      ...maps,
      ...encoder(part, batch, production),
      name,
    ]
    const progress = (value: number) =>
      report((share * (part.start - plan.start + value * duration)) / plan.duration)
    const render = () =>
      run('ffmpeg', args(), { cwd, signal, onData: progressParser(duration, progress) })
    try {
      await render()
    } catch (error) {
      // FFmpeg 9 removed -filter_complex_script. Older system builds may
      // predate the generic -/option syntax for loading an argument file.
      if (!(error instanceof Error && error.message.includes("Unrecognized option '/filter_complex'")))
        throw error
      filterOption = '-filter_complex_script'
      await render()
    }
    manifest.push(`file ${name}\nduration ${decimal(duration)}\n`)
    progress(1)
  }
  if (batch) {
    await writeFile(join(cwd, 'parts.txt'), manifest.join(''))
    const args = [
      ...flags,
      '-f',
      'concat',
      '-i',
      'parts.txt',
      '-c:v',
      'copy',
      '-af',
      'asetpts=N/SR/TB',
      ...(production ? ['-c:a', 'pcm_s16le', '-f', 'mov'] : mp4(kind)),
      file,
    ]
    await run('ffmpeg', args, {
      cwd,
      signal,
      onData: progressParser(plan.duration, (p) => report(share + 0.04 * p)),
    })
  }
  let result = join(cwd, file)
  if (production) {
    // For plain monitor footage the base already contains the complete
    // picture. Skip the browser round trip and keep the same production audio.
    const plain =
      options.progressive &&
      kind === 'preview' &&
      !project.timeline.clips.some(
        (clip) =>
          clip.start < plan.start + plan.duration &&
          clip.start + clip.duration > plan.start &&
          (clip.track === 'title' || clip.scene || clip.transition),
      )
    const { picture, audioSource } = plain
      ? { picture: result, audioSource: result }
      : await composite(project, plan, cwd, result, options)
    if (kind === 'frame') result = picture
    else {
      // Preserve exact FFmpeg audio timing and encode AAC only once.
      result = join(cwd, 'output.mp4')
      await run(
        'ffmpeg',
        [
          ...flags,
          '-i',
          picture,
          ...(plain ? [] : ['-i', audioSource]),
          '-map',
          '0:v:0',
          '-map',
          plain ? '0:a:0' : '1:a:0',
          '-c:v',
          'copy',
          ...mp4(kind),
          result,
        ],
        { signal },
      )
    }
  }
  await verify(result, plan, signal)
  return result
}

/** Render beside the destination, then publish in one rename. A cancelled or
 * failed export leaves the user's previous file untouched. */
export async function render(project: Project, options: RenderOptions): Promise<void> {
  const { signal, onProgress } = options
  signal?.throwIfAborted()
  const errors = validateTimeline(project)
  if (errors.length) throw new Error(errors.join('\n'))
  const output = resolve(options.output)
  const existing = await realpath(output).catch(() => undefined)
  const paths = existing
    ? await Promise.all(project.media.map((media) => realpath(media.path).catch(() => media.path)))
    : []
  if (existing && paths.some((path) => path.toLowerCase() === existing.toLowerCase())) {
    throw new Error('Choose an output path different from the source media.')
  }
  // A legacy quick project may receive a production scene through a tool.
  // Rendering it without the new layers would silently discard the edit.
  if (project.timeline.clips.some((c) => c.scene || c.envelope?.length)) {
    project = { ...project, timeline: { ...project.timeline, renderer: 'production' } }
  }
  const plan = buildGraph(project, options)
  await mkdir(dirname(output), { recursive: true })
  const cwd = await mkdtemp(join(dirname(output), '.cutline-'))
  try {
    const result = await encode(plan, project, cwd, options)
    signal?.throwIfAborted()
    await rename(result, output)
    onProgress?.(1)
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
  }
}

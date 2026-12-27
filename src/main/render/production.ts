import { fork } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, rename } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { epsilon } from '@widixo/core/shared/edit/timing'
import type { Media, Project } from '@widixo/core/shared/model'
import { run } from '../process'
import { decimal } from './filters'
import type { Plan } from './graph'
import type { RenderOptions } from './index'
import type { Layer, PictureProps, RenderJob } from './picture'

function runtime() {
  // Bundled Electron entry and source-based development/tests respectively.
  const dir = process.versions.electron
    ? join(__dirname, 'production')
    : resolve(__dirname, '../../../dist/production')
  if (existsSync(join(dir, 'worker.cjs'))) return dir
  throw new Error('Production renderer is missing. Rebuild or reinstall the Widixo host.')
}

// Stage just the visible range, once per visual layer. The browser receives
// generated names for local derivatives, never source paths or project notes.
async function stageLayer(
  media: Media,
  target: string,
  start: number,
  frames: number,
  plan: Plan,
  signal?: AbortSignal,
) {
  const image = media.kind === 'image'
  const { fps, width, height } = plan.canvas
  const seek = Math.max(0, start - Math.max(0.1, 2 / (media.fps || fps)))
  const size = Math.max(width, height)
  const filters = image
    ? []
    : [
        'settb=AVTB',
        'setpts=PTS-' + decimal(start - seek + 0.0005) + '/TB',
        'fps=' + fps + ':start_time=0:round=up:eof_action=pass',
        'tpad=stop_mode=clone:stop=' + frames,
      ]
  filters.push(
    `scale=w='min(iw,${size})':h='min(ih,${size})':force_original_aspect_ratio=decrease:force_divisible_by=2`,
    'setsar=1',
  )
  await run(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-xerror',
      '-protocol_whitelist',
      'file',
      ...(image ? [] : ['-noaccurate_seek', '-ss', decimal(seek)]),
      '-i',
      resolve(media.path),
      '-map',
      '0:V:0',
      '-an',
      '-vf',
      filters.join(','),
      '-frames:v',
      String(image ? 1 : frames),
      ...(image || plan.kind === 'frame'
        ? ['-update', '1']
        : ['-c:v', 'libx264', '-crf', '14', '-pix_fmt', 'yuv420p', '-g', '24', '-preset', 'veryfast']),
      target,
    ],
    { signal },
  )
  if (!existsSync(target)) throw new Error('Could not prepare a visible layer from ' + media.name)
}

async function stagePictures(
  project: Project,
  plan: Plan,
  site: string,
  base: string,
  signal?: AbortSignal,
) {
  const { width, height } = project.timeline
  const input: PictureProps = {
    ...plan.canvas,
    canvas: { width, height },
    frames: plan.frames,
    base,
    shots: [],
    titles: [],
  }
  const sources = new Map(project.media.map((asset) => [asset.id, asset]))
  const frameAt = (t: number) => Math.ceil((t - plan.start) * plan.canvas.fps - epsilon)
  let index = 0
  for (const clip of plan.titles) {
    const from = frameAt(clip.start)
    const end = frameAt(clip.start + clip.duration)
    const { id, transition, text, fontSize, color, position, autoTitle } = clip
    input.titles.push({
      id,
      from,
      end,
      elapsed: plan.start - clip.start,
      transition,
      text,
      fontSize,
      color,
      position,
      autoTitle,
    })
  }
  for (const window of plan.windows) {
    const { clip } = window
    if (!clip.scene && !clip.transition) continue
    const from = frameAt(window.start)
    const end = frameAt(window.end)
    if (from >= end) continue
    const timing = { from, end, elapsed: plan.start - clip.start, transition: clip.transition }
    const layers: Layer[] = []
    const primary = sources.get(clip.mediaId!)!
    let panels = 1
    for (const layer of clip.scene?.layers ?? []) {
      const panel = layer.kind === 'media' ? panels++ : 0
      const start = clip.start + layer.start
      const first = Math.max(from, frameAt(start))
      const last = Math.min(end, frameAt(start + layer.duration))
      if (first >= last) continue
      const elapsed = Math.max(0, plan.start + first / plan.canvas.fps - start)
      const item: Layer = {
        ...layer,
        from: first,
        frames: last - first,
        elapsed: elapsed + (layer.offset ?? 0),
        panel: layer.panel ?? panel,
      }
      if (layer.kind === 'media') {
        const source = sources.get(layer.mediaId!)!
        const suffix = source.kind === 'image' || plan.kind === 'frame' ? '.png' : '.mp4'
        item.file = 'layer-' + index++ + suffix
        item.aspect = source.width / source.height
        await stageLayer(
          source,
          join(site, 'public', item.file),
          (layer.sourceIn ?? 0) + elapsed,
          item.frames,
          plan,
          signal,
        )
      }
      layers.push(item)
    }
    input.shots.push({
      ...timing,
      layers,
      panels: clip.scene?.panels ?? panels,
      layout: clip.scene?.layout ?? 'full',
      background: clip.scene?.background,
      aspect: primary.width / primary.height,
    })
  }
  return input
}

function renderWorker(dir: string, job: RenderJob, options: RenderOptions) {
  const { signal, onProgress } = options
  signal?.throwIfAborted()
  return new Promise<void>((resolveJob, reject) => {
    const child = fork(join(dir, 'worker.cjs'), [], {
      cwd: resolve(dir, '../..'),
      execArgv: [],
      silent: true,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ...(process.env.NODE_TEST_CONTEXT && { NODE_ENV: 'test' }),
      },
    })
    let error = ''
    let complete = false
    const cancel = () => {
      if (child.connected) child.send('cancel')
    }
    signal?.addEventListener('abort', cancel, { once: true })
    child.stdout?.resume()
    child.stderr?.on('data', (chunk) => {
      error = (error + chunk.toString()).slice(-1800)
    })
    child.on('message', (message) => {
      if (typeof message === 'number') onProgress?.(0.32 + 0.65 * message)
      if (message === 'done') complete = true
    })
    child.on('error', (err) => {
      error = err.message
    })
    child.on('close', (code) => {
      signal?.removeEventListener('abort', cancel)
      if (signal?.aborted) reject(signal.reason)
      else if (code !== 0 || !complete)
        reject(new Error('Production render failed. ' + (error.trim() || 'Worker closed.')))
      else resolveJob()
    })
    child.send(job)
  })
}

export async function composite(
  project: Project,
  plan: Plan,
  cwd: string,
  base: string,
  options: RenderOptions,
) {
  const dir = runtime()
  const site = join(cwd, 'site')
  const output = join(cwd, plan.kind === 'frame' ? 'picture.jpg' : 'picture.mp4')
  const staged = join(site, 'public', basename(base))
  options.signal?.throwIfAborted()
  await cp(join(dir, 'site'), site, { recursive: true })
  await rename(base, staged)
  const input = await stagePictures(project, plan, site, basename(base), options.signal)
  options.onProgress?.(0.32)
  await renderWorker(dir, { site, output, input, kind: plan.kind }, options)
  return { picture: output, audioSource: staged }
}

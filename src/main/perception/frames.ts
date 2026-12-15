import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Media } from '@widixo/core/shared/model'
import { run } from '../process'
import { inspectTimes, contactTime } from '@widixo/core/shared/perception/times'
export { inspectTimes, contactTime } from '@widixo/core/shared/perception/times'

/** Each seek decodes one frame. The contact sheet never needs a full video decode. */
type Sample = { media: Media; time: number }
async function sheet(
  samples: Sample[],
  cacheDir: string,
  width: number,
  height: number,
  labels: boolean,
  signal?: AbortSignal,
  columns = 3,
) {
  signal?.throwIfAborted()
  // Relinking keeps the media ID. Never reuse context from its previous source.
  const sources = await Promise.all(
    samples.map(async ({ media, time }) => {
      const { mtimeNs, size } = await stat(media.path, { bigint: true })
      return [media.path, mtimeNs.toString(), size.toString(), time]
    }),
  )
  // Preserve the cache key of existing posters and three-column storyboards.
  const key = JSON.stringify([sources, width, height, labels, ...(columns === 3 ? [] : [columns])])
  const path = join(cacheDir, createHash('sha256').update(key).digest('hex') + '.jpg')
  if (existsSync(path)) return path
  await mkdir(cacheDir, { recursive: true })
  const args = ['-v', 'error', '-nostdin', '-filter_complex_threads', '1']
  const filters: string[] = []
  const positions: string[] = []
  const windowsFont = existsSync('C:/Windows/Fonts/arial.ttf')
    ? "fontfile='C\\:/Windows/Fonts/arial.ttf':"
    : ''
  samples.forEach(({ media, time }, i) => {
    args.push('-threads', '1', '-protocol_whitelist', 'file')
    // Even a zero seek can skip the only frame of a JPEG.
    if (time > 0) args.push('-ss', String(time))
    args.push('-i', media.path)
    const label = labels
      ? `,drawtext=${windowsFont}text='${time.toFixed(2)}s':fontcolor=white:fontsize=18:x=9:y=h-th-9:box=1:boxcolor=black@0.7:boxborderw=4`
      : ''
    const scale = `scale=w='max(2,trunc(min(${width},${height}*dar)/2)*2)':h='max(2,trunc(min(${height},${width}/dar)/2)*2)'`
    const pad = `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`
    filters.push(`[${i}:V:0]trim=end_frame=1,setpts=PTS-STARTPTS,${scale},${pad}${label}[v${i}]`)
    positions.push(`${(i % columns) * width}_${Math.floor(i / columns) * height}`)
  })
  const inputs = samples.map((_, i) => `[v${i}]`).join('')
  if (samples.length > 1) {
    filters.push(
      `${inputs}xstack=inputs=${samples.length}:layout=${positions.join('|')}:fill=black[out]`,
    )
  }
  args.push(
    '-filter_complex',
    filters.join(';'),
    '-map',
    samples.length > 1 ? '[out]' : '[v0]',
    '-frames:v',
    '1',
    '-c:v',
    'mjpeg',
    '-q:v',
    '3',
    '-f',
    'image2pipe',
    'pipe:1',
  )
  let jpeg: Buffer
  try {
    jpeg = await run('ffmpeg', args, { signal })
  } catch (error) {
    // Minimal FFmpeg builds can lack the optional font libraries.
    if (labels && /drawtext|fontconfig/i.test(String(error))) {
      return sheet(samples, cacheDir, width, height, false, signal, columns)
    }
    throw error
  }
  if (!jpeg.length) throw new Error('No decodable frame at the requested time.')
  await writeFile(path, jpeg)
  return path
}

export function poster(media: Media, cacheDir: string, signal?: AbortSignal) {
  const time = media.duration > 1 ? Math.min(2, media.duration * 0.1) : 0
  return sheet([{ media, time }], cacheDir, 384, 216, false, signal)
}

export function contactSheet(samples: Sample[], cacheDir: string, signal: AbortSignal) {
  if (!samples.length || samples.length > 6) throw new Error('Choose one to six moments.')
  return sheet(
    samples.map(({ media, time }) => ({ media, time: contactTime(media, time) })),
    cacheDir,
    320,
    204,
    true,
    signal,
  )
}

export async function inspectFrames(
  media: Media,
  cacheDir: string,
  times?: number[],
  signal?: AbortSignal,
) {
  const seeks = inspectTimes(media, times)
  const portrait = media.height > media.width
  if (media.kind === 'image') {
    return [
      await sheet(
        [{ media, time: 0 }],
        cacheDir,
        portrait ? 540 : 960,
        portrait ? 960 : 540,
        false,
        signal,
      ),
    ]
  }
  const size = seeks.length === 1 ? 2 : 1
  const width = (portrait ? 240 : 384) * size
  const height = (portrait ? 426 : 216) * size
  return [
    await sheet(
      seeks.map((time) => ({ media, time })),
      cacheDir,
      width,
      height,
      true,
      signal,
    ),
  ]
}

interface SurveyTile {
  mediaId: string
  time: number
  sheet: number
  tile: number
}

/** Decode one original at a time. A single stack of 30 full-resolution
 * decoders can exhaust memory, and one missing source would lose the page. */
export async function surveySheets(media: Media[], cacheDir: string, signal: AbortSignal) {
  signal.throwIfAborted()
  if (media.length > 30) throw new Error('Survey up to 30 sources at a time.')
  const images: string[] = []
  const tiles: SurveyTile[] = []
  const unavailable: string[] = []
  const thumbnails: Sample[] = []
  for (const source of media) {
    if (source.kind === 'audio') continue
    const times =
      source.kind === 'image'
        ? [0]
        : inspectTimes(
            source,
            [0.12, 0.5, 0.88].map((p) => p * source.duration),
          )
    const before = thumbnails.length
    for (const time of times) {
      try {
        // Recompute the poster key from the current original, even on cache hits.
        const path =
          source.kind === 'image'
            ? await poster(source, cacheDir, signal)
            : await sheet([{ media: source, time }], cacheDir, 192, 128, false, signal)
        thumbnails.push({ media: { ...source, path }, time: 0 })
        const index = thumbnails.length - 1
        tiles.push({
          mediaId: source.id,
          time,
          sheet: 1 + Math.floor(index / 30),
          tile: 1 + (index % 30),
        })
      } catch {
        signal.throwIfAborted()
      }
    }
    if (before === thumbnails.length) unavailable.push(source.id)
  }
  for (let i = 0; i < thumbnails.length; i += 30) {
    images.push(await sheet(thumbnails.slice(i, i + 30), cacheDir, 192, 128, false, signal, 6))
  }
  signal.throwIfAborted()
  return { images, tiles, unavailable }
}

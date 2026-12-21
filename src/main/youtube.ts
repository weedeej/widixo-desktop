import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rename, rm, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { run } from './process'
import { probeMedia } from './perception'
import type { Production } from './production'
import { downloader, mediaTools } from './dependencies/media'

const videoId = /^[\w-]{11}$/
const watchUrl = (id: string) => 'https://www.youtube.com/watch?v=' + id
export const youtubeInput = z.strictObject({
  url: z.string().trim().min(1).max(2048),
  format: z.enum(['mp4', 'mp3', 'wav', 'm4a']).default('mp4'),
  maxHeight: z
    .union([z.literal(360), z.literal(720), z.literal(1080), z.literal(1440), z.literal(2160)])
    .default(1080),
  start: z.number().nonnegative().max(86400).optional(),
  end: z.number().positive().max(86400).optional(),
})
type Input = z.output<typeof youtubeInput>

// Reconstruct a single watch URL from the video ID. Drop playlist, tracking,
// redirect, timestamp and account parameters before calling the downloader.
export function youtubeId(raw: string) {
  let link: URL
  try {
    link = new URL(raw)
  } catch {
    throw new Error('Paste a complete YouTube video link.')
  }
  const host = link.hostname.replace(/^www\./, '')
  const video =
    host === 'youtu.be'
      ? link.pathname.slice(1)
      : ['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com'].includes(host)
        ? link.pathname === '/watch'
          ? link.searchParams.get('v')
          : link.pathname.match(/^\/(?:embed|shorts|live)\/([\w-]{11})\/?$/)?.[1]
        : undefined
  if (
    !video ||
    !videoId.test(video) ||
    !['http:', 'https:'].includes(link.protocol) ||
    link.username ||
    link.password ||
    link.port
  )
    throw new Error('Choose one YouTube video or Short.')
  return video
}

export function youtubeArgs(input: Input) {
  const id = youtubeId(input.url)
  const start = input.start ?? 0
  if (input.end !== undefined && input.end <= start) throw new Error('End must be after start.')
  const range =
    start || input.end
      ? ['--download-sections', '*' + start + '-' + (input.end ?? 'inf'), '--force-keyframes-at-cuts']
      : []
  const limit = '[height<=' + input.maxHeight + ']'
  return [
    '--ignore-config',
    '--no-plugin-dirs',
    '--no-cache-dir',
    '--no-playlist',
    '--no-progress',
    '--no-simulate',
    '--js-runtimes',
    'node',
    '--socket-timeout',
    '20',
    '--retries',
    '2',
    '--extractor-retries',
    '2',
    '--max-filesize',
    '8G',
    '--match-filters',
    '!is_live & !is_upcoming',
    '-f',
    input.format === 'mp4' ? 'bv*' + limit + '+ba/b' + limit : 'ba/b',
    '--merge-output-format',
    'mkv',
    '--output',
    'source.%(ext)s',
    '--print',
    'after_move:%(title)j',
    ...range,
    '--',
    watchUrl(id),
  ]
}

export const youtubeSearchInput = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .regex(/^[^\p{C}]+$/u),
  limit: z.int().min(1).max(12).default(5),
})

const searchEntry = z.object({
  ie_key: z.literal('Youtube'),
  id: z.string().regex(videoId),
  title: z.string(),
  channel: z.string().nullish(),
  uploader: z.string().nullish(),
  duration: z.number().nonnegative().nullish(),
  live_status: z.enum(['not_live', 'was_live']).nullish(),
  availability: z.literal('public').nullish(),
})

function displayText(value: string, limit: number) {
  return value
    .replace(/[\p{C}\s]+/gu, ' ')
    .trim()
    .slice(0, limit)
}

// Read listing metadata only. Resolving streams and downloading media are
// separate operations that require an explicit import.
export async function searchYoutube(raw: unknown, signal: AbortSignal, dataRoot: string) {
  const { query, limit } = youtubeSearchInput.parse(raw)
  const binary = await downloader(dataRoot, signal)
  const output = await run(
    binary,
    [
      '--ignore-config',
      '--no-plugin-dirs',
      '--no-cache-dir',
      '--socket-timeout',
      '10',
      '--retries',
      '1',
      '--extractor-retries',
      '1',
      '--flat-playlist',
      '--simulate',
      '--print',
      '%(.{id,title,channel,uploader,duration,live_status,availability,ie_key})j',
      '--',
      'ytsearch' + limit + ':' + query,
    ],
    {
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      stopChildren: true,
      maxBytes: 256 * 1024,
    },
  ).catch(() => {
    signal.throwIfAborted()
    throw new Error('Public YouTube search is unavailable. Try again or provide a video link.')
  })
  signal.throwIfAborted()
  const videos = []
  const seen = new Set<string>()
  for (const line of output.toString().split(/\r?\n/)) {
    if (!line.trim()) continue
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      continue
    }
    const entry = searchEntry.safeParse(raw)
    if (!entry.success) continue
    const { id, title, channel, uploader, duration } = entry.data
    const name = displayText(title, 240)
    if (!name || seen.has(id)) continue
    seen.add(id)
    const author = displayText(channel || uploader || '', 120)
    videos.push({
      title: name,
      url: watchUrl(id),
      channel: author,
      duration: duration ?? null,
    })
    if (videos.length === limit) break
  }
  return {
    data: {
      source: 'yt-dlp',
      videos,
      activity: 'yt-dlp · ' + videos.length + (videos.length === 1 ? ' result' : ' results'),
    },
  }
}

export async function convertYoutube(
  source: string,
  output: string,
  format: Input['format'],
  signal: AbortSignal,
) {
  const codec =
    format === 'mp4'
      ? [
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-vf',
          'scale=trunc(iw/2)*2:trunc(ih/2)*2',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '18',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-movflags',
          '+faststart',
        ]
      : [
          '-map',
          '0:a:0',
          '-vn',
          '-ar',
          '48000',
          ...(format === 'wav'
            ? ['-c:a', 'pcm_s16le']
            : format === 'mp3'
              ? ['-c:a', 'libmp3lame', '-q:a', '2']
              : ['-c:a', 'aac', '-b:a', '192k']),
        ]
  await run(
    'ffmpeg',
    [
      '-nostdin',
      '-loglevel',
      'error',
      '-n',
      '-protocol_whitelist',
      'file',
      '-i',
      source,
      '-map_metadata',
      '-1',
      '-map_chapters',
      '-1',
      ...codec,
      output,
    ],
    { signal },
  )
}

export async function importYoutube(
  production: Production,
  input: Input,
  signal: AbortSignal,
  progress: (n: number) => void,
) {
  const args = youtubeArgs(input)
  const { store } = production
  const projectId = store.project.id
  const binary = await downloader(dirname(store.root), signal)
  await mediaTools?.prepare(signal)
  const dir = join(store.root, 'downloads', projectId)
  await mkdir(dir, { recursive: true })
  const work = await mkdtemp(join(dir, '.transfer-'))
  const output = join(dir, randomUUID() + '.' + input.format)
  let imported = false
  try {
    progress(0.05)
    const title = await run(binary, args, {
      cwd: work,
      signal,
      needsMediaTools: true,
      maxBytes: 65536,
      stopChildren: true,
    }).catch((error: Error) => {
      signal.throwIfAborted()
      if (/sign in|bot|log in|private video/i.test(error.message))
        throw new Error(
          'YouTube requires sign-in for this video. Choose a public video or import your own file.',
        )
      if (/runtime|challenge|signature solving/i.test(error.message))
        throw new Error(
          'YouTube could not verify playback. Check that a supported Node.js or Deno runtime is on PATH.',
        )
      if (/ffmpeg/i.test(error.message))
        throw new Error(
          'Could not process that YouTube range. Check FFmpeg and the start and end times.',
        )
      throw new Error(
        'YouTube could not deliver that video. Check the link, availability, format and network.',
      )
    })
    const file = (await readdir(work)).find((f) =>
      /^source\.(?:mp4|mkv|m4a|mov|webm|opus|ogg|mp3|wav|aac)$/i.test(f),
    )
    if (!file) throw new Error('No media returned. Choose an available recording below 8 GiB.')
    const source = join(work, file)
    if ((await stat(source)).size > 8 * 1024 ** 3) throw new Error('Choose a smaller range below 8 GiB.')
    progress(0.55)
    const converted = join(work, 'converted.' + input.format)
    await convertYoutube(source, converted, input.format, signal).catch(() => {
      signal.throwIfAborted()
      throw new Error('Could not convert the selected tracks. Check the source and FFmpeg installation.')
    })
    progress(0.9)
    await rename(converted, output)
    const media = await probeMedia(output, store.cache, signal)
    signal.throwIfAborted()
    if (store.project.id !== projectId) throw new Error('The project changed. Import the link again.')
    let name = 'YouTube ' + youtubeId(input.url)
    try {
      const text: unknown = JSON.parse(title.toString().trim().split(/\r?\n/).at(-1)!)
      if (typeof text === 'string')
        name =
          text
            .replace(/[\p{C}<>:"/\\|?*]/gu, ' ')
            .trim()
            .slice(0, 120) || name
    } catch {
      /* A missing title does not invalidate the recording. */
    }
    media.name = name + '.' + input.format
    production.addGenerated(media)
    imported = true
    progress(1)
    return {
      data: {
        mediaId: media.id,
        name: media.name,
        kind: media.kind,
        duration: media.duration,
        width: media.width,
        height: media.height,
        hasAudio: media.hasAudio,
        activity: 'Imported ' + media.name,
      },
    }
  } finally {
    if (!imported) await unlink(output).catch(() => {})
    await rm(work, { recursive: true, force: true, maxRetries: 4 }).catch(() => {})
  }
}

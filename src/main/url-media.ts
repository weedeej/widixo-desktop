import { randomUUID } from 'node:crypto'
import dns from 'node:dns'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, unlink } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import https from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { basename, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Address4, Address6 } from 'ip-address'
import type { Media } from '@widixo/core/shared/model'
import { probeMedia } from './perception'
import { run } from './process'
import type { Store } from './store'

const mediaLimit = 8 * 1024 ** 3
const publicLink = 'Choose a direct, public HTTPS media link without embedded credentials.'
const tooLarge = 'File exceeds 8 GiB.'
class ImportError extends Error {}

function isPublic(address: string) {
  switch (isIP(address)) {
    case 4:
      return new Address4(address).isGlobal()
    case 6:
      return new Address6(address).isGlobal()
    default:
      return false
  }
}

// Validate the exact records used by the socket. A separate DNS preflight
// would allow a second lookup to return a different, private address.
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, records) => {
    if (error) return callback(error, '')
    if (!records.length || records.some(({ address }) => !isPublic(address)))
      return callback(new ImportError(publicLink), '')
    if (options.all) callback(null, records)
    else callback(null, records[0].address, records[0].family)
  })
}

async function openMedia(input: string, signal: AbortSignal) {
  let url = URL.parse(input)
  // Match the Fetch redirect limit. No cookies, referrer or authorization
  // headers are carried forward, even between requests to the same origin.
  for (let redirects = 0; redirects <= 20; redirects++) {
    signal.throwIfAborted()
    if (!url || url.protocol !== 'https:' || url.username || url.password)
      throw new ImportError(publicLink)
    // Literal addresses bypass Node's lookup hook.
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (isIP(host) && !isPublic(host)) throw new ImportError(publicLink)
    const target = url
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      https
        .get(target, { agent: false, signal, lookup: publicLookup, rejectUnauthorized: true }, resolve)
        .once('error', reject)
    })
    const status = response.statusCode
    if (status === 200) return response
    response.destroy()
    if (!status || ![301, 302, 303, 307, 308].includes(status) || !response.headers.location)
      throw new ImportError('The media link was rejected or expired. Request a fresh direct link.')
    url = URL.parse(response.headers.location, url)
  }
  throw new ImportError('Too many redirects. Choose a direct media link.')
}

async function transfer(
  input: string,
  file: string,
  signal: AbortSignal,
  progress: (fraction: number) => void,
) {
  const response = await openMedia(input, signal)
  const length = Number(response.headers['content-length'])
  if (length > mediaLimit) {
    response.destroy()
    throw new ImportError(tooLarge)
  }
  let size = 0
  let percent = 0
  const limit = new Transform({
    transform(chunk, encoding, done) {
      size += chunk.length
      if (size > mediaLimit) return done(new ImportError(tooLarge))
      const next = Math.floor((size / length) * 100)
      if (next > percent && next < 100) {
        percent = next
        progress(percent / 100)
      }
      done(null, chunk)
    },
  })
  await pipeline(response, limit, createWriteStream(file, { flags: 'wx' }), { signal })
  if (!size || (Number.isFinite(length) && size !== length))
    throw new ImportError('The download is empty or incomplete. Request a fresh direct link.')
}

// Signed URLs often have no file extension. Identify the actual container
// before normal editor probing. Never open a playlist or manifest as media.
const formats = [
  'mov',
  'matroska',
  'avi',
  'mpeg',
  'mpegts',
  'mxf',
  'asf',
  'flv',
  'png_pipe',
  'jpeg_pipe',
  'webp_pipe',
  'bmp_pipe',
  'tiff_pipe',
  'gif',
  'apng',
  'wav',
  'mp3',
  'aiff',
  'aac',
  'ogg',
  'flac',
]
async function mediaExtension(file: string, signal: AbortSignal) {
  const info = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-format_whitelist',
      formats.join(','),
      '-show_entries',
      'format=format_name:format_tags=major_brand:stream=codec_type,codec_name:stream_disposition=attached_pic',
      '-of',
      'json',
      '-i',
      file,
    ],
    { signal },
  )
  const {
    streams,
    format,
  }: {
    streams: { codec_type: string; codec_name: string; disposition?: { attached_pic?: number } }[]
    format: { format_name: string; tags?: { major_brand?: string } }
  } = JSON.parse(info.toString())
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const name = format.format_name.split(',')[0]
  if (!formats.includes(name)) throw new Error('Unsupported container')
  switch (name) {
    case 'mov': {
      const brand = format.tags?.major_brand?.trim()
      if (brand === 'avif' || brand === 'heic') return brand
      if (!video) return 'm4a'
      return brand === 'qt' ? 'mov' : 'mp4'
    }
    case 'matroska':
      return streams.every((s) => ['vp8', 'vp9', 'av1', 'opus', 'vorbis'].includes(s.codec_name))
        ? 'webm'
        : 'mkv'
    case 'asf':
      return video ? 'wmv' : 'wma'
    case 'mpegts':
      return 'ts'
    case 'ogg':
      return video ? 'ogv' : 'ogg'
    case 'apng':
      return 'png'
    default:
      return name.replace(/_pipe$/, '')
  }
}

export async function downloadMedia(
  url: string,
  store: Store,
  signal: AbortSignal,
  progress: (fraction: number) => void,
): Promise<Media> {
  signal.throwIfAborted()
  const projectId = store.project.id
  const dir = join(store.root, 'downloads', projectId)
  await mkdir(dir, { recursive: true })
  const work = await mkdtemp(join(dir, '.transfer-'))
  const partial = join(work, 'media.part')
  let file: string | undefined
  let poster: string | undefined
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)])
  let downloaded = false
  try {
    await transfer(url, partial, timeout, progress)
    downloaded = true
    const extension = await mediaExtension(partial, timeout)
    const output = join(dir, randomUUID() + '.' + extension)
    await rename(partial, output)
    file = output
    // Stage the poster here so a failed audio decode cannot orphan it in the cache.
    const media = await probeMedia(file, work, timeout)
    if (media.poster) {
      const cached = join(store.cache, basename(media.poster))
      await rename(media.poster, cached)
      poster = cached
      media.poster = cached
    }
    await rm(work, { recursive: true, force: true, maxRetries: 4 })
    media.name = 'Imported ' + media.kind + '.' + extension
    progress(1)
    timeout.throwIfAborted()
    if (store.project.id !== projectId)
      throw new ImportError('The project changed. Import the link again.')
    return media
  } catch (error) {
    if (poster) await unlink(poster).catch(() => {})
    if (file) await unlink(file).catch(() => {})
    await rm(work, { recursive: true, force: true, maxRetries: 4 }).catch(() => {})
    signal.throwIfAborted()
    if (timeout.aborted) throw new Error('The media import timed out. Try again.')
    if (error instanceof ImportError) throw error
    // Network and decoder diagnostics may contain a signed URL or private paths.
    throw new Error(
      downloaded
        ? 'The link did not return supported audio, video or an image. Check the media and FFmpeg.'
        : 'Could not download the media. Check the direct link, network and available disk space.',
    )
  }
}

import { openAsBlob } from 'node:fs'
import { extname, isAbsolute } from 'node:path'
import type { MediaDecoder } from '@widixo/core/assistant/api/analysis'
import { requestBytes } from '@widixo/core/assistant/api/model-context'
import type { Media } from '@widixo/core/shared/model'
import { audioSample } from '../perception/audio-sample'
import { run } from '../process'

function inline(data: Buffer, mime: string, budget: number) {
  const url = 'data:' + mime + ';base64,' + data.toString('base64')
  if (!data.length || url.length > budget) throw new Error('Request a smaller sample.')
  return url
}

// FFprobe groups MP4 with MOV and WebM with Matroska. Require both a matching
// container and the expected tracks, including after a relink or file change.
async function originalSource(media: Media, signal: AbortSignal) {
  signal.throwIfAborted()
  const ext = extname(media.path).toLowerCase()
  const file = await openAsBlob(media.path)
  const info = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-of',
      'json',
      '-show_entries',
      'format=format_name:stream=codec_type:stream_disposition=attached_pic',
      '-i',
      media.path,
    ],
    { signal },
  )
  signal.throwIfAborted()
  const {
    format,
    streams,
  }: {
    format: { format_name: string }
    streams: { codec_type: string; disposition?: { attached_pic?: number } }[]
  } = JSON.parse(info.toString())
  const formats = format.format_name.split(',')
  const mp4 = formats.includes('mp4') && ['.mp4', '.m4v', '.m4a'].includes(ext)
  const webm = formats.includes('webm') && ext === '.webm'
  const typed = (type: string) => file.slice(0, file.size, type)
  if (media.kind === 'video') {
    if (!streams.some((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)) return
    if (mp4) return typed('video/mp4')
    if (webm) return typed('video/webm')
  }
  // Audio-only sharing must never carry an unrecognized video or artwork track.
  if (media.kind !== 'audio' || !streams.length || !streams.every((s) => s.codec_type === 'audio'))
    return
  if (mp4) return typed('audio/mp4')
  if (webm) return typed('audio/webm')
  if (formats.includes('wav')) return typed('audio/wav')
  if (formats.includes('mp3')) return typed('audio/mpeg')
  if (formats.includes('ogg')) return typed('audio/ogg')
}

export function desktopDecoder(media: Media, signal: AbortSignal): MediaDecoder {
  if (!isAbsolute(media.path)) throw new Error('Relink the original on this desktop.')
  const lifetime = new AbortController()
  const running = AbortSignal.any([signal, lifetime.signal])
  const input = (time: number) => {
    if (!Number.isFinite(time) || time < 0 || time >= media.duration)
      throw new Error('Choose an available source time.')
    return ['-threads', '1', '-protocol_whitelist', 'file', '-ss', String(time), '-i', media.path]
  }
  async function decode(args: string[], budget: number) {
    if (budget <= 0) throw new Error('Request a smaller sample.')
    return run(
      'ffmpeg',
      ['-v', 'error', '-nostdin', '-filter_complex_threads', '1', ...args, 'pipe:1'],
      { signal: running, maxBytes: budget },
    )
  }
  return {
    // Original access is separate from the sample decoders. Core authorizes
    // this route and the broker rechecks consent against the saved connection.
    original: () => originalSource(media, running),
    async frames(times, spec, budget) {
      const crop = spec?.crop
      if (crop && (crop.x + crop.width > media.width || crop.y + crop.height > media.height))
        throw new Error('Crop is outside the source.')
      const w = crop?.width ?? media.width
      const h = crop?.height ?? media.height
      const ratio = Math.min(1, 640 / Math.max(w, h))
      const width = spec?.size?.width ?? Math.max(1, Math.round(w * ratio))
      const height = spec?.size?.height ?? Math.max(1, Math.round(h * ratio))
      if (width * height > requestBytes) throw new Error('Request a smaller frame.')
      const region = crop ? 'crop=' + [w, h, crop.x, crop.y].join(':') + ':exact=1,' : ''
      const images: string[] = []
      for (const time of times) {
        const jpeg = await decode(
          [
            ...input(time),
            '-map',
            '0:V:0',
            '-map_metadata',
            '-1',
            '-an',
            '-frames:v',
            '1',
            '-vf',
            region + 'scale=' + width + ':' + height + ',setsar=1',
            '-c:v',
            'mjpeg',
            '-q:v',
            '3',
            '-f',
            'image2pipe',
          ],
          budget,
        )
        const url = inline(jpeg, 'image/jpeg', budget)
        budget -= url.length
        images.push(url)
      }
      return images
    },
    async audio(start, end, budget) {
      if (start < 0 || end <= start || end > media.duration || budget <= 0)
        throw new Error('Choose an available audio range.')
      const url = await audioSample(
        media,
        { sourceIn: start, duration: end - start },
        running,
        24000,
        budget,
      )
      if (url.length > budget) throw new Error('Request a smaller sample.')
      return url
    },
    async video(times) {
      if (!times.length) throw new Error('Choose frames to sample.')
      const ratio = Math.min(1, 640 / Math.max(media.width, media.height))
      const even = (v: number) => Math.max(2, Math.floor((v * ratio) / 2) * 2)
      const scale = 'scale=' + even(media.width) + ':' + even(media.height) + ',setsar=1'
      const clips = times.map(
        (_, i) => '[' + i + ':V:0]trim=end_frame=1,setpts=PTS-STARTPTS,' + scale + '[v' + i + ']',
      )
      const sources = times.map((_, i) => '[v' + i + ']').join('')
      clips.push(sources + 'concat=n=' + times.length + ':v=1:a=0,settb=1/1,setpts=N[out]')
      const mp4 = await decode(
        [
          ...times.flatMap(input),
          '-filter_complex',
          clips.join(';'),
          '-map',
          '[out]',
          '-map_metadata',
          '-1',
          '-an',
          '-r',
          '1',
          '-pix_fmt',
          'yuv420p',
          '-c:v',
          'libx264',
          '-movflags',
          'frag_keyframe+empty_moov',
          '-f',
          'mp4',
        ],
        requestBytes,
      )
      return inline(mp4, 'video/mp4', requestBytes)
    },
    close() {
      lifetime.abort()
    },
  }
}

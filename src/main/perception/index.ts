import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import type { Media } from '@widixo/core/shared/model'
import { run } from '../process'
import { waveform } from './audio'
import { poster } from './frames'

export { analyzeMusic } from './music'
export { inspectFrames } from './frames'
export { analyzeMotion, detectScenes } from './vision'
export { transcribe } from './speech'

interface Stream {
  codec_type: string
  width?: number
  height?: number
  avg_frame_rate?: string
  r_frame_rate?: string
  duration?: string
  nb_frames?: string
  disposition?: { attached_pic?: number }
  side_data_list?: { rotation?: number }[]
  tags?: { rotate?: string }
}

function rate(fraction?: string) {
  const [numerator, denominator] = (fraction ?? '').split('/').map(Number)
  const fps = numerator / denominator
  return Number.isFinite(fps) && fps > 0 ? fps : 0
}

export async function probeMedia(path: string, cacheDir: string, signal?: AbortSignal): Promise<Media> {
  path = resolve(path)
  if (!(await stat(path)).isFile()) throw new Error(`Expected a local file at ${path}.`)
  const output = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-of',
      'json',
      '-show_entries',
      'format=format_name,duration:stream=codec_type,width,height,avg_frame_rate,r_frame_rate,duration,nb_frames:stream_disposition=attached_pic:stream_tags=rotate:stream_side_data=rotation',
      '-i',
      path,
    ],
    { signal },
  )
  const {
    format,
    streams,
  }: {
    format: { format_name: string; duration?: string }
    streams: Stream[]
  } = JSON.parse(output.toString())

  // Cover art in a song is not an editable video track.
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const audio = streams.find((s) => s.codec_type === 'audio')
  if (!video && !audio) throw new Error(`No playable tracks in ${basename(path)}.`)
  const still =
    video &&
    !audio &&
    (/(_pipe$|^image2$|^ico$)/.test(format.format_name) ||
      (Number(video.nb_frames) === 1 && /\.(gif|apng|avif|heic)$/i.test(path)))
  const duration = still ? 0 : Number(format.duration ?? video?.duration ?? audio?.duration)
  if (!still && !(Number.isFinite(duration) && duration > 0)) {
    throw new Error(`Cannot determine the duration of ${basename(path)}.`)
  }
  const rotation =
    video?.side_data_list?.find((s) => s.rotation != null)?.rotation ?? Number(video?.tags?.rotate ?? 0)
  const swapped = Math.abs(rotation % 180) === 90
  const media: Media = {
    id: randomUUID(),
    path,
    name: basename(path),
    kind: still ? 'image' : video ? 'video' : 'audio',
    duration,
    hasAudio: Boolean(audio),
    width: (swapped ? video?.height : video?.width) ?? 0,
    height: (swapped ? video?.width : video?.height) ?? 0,
    fps: !video || still ? 0 : rate(video.avg_frame_rate) || rate(video.r_frame_rate),
  }
  if (video) media.poster = await poster(media, cacheDir, signal)
  if (audio) media.waveform = await waveform(media, signal)
  return media
}

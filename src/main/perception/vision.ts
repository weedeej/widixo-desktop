import { stat } from 'node:fs/promises'
import type { Media } from '@widixo/core/shared/model'
import { run } from '../process'
import { appearance, videoAnalysis, type Vision } from '@widixo/core/shared/perception/vision'

// Both tools need the same decode. Keep just the most recent successful result.
let previous: { key: string; result: Vision } | undefined
const bytes = 64 * 36 * 3
const scale = 'scale=64:36:flags=area,format=rgb24'

export async function stillTags(media: Media, signal: AbortSignal) {
  const pixels = await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-protocol_whitelist',
      'file',
      '-i',
      media.path,
      '-map',
      '0:V:0',
      '-frames:v',
      '1',
      '-vf',
      scale,
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { signal },
  )
  if (pixels.length !== bytes) throw new Error('Could not decode this image.')
  return appearance(pixels)
}

export async function scanVideo(
  media: Media,
  signal?: AbortSignal,
  fps = 12,
  progress?: (fraction: number) => void,
): Promise<Vision> {
  if (media.kind !== 'video') throw new Error(`${media.name} has no moving image.`)
  signal?.throwIfAborted()
  const { size, mtimeNs } = await stat(media.path, { bigint: true })
  const key = `${media.path}/${mtimeNs}/${size}/${fps}`
  if (previous?.key === key) return previous.result

  const analysis = videoAnalysis(media.duration, fps, 3, progress)
  const frame = Buffer.alloc(bytes)
  let filled = 0
  await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-protocol_whitelist',
      'file',
      '-i',
      media.path,
      '-map',
      '0:V:0',
      '-vf',
      `fps=${fps}:round=up,${scale}`,
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    {
      signal,
      onData(chunk) {
        let offset = 0
        while (offset < chunk.length) {
          const count = chunk.copy(frame, filled, offset, offset + bytes - filled)
          offset += count
          filled += count
          if (filled === bytes) {
            analysis.push(frame)
            filled = 0
          }
        }
      },
    },
  )
  const result = analysis.finish()
  previous = { key, result }
  return result
}

export async function detectScenes(media: Media, signal?: AbortSignal) {
  return (await scanVideo(media, signal)).scenes
}

export async function analyzeMotion(media: Media, signal?: AbortSignal) {
  return (await scanVideo(media, signal)).motion
}

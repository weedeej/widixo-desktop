import type { Media } from '@widixo/core/shared/model'
import { run } from '../process'
import { round, sampleRate } from '@widixo/core/shared/perception/audio'

export { round, sampleRate }

/** Analyze bounded PCM chunks, so long recordings do not need to fit in RAM. */
export async function decodeAudio(
  media: Media,
  sample: (value: number, index: number) => void,
  signal?: AbortSignal,
) {
  if (!media.hasAudio) throw new Error(`${media.name} has no audio track.`)
  let leftover: number | undefined
  let index = 0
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
      '0:a:0',
      '-ac',
      '1',
      // Match the renderer's clock when picture starts before the audio stream.
      '-af',
      `aresample=${sampleRate}:first_pts=0`,
      '-t',
      String(media.duration),
      '-f',
      's16le',
      'pipe:1',
    ],
    {
      signal,
      onData(chunk) {
        if (leftover != null) chunk = Buffer.concat([Buffer.from([leftover]), chunk])
        const end = chunk.length - (chunk.length % 2)
        for (let i = 0; i < end; i += 2) sample(chunk.readInt16LE(i) / 32768, index++)
        leftover = end === chunk.length ? undefined : chunk[end]
      },
    },
  )
  if (!index) throw new Error(`Could not read audio from ${media.name}.`)
}

export async function waveform(media: Media, signal?: AbortSignal) {
  const peaks = Array<number>(256).fill(0)
  const stride = (sampleRate * media.duration) / peaks.length
  await decodeAudio(
    media,
    (value, index) => {
      const bin = Math.min(peaks.length - 1, Math.floor(index / stride))
      peaks[bin] = Math.max(peaks[bin], Math.abs(value))
    },
    signal,
  )
  return peaks.map(round)
}

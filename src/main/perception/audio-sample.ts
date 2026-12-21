import type { Media } from '@widixo/core/shared/model'
import { run } from '../process'
export async function audioSample(
  media: Media,
  range: { sourceIn: number; duration: number },
  signal: AbortSignal,
  rate: 16000 | 24000 = 16000,
  maxBytes?: number,
) {
  if (!media.hasAudio || range.sourceIn + range.duration > media.duration + Number.EPSILON)
    throw new Error('Choose an interval within a source with sound.')
  // FFmpeg's non-seekable WAV output uses placeholder lengths. Finalize
  // these in memory so audio readers see the exact span without a temp file.
  const wav = await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-protocol_whitelist',
      'file',
      '-ss',
      String(range.sourceIn),
      '-i',
      media.path,
      '-map',
      '0:a:0',
      '-t',
      String(range.duration),
      '-ac',
      '1',
      '-af',
      'aresample=' + rate + ':first_pts=0',
      '-c:a',
      'pcm_s16le',
      '-fflags',
      '+bitexact',
      '-f',
      'wav',
      'pipe:1',
    ],
    { signal, maxBytes },
  )
  const offset = wav.indexOf('data', 36)
  if (offset < 0 || wav.length <= offset + 8) throw new Error('No sound available in this range.')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.writeUInt32LE(wav.length - offset - 8, offset + 4)
  return 'data:audio/wav;base64,' + wav.toString('base64')
}

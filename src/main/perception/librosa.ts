import { randomUUID } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { Media } from '@widixo/core/shared/model'
import { run } from '../process'
import type { Hit } from './music'

/** Probe the selected local interpreter only. No dependency installs or downloads. */
export async function localLibrosa(duration: number, signal: AbortSignal) {
  // Spectral analysis holds a spectrogram in memory. Long sources still get
  // the streaming detector and a local-tempo map.
  if (duration > 600) return
  const python =
    process.env.LIBROSA_PYTHON ||
    process.env.CUTLINE_PYTHON ||
    (process.platform === 'win32' ? 'python' : 'python3')
  try {
    const version = (
      await run(
        python,
        ['-I', '-B', '-c', 'from importlib.metadata import version; print(version("librosa"))'],
        { signal },
      )
    )
      .toString()
      .trim()
    if (version) return { python, version }
  } catch {
    signal.throwIfAborted()
  }
}

const onsetScript = String.raw`
import os, sys, json
os.environ["NUMBA_CACHE_DIR"] = os.path.join(os.path.dirname(sys.argv[1]), "numba")
import librosa
import numpy as np
samples=np.fromfile(sys.argv[1],dtype="<f4")
env=librosa.onset.onset_strength(y=samples, sr=24000, hop_length=240, n_fft=1024)
peaks=librosa.onset.onset_detect(onset_envelope=env, sr=24000, hop_length=240)
print(json.dumps([{"frame":int(i), "weight":float(env[i])} for i in peaks if env[i]>0]))
`

export async function spectralHits(
  python: string,
  media: Media,
  cache: string,
  signal: AbortSignal,
): Promise<Hit[] | undefined> {
  const pcm = join(cache, randomUUID() + '.pcm')
  try {
    await run(
      'ffmpeg',
      [
        '-v',
        'error',
        '-nostdin',
        '-n',
        '-protocol_whitelist',
        'file',
        '-i',
        media.path,
        '-map',
        '0:a:0',
        '-ac',
        '1',
        '-af',
        'aresample=24000:first_pts=0',
        '-t',
        String(media.duration),
        '-f',
        'f32le',
        pcm,
      ],
      { signal },
    )
    const bytes = await run(python, ['-I', '-B', '-c', onsetScript, pcm], { signal })
    const hits: Hit[] = JSON.parse(bytes.toString())
    return hits.filter((h) => h.frame >= 0 && h.frame < media.duration * 100 && h.weight > 0)
  } catch {
    signal.throwIfAborted()
  } finally {
    await unlink(pcm).catch(() => {})
  }
}

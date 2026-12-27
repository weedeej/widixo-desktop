import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { z } from 'zod'
import { currentMusic, type Media } from '@widixo/core/shared/model'
import type { Store } from '../store'
import { strongest, tempoMap, cuePage } from '@widixo/core/shared/perception/music-map'
import { localLibrosa, spectralHits } from './librosa'
import { fingerprint, writeJson } from './moments'
import { measureMusic } from './music'

const clock = z.object({
  bpm: z.number(),
  meter: z.int().positive().optional(),
  analysis: z.enum(['recording', 'composer']).optional(),
  confidence: z.number(),
  beats: z.array(z.number()),
  downbeats: z.array(z.number()),
})
const range = z.object({ start: z.number(), end: z.number() })
const analysis = z.object({
  music: clock.extend({
    energy: z.array(z.number()),
    transients: z.array(z.number()).optional(),
    bands: z.array(z.object({ bass: z.number(), mid: z.number(), high: z.number() })).optional(),
    sections: z.array(range.extend({ label: z.string() })),
  }),
  tempo: z.array(range.extend({ bpm: z.number(), confidence: z.number() })),
  accents: z.array(z.object({ time: z.number(), strength: z.number() })),
  engine: z.enum(['Widixo', 'Widixo + Librosa', 'Composer']),
})
type Analysis = z.infer<typeof analysis>

async function mapSource(
  store: Store,
  media: Media,
  signal: AbortSignal,
  progress: (p: number) => void,
) {
  const source = await fingerprint(media)
  const grid = currentMusic(media)
  const exact =
    grid?.analysis === 'composer' || dirname(media.path) === join(store.root, 'generated')
      ? (grid ?? media.music)
      : undefined
  const spectral = exact ? undefined : await localLibrosa(media.duration, signal)
  const key = createHash('sha256')
    .update(JSON.stringify(['v2', source, media.duration, spectral, exact?.bpm]))
    .digest('hex')
  const path = join(store.cache, 'cues-' + key + '.json')
  try {
    const value = analysis.parse(JSON.parse(await readFile(path, 'utf8')))
    return { ...value, cached: true }
  } catch {
    signal.throwIfAborted()
  }
  const { music, hits } = await measureMusic(media, signal, (p) => progress(p * (spectral ? 0.44 : 0.9)))
  const extra = spectral ? await spectralHits(spectral.python, media, store.cache, signal) : undefined
  progress(0.92)
  const tempo = exact
    ? [{ start: 0, end: media.duration, bpm: exact.bpm, confidence: 1 }]
    : tempoMap(music, media.duration, hits, extra)
  const result: Analysis = {
    music: exact ?? music,
    tempo,
    accents: strongest(extra?.length ? extra : hits),
    engine: exact ? 'Composer' : extra ? 'Widixo + Librosa' : 'Widixo',
  }
  signal.throwIfAborted()
  if (source !== (await fingerprint(media))) throw new Error('Audio changed during analysis.')
  // A broken optional installation can be repaired between calls.
  if (!spectral || extra) await writeJson(path, result)
  return { ...result, cached: false }
}

export async function musicMap(
  store: Store,
  media: Media,
  signal: AbortSignal,
  progress: (p: number) => void,
  time = 0,
  duration = media.duration,
) {
  if (!media.hasAudio) throw new Error('Choose a source with audio.')
  if (time >= media.duration) throw new Error('Choose a start within the audio.')
  const { music, engine, cached, tempo, accents } = await mapSource(store, media, signal, progress)
  signal.throwIfAborted()
  if (!store.project.media.includes(media)) throw new Error('The source changed while analyzing music.')
  if (JSON.stringify(media.music) !== JSON.stringify(music)) store.putMedia([{ ...media, music }])
  progress(1)
  return cuePage(media, { music, engine, cached, tempo, accents }, time, duration)
}

export type { CueMap } from '@widixo/core/shared/discovery'

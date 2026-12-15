import { randomUUID } from 'node:crypto'
import { mkdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { z } from 'zod'
import { durationOf } from '@widixo/core/shared/model'
import { finishScore, scoreOptions, scoreSchema } from '@widixo/core/shared/synth/score'
import { probeMedia, analyzeMusic } from '../perception'
import type { Store } from '../store'
import { composeMusic } from './index'

export { scoreSchema }

export async function generateMusic(
  store: Store,
  args: z.infer<typeof scoreSchema>,
  signal: AbortSignal,
  progress: (fraction: number) => void,
) {
  const { project } = store
  const options = scoreOptions(args, durationOf(project.timeline))
  const folder = join(store.root, 'generated')
  await mkdir(folder, { recursive: true })
  const file = join(folder, randomUUID() + '.wav')
  // The synthesizer owns cleanup until it closes the new WAV successfully.
  await composeMusic(file, options, signal, (p) => progress(p * 0.85))
  try {
    const media = await probeMedia(file, store.cache, signal)
    progress(0.9)
    const analysis = await analyzeMusic(media, signal)
    signal.throwIfAborted()
    if (store.project.id !== project.id) throw new Error('The project changed while composing music.')
    const { beats, downbeats } = finishScore(media, options, analysis)
    store.putMedia([media])
    return {
      data: {
        mediaId: media.id,
        name: media.name,
        ...options,
        beats: beats.length,
        downbeats: downbeats.length,
      },
    }
  } catch (error) {
    await unlink(file).catch(() => {})
    throw error
  }
}

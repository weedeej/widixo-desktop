import { open, unlink } from 'node:fs/promises'
import { renderWav, type ScoreOptions } from '@widixo/core/shared/synth/wav'

export type { ScoreOptions } from '@widixo/core/shared/synth/wav'

export async function composeMusic(
  file: string,
  options: ScoreOptions,
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
): Promise<void> {
  signal.throwIfAborted()
  const output = await open(file, 'wx')
  try {
    try {
      await renderWav((chunk) => output.writeFile(chunk), options, signal, onProgress)
    } finally {
      await output.close()
    }
  } catch (error) {
    await unlink(file).catch(() => {})
    throw error
  }
}

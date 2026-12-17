import { epsilon } from '@widixo/core/shared/edit/timing'

// Balance the encoder's work in frames. Spreading the remainder evenly keeps
// a seek near the end from landing in a tiny trailing file. Adjacent requests
// share an exact frame boundary, including at fractional frame rates.
export function previewRange(duration: number, fps: number, time: number) {
  const frames = Math.max(1, Math.ceil(duration * fps - epsilon))
  const parts = Math.ceil(frames / 240)
  const frame = Math.min(frames - 1, Math.max(0, Math.floor(time * fps + epsilon)))
  const part = Math.floor((frame * parts) / frames)
  const boundary = (i: number) => Math.ceil((i * frames) / parts) / fps
  const start = boundary(part)
  const end = part + 1 === parts ? duration : boundary(part + 1)
  return { start, length: end - start }
}

import type { Media, Music } from '@widixo/core/shared/model'
import { measureAudio } from '@widixo/core/shared/perception/music'
import { decodeAudio } from './audio'

export { rhythm, type Hit } from '@widixo/core/shared/perception/music'

export async function analyzeMusic(media: Media, signal?: AbortSignal): Promise<Music> {
  return (await measureMusic(media, signal)).music
}

export async function measureMusic(media: Media, signal?: AbortSignal, progress?: (f: number) => void) {
  return measureAudio(media, decodeAudio, signal, progress)
}

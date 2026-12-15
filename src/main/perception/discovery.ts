import type { Command, Media } from '@widixo/core/shared/model'
import type { Store } from '../store'
import { contactSheet } from './frames'
import { annotate, candidates } from './moments'
import { musicMap } from './music-map'
import { discoveryTools, searchMoments } from '@widixo/core/shared/discovery'
export { discoveryTools, type MomentPage } from '@widixo/core/shared/discovery'

export async function discover(
  store: Store,
  command: Command,
  signal: AbortSignal,
  progress: (f: number) => void = () => {},
) {
  signal.throwIfAborted()
  const source = (id: string): Media => {
    const media = store.project.media.find((m) => m.id === id)
    if (!media) throw new Error('Choose a source in the current project.')
    return media
  }
  const { tool, args } = command
  if (tool === 'discover_moments')
    return searchMoments(
      store.project.media,
      discoveryTools.discover_moments.schema.parse(args),
      signal,
      progress,
      (m, terms, update) => candidates(store, m, terms, signal, update),
      (tiles) => contactSheet(tiles, store.cache, signal),
    )
  if (tool === 'annotate_moment') {
    const { mediaId, time, note } = discoveryTools.annotate_moment.schema.parse(args)
    return { data: await annotate(store, source(mediaId), time, note, signal) }
  }
  if (tool === 'music_map') {
    const { mediaId, time, duration } = discoveryTools.music_map.schema.parse(args)
    return { data: await musicMap(store, source(mediaId), signal, progress, time, duration) }
  }
  throw new Error('Unknown discovery tool.')
}

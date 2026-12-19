import { createHash, randomUUID } from 'node:crypto'
import { stat, readFile, writeFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Media } from '@widixo/core/shared/model'
import type { Store } from '../store'
import {
  measured,
  note,
  withAnnotation,
  matchMoments,
  measure,
  type Measured,
  type Note,
} from '@widixo/core/shared/perception/moments'
import { scanVideo, stillTags } from './vision'
export { termsFor, type Moment } from '@widixo/core/shared/perception/moments'

function hash(parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export async function fingerprint(media: Media) {
  const { size, mtimeNs } = await stat(media.path, { bigint: true })
  return hash([media.path, String(size), String(mtimeNs)])
}

export async function writeJson(file: string, value: unknown) {
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, JSON.stringify(value), { flag: 'wx' })
    await rename(temp, file)
  } finally {
    await unlink(temp).catch(() => {})
  }
}

// Personal annotations are durable project data. Replacing a source invalidates
// its notes even when relink preserves the media ID.
function notesFile(store: Store, media: Media, key: string) {
  return join(store.root, 'notes-' + hash([store.project.id, media.id, key]) + '.json')
}

export type Annotated = Media & { annotations?: Note[] }

async function readNotes(file: string) {
  try {
    return z.array(note).parse(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new Error('Could not read saved moment notes.')
  }
}

export async function annotate(
  store: Store,
  media: Media,
  time: number,
  note: string,
  signal: AbortSignal,
) {
  if (store.documents) {
    const entries = withAnnotation(media, (media as Annotated).annotations ?? [], time, note)
    signal.throwIfAborted()
    const next: Annotated = { ...media, annotations: entries }
    store.putMedia([next])
    return { mediaId: media.id, time, saved: !!note }
  }
  const file = notesFile(store, media, await fingerprint(media))
  const entries = withAnnotation(media, await readNotes(file), time, note)
  signal.throwIfAborted()
  await writeJson(file, entries)
  return { mediaId: media.id, time, saved: !!note }
}

export async function candidates(
  store: Store,
  media: Media,
  terms: string[],
  signal: AbortSignal,
  progress: (f: number) => void,
) {
  const key = await fingerprint(media)
  const file = join(
    store.cache,
    'moments-' + hash(['v1', key, media.kind, media.duration, media.width, media.height]) + '.json',
  )
  let spans: Measured[]
  let cached = true
  try {
    spans = z.array(measured).parse(JSON.parse(await readFile(file, 'utf8')))
  } catch {
    cached = false
    const vision =
      media.kind === 'video'
        ? await scanVideo(media, signal, media.duration > 90 ? 4 : 12, progress)
        : undefined
    const tags = media.kind === 'image' ? await stillTags(media, signal) : []
    spans = measure(media, vision, tags)
    signal.throwIfAborted()
    if ((await fingerprint(media)) !== key) throw new Error('Source changed during analysis.')
    await writeJson(file, spans)
  }
  const notes = store.documents
    ? ((media as Annotated).annotations ?? [])
    : (await readNotes(notesFile(store, media, key))).sort((a, b) => a.time - b.time)
  return { cached, moments: matchMoments(media, spans, terms, notes) }
}

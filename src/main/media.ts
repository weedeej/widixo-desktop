import { createReadStream, existsSync } from 'node:fs'
import { copyFile, mkdir, stat } from 'node:fs/promises'
import { extname, join, dirname, resolve } from 'node:path'
import { Readable } from 'node:stream'
import type { Store } from './store'
import { analyzeMusic, probeMedia } from './perception'
import { edit } from '@widixo/core/shared/edit'
import type { Media, Project } from '@widixo/core/shared/model'

const types: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.tiff': 'image/tiff',
  '.tif': 'image/tiff',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.ogv': 'video/ogg',
  '.3gp': 'video/3gpp',
  '.avi': 'video/x-msvideo',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.ts': 'video/mp2t',
  '.mts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.otio': 'application/json',
}
export function canRead(store: Store, path: string) {
  return (
    store.project.media.some((m) => m.path === path || m.poster === path) ||
    (dirname(resolve(path)) === store.cache && /[\\/]source-[0-9a-f]{64}\.m4a$/.test(path)) ||
    ([store.cache, store.exports].includes(dirname(resolve(path))) &&
      ['.mp4', '.jpg'].includes(extname(path)))
  )
}

/** Only expose imported assets and local previews. Support Chromium range seeking. */
export async function serveMedia(store: Store, request: Request) {
  const path = new URL(request.url).searchParams.get('path')
  if (!path || !canRead(store, path)) return new Response(null, { status: 403 })
  return streamFile(path, request.headers.get('Range'))
}

export async function streamFile(path: string, header?: string | null) {
  try {
    const { size } = await stat(path)
    const range = header?.match(/^bytes=(\d*)-(\d*)$/)
    const start = range && !range[1] ? Math.max(0, size - Number(range[2])) : Number(range?.[1] || 0)
    const end = range?.[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1
    if (start > end)
      return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } })
    const headers = new Headers({
      'Content-Type': types[extname(path).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    })
    if (range) headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size)
    const stream = createReadStream(path, { start, end })
    return new Response(Readable.toWeb(stream) as ReadableStream, { status: range ? 206 : 200, headers })
  } catch {
    return new Response(null, { status: 404 })
  }
}

export async function addDemo(store: Store, folder: string, active = () => true) {
  if (!existsSync(join(folder, 'Summit.mp4'))) return
  const initial = store.project
  const originals = join(store.root, 'sample')
  await mkdir(originals, { recursive: true })
  const media: Media[] = []
  for (const file of ['Summit.mp4', 'Afterglow.mp4', 'Nightfall.mp4', 'Orbit.m4a']) {
    if (!active() || initial !== store.project) return
    await copyFile(join(folder, file), join(originals, file))
    const m = await probeMedia(join(originals, file), store.cache)
    if (m.kind === 'audio') m.music = await analyzeMusic(m)
    media.push(m)
  }
  // A user may import, switch accounts or edit while first-use tools arrive.
  if (!active() || initial !== store.project || store.messages.length || store.story) return
  const project: Project = {
    ...store.project,
    media,
    timeline: { width: 1280, height: 720, fps: 24, clips: [], renderer: 'production' },
  }
  for (const m of media)
    project.timeline = edit(project, {
      tool: 'insert_clip',
      args: { mediaId: m.id, duration: Math.min(m.duration, m.kind === 'audio' ? 12 : 4) },
    })
  project.timeline = edit(project, {
    tool: 'add_title',
    args: { text: 'A F T E R G L O W', fontSize: 52, start: 0, duration: 3.5, color: '#ffffff' },
  })
  store.rename('Afterglow')
  store.putMedia(media)
  store.commit(project.timeline)
}

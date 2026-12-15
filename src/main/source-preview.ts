import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { Media } from '@widixo/core/shared/model'
import { run } from './process'

// Only requested after the device's native decoder rejects a source. Keep
// the entire recording seekable at its own aspect ratio, without a timeline.
export async function sourcePreview(media: Media, cache: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const { path, kind } = media
  const { size, mtimeNs } = await stat(path, { bigint: true })
  const digest = createHash('sha256')
    .update(JSON.stringify([path, kind, String(size), String(mtimeNs)]))
    .digest('hex')
  const ext = kind === 'image' ? 'jpg' : kind === 'audio' ? 'm4a' : 'mp4'
  const file = join(cache, 'source-' + digest + '.' + ext)
  signal.throwIfAborted()
  if (existsSync(file)) return file
  const temp = join(cache, 'source-' + randomUUID() + '.part')
  const visual = [
    '-map',
    '0:V:0',
    '-vf',
    "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
  ]
  const encode =
    kind === 'image'
      ? [...visual, '-frames:v', '1', '-q:v', '2', '-c:v', 'mjpeg', '-f', 'image2', '-update', '1']
      : [
          ...(kind === 'video'
            ? [
                ...visual,
                '-c:v',
                'libx264',
                '-preset',
                'veryfast',
                '-crf',
                '23',
                '-pix_fmt',
                'yuv420p',
                '-threads',
                '3',
              ]
            : []),
          '-map',
          kind === 'audio' ? '0:a:0' : '0:a:0?',
          '-c:a',
          'aac',
          '-b:a',
          '160k',
          '-ac',
          '2',
          '-ar',
          '48000',
          '-movflags',
          '+faststart',
          '-f',
          'mp4',
        ]
  try {
    await run(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-n',
        '-threads',
        '3',
        '-protocol_whitelist',
        'file',
        '-i',
        path,
        '-map_metadata',
        '-1',
        '-map_chapters',
        '-1',
        ...encode,
        temp,
      ],
      { signal },
    )
    signal.throwIfAborted()
    // A second screen may have finished the same encode in the meantime.
    if (!existsSync(file)) await rename(temp, file)
    return file
  } finally {
    await unlink(temp).catch(() => {})
  }
}

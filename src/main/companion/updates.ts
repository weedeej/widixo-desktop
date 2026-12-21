import { join } from 'node:path'
import { createReadStream } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { signedFile, phoneManifest, readKey } from '../updates/manifests'

// The session handler authenticates every request. No path from a request
// is ever resolved against the filesystem. Only exact, signed assets exist.
export function updateServer(dist: string) {
  async function read() {
    const { bytes, body } = await signedFile(
      join(dist, 'companion-update.json'),
      await readKey(join(dist, 'web-key.der')),
    )
    const { files, apk } = phoneManifest.parse(body)
    const items = new Map<string, { file: string; size: number }>()
    for (const entry of files)
      items.set('/updates/files/' + entry.sha256, {
        file: join(dist, 'companion', 'ui', entry.path),
        size: entry.size,
      })
    if (apk) items.set('/updates/apk', { file: join(dist, 'companion.apk'), size: apk.size })
    return { bytes, items }
  }
  let cache: ReturnType<typeof read> | undefined
  return async (path: string, res: ServerResponse, signal: AbortSignal) => {
    cache ??= read()
    const data = await cache.catch(() => undefined)
    signal.throwIfAborted()
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (data && path === '/updates/manifest') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': data.bytes.length })
      res.end(data.bytes)
      return
    }
    const item = data?.items.get(path)
    if (!item) {
      res.writeHead(404)
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': item.size })
    await pipeline(createReadStream(item.file), res, { signal })
  }
}
export const serveUpdate = updateServer(__dirname)

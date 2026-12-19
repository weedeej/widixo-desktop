import { createHash } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
import type { BigIntStats } from 'node:fs'

function signature(stats: BigIntStats) {
  // The absolute path scopes the volume. Windows reports dev only on handles.
  return [stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(':')
}

// Match the Web original, independently of proxies, paths and timestamps.
// Hash complete 1 MiB chunks, then hash their concatenated binary digests.
// The last chunk can be shorter. Read boundaries in a file are arbitrary.
async function digest(path: string, expected: string) {
  const source = await open(path, 'r')
  const changed = () => new Error('The source changed while checking its contents.')
  try {
    const initial = await source.stat({ bigint: true })
    if (!initial.isFile() || signature(initial) !== expected) throw changed()
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    const combined = createHash('sha256')
    let filled = 0
    for (;;) {
      const { bytesRead } = await source.read(buffer, filled, buffer.length - filled, null)
      filled += bytesRead
      if (filled && (filled === buffer.length || !bytesRead)) {
        combined.update(createHash('sha256').update(buffer.subarray(0, filled)).digest())
        filled = 0
      }
      if (!bytesRead) break
    }
    if (signature(await stat(path, { bigint: true })) !== expected) throw changed()
    return combined.digest('hex')
  } finally {
    await source.close()
  }
}

// Keep the cache local to the active profile. A fresh stat invalidates a
// changed original before evidence is recorded, recalled or accepted.
export class SourceDigests {
  private cache = new Map<string, { stamp: string; result: Promise<string> }>()
  inspected(path: string) {
    return this.cache.has(path)
  }
  async original(path: string) {
    const stamp = signature(await stat(path, { bigint: true }))
    const entry = this.cache.get(path)
    if (entry?.stamp === stamp) return entry.result
    const result = digest(path, stamp)
    this.cache.set(path, { stamp, result })
    try {
      return await result
    } catch (error) {
      if (this.cache.get(path)?.result === result) this.cache.delete(path)
      throw error
    }
  }
}

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'

export async function sha256(path: string, signal: AbortSignal) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
  signal.throwIfAborted()
  return hash.digest('hex')
}

export async function verified(
  path: string,
  expected: { sha256: string; size: number },
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  return (
    !!file &&
    file.isFile() &&
    file.size === expected.size &&
    (await sha256(path, signal)) === expected.sha256
  )
}

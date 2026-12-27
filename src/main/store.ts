import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Store as ProjectStore } from '@widixo/core/shared/store'
import type { AccountDocuments } from './accounts/documents'

function read<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8'))
}
function atomic(path: string, data: unknown) {
  const temp = path + '.tmp'
  writeFileSync(temp, JSON.stringify(data), { flush: true })
  renameSync(temp, path)
}

export class Store extends ProjectStore {
  constructor(
    root: string,
    readonly documents?: AccountDocuments,
  ) {
    super(
      root,
      documents ?? {
        join,
        exists: existsSync,
        mkdir: (folder) => mkdirSync(folder, { recursive: true }),
        read,
        write: atomic,
      },
    )
    if (this.isNew) this.configure({ shareAudio: true, shareVideo: true })
  }
}

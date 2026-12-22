import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { HostApproval } from '@widixo/core/shared/bridge'

export type ConfirmHost = (action: Omit<HostApproval, 'id'>, signal: AbortSignal) => Promise<boolean>

const originKey = z.hash('sha256')

// Only the desktop can answer the visible request. HTTP permissions belong
// to the local profile, outside the synced project and assistant history.
export class HostApprovals {
  private queue = new Map<string, { request: HostApproval; finish: (allow: boolean) => void }>()
  private readonly file?: string
  private origins = new Set<string>()
  constructor(
    private show: (value: HostApproval | null) => void,
    profile?: string,
  ) {
    if (!profile) return
    this.file = join(profile, 'http-approvals.json')
    if (existsSync(this.file)) {
      try {
        this.origins = new Set(z.array(originKey).parse(JSON.parse(readFileSync(this.file, 'utf8'))))
      } catch {
        // A damaged permissions file grants no access.
      }
    }
  }

  clearHttpApprovals() {
    if (this.file) rmSync(this.file, { force: true })
    this.origins.clear()
  }

  get pending(): HostApproval | null {
    return this.queue.values().next().value?.request ?? null
  }

  request: ConfirmHost = (action, signal) => {
    signal.throwIfAborted()
    if (action.httpOriginKey && this.origins.has(action.httpOriginKey)) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      const request = { ...action, id: randomUUID() }
      const cancel = () => finish(false)
      const finish = (allow: boolean) => {
        signal.removeEventListener('abort', cancel)
        const visible = this.pending === request
        this.queue.delete(request.id)
        resolve(allow)
        if (visible) this.show(this.pending)
      }
      signal.addEventListener('abort', cancel, { once: true })
      this.queue.set(request.id, { request, finish })
      if (this.pending === request) this.show(request)
    })
  }

  answer(id: string, accept: boolean, always = false) {
    const pending = this.pending
    if (pending?.id !== id) throw new Error('This approval is no longer pending.')
    if (always) {
      if (!accept || !pending.httpOriginKey || !this.file)
        throw new Error('Only an approved HTTP request can be remembered.')
      // A failed write leaves the decision pending for retry, Allow once or Cancel.
      const key = originKey.parse(pending.httpOriginKey)
      const temp = this.file + '.tmp'
      writeFileSync(temp, JSON.stringify([...this.origins, key]), { mode: 0o600, flush: true })
      renameSync(temp, this.file)
      this.origins.add(key)
    }
    this.queue.get(id)!.finish(accept)
  }
}

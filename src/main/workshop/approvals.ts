import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { HostApproval, HttpApproval } from '@widixo/core/shared/bridge'

export type ConfirmHost = (action: Omit<HostApproval, 'id'>, signal: AbortSignal) => Promise<boolean>

const originKey = z.hash('sha256')
const grant = z
  .object({ key: originKey, origin: z.string().optional() })
  .refine(
    ({ key, origin }) =>
      origin === undefined ||
      (/^https?:\/\//.test(origin) &&
        URL.canParse(origin) &&
        new URL(origin).origin === origin &&
        createHash('sha256').update(origin).digest('hex') === key),
  )
const savedGrants = z.array(z.union([originKey.transform((key): HttpApproval => ({ key })), grant]))

// Only the desktop can answer the visible request. HTTP permissions belong
// to the local profile, outside the synced project and assistant history.
export class HostApprovals {
  private queue = new Map<string, { request: HostApproval; finish: (allow: boolean) => void }>()
  private readonly file?: string
  private origins = new Map<string, HttpApproval>()
  constructor(
    private show: (value: HostApproval | null) => void,
    profile?: string,
  ) {
    if (!profile) return
    this.file = join(profile, 'http-approvals.json')
    if (existsSync(this.file)) {
      try {
        const entries = savedGrants.parse(JSON.parse(readFileSync(this.file, 'utf8')))
        this.origins = new Map(entries.map((entry) => [entry.key, entry]))
      } catch {
        // A damaged permissions file grants no access.
      }
    }
  }

  listHttpApprovals() {
    return [...this.origins.values()]
  }

  private save(entries: Map<string, HttpApproval>) {
    if (!this.file) throw new Error('No profile for HTTP approvals.')
    const temp = this.file + '.tmp'
    writeFileSync(temp, JSON.stringify([...entries.values()]), { mode: 0o600, flush: true })
    renameSync(temp, this.file)
    this.origins = entries
  }

  revokeHttpApproval(key: string) {
    const entries = new Map(this.origins)
    if (entries.delete(key)) this.save(entries)
    return this.listHttpApprovals()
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
    const saved = action.httpOriginKey && this.origins.get(action.httpOriginKey)
    if (saved) {
      // Older profiles only stored digests. Label them on first matching use.
      if (!saved.origin && action.httpOrigin) {
        const entry = grant.parse({ key: saved.key, origin: action.httpOrigin })
        try {
          this.save(new Map(this.origins).set(entry.key, entry))
        } catch {
          // A read-only profile still grants access. Keep the label for this session.
          this.origins.set(entry.key, entry)
        }
      }
      return Promise.resolve(true)
    }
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
      const entry = grant.parse({ key: pending.httpOriginKey, origin: pending.httpOrigin })
      this.save(new Map(this.origins).set(entry.key, entry))
    }
    this.queue.get(id)!.finish(accept)
  }
}

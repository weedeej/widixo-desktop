import { randomUUID } from 'node:crypto'
import type { HostApproval } from '@widixo/core/shared/bridge'

export type ConfirmHost = (action: Omit<HostApproval, 'id'>, signal: AbortSignal) => Promise<boolean>

// Multiple background jobs can reach the desktop while a decision is pending.
// Each reply authorizes only the operation shown at the front of the queue.
export class HostApprovals {
  private queue = new Map<string, { request: HostApproval; finish: (allow: boolean) => void }>()
  constructor(private show: (value: HostApproval | null) => void) {}

  get pending(): HostApproval | null {
    return this.queue.values().next().value?.request ?? null
  }

  request: ConfirmHost = (action, signal) => {
    signal.throwIfAborted()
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

  answer(id: string, accept: boolean) {
    if (this.pending?.id !== id) throw new Error('This approval is no longer pending.')
    this.queue.get(id)!.finish(accept)
  }
}

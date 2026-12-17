import { createHmac, randomBytes } from 'node:crypto'
import type { Event, Workspace } from '@widixo/core/shared/bridge'
import type { Store } from '../store'
import { canRead } from '../media'
import { dirname, extname } from 'node:path'

// A device receives opaque handles for authorized media, never a file picker or
// a general-purpose host path endpoint. Handles expire on disconnect or switch.
export class Session {
  private readonly secret = randomBytes(32)
  private readonly handles = new Map<string, string>()
  private readonly generated = new Set<string>()
  private project = ''
  private version = 0
  private latest = new Map<Event['type'], { version: number; event: Event }>()
  private waiting = new Set<() => void>()
  readonly abort = new AbortController()
  constructor(
    readonly token: string,
    readonly name: string,
    private store: Store,
  ) {
    this.publish({ type: 'state', value: store.snapshot })
  }
  close() {
    this.abort.abort()
    for (const wake of this.waiting) wake()
    this.handles.clear()
  }
  private key(file: string) {
    const key = createHmac('sha256', this.secret).update(this.project).update(file).digest('hex')
    this.handles.set(key, file)
    return key
  }
  private allowed(file: string) {
    return (
      canRead(this.store, file) || (dirname(file) === this.store.exports && extname(file) === '.otio')
    )
  }
  resolve(key: string) {
    const path = this.handles.get(key)
    if (path && this.allowed(path)) return path
  }
  output(file: string) {
    if (!this.allowed(file)) throw new Error('This file is not available on the companion.')
    const key = this.key(file)
    this.generated.add(key)
    if (this.generated.size > 256) {
      const oldest = this.generated.values().next().value!
      this.generated.delete(oldest)
      this.handles.delete(oldest)
    }
    return key
  }
  chat(messages: Workspace['messages']) {
    return messages.map((m) =>
      m.file ? { ...m, file: this.allowed(m.file) ? this.key(m.file) : undefined } : m,
    )
  }
  workspace(snapshot: Workspace) {
    const { project, messages, settings } = snapshot
    if (this.project !== project.id) {
      this.latest.delete('view')
      this.handles.clear()
      this.generated.clear()
      this.project = project.id
    }
    return {
      ...snapshot,
      // A pre-update Android editor can start while offline or after rollback.
      // It unconditionally reads the old layouts array during its first render.
      templates: [],
      story: snapshot.story?.review
        ? {
            ...snapshot.story,
            review: { ...snapshot.story.review, file: this.key(snapshot.story.review.file) },
          }
        : snapshot.story,
      settings: { ...settings, tourDone: true },
      project: {
        ...project,
        media: project.media.map((m) => ({
          ...m,
          path: this.key(m.path),
          poster: m.poster ? this.key(m.poster) : undefined,
        })),
      },
      messages: this.chat(messages),
    }
  }
  publish(event: Event) {
    if (event.type === 'state') event = { type: 'state', value: this.workspace(event.value) }
    this.latest.set(event.type, { version: ++this.version, event })
    for (const wake of this.waiting) wake()
  }
  // State, progress and assistant text are complete snapshots. Coalescing each
  // category bounds memory and catches up after Android suspends a background tab.
  async changes(since: number, signal: AbortSignal) {
    if (since === this.version && !this.abort.signal.aborted && !signal.aborted) {
      if (this.waiting.size >= 4) throw new Error('Too many pending requests.')
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer)
          this.waiting.delete(wake)
          signal.removeEventListener('abort', wake)
          resolve()
        }
        const timer = setTimeout(wake, 12000)
        this.waiting.add(wake)
        signal.addEventListener('abort', wake, { once: true })
      })
    }
    this.abort.signal.throwIfAborted()
    const events = [...this.latest.values()]
      .filter((row) => row.version > since || since > this.version)
      .sort((a, b) => a.version - b.version)
      .map((row) => row.event)
    return { version: this.version, events }
  }
}

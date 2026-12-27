import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { clearStoryObservations, type StorageAdapter } from '@widixo/core/shared/store'
import type { Message, Preferences } from '@widixo/core/shared/bridge'
import type { Media, Project, Timeline } from '@widixo/core/shared/model'
import { directionSchema, requiredLibrariesSchema } from '@widixo/core/shared/direction'
import { timelineSchema, validateTimeline } from '@widixo/core/shared/edit/validation'
import { desktopSelectionSchema, validateDraft, type StoryDraft } from '@widixo/core/shared/production'
import { note } from '@widixo/core/shared/perception/moments'
import type { Annotated } from '../perception/moments'
import { Conflict, SessionExpired, type Cloud, type Snapshot } from './client'
import { SourceDigests } from '../perception/source-digest'

const index = 'library.json'
const id = z.uuid()
const label = z.string().min(1)
const library = z.object({
  active: id,
  projects: z.array(z.object({ id, name: label })),
  directions: z
    .array(
      z.object({
        id,
        name: label,
        direction: directionSchema,
        version: z.int().positive(),
        requiredLibraries: requiredLibrariesSchema.optional(),
      }),
    )
    .optional(),
})
const time = z.number().nonnegative()
const times = z.array(time)
const media = z.object({
  id,
  name: label.regex(/^[^\\/\0]+$/),
  path: z.string(),
  sourceDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  poster: z.string().optional(),
  requiredLibraries: requiredLibrariesSchema.optional(),
  kind: z.enum(['video', 'audio', 'image']),
  width: time,
  height: time,
  duration: time,
  fps: time,
  hasAudio: z.boolean(),
  context: z.string().optional(),
  waveform: z.array(z.number()).optional(),
  scenes: times.optional(),
  motion: z.array(z.object({ time, score: z.number() })).optional(),
  music: z
    .object({
      bpm: z.number(),
      meter: z.int().positive().optional(),
      analysis: z.enum(['recording', 'composer']).optional(),
      beats: times,
      downbeats: times,
      transients: times.optional(),
      energy: z.array(z.number()),
      bands: z.array(z.object({ bass: z.number(), mid: z.number(), high: z.number() })).optional(),
      sections: z.array(z.object({ start: time, end: time, label: z.string() })),
      confidence: z.number(),
    })
    .optional(),
  transcript: z.array(z.object({ start: time, end: time, text: z.string() })).optional(),
  localNotes: z.object({ path: z.string(), entries: z.array(note) }).optional(),
})
const removedMedia = media
  .pick({
    id: true,
    name: true,
    kind: true,
    width: true,
    height: true,
    duration: true,
    fps: true,
    hasAudio: true,
  })
  .extend({ path: z.literal('') })
const observation = z.object({
  mediaId: id,
  key: z.string(),
  time,
  samples: times,
  event: z.string(),
  observation: z.string(),
  uncertainty: z.string().optional(),
})
const tokens = z.object({ input: time, cached: time, output: time })
// Earlier Desktop readers require at least one source in story.selection.
// Keep the empty selection under an optional key on the wire and normalize
// it before validation and local review matching.
function restoreSelection(story: unknown) {
  if (story && typeof story === 'object' && 'graphicsSelection' in story && !('selection' in story))
    return { ...story, selection: story.graphicsSelection }
  return story
}

// Host tool permissions, paths, render approvals and extension selections must
// never be inferred from a remote document, even from this user's own browser.
const document = z.object({
  version: z.literal([1, 2]),
  timelineLibraries: z
    .record(z.string(), z.object({ key: z.string(), requiredLibraries: requiredLibrariesSchema }))
    .optional(),
  project: z.object({ id, name: label, media: z.array(media), timeline: timelineSchema }),
  removedMedia: z.array(removedMedia).optional(),
  undo: z.array(timelineSchema),
  redo: z.array(timelineSchema),
  checkpoints: z.array(z.object({ id, name: label, date: time, timeline: timelineSchema })),
  messages: z.array(
    z.object({
      role: z.enum(['user', 'assistant', 'error', 'tool']),
      text: z.string(),
      requestId: z.string().optional(),
      detail: z.string().optional(),
      compacted: z.boolean().optional(),
      opensDraft: z.boolean().optional(),
      origin: z.enum(['assistant', 'template', 'revision', 'extract']).optional(),
    }),
  ),
  usage: tokens.extend({ turns: time, lastTurn: tokens.extend({ toolCalls: time }).optional() }),
  memory: z.object({ scope: z.string(), through: time, summary: z.string() }).optional(),
  chatResetId: id.optional(),
  story: z
    .preprocess(
      restoreSelection,
      z.object({
        revision: id,
        selection: desktopSelectionSchema.optional(),
        timeline: timelineSchema,
        context: z
          .object({
            story: z.string(),
            total: time,
            surveyed: time,
            unavailable: z.array(z.string()),
            evidence: z.array(observation.extend({ clipId: label, layerId: label.optional() })),
          })
          .optional(),
      }),
    )
    .optional(),
})
type Session = z.infer<typeof document>
type Source = Session['project']['media'][number]
const replacementKey = Symbol('replacementKey')
type LinkedSource = Annotated & { [replacementKey]?: string }

function annotated(item: Source) {
  return !!(
    item.localNotes?.entries.length ||
    item.context ||
    item.scenes ||
    item.transcript ||
    item.motion ||
    item.music
  )
}
type DeviceData = {
  chatResetId?: string
  sources: Record<string, { key: string; path: string; poster?: string }>
  messages: Record<string, Pick<Message, 'file' | 'extensions'>>
  review?: { key: string; value: NonNullable<StoryDraft['review']> }
}
type Cache = Snapshot & {
  devices: Record<string, DeviceData>
  settings: Preferences
  dirty: string[]
  baseHashes: Record<string, string>
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Previous clients validate timelines strictly. Keep pins beside their
// timelines in account JSON and ignore stale pins after an older client edits.
function* timelines(doc: Session): Generator<[string, Timeline]> {
  yield ['project', doc.project.timeline]
  if (doc.story) yield ['story', doc.story.timeline]
  for (const key of ['undo', 'redo'] as const)
    for (const [index, timeline] of doc[key].entries()) yield [key + '-' + index, timeline]
  for (const entry of doc.checkpoints) yield ['checkpoint-' + entry.id, entry.timeline]
}

function readSession(value: unknown) {
  const doc = document.parse(value)
  if (doc.timelineLibraries) {
    for (const [slot, timeline] of timelines(doc)) {
      const pins = doc.timelineLibraries[slot]
      if (pins && pins.key === hash(timeline)) timeline.requiredLibraries = pins.requiredLibraries
    }
    delete doc.timelineLibraries
  }
  return doc
}

function portableSession(doc: Session) {
  for (const [slot, timeline] of timelines(doc)) {
    const { requiredLibraries } = timeline
    delete timeline.requiredLibraries
    if (!requiredLibraries?.length) continue
    doc.timelineLibraries ??= {}
    doc.timelineLibraries[slot] = { key: hash(timeline), requiredLibraries }
  }
  if (doc.story?.selection?.mediaIds.length === 0)
    Object.assign(doc.story, { graphicsSelection: doc.story.selection, selection: undefined })
  return JSON.stringify(doc)
}

const localKey = (value: string, prefix: string) =>
  value.startsWith(prefix) && id.safeParse(value.slice(prefix.length)).success
const malformed = () => new Error('This workspace contains invalid project metadata.')
const initialSettings = { tourDone: true, model: '', linked: true }

function validateRemote(remote: Snapshot) {
  const files = remote.files
  if (!Object.keys(files).length) return
  try {
    const lib = library.parse(JSON.parse(files[index]))
    const projects = new Set(lib.projects.map((p) => p.id))
    if (!projects.has(lib.active) || projects.size !== lib.projects.length) throw malformed()
    for (const projectId of projects) {
      const session = readSession(JSON.parse(files[projectId + '.json']))
      const { project } = session
      const historyMedia = [...project.media, ...(session.removedMedia ?? [])]
      if (
        project.id !== projectId ||
        validateTimeline(project).length ||
        new Set(historyMedia.map((m) => m.id)).size !== historyMedia.length
      )
        throw malformed()
      if (session.story) validateDraft(project, session.story)
      for (const timeline of [
        ...session.undo,
        ...session.redo,
        ...session.checkpoints.map((c) => c.timeline),
      ])
        if (validateTimeline({ ...project, media: historyMedia, timeline }).length) throw malformed()
      for (const item of project.media) {
        if (!(localKey(item.path, 'local-') || item.path === 'relink:' + item.id)) throw malformed()
        if (item.poster && !localKey(item.poster, 'poster-')) throw malformed()
      }
      const context = files['context-' + projectId + '.json']
      if (context !== undefined) z.array(observation).parse(JSON.parse(context))
    }
  } catch {
    throw malformed()
  }
}

function safeMessage(value: string) {
  // Suppress paths embedded in diagnostics (including native FFmpeg logs)
  // and signed URLs when transferring chat across devices.
  return value
    .replace(/https?:\/\/[^\s?#]+\?[^\s]*/gi, '[link]')
    .replace(
      /(?:\b[a-z]:[\\/]|\\\\[^\\]+\\|\/(?:Users|home|private|tmp|var)\/)[^\r\n]*/gi,
      '[local file]',
    )
}

function toDesktop(data: Session, device: DeviceData | undefined, root: string) {
  const project = data.project
  project.media = project.media.map(({ localNotes, path, poster, sourceDigest, ...item }) => {
    const link = device?.sources[item.id]
    const matched = link?.key === path ? link : undefined
    return {
      ...item,
      path: matched?.path ?? join(root, 'unlinked', project.id, item.id),
      poster: matched?.poster,
      ...(localNotes?.path === path && { annotations: localNotes.entries }),
    }
  })
  data.messages = data.messages.map((m, i) => ({ ...m, ...device?.messages[hash([i, m])] }))
  if (data.story && device?.review?.key === hash(data.story)) {
    Object.assign(data.story, { review: device.review.value })
  }
  return data
}

function sameReviewedDraft(prior: Session, next: Session) {
  if (!prior.story || !next.story) return false
  const expected =
    next.chatResetId && next.chatResetId !== prior.chatResetId
      ? clearStoryObservations(prior.story)
      : prior.story
  return hash(expected) === hash(next.story)
}

function toCloud(
  value: unknown,
  device: DeviceData | undefined,
  previous: string | undefined,
  root: string,
) {
  const session = value as { project: Project; story?: StoryDraft; messages: Message[] }
  const doc = document.parse(value)
  const prior: (Session & { messages: Message[]; story?: StoryDraft }) | undefined = previous
    ? JSON.parse(previous)
    : undefined
  const old = new Map(prior?.project.media.map((x) => [x.id, x]))
  const privateData: DeviceData = { sources: {}, messages: {}, chatResetId: doc.chatResetId }
  doc.project.media = doc.project.media.map((item, i) => {
    const raw: LinkedSource = session.project.media[i]
    const source = old.get(item.id)
    const link = device?.sources[item.id]
    const missing = join(root, 'unlinked', doc.project.id, item.id)
    const replacement = raw[replacementKey]
    const changed = replacement
      ? replacement !== source?.path
      : link && link.key === source?.path && link.path !== raw.path && existsSync(link.path)
    const previousSource = changed ? undefined : source
    const key = previousSource?.path ?? replacement ?? 'local-' + randomUUID()
    // Restoring a removed source creates a fresh key without a device binding.
    // Legacy relink:<id> keys may still point to real files in other browsers.
    if (raw.path && raw.path !== missing)
      privateData.sources[item.id] = { key, path: raw.path, poster: raw.poster }
    return {
      ...item,
      path: key,
      sourceDigest: previousSource?.sourceDigest,
      poster: previousSource?.poster,
      localNotes: raw.annotations ? { path: key, entries: raw.annotations } : undefined,
    }
  })
  doc.messages = doc.messages.map((m, i) => {
    const { file, extensions } = session.messages[i]
    const portable = { ...m, text: safeMessage(m.text), detail: m.detail && safeMessage(m.detail) }
    if (file || extensions) privateData.messages[hash([i, portable])] = { file, extensions }
    // Keep opaque browser render handles for the originating browser, but
    // never make these handles available to Desktop's file reader.
    const oldMessage: Message | undefined = prior?.messages[i]
    if (
      typeof oldMessage?.file === 'string' &&
      localKey(oldMessage.file, 'output-') &&
      hash(document.shape.messages.element.parse(oldMessage)) === hash(portable)
    )
      return { ...portable, file: oldMessage.file }
    return portable
  })
  if (doc.memory) doc.memory.summary = safeMessage(doc.memory.summary)
  if (doc.story && session.story?.review)
    privateData.review = { key: hash(doc.story), value: session.story.review }
  const oldReview = prior?.story?.review
  if (
    doc.story &&
    oldReview &&
    typeof oldReview.file === 'string' &&
    localKey(oldReview.file, 'output-') &&
    sameReviewedDraft(readSession(prior), doc)
  ) {
    const clean = z
      .object({ file: z.string(), findings: z.array(z.string()), fingerprint: z.string() })
      .safeParse(oldReview)
    if (clean.success) Object.assign(doc.story, { review: clean.data })
  }
  return { portable: portableSession(doc), privateData }
}

export interface SyncState {
  saving: boolean
  pending: boolean
  expired: boolean
  error?: string
  conflict: boolean
}

// A single atomic journal keeps unacknowledged edits and machine-only media
// bindings together. Only the portable documents ever leave this directory.
export class AccountDocuments implements StorageAdapter {
  readonly sources = new SourceDigests()
  private readonly journal: string
  private cache: Cache
  private writing?: Promise<void>
  private failure?: Error
  onChange = () => {}
  constructor(
    private readonly root: string,
    private cloud: Cloud,
    remote: Snapshot,
  ) {
    mkdirSync(root, { recursive: true })
    this.journal = join(root, 'desktop.json')
    this.cache = existsSync(this.journal)
      ? JSON.parse(readFileSync(this.journal, 'utf8'))
      : {
          revision: null,
          files: {},
          devices: {},
          dirty: [],
          settings: { ...initialSettings, shareAudio: true, shareVideo: true },
          baseHashes: {},
        }
    this.receive(remote)
  }
  get status(): SyncState {
    return {
      pending: !!this.cache.dirty.length,
      saving: !!this.writing,
      conflict: this.failure instanceof Conflict,
      expired: this.failure instanceof SessionExpired,
      error: this.failure?.message,
    }
  }
  get revision() {
    return this.cache.revision
  }
  async relink(projectId: string, previous: Media, next: Media): Promise<LinkedSource> {
    // Restoring the same original keeps the opaque key used on other devices.
    // A deliberate or different replacement invalidates shared analysis.
    if (!existsSync(previous.path)) {
      const session: Session = JSON.parse(this.cache.files[id.parse(projectId) + '.json'])
      const source = session.project.media.find((item) => item.id === previous.id)
      if (
        source &&
        source.kind === next.kind &&
        source.hasAudio === next.hasAudio &&
        source.width === next.width &&
        source.height === next.height
      ) {
        const fps = source.fps || next.fps
        const tolerance = next.kind === 'video' && fps ? 1 / fps : 1e-7
        const same = source.sourceDigest
          ? source.sourceDigest === (await this.sources.original(next.path))
          : !annotated(source) && Math.abs(source.duration - next.duration) <= tolerance
        if (same) return { ...previous, path: next.path, poster: next.poster, waveform: next.waveform }
      }
    }
    return { ...next, id: previous.id, [replacementKey]: 'local-' + randomUUID() }
  }
  private async prepare(files: Record<string, string>) {
    let updated = false
    for (const [key, raw] of Object.entries(files)) {
      const device = this.cache.devices[key]
      if (!device) continue
      const session: Session = JSON.parse(raw)
      let changed = false
      for (const item of session.project.media) {
        const link = device.sources[item.id]
        if (
          item.sourceDigest ||
          link?.key !== item.path ||
          (!annotated(item) && !this.sources.inspected(link.path)) ||
          !existsSync(link.path)
        )
          continue
        item.sourceDigest = await this.sources.original(link.path)
        changed = true
      }
      if (changed) {
        files[key] = JSON.stringify(session)
        updated = true
      }
    }
    return updated
  }
  private persist(next: Cache) {
    const temp = this.journal + '.tmp'
    writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flush: true })
    renameSync(temp, this.journal)
    this.cache = next
  }
  private syncedDevices(files: Snapshot['files']) {
    const devices = { ...this.cache.devices }
    for (const [key, device] of Object.entries(devices)) {
      if (!files[key] || files[key] === this.cache.files[key]) continue
      const { messages, chatResetId }: Session = JSON.parse(files[key])
      // An offline device can miss the empty chat and receive a repeated
      // prompt with the same message hash. Never reuse pre-clear selections.
      if (!messages.length || chatResetId !== device.chatResetId)
        devices[key] = { ...device, chatResetId, messages: {} }
      if (device.review && chatResetId && chatResetId !== device.chatResetId && this.cache.files[key]) {
        const prior = readSession(JSON.parse(this.cache.files[key]))
        const next = readSession(JSON.parse(files[key]))
        if (prior.story && device.review.key === hash(prior.story) && sameReviewedDraft(prior, next))
          devices[key].review = { ...device.review, key: hash(next.story) }
      }
    }
    return devices
  }
  receive(remote: Snapshot) {
    if (this.writing) return false
    if (this.cache.revision && !remote.revision && !Object.keys(remote.files).length)
      throw new SessionExpired()
    const changed = this.cache.revision !== remote.revision || !Object.hasOwn(this.cache.files, index)
    if (changed) {
      validateRemote(remote)
      // A lost response may already be reflected in the next snapshot. Rebase
      // only disjoint files, never blind-write a newer edit to the same file.
      const dirty = this.cache.dirty.filter((k) => this.cache.files[k] !== remote.files[k])
      if (dirty.some((k) => this.cache.baseHashes[k] !== hash(remote.files[k] ?? null))) {
        this.failure = new Conflict()
        return false
      }
      const files = { ...remote.files }
      for (const k of dirty) files[k] = this.cache.files[k]
      if (dirty.length) validateRemote({ ...remote, files })
      this.persist({
        ...this.cache,
        files,
        devices: this.syncedDevices(files),
        revision: remote.revision,
        dirty,
      })
    }
    this.failure = undefined
    if (this.cache.dirty.length) void this.flush().catch(() => {})
    return changed
  }
  // Triggered only when the desktop user explicitly chooses the saved Web
  // revision after a conflict. Keep the local copy recoverable on disk.
  recover(remote: Snapshot) {
    validateRemote(remote)
    if (!Object.hasOwn(remote.files, index)) throw new Error('There is no saved workspace to load.')
    const backup = join(this.root, 'conflict-' + randomUUID() + '.json')
    writeFileSync(backup, JSON.stringify(this.cache), { mode: 0o600, flag: 'wx', flush: true })
    this.persist({
      ...this.cache,
      dirty: [],
      baseHashes: {},
      files: remote.files,
      devices: this.syncedDevices(remote.files),
      revision: remote.revision,
    })
    this.failure = undefined
    return backup
  }
  join = join
  mkdir(folder: string) {
    mkdirSync(folder, { recursive: true })
  }
  private key(file: string) {
    const key = basename(file)
    if (
      dirname(file) !== this.root ||
      (key !== index && !/^(?:context-)?[a-f0-9-]{36}\.json$/.test(key))
    )
      throw malformed()
    return key
  }
  exists(file: string) {
    if (dirname(file) === this.root && Object.hasOwn(this.cache.files, basename(file))) return true
    return existsSync(file)
  }
  read<T>(file: string): T {
    const key = this.key(file)
    const source = JSON.parse(this.cache.files[key])
    if (key === index) return { ...library.parse(source), settings: this.cache.settings } as T
    if (key.startsWith('context-')) return z.array(observation).parse(source) as T
    return toDesktop(readSession(source), this.cache.devices[key], this.root) as T
  }
  write(file: string, value: unknown) {
    const key = this.key(file)
    const next = {
      ...this.cache,
      devices: { ...this.cache.devices },
      files: { ...this.cache.files },
      baseHashes: { ...this.cache.baseHashes },
    }
    let portable: string
    if (key === index) {
      next.settings = (value as { settings: Preferences }).settings
      const lib = library.parse(value)
      const prior = next.files[key] && library.parse(JSON.parse(next.files[key]))
      portable =
        prior && hash(prior) === hash(lib)
          ? next.files[key]
          : JSON.stringify({ ...lib, settings: initialSettings })
    } else if (key.startsWith('context-')) {
      portable = JSON.stringify(z.array(observation).parse(value))
    } else {
      const result = toCloud(value, this.cache.devices[key], this.cache.files[key], this.root)
      portable = result.portable
      next.devices[key] = result.privateData
    }
    if (portable !== next.files[key]) {
      if (!next.dirty.includes(key)) next.baseHashes[key] = hash(next.files[key] ?? null)
      next.files[key] = portable
      next.dirty = [...new Set([...next.dirty, key])]
    }
    this.persist(next)
    if (next.dirty.length && !this.failure) void this.flush().catch(() => {})
  }
  async flush() {
    if (this.failure instanceof Conflict) throw this.failure
    if (!this.writing && this.cache.dirty.length) {
      this.failure = undefined
      this.writing = Promise.resolve()
        .then(async () => {
          this.onChange()
          while (this.cache.dirty.length) {
            const { files: initial, dirty, revision } = this.cache
            const patch = Object.fromEntries(dirty.map((k) => [k, initial[k]]))
            const updated = await this.prepare(patch)
            if (this.cache.files !== initial) continue
            if (updated) this.persist({ ...this.cache, files: { ...initial, ...patch } })
            const files = this.cache.files
            const saved = await this.cloud.save({ revision, files: patch })
            const baseHashes = { ...this.cache.baseHashes }
            for (const key of dirty) baseHashes[key] = hash(files[key])
            this.persist({
              ...this.cache,
              revision: saved,
              baseHashes,
              dirty: this.cache.dirty.filter((k) => files[k] !== this.cache.files[k]),
            })
          }
        })
        .catch((e) => {
          this.failure = e instanceof Error ? e : new Error('Unable to sync.')
          throw this.failure
        })
        .finally(() => {
          this.writing = undefined
          this.onChange()
          if (this.cache.dirty.length && !this.failure) void this.flush().catch(() => {})
        })
    }
    return this.writing
  }
}

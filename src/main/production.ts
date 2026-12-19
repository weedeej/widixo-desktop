import { createHash, randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { durationOf, clipMediaIds, type Project } from '@widixo/core/shared/model'
import { scenes, validateDraft, type Selection, type StoryDraft } from '@widixo/core/shared/production'
import { ProductionSession, feedback } from '@widixo/core/shared/production-session'
import type { Store } from './store'
export { productionTools, selectPool, lockScene } from '@widixo/core/shared/production-session'
import { run } from './process'
import type { Tools } from './tools'
import { validateContext } from './perception/coverage'

/** Reviewed movies are already valid monitor proxies. Identify them by the
 * complete visual and audio state, including every nested source. */
export async function previewKey(project: Project) {
  const { direction, clips, ...canvas } = project.timeline
  const visible = clips.map(({ decision, ...c }) => c)
  const used = new Set(clips.flatMap(clipMediaIds))
  const files = await Promise.all(
    project.media
      .filter((m) => used.has(m.id))
      .map(async (m) => {
        const info = await stat(m.path, { bigint: true })
        return [m.id, m.path, String(info.mtimeNs), String(info.size)]
      }),
  )
  return createHash('sha256')
    .update(JSON.stringify(['0.3.0', project.id, canvas, visible, files]))
    .digest('hex')
}

async function fingerprint(store: Store, draft: StoryDraft) {
  const project = store.project
  const savedVersion = store.directions.find((t) => t.id === draft.selection?.templateId)?.version
  const sources = new Set(draft.timeline.clips.flatMap(clipMediaIds))
  const files = await Promise.all(
    project.media
      .filter((m) => sources.has(m.id))
      .map(async (m) => {
        const info = await stat(m.path, { bigint: true })
        return [m.id, m.path, info.mtimeNs.toString(), info.size.toString(), m.context]
      }),
  )
  const picture = { ...draft.timeline, clips: draft.timeline.clips.map(({ decision, ...clip }) => clip) }
  return createHash('sha256')
    .update(
      JSON.stringify([project.id, project.timeline, picture, files, draft.selection, savedVersion]),
    )
    .digest('hex')
}

export async function acceptStory(store: Store, revision: string) {
  const draft = store.requireStory(revision)
  if (
    !draft.review ||
    !existsSync(draft.review.file) ||
    (await fingerprint(store, draft)) !== draft.review.fingerprint
  )
    throw new Error('The cut or its sources changed. Review a new preview before applying.')
  await validateContext(
    { ...store.project, timeline: draft.timeline },
    draft.context,
    store.documents?.sources,
  )
  store.requireStory(revision)
  const timeline = structuredClone(draft.timeline)
  for (const c of timeline.clips) if (c.decision) delete c.decision.locked
  store.commit(timeline, true)
}

export async function verifyMovie(file: string, duration: number, fps: number, signal: AbortSignal) {
  const info = JSON.parse(
    (
      await run(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'stream=codec_type,duration,width,height', '-of', 'json', file],
        { signal },
      )
    ).toString(),
  ) as { streams: { codec_type: string; duration: string; width?: number; height?: number }[] }
  const video = info.streams.find((s) => s.codec_type === 'video')
  const audio = info.streams.find((s) => s.codec_type === 'audio')
  if (!video?.width || !video.height || !audio)
    throw new Error('The render is missing a picture or sound stream.')
  for (const stream of [video, audio]) {
    if (
      !Number.isFinite(Number(stream.duration)) ||
      Math.abs(Number(stream.duration) - duration) > 1 / fps + 0.05
    )
      throw new Error('The ' + stream.codec_type + ' duration differs from the timeline.')
  }
  return { width: video.width, height: video.height, fps, duration: Number(video.duration) }
}

function scope(selection?: Selection) {
  return selection
    ? createHash('sha256')
        .update(JSON.stringify([...selection.mediaIds].sort()))
        .digest('hex')
    : 'project'
}
export class Production extends ProductionSession {
  declare readonly store: Store
  constructor(store: Store, selection?: Selection) {
    super(store, selection, scope)
  }
  async review(tools: Tools, signal: AbortSignal, progress: (n: number) => void, revision?: string) {
    const { store } = this
    const draft = store.requireStory(revision)
    this.resume()
    const project = this.project
    validateDraft(project, draft)
    if (!scenes(draft.timeline).length) throw new Error('Add a shot to the rough cut first.')
    const context =
      draft.context && tools.context
        ? await tools.context.check(draft.timeline, draft.timeline, draft.context, true)
        : draft.context
    await validateContext(project, context, store.documents?.sources)
    const key = await fingerprint(store, draft)
    const cached = join(store.cache, 'review-' + (await previewKey(project)) + '.mp4')
    const file = existsSync(cached)
      ? cached
      : await tools.output(project, 'preview', signal, progress, { output: cached })
    const data = await verifyMovie(file, durationOf(draft.timeline), draft.timeline.fps, signal)
    const findings = feedback(project)
    if ((await fingerprint(store, draft)) !== key)
      throw new Error('Sources changed during the render. Review again.')
    store.requireStory(draft.revision)
    signal.throwIfAborted()
    const reviewed = {
      ...draft,
      context,
      revision: draft.review?.fingerprint === key ? draft.revision : randomUUID(),
      review: { file, findings, fingerprint: key },
    }
    store.stage(reviewed)
    return { file, data: { ...data, findings, revision: reviewed.revision } }
  }
}

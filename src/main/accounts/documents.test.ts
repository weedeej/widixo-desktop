import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { candid } from '@widixo/core/shared/direction'
import { edit } from '@widixo/core/shared/edit'
import { timelineSchema } from '@widixo/core/shared/edit/validation'
import { selectionSchema, storyboard } from '@widixo/core/shared/production'
import { Store } from '../store'
import { sourceKey, validateContext } from '../perception/coverage'
import { SourceContext } from '../perception/context'
import type { Annotated } from '../perception/moments'
import { AccountClient, accountOrigin, authorize, Conflict, type Snapshot } from './client'
import { AccountDocuments } from './documents'

class Service {
  state: Snapshot = { revision: null, files: {} }
  async read() {
    return structuredClone(this.state)
  }
  async save(change: Snapshot) {
    if (change.revision !== this.state.revision) throw new Conflict()
    Object.assign(this.state.files, change.files)
    return (this.state.revision = randomUUID())
  }
}

function projects(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), 'widixo-projects-'))
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 3 }))
  const service = new Service()
  const open = (profile = 'first') => {
    const root = join(parent, profile, 'projects')
    const docs = new AccountDocuments(root, service, structuredClone(service.state))
    return { docs, store: new Store(root, docs) }
  }
  return { open, service, parent }
}

test('Codex sharing stays local when another Desktop profile opens a synced library', async (t) => {
  const { open, service } = projects(t)
  const first = open()
  first.store.configure({ shareAudio: false, shareVideo: false })
  first.store.rename('Shared')
  await first.docs.flush()
  const portable = JSON.parse(service.state.files['library.json']).settings
  assert.equal(portable.shareAudio, undefined)
  assert.equal(portable.shareVideo, undefined)
  const other = open('second').store.settings
  assert.equal(other.shareAudio, true)
  assert.equal(other.shareVideo, true)
  const reopened = open().store.settings
  assert.equal(reopened.shareAudio, false)
  assert.equal(reopened.shareVideo, false)
})

test('API limits survive project sync and stay on the desktop profile that set them', async (t) => {
  const { open, service } = projects(t)
  const first = open()
  const limits = { rounds: 6, actions: 10 }
  first.store.configure({ apiEditLimits: limits })
  first.store.rename('Local changes')
  await first.docs.flush()
  assert.equal(JSON.parse(service.state.files['library.json']).settings.apiEditLimits, undefined)
  const other = open('second')
  assert.equal(other.store.settings.apiEditLimits, undefined)
  other.store.configure({ apiEditLimits: { rounds: 3 } })
  other.store.rename('Remote changes')
  await other.docs.flush()
  const reopened = open()
  assert.equal(reopened.store.project.name, 'Remote changes')
  assert.deepEqual(reopened.store.settings.apiEditLimits, limits)
})

test('sync preserves removed clip and layer sources for history, checkpoints and relinking', async (t) => {
  const { open, parent, service } = projects(t)
  const first = open()
  const original = {
    id: randomUUID(),
    name: 'shot.mov',
    path: join(parent, 'private.mov'),
    kind: 'video' as const,
    duration: 2,
    width: 256,
    height: 256,
    fps: 24,
    hasAudio: false,
  }
  writeFileSync(original.path, 'original')
  first.store.putMedia([original])
  const empty = first.store.project.timeline
  first.store.commit({
    ...empty,
    renderer: 'production',
    clips: [
      {
        id: 'main',
        track: 'video',
        mediaId: original.id,
        start: 0,
        duration: 1,
        sourceIn: 0,
        volume: 1,
        speed: 1,
        scene: {
          layout: 'full',
          layers: [
            {
              id: 'inset',
              kind: 'media',
              mediaId: original.id,
              start: 0,
              duration: 1,
              x: 0.5,
              y: 0.5,
              width: 0.5,
              height: 0.5,
            },
          ],
        },
      },
    ],
  })
  const checkpoint = first.store.checkpoint('Inset')
  first.store.commit(empty)
  await first.docs.flush()
  const sourceKey = () =>
    JSON.parse(service.state.files[first.store.project.id + '.json']).project.media[0].path
  const originalKey = sourceKey()
  const other = open('other')
  other.store.removeMedia(original.id)
  await other.docs.flush()
  const reopened = open()
  assert.equal(reopened.store.project.media.length, 0)
  reopened.store.history('undo')
  assert.deepEqual(reopened.store.snapshot.missing, [original.id])
  reopened.store.history('redo')
  assert.deepEqual(reopened.store.project.timeline, empty)
  reopened.store.removeMedia(original.id)
  await reopened.docs.flush()
  const restored = open('other')
  restored.store.restore(checkpoint)
  assert.deepEqual(restored.store.snapshot.missing, [original.id])
  await restored.docs.flush()
  const restoredKey = sourceKey()
  assert.match(restoredKey, /^local-/)
  assert.notEqual(restoredKey, originalKey)
  restored.store.rename('Restored')
  await restored.docs.flush()
  assert.equal(sourceKey(), restoredKey)
  assert.deepEqual(open().store.snapshot.missing, [original.id])
  const path = join(parent, 'replacement.mov')
  writeFileSync(path, 'replacement')
  const { id, media } = restored.store.project
  restored.store.putMedia([await restored.docs.relink(id, media[0], { ...original, path })])
  await restored.docs.flush()
  const linked = open('other').store
  assert.deepEqual(linked.snapshot.missing, [])
  const clip = linked.project.timeline.clips[0]
  for (const source of [clip, clip.scene!.layers[0]]) {
    assert.equal(linked.project.media.find((item) => item.id === source.mediaId)?.path, path)
  }
  assert.deepEqual(open().store.snapshot.missing, [original.id])
  assert.doesNotMatch(service.state.files[id + '.json'], /private\.mov|replacement\.mov/)
})

test('sync guards multitrack history and checkpoints while keeping single-track sessions compatible', async (t) => {
  const { open, service } = projects(t)
  const { store, docs } = open()
  const remote = () => JSON.parse(service.state.files[store.project.id + '.json'])
  store.commit(edit(store.project, { tool: 'add_title', args: { text: 'Base' } }))
  await docs.flush()
  assert.equal(remote().version, 1)
  const layered = edit(store.project, {
    tool: 'add_title',
    args: { text: 'Overlay', newTrack: true, start: 0 },
  })
  store.commit(layered)
  const checkpoint = store.checkpoint('Layered')
  store.history('undo')
  await docs.flush()
  assert.equal(remote().version, 2)
  const other = open('other')
  other.store.history('redo')
  assert.deepEqual(other.store.project.timeline, layered)
  other.store.history('undo')
  other.store.commit(edit(other.store.project, { tool: 'add_title', args: { text: 'End' } }))
  await other.docs.flush()
  assert.equal(remote().version, 2)
  const review = open('review')
  review.store.restore(checkpoint)
  assert.deepEqual(review.store.project.timeline, layered)
  review.store.history('undo')
  review.store.commit(edit(review.store.project, { tool: 'add_title', args: { text: 'Credits' } }))
  review.store.removeCheckpoint(checkpoint)
  await review.docs.flush()
  assert.equal(remote().version, 1)
})

test('sync preserves exact UI library pins and media-free draft selections across Desktop profiles', async (t) => {
  const { open, service } = projects(t)
  const { store, docs } = open()
  const requiredLibraries = [{ name: '@example/ui', version: '1.2.3' }]
  const templateId = store.saveDirection({
    name: 'Launch',
    direction: candid.direction,
    requiredLibraries,
  })
  const selection = { templateId, version: 1, mediaIds: [] }
  const draft = storyboard(
    store.project,
    {
      story: 'Product introduction',
      titles: [{ text: 'Launch', duration: 2, role: 'Headline', reason: 'Introduce the product.' }],
    },
    store.directions[0],
    selection,
  )
  const review = { file: join(store.cache, 'review.mp4'), fingerprint: 'local', findings: [] }
  store.commit(draft.timeline)
  store.commit({ ...draft.timeline, fps: 24 })
  const checkpoint = store.checkpoint('Title')
  store.commit({ ...draft.timeline, fps: 25 })
  store.history('undo')
  store.stage({ ...draft, review })
  store.putMedia([
    {
      id: randomUUID(),
      name: 'Intro.mp4',
      path: join(store.root, 'intro.mp4'),
      kind: 'video',
      width: 1920,
      height: 1080,
      duration: 1,
      fps: 30,
      hasAudio: false,
      requiredLibraries,
    },
  ])
  await docs.flush()
  const remote = JSON.parse(service.state.files[store.project.id + '.json'])
  assert.ok(selectionSchema.optional().safeParse(remote.story.selection).success)
  const previousTimeline = timelineSchema.omit({ requiredLibraries: true })
  for (const timeline of [
    remote.project.timeline,
    remote.story.timeline,
    remote.checkpoints[0].timeline,
    ...remote.undo,
    ...remote.redo,
  ])
    previousTimeline.parse(timeline)
  assert.equal(remote.story.review, undefined)
  assert.deepEqual(open().store.story?.review, review)
  const { store: other, docs: second } = open('other')
  assert.deepEqual(other.directions[0].requiredLibraries, requiredLibraries)
  assert.deepEqual(other.project.media[0].requiredLibraries, requiredLibraries)
  assert.deepEqual(other.story?.selection, selection)
  assert.deepEqual(other.story?.timeline.requiredLibraries, requiredLibraries)
  assert.deepEqual(other.story?.timeline.clips, draft.timeline.clips)
  assert.equal(other.story?.review, undefined)
  assert.deepEqual(other.project.timeline.requiredLibraries, requiredLibraries)
  other.history('redo')
  assert.deepEqual(other.project.timeline.requiredLibraries, requiredLibraries)
  other.history('undo')
  other.history('undo')
  assert.deepEqual(other.project.timeline.requiredLibraries, requiredLibraries)
  other.restore(checkpoint)
  assert.deepEqual(other.project.timeline.requiredLibraries, requiredLibraries)
  await second.flush()
})

test('signed observations and draft evidence follow exact originals across devices, never changed bytes', async (t) => {
  const { open, parent } = projects(t)
  const first = open()
  const bytes = Buffer.alloc(1024 * 1024 + 123, 97)
  const path = join(parent, 'original.png')
  const restored = join(parent, 'restored.png')
  writeFileSync(path, bytes)
  writeFileSync(restored, bytes)
  const media = {
    id: '00000000-0000-4000-8000-000000000001',
    kind: 'image' as const,
    context: 'Original',
    path,
    name: 'original.png',
    width: 256,
    height: 256,
    duration: 0,
    hasAudio: false,
    fps: 0,
  }
  first.store.putMedia([media])
  // Observation produced by Web for this original, media ID and context.
  const key = '869dbd93a26bb6963984e1e15e18b16595e58eca0e6728d132e6826c1d94ffa8'
  const entry = { mediaId: media.id, key, time: 0, samples: [0], event: 'Intro', observation: 'River' }
  const clip = {
    id: randomUUID(),
    track: 'video' as const,
    mediaId: media.id,
    start: 0,
    duration: 1,
    speed: 1,
    sourceIn: 0,
    volume: 1,
    decision: { role: 'Opening', reason: 'The first shot' },
  }
  const timeline = { ...first.store.project.timeline, clips: [clip] }
  const context = {
    story: 'One day at the river',
    total: 1,
    surveyed: 1,
    unavailable: [],
    evidence: [{ ...entry, clipId: clip.id }],
  }
  first.store.writeObservations(first.store.project.id, [entry])
  first.store.stage({ revision: randomUUID(), timeline, context })
  await first.docs.flush()
  const other = open('second')
  const { store, docs } = other
  const recall = () => new SourceContext(store, () => store.project.media).recall({})
  const validate = () =>
    validateContext(
      { ...store.project, timeline: store.requireStory().timeline },
      store.requireStory().context,
      docs.sources,
    )
  assert.equal((await recall()).data.total, 0)
  store.putMedia([
    await docs.relink(store.project.id, store.project.media[0], {
      ...media,
      path: restored,
      context: undefined,
    }),
  ])
  assert.equal((await recall()).data.total, 1)
  await validate()
  bytes[bytes.length - 1] = 98
  writeFileSync(restored, bytes)
  assert.equal((await recall()).data.total, 0)
  await assert.rejects(validate(), /Missing reviewed context/)
  await docs.flush()
})

test('clearing synced chat removes recalled observations and summaries without changing the edit', async (t) => {
  const { open, parent, service } = projects(t)
  const { store, docs } = open()
  const media = {
    id: randomUUID(),
    kind: 'image' as const,
    name: 'photo.png',
    path: join(parent, 'photo.png'),
    width: 256,
    height: 256,
    duration: 0,
    fps: 0,
    hasAudio: false,
    context: 'User note',
  }
  writeFileSync(media.path, 'photo')
  store.putMedia([media])
  const id = store.project.id
  const entry = {
    mediaId: media.id,
    key: await sourceKey(media, docs.sources),
    time: 0,
    samples: [0],
    event: 'Private event',
    observation: 'Private observation',
    uncertainty: 'Private uncertainty',
  }
  store.writeObservations(id, [entry])
  const recall = (s: Store) => new SourceContext(s, () => s.project.media).recall({})
  assert.equal((await recall(store)).data.total, 1)
  store.beginTurn('Private brief '.repeat(100))
  await store.contextFor(store.beginTurn('Continue'), {
    budget: 100,
    summaryBudget: 1000,
    summarize: async () => 'Private summary',
  })
  store.recordTurn({ input: 20, output: 10, cached: 5, toolCalls: 1 })
  const timeline = {
    ...store.project.timeline,
    clips: [
      {
        id: 'opening',
        track: 'video' as const,
        decision: { role: 'Opening', reason: 'Introduce the scene' },
        mediaId: media.id,
        start: 0,
        duration: 1,
        sourceIn: 0,
        volume: 1,
        speed: 1,
      },
    ],
  }
  store.commit(timeline)
  const review = { file: join(store.cache, 'draft.mp4'), fingerprint: 'local', findings: [] }
  store.stage({
    revision: randomUUID(),
    timeline,
    review,
    context: {
      story: 'Opening',
      total: 1,
      surveyed: 1,
      unavailable: [],
      evidence: [{ ...entry, clipId: 'opening' }],
    },
  })
  await docs.flush()
  assert.match(service.state.files[id + '.json'], /Private summary/)
  const second = open('second')
  second.store.clearChat()
  await second.docs.flush()
  assert.doesNotMatch(JSON.stringify(service.state.files), /Private/)
  const reopened = open()
  assert.deepEqual(reopened.store.messages, [])
  assert.deepEqual(reopened.store.snapshot.usage, store.snapshot.usage)
  assert.deepEqual(reopened.store.project.timeline, timeline)
  assert.equal(reopened.store.project.media[0].context, media.context)
  assert.deepEqual(reopened.store.story?.timeline, timeline)
  assert.deepEqual(reopened.store.story?.review, review)
  await validateContext(
    reopened.store.project,
    reopened.store.requireStory().context,
    reopened.docs.sources,
  )
  assert.equal((await recall(reopened.store)).data.total, 0)
})

test('an offline Desktop cannot restore old tool selections when the same prompt follows a remote clear', async (t) => {
  const { open } = projects(t)
  const first = open()
  const references = [{ kind: 'skill' as const, id: 'pacing', label: 'Pacing' }]
  first.store.beginTurn('Adjust timing', undefined, 'assistant', references)
  await first.docs.flush()
  assert.deepEqual(open().store.messages[0].extensions, references)
  const second = open('second')
  second.store.clearChat()
  assert.deepEqual(second.store.beginTurn('Adjust timing'), [])
  await second.docs.flush()
  const reopened = open().store
  assert.equal(reopened.messages[0].text, 'Adjust timing')
  assert.equal(reopened.messages[0].extensions, undefined)
})

test('Desktop defaults to the new Widixo domain and still accepts explicit account services', (t) => {
  const previous = process.env.WIDIXO_ACCOUNT_ORIGIN
  t.after(() => {
    if (previous === undefined) delete process.env.WIDIXO_ACCOUNT_ORIGIN
    else process.env.WIDIXO_ACCOUNT_ORIGIN = previous
  })
  delete process.env.WIDIXO_ACCOUNT_ORIGIN
  assert.equal(accountOrigin(), 'https://widixo.weedeej.dev')
  process.env.WIDIXO_ACCOUNT_ORIGIN = ''
  assert.equal(accountOrigin(), 'https://widixo.weedeej.dev')
  process.env.WIDIXO_ACCOUNT_ORIGIN = 'https://studio.example.org'
  assert.equal(accountOrigin(), 'https://studio.example.org')
})

test('the new domain keeps local project data for the same account but requires a fresh sign-in', async (t) => {
  const old = 'https://widixo.a2aletheia.com'
  const current = 'https://widixo.weedeej.dev'
  const { open } = projects(t)
  const id = 'a'.repeat(64)
  const cookie = 'cutline_account_1=' + 'b'.repeat(64)
  const saved = { origin: old, cookie, id }
  let accountId = id
  const requests = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ ok: true, value: { accountId, view: 'c'.repeat(32), email: 'test@example.org' } }),
  )
  await assert.rejects(AccountClient.resume(current, saved))
  assert.equal(requests.mock.callCount(), 0)

  const before = await AccountClient.resume(old, saved)
  const first = open(before.key)
  first.store.configure({ model: 'device-only' })
  await first.docs.flush()

  const reopen = async (origin: string) => {
    const client = await AccountClient.resume(origin, {
      origin,
      cookie: 'cutline_account_2=' + 'd'.repeat(64),
      id: accountId,
    })
    return open(client.key).store.settings.model
  }
  assert.equal(await reopen(current), 'device-only')
  assert.notEqual(await reopen('https://studio.example.org'), 'device-only')
  accountId = 'e'.repeat(64)
  assert.notEqual(await reopen(current), 'device-only')
})

test('browser handoff requires the expected state and origin and only exchanges an opaque code', async (t) => {
  const origin = accountOrigin('http://127.0.0.1:4318')
  assert.throws(() => accountOrigin('http://widixo.example.org'))
  assert.throws(() => accountOrigin('https://user:pw@widixo.example.org'))
  const code = randomBytes(32).toString('base64url')
  let challenge = ''
  const grant = await authorize(
    origin,
    async (url) => {
      const request = new URL(url)
      assert.equal(request.origin, origin)
      assert.equal(request.searchParams.get('providers'), '1')
      assert.equal(request.searchParams.has('verifier'), false)
      challenge = request.searchParams.get('challenge')!
      const callback =
        'http://127.0.0.1:' + request.searchParams.get('port') + '/callback?code=' + code + '&state='
      const state = request.searchParams.get('desktop')
      assert.equal((await fetch(callback + 'wrong', { headers: { Origin: origin } })).status, 400)
      assert.equal(
        (await fetch(callback + state, { headers: { Origin: 'https://other.example' } })).status,
        400,
      )
      const ok = await fetch(callback + state, { headers: { Origin: origin } })
      assert.equal(ok.status, 200)
      assert.equal(ok.headers.get('Access-Control-Allow-Origin'), origin)
      assert.doesNotMatch(await ok.text(), new RegExp(code))
    },
    t.signal,
  )
  assert.equal(grant.code, code)
  assert.equal(createHash('sha256').update(grant.verifier).digest('base64url'), challenge)
  const cancel = new AbortController()
  await assert.rejects(
    authorize(origin, async () => cancel.abort(), cancel.signal),
    { name: 'AbortError' },
  )
})

test('sync preserves project history, templates and notes without transferring native paths or permissions', async (t) => {
  const { open, service, parent } = projects(t)
  const { store, docs } = open()
  const path = join(parent, 'native.mov')
  writeFileSync(path, 'test')
  const media = {
    id: randomUUID(),
    kind: 'video' as const,
    path,
    poster: join(parent, 'local.jpg'),
    name: 'source.mov',
    duration: 1,
    width: 256,
    height: 256,
    hasAudio: false,
    fps: 24,
    annotations: [{ time: 0, note: 'Opening shot' }],
  }
  store.rename('Studio')
  store.putMedia([media])
  store.configure({ hostAccess: 'full', shareAudio: true, model: 'device-only' })
  store.saveDirection({ name: 'Reusable', direction: candid.direction })
  store.checkpoint('Start')
  store.commit({ ...store.project.timeline, width: 1280 })
  store.stage({
    revision: randomUUID(),
    timeline: store.project.timeline,
    review: { file: path, fingerprint: 'local', findings: [] },
  })
  store.writeObservations(store.project.id, [
    { mediaId: media.id, key: 'source', time: 0, samples: [0], event: 'Intro', observation: 'Water' },
  ])
  store.beginTurn('Edit this.', randomUUID(), 'assistant', [
    { id: randomUUID(), kind: 'server', label: 'private-server' },
  ])
  store.log({
    role: 'tool',
    file: path,
    text: 'Preview: ' + path,
    detail: 'https://example.com/api?secret=private-token',
  })
  await docs.flush()
  const remote = JSON.stringify(service.state)
  assert.doesNotMatch(
    remote,
    /native\.mov|local\.jpg|private-server|hostAccess|shareAudio|device-only|private-token|widixo-projects-/,
  )
  const reopened = open().store
  assert.equal(reopened.project.media[0].path, path)
  assert.equal(reopened.project.media[0].poster, media.poster)
  assert.equal(reopened.story?.review?.file, path)
  assert.equal(reopened.messages[1].file, path)
  assert.equal(reopened.messages[0].extensions?.[0].label, 'private-server')
  assert.equal(reopened.settings.hostAccess, 'full')
  const other = open('other')
  assert.equal(other.store.snapshot.projects[0].name, 'Studio')
  assert.equal(other.store.directions[0].name, 'Reusable')
  assert.equal(other.store.snapshot.checkpoints[0].name, 'Start')
  assert.equal(other.store.snapshot.canUndo, true)
  assert.equal(other.store.settings.hostAccess, undefined)
  assert.equal(other.store.messages[0].extensions, undefined)
  assert.equal(other.store.story?.review, undefined)
  assert.deepEqual(other.store.snapshot.missing, [media.id])
  assert.deepEqual(
    other.store.readObservations(other.store.project.id),
    store.readObservations(store.project.id),
  )
  const relink = join(parent, 'restored.mov')
  writeFileSync(relink, 'test')
  const { annotations, ...probe } = media
  const relinked = await other.docs.relink(other.store.project.id, other.store.project.media[0], {
    ...probe,
    path: relink,
    waveform: [0.25],
  })
  assert.deepEqual(relinked.waveform, [0.25])
  other.store.putMedia([relinked])
  other.store.rename('Second edit')
  await other.docs.flush()
  const updated: Annotated = open('other').store.project.media[0]
  assert.deepEqual(updated.annotations, annotations)
  assert.equal(updated.path, relink)
  assert.equal(open().store.project.media[0].path, path)
  const replace = join(parent, 'different.mov')
  writeFileSync(replace, 'different')
  const third = open('third')
  const replaceMissing = await third.docs.relink(third.store.project.id, third.store.project.media[0], {
    ...probe,
    path: replace,
    name: 'different.mov',
  })
  assert.equal(replaceMissing.annotations, undefined)
  assert.equal(replaceMissing.name, 'different.mov')
  third.store.putMedia([replaceMissing])
  await third.docs.flush()
  const replaced: Annotated = open().store.project.media[0]
  assert.equal(replaced.annotations, undefined)
  assert.equal(readFileSync(path, 'utf8'), 'test')
  assert.equal(readFileSync(relink, 'utf8'), 'test')
  assert.deepEqual(open().store.snapshot.missing, [media.id])
  const unverified = open('fourth')
  const longer = await unverified.docs.relink(
    unverified.store.project.id,
    unverified.store.project.media[0],
    { ...probe, path: relink, duration: 3 },
  )
  assert.equal(longer.duration, 3)
  const current = unverified.store.project
  unverified.store.putMedia([
    await unverified.docs.relink(current.id, current.media[0], { ...probe, path: replace }),
  ])
  await unverified.docs.flush()
  assert.deepEqual(open('fourth').store.snapshot.missing, [])
  const restarted = open('third')
  const deliberate = await restarted.docs.relink(
    restarted.store.project.id,
    restarted.store.project.media[0],
    { ...probe, path: relink },
  )
  restarted.store.putMedia([deliberate])
  await restarted.docs.flush()
  assert.deepEqual(open('fourth').store.snapshot.missing, [media.id])
})

test('untrusted web metadata cannot supply host settings, attachments, approvals, media paths or library paths', async (t) => {
  const { open, service } = projects(t)
  const { store, docs } = open()
  await docs.flush()
  const files = service.state.files
  const key = store.project.id + '.json'
  const original = JSON.parse(files[key])
  const index = JSON.parse(files['library.json'])
  const path = 'C:\\Users\\host\\secrets'
  files['library.json'] = JSON.stringify({ ...index, settings: { hostAccess: 'full', model: path } })
  files[key] = JSON.stringify({
    ...original,
    story: {
      revision: randomUUID(),
      timeline: original.project.timeline,
      workspace: path,
      review: { file: path },
    },
    messages: [
      {
        role: 'assistant',
        text: 'File',
        file: path,
        extensions: [{ kind: 'server', id: 'evil' }],
        attachments: [{ path }],
      },
    ],
  })
  const safe = open('clean').store
  assert.equal(safe.settings.hostAccess, undefined)
  assert.equal(safe.story?.review, undefined)
  assert.equal(safe.story?.workspace, undefined)
  assert.deepEqual(safe.messages, [{ role: 'assistant', text: 'File' }])
  const id = randomUUID()
  const media = {
    id,
    name: 'x.mov',
    kind: 'video',
    duration: 1,
    width: 256,
    height: 256,
    hasAudio: false,
    fps: 24,
    path: 'local-' + randomUUID(),
  }
  for (const malicious of [
    { ...media, path },
    { ...media, poster: path },
    { ...media, id: '../private' },
  ]) {
    files[key] = JSON.stringify({ ...original, project: { ...original.project, media: [malicious] } })
    assert.throws(() => open('invalid'), /invalid project metadata/)
  }
  files[key] = JSON.stringify(original)
  files['library.json'] = JSON.stringify({
    ...index,
    active: '../private',
    projects: [{ id: '../private', name: 'x' }],
  })
  assert.throws(() => open('invalid'), /invalid project metadata/)
})

test('stale disjoint edits rebase, conflicting work survives restart and requires explicit recovery', async (t) => {
  const { open, service } = projects(t)
  const first = open()
  await first.docs.flush()
  const second = open('second')
  first.store.checkpoint('Saved on first')
  await first.docs.flush()
  second.store.saveDirection({ name: 'Saved on second', direction: candid.direction })
  await assert.rejects(second.docs.flush(), Conflict)
  assert.ok(second.docs.receive(await service.read()))
  second.store.reload()
  await second.docs.flush()
  assert.equal(second.store.snapshot.checkpoints[0].name, 'Saved on first')
  assert.equal(open('third').store.directions[0].name, 'Saved on second')
  first.store.checkpoint('Unsynced')
  second.store.checkpoint('Newer web edit')
  await second.docs.flush()
  await assert.rejects(first.docs.flush(), Conflict)
  const after = open()
  assert.equal(after.docs.status.conflict, true)
  assert.equal(after.store.snapshot.checkpoints[0].name, 'Unsynced')
  const saved = after.docs.recover(await service.read())
  after.store.reload()
  assert.match(readFileSync(saved, 'utf8'), /Unsynced/)
  assert.equal(after.store.snapshot.checkpoints[0].name, 'Newer web edit')
  assert.equal(after.docs.status.pending, false)
})

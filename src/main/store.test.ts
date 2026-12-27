import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from './store'
import { dynamicTools, Tools } from './tools'

test('removed sources remain missing in saved history even while the original exists', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cutline-removed-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const first = new Store(root)
  const source = {
    id: crypto.randomUUID(),
    name: 'image.png',
    kind: 'image' as const,
    path: join(root, 'image.png'),
    width: 100,
    height: 100,
    duration: 0,
    fps: 0,
    hasAudio: false,
  }
  await writeFile(source.path, 'original')
  first.putMedia([source])
  const empty = first.project.timeline
  first.commit({
    ...empty,
    clips: [
      {
        id: 'photo',
        track: 'video',
        mediaId: source.id,
        start: 0,
        duration: 1,
        sourceIn: 0,
        speed: 1,
        volume: 1,
      },
    ],
  })
  const checkpoint = first.checkpoint('Photo')
  first.commit(empty)
  first.restore(checkpoint)
  first.history('undo')
  first.removeMedia(source.id)
  const reopened = new Store(root)
  assert.equal(reopened.project.media.length, 0)
  reopened.history('undo')
  assert.deepEqual(reopened.snapshot.missing, [source.id])
  reopened.history('redo')
  assert.deepEqual(reopened.project.timeline, empty)
  reopened.history('redo')
  assert.equal(reopened.project.timeline.clips[0].mediaId, source.id)
  reopened.history('undo')
  reopened.removeMedia(source.id)
  reopened.restore(checkpoint)
  assert.equal(reopened.project.timeline.clips[0].mediaId, source.id)
  reopened.putMedia([source])
  assert.deepEqual(new Store(root).snapshot.missing, [])
})

test('a long edit retains the opening brief and feedback across restarts until chat is cleared', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cutline-dialogue-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new Store(root)
  const project = store.project.id
  // A request saved before turns carried an origin.
  store.log({ role: 'user', text: 'Make a film about the whole family.' })
  store.log({ role: 'assistant', text: 'The first cut is ready.' })
  store.beginTurn('Keep the children out of the opening.', 'from-phone')
  store.stage({ revision: 'initial', timeline: store.project.timeline })
  for (let i = 0; i < 410; i++) store.log({ role: 'tool', text: 'Inspect frames', detail: String(i) })
  for (let i = 0; i < 12; i++) store.log({ role: 'assistant', text: 'Reviewing ' + i })

  const reopened = new Store(root)
  const { messages: entries, messageOffset } = reopened.snapshot
  // All fifteen messages still fit on the first page, regardless of the 410 tools.
  assert.equal(messageOffset, 0)
  assert.equal(entries.length, 425)
  assert.equal(entries[3].detail, '0')
  assert.ok(reopened.messages.some((m) => m.requestId === 'from-phone'))
  reopened.create('Other')
  assert.throws(() => reopened.olderMessages(project, 1), /project/i)
  assert.deepEqual(reopened.beginTurn('A different film.'), [])
  reopened.switch(project)
  const history = reopened.beginTurn('Polish the opening.', undefined, 'revision')
  assert.equal(history.length, 15)
  assert.deepEqual(
    history.filter((m) => m.role === 'user'),
    [
      { role: 'user', text: 'Make a film about the whole family.' },
      { role: 'user', text: 'Keep the children out of the opening.' },
    ],
  )
  assert.deepEqual(history.at(-1), { role: 'assistant', text: 'Reviewing 11' })
  reopened.clearChat()
  assert.deepEqual(new Store(root).beginTurn('Start fresh.'), [])
})

test('new templates use only project user context and revisions follow their own brief', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cutline-dialogue-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new Store(root)
  const background = 'The visit was for our anniversary.'
  store.beginTurn(background)
  store.log({ role: 'assistant', text: 'Proposed an earlier idea.' })
  assert.deepEqual(store.beginTurn('Suggest rules from my cut.', undefined, 'extract'), [])
  store.log({ role: 'assistant', text: 'Template proposal.' })

  const prompt = 'Follow the selected template, beginning with the ferry.'
  assert.deepEqual(store.beginTurn(prompt, undefined, 'template'), [{ role: 'user', text: background }])
  store.stage({ revision: 'first', timeline: store.project.timeline })
  store.beginTurn('Keep the whole arrival.', undefined, 'revision')
  store.stage({ revision: 'second', timeline: store.project.timeline })
  const reopened = new Store(root)
  assert.deepEqual(reopened.beginTurn('Revise again.', undefined, 'revision'), [
    { role: 'user', text: prompt },
    { role: 'user', text: 'Keep the whole arrival.' },
  ])
  reopened.stage()
  assert.deepEqual(reopened.beginTurn('Different cut.', undefined, 'template'), [
    { role: 'user', text: background },
  ])
})

test('bulk edits give the agent a compact summary, one undo per track and no history for no-ops', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cutline-tracks-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new Store(root)
  const tools = new Tools(store)
  const call = async (tool: string, args: Record<string, unknown>) =>
    (await tools.execute({ tool, args }, t.signal)).data
  for (const tool of ['clear_track', 'close_track_gaps', 'shift_track', 'set_track_volume'])
    assert.ok(dynamicTools().some((entry) => entry.name === tool))
  for (const start of [0, 1, 4]) await call('add_title', { text: 'Card', start, duration: 1 })
  const original = store.project.timeline
  assert.deepEqual(await call('close_track_gaps', { track: 'title' }), {
    track: 'title',
    affected: 1,
    clipCount: 3,
    duration: 3,
  })
  await call('shift_track', { track: 'title', seconds: 2 })
  const shifted = store.project.timeline
  assert.deepEqual(await call('clear_track', { track: 'title' }), {
    track: 'title',
    affected: 3,
    clipCount: 0,
    duration: 0,
  })
  await call('clear_track', { track: 'title' })
  await call('undo', {})
  assert.deepEqual(store.project.timeline, shifted)
  await call('undo', {})
  await call('undo', {})
  assert.deepEqual(store.project.timeline, original)
  assert.deepEqual(new Store(root).project.timeline, original)
})

test('project input includes cache hits and the last turn breakdown survives a restart', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cutline-usage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new Store(root)
  store.recordTurn({ input: 1000, cached: 700, output: 120, toolCalls: 2 })
  const lastTurn = { input: 1200, cached: 850, output: 50, toolCalls: 5 }
  store.recordTurn(lastTurn)
  store.clearChat()
  assert.deepEqual(new Store(root).snapshot.usage, {
    turns: 2,
    input: 2200,
    cached: 1550,
    output: 170,
    lastTurn,
  })
  store.create('Other')
  assert.equal(store.snapshot.usage.lastTurn, undefined)
})

test('edits, checkpoints and redo survive restart, and remain isolated across projects', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cutline-history-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const first = new Store(root)
  const original = first.project.id
  const tools = new Tools(first)
  const signal = new AbortController().signal
  await tools.execute({ tool: 'add_title', args: { text: 'First cut' } }, signal)
  const keep = first.checkpoint('Approved')
  const clipId = first.project.timeline.clips[0].id
  await tools.execute({ tool: 'update_title', args: { clipId, text: 'Second cut' } }, signal)
  first.history('undo')
  const reopened = new Store(root)
  assert.equal(reopened.project.timeline.clips[0].text, 'First cut')
  reopened.history('redo')
  assert.equal(reopened.project.timeline.clips[0].text, 'Second cut')
  reopened.create('Another project')
  assert.equal(reopened.project.timeline.clips.length, 0)
  assert.equal(reopened.snapshot.checkpoints.length, 0)
  reopened.switch(original)
  reopened.restore(keep)
  assert.equal(reopened.project.timeline.clips[0].text, 'First cut')
  reopened.history('undo')
  assert.equal(reopened.project.timeline.clips[0].text, 'Second cut')
  await assert.rejects(
    new Tools(reopened).execute({ tool: 'add_title', args: { text: 'Invalid', start: 0 } }, signal),
    /overlaps/,
  )
  assert.equal(new Store(root).project.timeline.clips.length, 1)
  assert.equal(reopened.snapshot.canRedo, true)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from './store'
import { candid, captureDirection } from '@widixo/core/shared/direction'
import { desktopSelectionSchema, scenes, storyboard } from '@widixo/core/shared/production'
import type { Media, Project } from '@widixo/core/shared/model'
import { dynamicTools, Tools } from './tools'
import { acceptStory, lockScene, previewKey } from './production'
import { run } from './process'

const photo: Media = {
  name: 'private-photo.jpg',
  path: 'private-photo.jpg',
  kind: 'image',
  id: 'portrait-183',
  height: 500,
  width: 350,
  duration: 0,
  fps: 1,
  hasAudio: false,
  context: 'Private note',
}
const moment = {
  mediaId: photo.id,
  duration: 1,
  role: 'Opening',
  reason: 'An unexpected gesture at the doorway',
}
const project: Project = {
  name: 'Family',
  id: 'private-cut',
  media: [photo],
  timeline: { width: 320, height: 240, fps: 24, clips: [] },
}

test('one creative direction adapts to different sources and musical grids without carrying subject matter', () => {
  const music: Media = {
    ...photo,
    kind: 'audio',
    id: 'bed',
    hasAudio: true,
    duration: 6,
    music: {
      bpm: 120,
      confidence: 1,
      beats: [0, 0.5, 1.125, 1.5],
      downbeats: [0],
      sections: [],
      energy: [],
    },
  }
  const one = storyboard(
    { ...project, media: [music, photo] },
    { shots: [{ ...moment, endOn: 'beat' }, moment], music: { mediaId: music.id } },
    candid,
  )
  const other = { ...photo, id: 'different', name: 'different.png' }
  const two = storyboard(
    { ...project, media: [other] },
    {
      shots: [
        { ...moment, mediaId: other.id, reason: 'A small detail comes into focus', endOn: 'beat' },
      ],
    },
    candid,
  )
  assert.equal(one.timeline.clips[0].duration, 1.125)
  assert.equal(two.timeline.clips[0].duration, 1)
  assert.equal(two.timeline.clips.length, 1)
  assert.deepEqual(captureDirection(one.timeline), captureDirection(two.timeline))
  assert.doesNotMatch(JSON.stringify(two), /private-photo|portrait-183|doorway|Private note/)
  assert.throws(
    () =>
      storyboard(project, { shots: [moment] }, candid, {
        templateId: 'candid',
        version: 1,
        mediaIds: ['other'],
      }),
    /selected sources/,
  )
})

test('legacy layouts remain on disk without appearing in the editor or agent catalog', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cl-legacy-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const store = new Store(root)
  store.putMedia([photo])
  store.commit(storyboard(store.project, { shots: [moment] }, candid).timeline)
  const index = join(root, 'library.json')
  const legacy = [{ id: 'old', name: 'Old slots', timeline: { clips: [] } }]
  const previous = JSON.parse(await readFile(index, 'utf8'))
  await writeFile(index, JSON.stringify({ ...previous, templates: legacy }))
  const reopened = new Store(root)
  assert.deepEqual(reopened.project, store.project)
  assert.equal('templates' in reopened.snapshot, false)
  const saved = reopened.saveDirection({ name: 'New rules', direction: candid.direction })
  assert.deepEqual(JSON.parse(await readFile(index, 'utf8')).templates, legacy)
  const tools = new Tools(reopened)
  const call = async (tool: string, args = {}) => (await tools.execute({ tool, args }, t.signal)).data
  assert.deepEqual(await call('search_templates', { query: 'Old slots' }), [])
  assert.deepEqual(await call('inspect_template', { templateId: saved }), reopened.directions[0])
  await assert.rejects(call('inspect_template', { templateId: 'old' }), /Unknown creative template/)
  for (const key of [
    'instantiate_template',
    'apply_template',
    'compose_templates',
    'modify_parameters',
    'preview_template',
  ]) {
    assert.equal(
      dynamicTools().some((tool) => tool.name === key),
      false,
    )
  }
})

test('the editor agent saves only reusable decisions and can show its target or export the current edit', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cl-direct-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const store = new Store(root)
  const dialogue = 'A private message to a named relative'
  store.putMedia([{ ...photo, transcript: [{ start: 0, end: 1, text: dialogue }] }])
  store.commit(storyboard(store.project, { shots: [moment] }, candid).timeline)
  const tools = new Tools(store)
  tools.startAgent()
  const call = (tool: string, args = {}) => tools.execute({ tool, args }, t.signal)
  const name = `${photo.name} ${photo.id} 00:12 https://example.org/clip`
  await assert.rejects(call('save_template', { name, media: [photo] }))
  for (const value of [photo.context, dialogue, moment.reason])
    await assert.rejects(call('save_template', { name: value }), /Remove copied/)
  const result = await call('save_template', { name })
  const saved = new Store(root).directions.find((d) => d.name === name)!
  assert.deepEqual(saved, { name, version: 1, id: saved.id, direction: candid.direction })
  assert.deepEqual(result.data, { name, version: 1, id: saved.id })
  assert.ok(!dynamicTools(true).some((def) => def.name === 'save_template'))
  const seen: unknown[] = []
  tools.show = (view) => {
    seen.push(view)
  }
  const clip = store.project.timeline.clips[0]
  await call('show_editor', { clipId: clip.id })
  assert.deepEqual(seen, [
    {
      projectId: store.project.id,
      panel: 'inspector',
      clipId: clip.id,
      time: clip.start,
      dialog: undefined,
      mediaIds: undefined,
    },
  ])
  await assert.rejects(call('show_editor', { dialog: 'settings' }))
  await assert.rejects(call('show_editor', { mediaIds: ['other-project'] }))
  await assert.rejects(call('apply_storyboard'), /approve/)
  await call('rename_project', { name: 'Change of season' })
  assert.equal(store.project.name, 'Change of season')
  const { file } = await call('export_otio')
  assert.match(file!, /\.otio$/)
  assert.match(JSON.parse(await readFile(file!, 'utf8')).OTIO_SCHEMA, /^Timeline/)
  await tools.workshop?.close()
})

test('ordered library append uses one atomic undo and preserves selection order in a rough cut', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cl-library-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const store = new Store(root)
  store.putMedia([
    photo,
    { ...photo, id: 'video', kind: 'video', duration: 4 },
    { ...photo, id: 'audio', kind: 'audio', duration: 8, hasAudio: true },
    { ...photo, id: 'cover' },
  ])
  const tools = new Tools(store)
  const append = (mediaIds: string[]) =>
    tools.execute({ tool: 'append_clips', args: { mediaIds } }, t.signal)
  const ordered = ['cover', 'audio', 'video', photo.id]
  const selected = new Tools(store, {
    templateId: candid.id,
    version: candid.version,
    mediaIds: ordered,
  })
  assert.deepEqual(
    selected.production.pool.map((m) => m.id),
    ordered,
  )
  assert.ok(dynamicTools().some((tool) => tool.name === 'append_clips'))
  await append([photo.id])
  const before = store.project.timeline
  await assert.rejects(append(['video', 'missing']), /imported media/)
  assert.equal(store.project.timeline, before)
  await append(ordered)
  const after = store.project.timeline
  assert.deepEqual(
    after.clips.slice(1).map((c) => [c.mediaId, c.track, c.start, c.duration]),
    [
      ['cover', 'video', 3, 3],
      ['audio', 'audio', 0, 8],
      ['video', 'video', 6, 4],
      [photo.id, 'video', 10, 3],
    ],
  )
  store.history('undo')
  assert.deepEqual(store.project.timeline, before)
  store.history('redo')
  assert.deepEqual(store.project.timeline, after)
})

test('creative rules with source references cross project boundaries and the editor must review template revisions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cl-direction-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const store = new Store(root)
  store.putMedia([photo])
  const first = storyboard(store.project, { shots: [moment] }, candid)
  store.commit(first.timeline)
  const direction = captureDirection(store.project.timeline)
  direction.story = `Match ${photo.name} (${photo.id}) at 01:02:03 from https://example.org/source`
  const id = store.saveDirection({ name: 'Candid story', direction })
  store.create('Second')
  assert.equal(store.story, undefined)
  const saved = store.directions.find((t) => t.id === id)!
  assert.deepEqual(saved.direction, direction)
  store.saveDirection({ ...saved, name: 'Candid moments' })
  assert.throws(() => store.saveDirection(saved), /latest/)
  assert.throws(
    () => new Tools(store, { templateId: id, version: 1, mediaIds: [photo.id] }),
    /template changed/,
  )
  assert.doesNotMatch(
    await readFile(join(root, 'library.json'), 'utf8'),
    /doorway|Private note/,
  )
})

test('a soundtrack rule survives reuse while each project cuts to its selected music', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cl-soundtrack-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const store = new Store(root)
  const track = (id: string, beat: number): Media => ({
    ...photo,
    context: undefined,
    id,
    name: id + '.wav',
    path: id + '.wav',
    kind: 'audio',
    duration: 6,
    hasAudio: true,
    music: {
      analysis: 'recording',
      bpm: 120,
      confidence: 1,
      beats: [0, 0.5, beat, 1.5],
      downbeats: [0],
      sections: [],
      energy: [],
    },
  })
  const original = track('opening-theme', 1.1)
  const alternate = track('alternate', 0.9)
  store.putMedia([original, { ...photo, transcript: [{ start: 0, end: 1, text: 'Private dialogue' }] }])
  const sound = 'Cut to the beat of opening-theme.wav from https://youtu.be/abcdefghijk when available.'
  const templateId = store.saveDirection({
    name: 'Musical opening',
    direction: { ...candid.direction, sound },
  })
  const privateDetails = /private-photo|portrait-183|Private dialogue|Private note/
  assert.doesNotMatch(JSON.stringify(store.directions), privateDetails)
  for (const music of [original, alternate]) {
    store.create(music.id)
    const image = {
      ...photo,
      context: undefined,
      id: 'landscape',
      name: 'landscape.png',
      path: 'landscape.png',
    }
    store.putMedia([image, music])
    const mediaIds = [image.id, music.id]
    assert.deepEqual(
      store.project.media.map((m) => m.id),
      mediaIds,
    )
    const tools = new Tools(store, { templateId, version: 1, mediaIds })
    const shot = { ...moment, mediaId: image.id, reason: 'Establish the setting' }
    const plan = (mediaId: string) =>
      tools.production.plan({
        shots: [{ ...shot, endOn: 'beat' }, shot],
        music: { mediaId },
      })
    if (music === alternate) assert.throws(() => plan(original.id), /available soundtrack/)
    plan(music.id)
    const draft = store.story!
    assert.equal(draft.timeline.direction?.sound, sound)
    assert.equal(draft.timeline.clips[0].duration, music.music!.beats[2])
    assert.equal(draft.timeline.clips.find((c) => c.track === 'audio')?.mediaId, music.id)
    assert.doesNotMatch(JSON.stringify(draft), privateDetails)
  }
})

test('storyboard isolates revisions, locks favorite scenes and protects nested media from deletion', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cl-plan-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const store = new Store(root)
  const second = { ...photo, id: 'second' }
  store.putMedia([photo, second])
  const tools = new Tools(store, { templateId: 'candid', version: 1, mediaIds: [photo.id, second.id] })
  const act = (tool: string, args: Record<string, unknown>) => tools.execute({ tool, args }, t.signal)
  await assert.rejects(act('clear_track', { track: 'video' }), /protected/)
  await act('draft_storyboard', { shots: [moment] })
  const clipId = scenes(store.story!.timeline)[0].id
  await act('create_collage', { clipId, layout: 'split', mediaIds: ['second'] })
  assert.throws(() => store.removeMedia(second.id), /rough cut/)
  const before = store.story!.revision
  lockScene(store, before, clipId, true)
  await assert.rejects(act('remove_clip', { clipId }), /locked/)
  assert.equal(store.project.timeline.clips.length, 0)
  const opened = new Store(root)
  assert.equal(opened.story?.timeline.clips[0].decision?.locked, true)
  assert.throws(() => opened.requireStory(before), /changed/)
  await assert.rejects(acceptStory(opened, opened.story!.revision), /preview/)
})

test('a draft keeps its selected footage and rules through revisions even if the original template changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cl-scope-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const store = new Store(root)
  const id = store.saveDirection({
    name: 'Keep both faces',
    direction: { ...candid.direction, framing: 'Frame the action for 9:16.' },
  })
  const unused = { ...photo, id: 'unused' }
  const excluded = { ...photo, id: 'excluded' }
  store.putMedia([photo, unused, excluded])
  store.commit(
    storyboard(store.project, { shots: [{ ...moment, mediaId: excluded.id }] }, candid).timeline,
  )
  const turn = new Tools(store, { templateId: id, version: 1, mediaIds: [photo.id, unused.id] })
  assert.equal(turn.production.project.timeline.clips.length, 0)
  assert.throws(() => turn.media(excluded.id), /Unknown media/)
  turn.production.plan({ shots: [moment] })
  store.removeDirection(id)
  store.removeMedia(unused.id)
  const next = new Tools(store)
  assert.throws(
    () => next.production.plan({ shots: [moment], templateId: 'candid' }),
    /rough cut exists/,
  )
  next.production.resume()
  assert.deepEqual(
    next.production.pool.map((m) => m.id),
    [photo.id],
  )
  assert.throws(
    () => next.production.plan({ shots: [{ ...moment, mediaId: excluded.id }] }),
    /selected sources/,
  )
  next.production.plan({ shots: [moment] })
  assert.equal(store.story!.timeline.direction?.framing, 'Frame the action for 9:16.')
})

test('a prompt-only template renders visible title cards, stays separate and applies in one undo step', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cl-prompt-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const store = new Store(root)
  const before = store.project.timeline
  const selection = desktopSelectionSchema.parse({
    templateId: candid.id,
    version: candid.version,
    mediaIds: [],
  })
  const turn = new Tools(store, selection)
  turn.startAgent()
  t.after(() => turn.workshop?.close())
  const title = {
    text: 'LIFT',
    duration: 1,
    role: 'Opening',
    reason: 'A single word sets up the launch.',
  }
  const plan = {
    story: 'A launch in two beats.',
    canvas: { width: 320, height: 240, fps: 24 },
    titles: [title, { ...title, text: 'OFF', role: 'Finish', reason: 'Completes the phrase.' }],
  }
  const call = (tool: string, args = {}) => turn.execute({ tool, args }, t.signal)
  await assert.rejects(call('draft_graphics', { ...plan, titles: [] }))
  await assert.rejects(call('draft_graphics', { ...plan, titles: [{ ...title, mediaId: photo.id }] }))
  await call('draft_graphics', plan)
  assert.equal(store.requireStory().context?.total, 0)
  assert.deepEqual(store.requireStory().timeline.direction, candid.direction)
  assert.equal(store.project.timeline, before)
  const { file } = await call('review_storyboard')
  const frame = await run('ffmpeg', [
    '-v',
    'error',
    '-i',
    file!,
    '-frames:v',
    '1',
    '-pix_fmt',
    'gray',
    '-f',
    'rawvideo',
    '-',
  ])
  assert.ok(
    frame.some((pixel) => pixel !== frame[0]),
    'The preview should have visible lettering.',
  )
  assert.equal(store.project.media.length, 0)
  const reopened = new Store(root)
  await acceptStory(reopened, reopened.requireStory().revision)
  assert.deepEqual(
    reopened.project.timeline.clips.map((clip) => [clip.track, clip.start, clip.text]),
    [
      ['title', 0, 'LIFT'],
      ['title', 1, 'OFF'],
    ],
  )
  reopened.history('undo')
  assert.deepEqual(reopened.project.timeline, before)
})

test('a prompt-only template excludes other sources and requires evidence after generating media', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cl-empty-pool-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const store = new Store(root)
  store.putMedia([photo])
  const selection = { templateId: candid.id, version: candid.version, mediaIds: [] }
  assert.throws(() => new Tools(store, { ...selection, version: candid.version + 1 }), /changed/)
  const turn = new Tools(store, selection)
  turn.startAgent()
  t.after(() => turn.workshop?.close())
  assert.deepEqual(turn.production.pool, [])
  assert.throws(() => turn.media(photo.id), /Unknown media/)
  await turn.execute(
    {
      tool: 'draft_graphics',
      args: {
        story: 'New artwork.',
        titles: [{ text: 'Blue', duration: 1, role: 'Title', reason: 'Introduce the color.' }],
      },
    },
    t.signal,
  )

  const reopened = new Store(root)
  const revision = new Tools(reopened)
  revision.startAgent()
  t.after(() => revision.workshop?.close())
  const call = (tool: string, args = {}) => revision.execute({ tool, args }, t.signal)
  await call('open_storyboard')
  assert.deepEqual(revision.production.pool, [])
  const path = join(root, 'rendered.jpg')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=blue:s=350x500',
    '-frames:v',
    '1',
    path,
  ])
  const generated = { ...photo, name: 'rendered.jpg', id: 'rendered', path }
  revision.production.addGenerated(generated)
  assert.deepEqual(revision.production.pool, [generated])
  const mediaId = generated.id
  const replace = () =>
    call('draft_storyboard', {
      story: 'New artwork.',
      shots: [{ ...moment, mediaId }],
    })
  await assert.rejects(replace(), /Survey the selected pool/)
  const sample = await call('inspect_frames', { mediaId, times: [0] })
  sample.delivered!()
  await assert.rejects(replace(), /Missing reviewed context/)
  await call('record_context', {
    moments: [{ mediaId, time: 0, event: 'Blue', observation: 'The frame is solid blue.' }],
  })
  await replace()
  const draft = reopened.requireStory()
  assert.deepEqual(draft.selection?.mediaIds, [mediaId])
  assert.equal(draft.timeline.clips[0].mediaId, mediaId)
  assert.equal(reopened.project.timeline.clips.length, 0)
})

test('extracting rules is read only and requires all fields before a suggestion can be shared', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cl-readonly-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const store = new Store(root)
  const turn = new Tools(store, undefined, true)
  const before = store.snapshot
  await assert.rejects(turn.execute({ tool: 'clear_track', args: { track: 'video' } }, t.signal))
  await assert.rejects(turn.execute({ tool: 'set_direction', args: { story: 'Intro' } }, t.signal))
  const direction = { ...candid.direction, opening: 'Use file:///D:/intro.mov at 00:04' }
  await turn.execute({ tool: 'set_direction', args: direction }, t.signal)
  assert.deepEqual(turn.suggestion, direction)
  assert.deepEqual(store.snapshot, before)
})

test('applying a preview checks the sources and live cut and creates one undo entry', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cl-review-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const store = new Store(root)
  const still = join(root, 'test.png')
  const video = join(root, 'cache', 'review.mp4')
  await run('ffmpeg', [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=s=320x240:r=24:d=1',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=d=1',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    video,
  ])
  await run('ffmpeg', ['-loglevel', 'error', '-i', video, '-frames:v', '1', still])
  store.putMedia([{ ...photo, path: still }])
  const tools = new Tools(store)
  tools.production.plan({ shots: [moment], templateId: 'candid' })
  // Supply a known review file here. Actual image composition is covered by renderer tests.
  tools.output = async () => video
  const review = () => tools.production.review(tools, t.signal, () => {})
  await review()
  const beforeLock = await previewKey(tools.production.project)
  lockScene(store, store.story!.revision, store.story!.timeline.clips[0].id, true)
  assert.equal(await previewKey(tools.production.project), beforeLock)
  assert.ok(store.story?.review)
  const previous = store.project.timeline
  store.commit({ ...previous, width: 960 })
  await assert.rejects(acceptStory(store, store.story!.revision), /changed/)
  store.history('undo')
  await writeFile(still, Buffer.concat([await readFile(still), Buffer.from('changed')]))
  await assert.rejects(acceptStory(store, store.story!.revision), /changed/)
  await review()
  const reviewedKey = await previewKey(tools.production.project)
  await acceptStory(store, store.story!.revision)
  assert.equal(await previewKey(store.project), reviewedKey)
  assert.equal(store.story, undefined)
  assert.equal(store.project.timeline.clips[0].decision?.reason, moment.reason)
  store.history('undo')
  assert.deepEqual(store.project.timeline, previous)
})

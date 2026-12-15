import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { probeMedia } from './index'
import { run } from '../process'
import { Store } from '../store'
import { Tools } from '../tools'
import { acceptStory } from '../production'
import { captureDirection } from '@widixo/core/shared/direction'

test('only delivered source samples and matching observations unlock a storyboard and its panels', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cutline contextual draft '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new Store(root)
  const path = join(root, 'blue.jpg')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=blue:s=128x96',
    '-frames:v',
    '1',
    path,
  ])
  const photo = await probeMedia(path, store.cache)
  const extra = { ...photo, id: 'another', name: 'second.jpg' }
  const missing = { ...photo, id: 'absent', name: 'missing.jpg', path: join(root, 'missing.jpg') }
  const excluded = { ...photo, id: 'excluded', name: 'private.jpg' }
  store.putMedia([photo, extra, missing, excluded])
  const tools = new Tools(store, {
    templateId: 'candid',
    version: 1,
    mediaIds: [photo.id, extra.id, missing.id],
  })
  tools.startAgent()
  const call = (tool: string, args: Record<string, unknown> = {}) =>
    tools.execute({ tool, args }, t.signal)
  const shot = {
    mediaId: photo.id,
    duration: 1,
    role: 'Opening',
    reason: 'Introduce the harbor through a detail.',
  }
  const note = {
    mediaId: photo.id,
    time: 0,
    event: 'Harbor',
    observation: 'Blue still',
    uncertainty: 'Location unclear',
  }
  const draft = () =>
    call('draft_storyboard', { story: 'Return to the same blue motif.', shots: [shot] })
  await call('annotate_moment', { mediaId: photo.id, time: 0, note: 'Manual note' })
  await assert.rejects(draft(), /survey_sources/)
  const survey = await call('survey_sources')
  assert.equal(survey.images?.length, 1)
  assert.deepEqual(survey.data, {
    ...(survey.data as object),
    total: 3,
    surveyed: 2,
    remaining: 0,
    unavailable: [missing.name],
  })
  assert.doesNotMatch(JSON.stringify(survey.data), /private.jpg/)
  await assert.rejects(call('record_context', { moments: [note] }), /displayed sample/)
  survey.delivered!()
  await assert.rejects(draft(), /Missing reviewed context/)
  await assert.rejects(
    call('record_context', { moments: [note, { ...note, mediaId: missing.id }] }),
    /displayed sample/,
  )
  await assert.rejects(draft(), /Missing reviewed context/)
  assert.equal(store.story, undefined)
  await call('record_context', { moments: [note] })
  await assert.rejects(call('draft_storyboard', { shots: [shot] }), /Provide story/)
  await draft()
  const original = store.requireStory()
  const clipId = original.timeline.clips[0].id
  const collage = () => call('create_collage', { clipId, layout: 'split', mediaIds: [extra.id] })
  await assert.rejects(collage(), /Missing reviewed context/)
  assert.equal(store.requireStory().revision, original.revision)
  await call('record_context', { moments: [{ ...note, mediaId: extra.id }] })
  await collage()
  const draftContext = store.requireStory().context!
  assert.equal(draftContext.evidence.length, 2)
  assert.ok(draftContext.evidence[1].layerId)
  assert.equal(draftContext.evidence[0].uncertainty, note.uncertainty)
  assert.deepEqual(draftContext.unavailable, [missing.name])
  assert.equal(store.project.timeline.clips.length, 0)
  store.saveDirection({ name: 'Day trip', direction: captureDirection(store.requireStory().timeline) })
  assert.doesNotMatch(await readFile(join(root, 'library.json'), 'utf8'), /Harbor|Blue still|blue motif/)
  const preview = join(root, 'review.mp4')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=blue:s=320x240:d=1',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=d=1',
    '-c:a',
    'aac',
    preview,
  ])
  tools.output = async () => preview
  await call('review_storyboard')
  const reviewed = store.requireStory().revision
  await appendFile(path, 'source changed')
  await assert.rejects(acceptStory(store, reviewed), /changed/)
  await assert.rejects(call('review_storyboard'), /Missing reviewed context/)
  assert.equal(store.project.timeline.clips.length, 0)
})

test('a different time in the same take requires its own inspection, including independent layer timing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cutline source range '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new Store(root)
  const path = join(root, 'clip.mp4')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=160x120:rate=24:duration=15',
    path,
  ])
  const m = await probeMedia(path, store.cache)
  store.putMedia([m])
  const tools = new Tools(store)
  tools.startAgent()
  const call = async (tool: string, args: Record<string, unknown>) => {
    const result = await tools.execute({ tool, args }, t.signal)
    result.delivered?.()
    return result.data
  }
  const record = (time: number) =>
    call('record_context', {
      moments: [{ mediaId: m.id, time, event: 'Patterns', observation: 'The colors change.' }],
    })
  const insert = (sourceIn: number, duration: number) =>
    call('insert_clip', { mediaId: m.id, sourceIn, duration })
  await call('inspect_frames', { mediaId: m.id, times: [1, 7] })
  await assert.rejects(record(8), /displayed sample/)
  await record(1)
  await record(7)
  await assert.rejects(insert(6, 2), /Missing reviewed context/)
  await assert.rejects(insert(0, 8), /Missing reviewed context/)
  const inspected = (await call('inspect_ranges', {
    ranges: [{ mediaId: m.id, sourceIn: 6, duration: 2 }],
  })) as { ranges: { sheets: { times: number[] }[] }[] }
  assert.deepEqual(inspected.ranges[0].sheets[0].times, [5.4, 6.2, 7, 7.8, 8.6])
  await record(7)
  await insert(6, 2)
  const clipId = store.project.timeline.clips[0].id
  await assert.rejects(insert(10, 2), /Missing reviewed context/)
  await call('add_layer', { clipId, layer: { kind: 'media', mediaId: m.id, sourceIn: 6 } })
  const layerId = store.project.timeline.clips[0].scene!.layers[0].id
  await assert.rejects(
    call('update_layer', { clipId, layerId, changes: { sourceIn: 11 } }),
    /Missing reviewed context/,
  )
  assert.equal(store.project.timeline.clips[0].scene!.layers[0].sourceIn, 6)
  const manual = new Tools(store)
  await manual.execute(
    { tool: 'insert_clip', args: { mediaId: m.id, sourceIn: 10, duration: 2 } },
    t.signal,
  )
  await call('shift_track', { track: 'video', seconds: 1 })
  assert.equal(store.project.timeline.clips.length, 2)
  assert.equal(store.project.timeline.clips[1].start, 3)
  // A fresh turn can reuse a described take, but cannot attach a new
  // observation to a neighboring timestamp it has never actually seen.
  tools.startAgent()
  await call('recall_context', { query: 'patterns' })
  await insert(6, 2)
  await assert.rejects(record(7.8), /displayed sample/)
  await call('inspect_ranges', { ranges: [{ mediaId: m.id, sourceIn: 14.9, duration: 0.1 }] })
  await record(14.95)
  await insert(14.9, 0.1)
})

test('observations survive restart but stay bound to the current project, source and user notes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cutline recall '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new Store(root)
  const path = join(root, 'clouds.jpg')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=white:s=128x96',
    '-frames:v',
    '1',
    path,
  ])
  const m = await probeMedia(path, store.cache)
  store.putMedia([m])
  const tools = new Tools(store)
  tools.startAgent()
  const reply = await tools.execute({ tool: 'discover_moments', args: { frames: true } }, t.signal)
  reply.delivered!()
  await tools.execute(
    {
      tool: 'record_context',
      args: { moments: [{ mediaId: m.id, time: 0, event: 'After rain', observation: 'White sky' }] },
    },
    t.signal,
  )
  const reopened = new Store(root)
  const recall = async (count: number) => {
    const turn = new Tools(reopened)
    turn.startAgent()
    const output = await turn.execute({ tool: 'recall_context', args: { query: 'sky rain' } }, t.signal)
    assert.equal((output.data as { total: number }).total, count)
    return turn
  }
  const next = await recall(1)
  await next.execute({ tool: 'insert_clip', args: { mediaId: m.id } }, t.signal)
  reopened.putMedia([{ ...m, context: 'This was a studio backdrop.' }])
  await assert.rejects(
    next.execute({ tool: 'insert_clip', args: { mediaId: m.id } }, t.signal),
    /Missing reviewed context/,
  )
  await recall(0)
  reopened.create('Another project')
  reopened.putMedia([m])
  await recall(0)
})

test('an assistant checks a soundtrack before adding it, without forcing an unrelated picture survey', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cutline audio context '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new Store(root)
  const path = join(root, 'tone.wav')
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=3', path])
  const song = await probeMedia(path, store.cache)
  store.putMedia([song])
  const turn = new Tools(store)
  turn.startAgent()
  const add = () => turn.execute({ tool: 'add_audio_track', args: { mediaId: song.id } }, t.signal)
  await assert.rejects(add(), /Inspect the soundtrack/)
  assert.equal(store.project.timeline.clips.length, 0)
  await turn.execute({ tool: 'analyze_music', args: { mediaId: song.id } }, t.signal)
  await add()
  assert.equal(store.project.timeline.clips[0].track, 'audio')
})

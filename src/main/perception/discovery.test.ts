import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import { probeMedia } from './index'
import { discover, type MomentPage } from './discovery'
import { musicMap } from './music-map'

test('moment search covers distinct sources, reuses measurements and isolates notes on relink and project change', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cutline find '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new Store(root)
  const clip = join(root, 'test.mp4')
  const photo = join(root, 'photo.jpg')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=160x90:d=1:r=24',
    '-f',
    'lavfi',
    '-i',
    'color=blue:s=160x90:d=1:r=24',
    '-filter_complex',
    '[0:v][1:v]concat=n=2:v=1:a=0',
    clip,
  ])
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=green:s=90x160',
    '-frames:v',
    '1',
    photo,
  ])
  const footage = await probeMedia(clip, store.cache)
  const still = await probeMedia(photo, store.cache)
  store.putMedia([footage, still, { ...still, id: 'missing', path: join(root, 'gone.jpg') }])
  const signal = new AbortController().signal
  async function find(args: Record<string, unknown> = {}) {
    return (await discover(store, { tool: 'discover_moments', args }, signal)) as {
      data: MomentPage
      images?: string[]
    }
  }
  const { data, images } = await find({ frames: true, limit: 2 })
  assert.equal(data.indexed, 2)
  assert.equal(data.cached, 0)
  assert.equal(data.skipped, 1)
  assert.equal(data.total, 3)
  assert.deepEqual(new Set(data.moments.map((m) => m.mediaId)), new Set([footage.id, still.id]))
  assert.deepEqual(
    data.moments.map((m) => m.tile),
    [1, 2],
  )
  assert.equal((await readFile(images![0])).readUInt16BE(), 0xffd8)
  assert.equal((await find({ offset: data.nextOffset })).data.moments.length, 1)

  const edited = {
    ...footage,
    context: 'Supper',
    transcript: [{ start: 1.1, end: 1.4, text: 'Welcome home' }],
  }
  store.putMedia([edited])
  const byWord = await find({ mediaIds: [footage.id], query: 'BLUE welcome supper' })
  assert.equal(byWord.data.cached, 1)
  assert.deepEqual(
    byWord.data.moments.map((m) => [m.start, m.end]),
    [[1, 2]],
  )
  assert.equal((await find({ mediaIds: [still.id], query: 'supper' })).data.total, 0)
  await discover(
    store,
    { tool: 'annotate_moment', args: { mediaId: footage.id, time: 1.37, note: 'Shared laugh' } },
    signal,
  )
  assert.deepEqual(
    (await find({ query: 'laugh' })).data.moments.map((m) => m.time),
    [1.37],
  )
  store.putMedia([{ ...still, id: footage.id }])
  assert.equal((await find({ query: 'laugh' })).data.total, 0)
  store.create('Another cut')
  store.putMedia([footage])
  assert.equal((await find({ query: 'laugh' })).data.total, 0)
  const controller = new AbortController()
  await assert.rejects(
    discover(store, { tool: 'discover_moments', args: {} }, controller.signal, () => controller.abort()),
    { name: 'AbortError' },
  )
})

test('music map preserves tempo changes, marks silence and caches a local grid without Python', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cutline tempo '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const python = process.env.LIBROSA_PYTHON
  process.env.LIBROSA_PYTHON = join(dir, 'missing-engine')
  t.after(() => {
    if (python === undefined) delete process.env.LIBROSA_PYTHON
    else process.env.LIBROSA_PYTHON = python
  })
  const store = new Store(dir)
  const file = join(dir, 'pulse.wav')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    "aevalsrc='if(lt(t,16)*lt(mod(t,if(lt(t,8),0.5,0.4)),0.04),sin(2*PI*90*t),0)':d=24:s=16000",
    file,
  ])
  store.putMedia([await probeMedia(file, store.cache)])
  const signal = new AbortController().signal
  const track = await musicMap(store, store.project.media[0], signal, () => {})
  assert.equal(track.engine, 'Widixo')
  assert.deepEqual(
    track.tempo.map((s) => s.bpm),
    [120, 150, 0],
  )
  assert.ok(track.accents.length > 0)
  assert.ok(store.project.media[0].music!.beats.some((t) => Math.abs(t - 13.2) < 0.025))
  assert.equal(
    store.project.media[0].music!.beats.some((t) => t > 16),
    false,
  )
  const slice = await musicMap(store, store.project.media[0], signal, () => {}, 8, 8)
  assert.equal(slice.cached, true)
  assert.deepEqual(
    slice.tempo.map((s) => s.bpm),
    [150],
  )
  assert.ok(slice.accents.every((a) => a.time >= 8 && a.time < 16))
})

import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { evaluateSync } from '@widixo/core/shared/edit'
import { probeMedia } from './perception'
import { Store } from './store'
import { dynamicTools, Tools } from './tools'
import { musicSettings } from '@widixo/core/shared/music'

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'cutline music '))
  t.after(() => rm(root, { recursive: true, force: true }))
  return new Tools(new Store(root))
}

test('the assistant can discover music generation and invalid settings leave the library unchanged', async (t) => {
  const tool = dynamicTools().find((entry) => entry.name === 'generate_music')
  assert.ok(tool)
  assert.deepEqual(tool.inputSchema.required ?? [], [])
  assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}).sort(), [
    'bpm',
    'duration',
    'intensity',
    'key',
    'mode',
    'prompt',
    'seed',
    'style',
  ])

  const tools = await workspace(t)
  for (const invalid of [
    { style: 'unknown' },
    { duration: 1.99 },
    { duration: 300.01 },
    { bpm: 59 },
    { bpm: 120.5 },
    { bpm: 181 },
    { key: 'H' },
    { mode: 'unknown' },
    { prompt: 'x'.repeat(501) },
    { intensity: -0.01 },
    { intensity: 1.01 },
    { seed: -1 },
    { seed: 1.5 },
    { seed: 2147483648 },
    { output: 'custom.wav' },
  ]) {
    await assert.rejects(
      tools.execute({ tool: tool.name, args: { duration: 2, ...invalid } }, t.signal),
      { name: 'ZodError' },
      JSON.stringify(invalid),
    )
  }
  assert.deepEqual(tools.store.project.media, [])
})

test('the local prompt guides genre, mood, key, tempo and intensity without overriding controls', () => {
  const prompt = 'Soft lo-fi in D♭ minor at 84 BPM'
  assert.deepEqual(musicSettings({ prompt, key: 'auto', mode: 'auto' }), {
    style: 'lofi',
    key: 'C#',
    mode: 'minor',
    intensity: 0.35,
    bpm: 84,
  })
  const manual = { style: 'funk', key: 'F', mode: 'major', intensity: 0, bpm: 120 } as const
  assert.deepEqual(musicSettings({ prompt, ...manual }), manual)
  assert.equal(musicSettings({ prompt: 'Haunting strings in F# major' }).mode, 'major')
  assert.equal(musicSettings({ prompt: 'Uplifting and cinematic' }).key, 'D')
  assert.equal(musicSettings({ style: 'lofi' }).key, 'D')
  assert.equal(musicSettings({ prompt: 'Epic trailer in a different style' }).key, 'B')
})

test('an optional prompt changes a seeded recording and the resolved settings can recreate it', async (t) => {
  const tools = await workspace(t)
  const record = async (args: object) => {
    const { data } = await tools.execute(
      { tool: 'generate_music', args: { duration: 2, seed: 8, ...args } },
      t.signal,
    )
    const track = tools.media((data as { mediaId: string }).mediaId)
    return { audio: await readFile(track.path), track }
  }
  const prompt = 'Upbeat funk in A minor at 126 bpm'
  const composed = await record({ prompt, key: 'auto', mode: 'auto' })
  assert.equal(composed.track.music?.bpm, 126)
  assert.match(composed.track.context!, /A minor/)
  assert.ok(!composed.track.context?.includes(prompt))
  assert.ok(composed.audio.equals((await record(musicSettings({ prompt }))).audio))
  assert.ok(!composed.audio.equals((await record({})).audio))
})

test('a seeded score reproduces the same WAV and changing the seed changes the recording', async (t) => {
  const tools = await workspace(t)
  async function recording(seed: number) {
    const args = { style: 'lofi', duration: 2, seed }
    const { data } = await tools.execute({ tool: 'generate_music', args }, t.signal)
    const media = tools.media((data as { mediaId: string }).mediaId)
    return readFile(media.path)
  }
  const original = await recording(0)
  assert.ok(original.equals(await recording(0)))
  assert.ok(!original.equals(await recording(2147483647)))
})

test('a generated soundtrack keeps its waveform and exact beat grid when reopened and placed off zero', async (t) => {
  const tools = await workspace(t)
  const { root, project } = tools.store
  const args = {
    style: 'funk',
    duration: 3.1,
    bpm: 96,
    key: 'F#',
    mode: 'minor',
    intensity: 0.7,
    seed: 42,
  }
  const { data } = await tools.execute({ tool: 'generate_music', args }, t.signal)
  const [track] = tools.store.project.media
  assert.deepEqual(data, { ...args, mediaId: track.id, name: track.name, beats: 5, downbeats: 2 })
  assert.deepEqual(tools.store.project.timeline, project.timeline)
  assert.equal(dirname(track.path), join(root, 'generated'))
  assert.equal(extname(track.path), '.wav')
  assert.equal(track.kind, 'audio')
  assert.ok(track.hasAudio)
  assert.ok(track.waveform)
  assert.ok(track.waveform.some((peak) => peak > 0))
  assert.ok(track.waveform.every((peak) => peak >= 0 && peak <= 1))
  const decoded = await probeMedia(track.path, tools.store.cache)
  assert.equal(decoded.duration, args.duration)
  assert.ok(decoded.waveform?.some((peak) => peak > 0))

  const reopened = new Tools(new Store(root))
  assert.deepEqual(reopened.media(track.id), track)
  assert.deepEqual(reopened.store.snapshot.missing, [])
  const music = reopened.media(track.id).music
  assert.equal(music?.bpm, args.bpm)
  assert.deepEqual(music.beats, [0, 0.625, 1.25, 1.875, 2.5])
  assert.deepEqual(music.downbeats, [0, 2.5])

  const video = await probeMedia(join('assets', 'demo', 'Summit.mp4'), reopened.store.cache)
  reopened.store.putMedia([video])
  const run = (tool: string, args: Record<string, unknown>) => reopened.execute({ tool, args }, t.signal)
  await run('add_audio_track', { mediaId: track.id, start: 0.25 })
  await run('insert_clip', { mediaId: video.id, duration: 2.6 })
  await run('insert_clip', { mediaId: video.id, duration: 0.5 })
  const sync = async () => (await run('evaluate_sync', {})).data as ReturnType<typeof evaluateSync>
  const before = await sync()
  assert.equal(before.beats, 5)
  assert.equal(before.cuts[0].offsetMs, -150)
  await run('snap_to_beat', { clipId: before.cuts[0].clipId, downbeats: true })
  const after = await sync()
  assert.equal(after.cuts[0].time, 2.75)
  assert.equal(after.score, 1)
})

test('cancelling a replacement removes its partial audio and preserves the original score', async (t) => {
  const tools = await workspace(t)
  await tools.execute({ tool: 'add_title', args: { text: 'Intro', duration: 2 } }, t.signal)
  const { data } = await tools.execute({ tool: 'generate_music', args: {} }, t.signal)
  const [original] = tools.store.project.media
  assert.equal((data as { style: string }).style, 'electronic')
  assert.equal(original.duration, 2)
  assert.deepEqual(original.music?.beats, [0, 0.5, 1, 1.5])
  const wav = await readFile(original.path)

  const controller = new AbortController()
  await assert.rejects(
    tools.execute(
      { tool: 'generate_music', args: { style: 'cinematic', duration: 4, seed: 9 } },
      controller.signal,
      (progress) => {
        if (progress > 0.35 && progress < 1) controller.abort()
      },
    ),
    { name: 'AbortError' },
  )
  const { root } = tools.store
  assert.deepEqual(await readdir(join(root, 'generated')), [basename(original.path)])
  assert.ok(wav.equals(await readFile(original.path)))
  assert.deepEqual(new Store(root).project.media, [original])
})

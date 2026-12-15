import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Project } from '@widixo/core/shared/model'
import { probeMedia } from '../perception'
import { render } from './index'

test('a seek into a speed ramp matches the delivered cut and preserves the leading gap', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cutline ramp '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, "source '100%'.mp4")
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=160x90:r=30:d=1[a];color=lime:s=160x90:r=30:d=1[b];[a][b]concat=n=2:v=1:a=0',
    '-f',
    'lavfi',
    '-i',
    'sine=d=2',
    path,
  ])
  const media = await probeMedia(path, dir)
  const project: Project = {
    id: 'p',
    name: 'Ramp',
    media: [media],
    timeline: {
      width: 160,
      height: 90,
      fps: 24,
      clips: [
        {
          id: 'c',
          mediaId: media.id,
          track: 'video',
          start: 0.25,
          duration: 1.125,
          sourceIn: 0.25,
          volume: 1,
          speed: 1,
          ramp: [{ time: 0.5, speed: 2 }],
        },
      ],
    },
  }
  // Red begins at frame 6. The faster portion starts at frame 18, with 0.25
  // seconds of red source remaining. At 2x it should turn green at frame 21.
  const movie = join(dir, 'movie.mp4')
  const still = join(dir, 'still.jpg')
  await render(project, { kind: 'final', output: movie })
  await render(project, { kind: 'frame', output: still, time: 21 / 24 })
  const rgb = (file: string) =>
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-i',
      file,
      '-vf',
      'scale=1:1,format=rgb24',
      '-f',
      'rawvideo',
      '-',
    ])
  const frames = rgb(movie)
  assert.equal(frames.length, 33 * 3)
  assert.ok(frames[5 * 3] < 10)
  assert.ok(frames[6 * 3] > 220 && frames[20 * 3] > 220)
  assert.ok(frames[21 * 3 + 1] > 220 && rgb(still)[1] > 220)
  const audio = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    movie,
    '-ac',
    '1',
    '-ar',
    '8000',
    '-f',
    'u8',
    '-',
  ])
  assert.ok(audio.subarray(0, 1500).every((sample) => Math.abs(sample - 128) < 2))
  assert.ok(audio.subarray(2500).some((sample) => sample > 135))
  const original = await readFile(path)
  await assert.rejects(render(project, { kind: 'final', output: path }), /source media/)
  assert.deepEqual(await readFile(path), original)
})

test('one-frame titles appear on the exact preview frame and cancellation preserves the prior export', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cutline titles '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const output = join(dir, 'title.mp4')
  const project: Project = {
    id: 'p',
    name: 'Titles',
    media: [],
    timeline: {
      width: 320,
      height: 180,
      fps: 24,
      clips: [13, 16].map((n) => ({
        id: String(n),
        track: 'title',
        text: "100%: '[cut]'",
        start: n / 24,
        duration: 1 / 24,
        sourceIn: 0,
        volume: 1,
        speed: 1,
        fontSize: 42,
      })),
    },
  }
  const progress: number[] = []
  await render(project, {
    kind: 'preview',
    output,
    time: 0.5,
    onProgress: (fraction) => progress.push(fraction),
  })
  const frames = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    output,
    '-vf',
    'scale=1:1,format=gray',
    '-f',
    'rawvideo',
    '-',
  ])
  assert.deepEqual(
    Array.from(frames, (v) => v > 3),
    [false, true, false, false, true],
  )
  assert.equal(progress[0], 0)
  assert.equal(progress.at(-1), 1)
  assert.ok(progress.every((fraction, i) => !i || fraction >= progress[i - 1]))

  const previous = await readFile(output)
  const controller = new AbortController()
  await assert.rejects(
    render(project, {
      kind: 'final',
      output,
      signal: controller.signal,
      onProgress: (fraction) => {
        if (fraction > 0) controller.abort()
      },
    }),
    /abort/i,
  )
  assert.deepEqual(await readFile(output), previous)
})

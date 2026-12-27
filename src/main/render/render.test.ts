import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { edit } from '@widixo/core/shared/edit'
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

test('a cutaway covers the picture while video sound and overlapping audio tracks keep their timing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'Widixo tracks '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  async function source(name: string, picture: string, frequency: number) {
    const path = join(dir, name + '.mp4')
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      picture,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=' + frequency + ':duration=2',
      path,
    ])
    return probeMedia(path, dir)
  }
  const base = await source(
    'base',
    'color=red:s=160x90:r=8:d=1[a];color=lime:s=160x90:r=8:d=1[b];[a][b]concat=n=2:v=1:a=0',
    440,
  )
  const cutaway = await source('cut', 'color=blue:s=160x90:r=8:d=2', 880)
  const sound = { sourceIn: 0, speed: 1, volume: 1, mediaId: base.id }
  const project: Project = {
    id: 'p',
    name: 'Cutaway',
    media: [base, cutaway],
    timeline: {
      width: 160,
      height: 90,
      fps: 8,
      tracks: [
        { id: 'title', type: 'title', name: 'Titles' },
        { id: 'hidden', type: 'video', name: 'Hidden', hidden: true },
        { id: 'cover', type: 'video', name: 'Cutaway', muted: true },
        { id: 'video', type: 'video', name: 'Interview' },
        { id: 'audio', type: 'audio', name: 'Music' },
        { id: 'effects', type: 'audio', name: 'Effects' },
      ],
      clips: [
        { ...sound, id: 'base', track: 'video', start: 0, duration: 2 },
        {
          ...sound,
          id: 'cut',
          track: 'video',
          trackId: 'cover',
          mediaId: cutaway.id,
          start: 0.5,
          duration: 1,
        },
        { ...sound, id: 'hidden', track: 'video', trackId: 'hidden', start: 1.5, duration: 0.5 },
        { ...sound, id: 'bed', track: 'audio', start: 0.5, duration: 1 },
        { ...sound, id: 'effect', track: 'audio', trackId: 'effects', start: 1, duration: 0.5 },
      ],
    },
  }
  const output = join(dir, 'movie.mp4')
  await render(project, { kind: 'final', output })
  const pixels = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    output,
    '-vf',
    'scale=1:1,format=rgb24',
    '-f',
    'rawvideo',
    '-',
  ])
  assert.equal(pixels.length, 16 * 3)
  for (let i = 0; i < 16; i++) {
    const channel = i < 4 ? 0 : i < 12 ? 2 : 1
    assert.ok(pixels[i * 3 + channel] > 220, 'picture at frame ' + i)
  }
  const audio = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    output,
    '-ac',
    '1',
    '-ar',
    '8000',
    '-f',
    's16le',
    '-',
  ])
  // These identical, phase-aligned tones audibly add once per active lane.
  // The cutaway is muted and the hidden source contributes its audio.
  function level(time: number) {
    let power = 0
    for (let i = 0; i < 1600; i++) power += audio.readInt16LE((time * 8000 + i) * 2) ** 2
    return Math.sqrt(power / 1600)
  }
  const solo = level(0.125)
  assert.ok(solo > 0)
  for (const [time, count] of [
    [0.625, 2],
    [1.125, 3],
    [1.625, 2],
  ]) {
    assert.ok(Math.abs(level(time) / solo - count) < 0.15, 'mix at ' + time)
  }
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

test('Quick preview and export separate large and multiline titles around a pinned title', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'Widixo title placement '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const project: Project = {
    id: 'p',
    name: 'Titles',
    media: [],
    timeline: {
      width: 1280,
      height: 722,
      fps: 8,
      tracks: [
        { id: 'title', type: 'title', name: 'Pinned' },
        { id: 'large', type: 'title', name: 'Large' },
        { id: 'lines', type: 'title', name: 'Lines' },
        { id: 'hidden', type: 'title', name: 'Hidden', hidden: true },
        { id: 'video', type: 'video', name: 'Video' },
        { id: 'audio', type: 'audio', name: 'Audio' },
      ],
      clips: [],
    },
  }
  for (const title of [
    { trackId: 'hidden', position: 'bottom', text: 'HIDDEN', fontSize: 160 },
    { trackId: 'title', position: 'top', text: 'PINNED', fontSize: 64 },
    { trackId: 'large', text: 'LARGE', fontSize: 184 },
    { trackId: 'lines', text: 'TWO\nLINES', fontSize: 96 },
  ]) {
    project.timeline = edit(project, {
      tool: 'add_title',
      args: { ...title, start: 0, duration: 0.5 },
    })
  }

  async function bands(kind: 'preview' | 'final') {
    const output = join(dir, kind + '.mp4')
    await render(project, { kind, output })
    const pixels = execFileSync('ffmpeg', [
      '-v',
      'error',
      '-i',
      output,
      '-frames:v',
      '1',
      '-vf',
      'scale=640:360,format=gray',
      '-f',
      'rawvideo',
      '-',
    ])
    const rows = []
    let lit = false
    for (let y = 0; y < 360; y++) {
      const visible = pixels.subarray(y * 640, (y + 1) * 640).some((v) => v > 128)
      if (visible && !lit) rows.push(y)
      lit = visible
    }
    assert.equal(rows.length, 4, kind + ' should show four distinct lines')
    assert.ok(rows[0] < 72, 'pinned title stays at the top')
    return rows
  }
  const preview = await bands('preview')
  const exported = await bands('final')
  preview.forEach((row, i) => assert.ok(Math.abs(row - exported[i]) <= 2))
})

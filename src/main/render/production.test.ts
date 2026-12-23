import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Project } from '@widixo/core/shared/model'
import { probeMedia } from '../perception'
import { render } from './index'

function prepareProduction() {
  // Exercise the shipped worker and composition, also on a clean checkout.
  const bundle = 'dist/production/worker.cjs'
  const sources = [
    'src/main/render/composition.tsx',
    'src/main/render/worker.ts',
    'scripts/production.mjs',
  ]
  if (!existsSync(bundle) || sources.some((path) => statSync(path).mtimeMs > statSync(bundle).mtimeMs))
    execFileSync(process.execPath, ['scripts/production.mjs'])
}

test('a production preview stacks both titles and resumes the lower scene at its elapsed time', async (t) => {
  prepareProduction()
  const dir = await mkdtemp(join(tmpdir(), 'Widixo stacked scenes '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const source = join(dir, 'action.mp4')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=160x90:r=8:d=1[a];color=lime:s=160x90:r=8:d=1[b];[a][b]concat=n=2:v=1:a=0',
    source,
  ])
  const media = await probeMedia(source, dir)
  const timing = { sourceIn: 0, speed: 1, volume: 1, start: 0, duration: 2 }
  const title = { ...timing, track: 'title' as const, text: 'WIDIXO', fontSize: 16 }
  const project: Project = {
    id: 'p',
    name: 'Scenes',
    media: [media],
    timeline: {
      width: 160,
      height: 90,
      fps: 8,
      renderer: 'production',
      tracks: [
        { id: 'title', type: 'title', name: 'Titles' },
        { id: 'caption', type: 'title', name: 'Caption' },
        { id: 'cover', type: 'video', name: 'Cutaway' },
        { id: 'video', type: 'video', name: 'Original' },
        { id: 'audio', type: 'audio', name: 'Audio' },
      ],
      clips: [
        { ...title, id: 'title', position: 'top' },
        { ...title, id: 'caption', trackId: 'caption', position: 'bottom' },
        {
          ...timing,
          id: 'scene',
          track: 'video',
          mediaId: media.id,
          effect: 'mono',
          scene: {
            layout: 'full',
            layers: [
              {
                id: 'inset',
                kind: 'media',
                mediaId: media.id,
                x: 0.8,
                y: 0.5,
                width: 0.25,
                height: 0.25,
                start: 0.25,
                duration: 1.75,
              },
              {
                id: 'dot',
                kind: 'graphic',
                graphic: 'circle',
                color: '#0000ff',
                x: 0.5,
                y: 0.5,
                width: 0.2,
                height: 0.3,
                start: 0,
                duration: 2,
              },
            ],
          },
        },
        {
          ...timing,
          id: 'cut',
          track: 'video',
          trackId: 'cover',
          mediaId: media.id,
          start: 0.5,
          duration: 1,
        },
      ],
    },
  }
  const output = join(dir, 'preview.mp4')
  await render(project, { kind: 'preview', output, time: 0.25, progressive: true })
  const pixels = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    output,
    '-pix_fmt',
    'rgb24',
    '-f',
    'rawvideo',
    '-',
  ])
  const pixel = (frame: number, x: number, y: number, channel: number) =>
    pixels[((frame * 90 + y) * 160 + x) * 3 + channel]
  // The inset turns from red to green while it is hidden by the full-frame shot.
  assert.ok(pixel(0, 80, 45, 2) > 200 && pixel(0, 128, 45, 0) > 200)
  assert.ok(pixel(2, 80, 45, 0) > 200 && pixel(9, 80, 45, 0) > 200)
  assert.ok(pixel(10, 80, 45, 2) > 200 && pixel(10, 128, 45, 1) > 200)
  for (const y of [0, 60]) {
    const strip = pixels.subarray((2 * 90 + y) * 160 * 3, (2 * 90 + y + 30) * 160 * 3)
    assert.ok(
      strip.some((v, i) => i % 3 === 1 && v > 200),
      'title at ' + y,
    )
  }
})

test('automatic panels, source time and a gain ramp survive a production preview boundary', async (t) => {
  prepareProduction()
  const dir = await mkdtemp(join(tmpdir(), 'Widixo production '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const source = join(dir, 'action.mp4')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=120x120:r=8:d=1[a];color=lime:s=120x120:r=8:d=1[b];[a][b]concat=n=2:v=1:a=0',
    '-f',
    'lavfi',
    '-i',
    'sine=d=2',
    source,
  ])
  const media = await probeMedia(source, dir)
  const project: Project = {
    name: 'Crossing',
    id: 'p',
    media: [media],
    timeline: {
      renderer: 'production',
      width: 240,
      height: 120,
      fps: 8,
      clips: [
        {
          id: 'shot',
          track: 'video',
          start: 29.5,
          duration: 1.5,
          speed: 1,
          sourceIn: 0,
          volume: 1,
          mediaId: media.id,
          ramp: [{ time: 0.5, speed: 1.5 }],
          envelope: [
            { time: 0.25, gain: 0 },
            { time: 0.75, gain: 1 },
          ],
          scene: {
            layout: 'split',
            layers: [
              {
                id: 'pair',
                kind: 'media',
                mediaId: media.id,
                start: 0.25,
                duration: 1.25,
                x: 0.5,
                y: 0.5,
                width: 1,
                height: 1,
                motion: 'rise',
              },
              {
                id: 'graphic',
                kind: 'graphic',
                graphic: 'circle',
                color: '#0000ff',
                x: 0.5,
                y: 0.5,
                width: 0.25,
                height: 0.5,
                start: 0.125,
                duration: 1.25,
                motion: 'fade',
              },
            ],
          },
        },
      ],
    },
  }
  const movie = join(dir, 'movie.mp4'),
    preview = join(dir, 'preview.mp4'),
    still = join(dir, 'still.jpg')
  await render(project, { kind: 'final', output: movie })
  await render(project, { kind: 'preview', time: 30, output: preview, progressive: true })
  await render(project, { kind: 'frame', time: 30.375, output: still })
  // The base clip has just turned green. The delayed overlay is still red,
  // and the blue circle has completed its entrance in all three renders.
  for (const [file, time] of [
    [movie, 30.375],
    [preview, 0.375],
    [still, 0],
  ] as const) {
    const pixels = execFileSync('ffmpeg', [
      '-v',
      'error',
      ...(time ? ['-ss', String(time)] : []),
      '-i',
      file,
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      '-',
    ])
    const at = (x: number, channel: number) => pixels[(60 * 240 + x) * 3 + channel]
    assert.ok(at(60, 1) > 210 && at(120, 2) > 210 && at(180, 0) > 210, file)
  }
  const pcm = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    preview,
    '-ac',
    '1',
    '-ar',
    '8000',
    '-f',
    's16le',
    '-',
  ])
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2)
  const opening = Math.max(...samples.slice(0, 500))
  const later = Math.max(...samples.slice(4000, 4500))
  assert.ok(opening > later * 0.4 && opening < later * 0.8 && later > 1000)
  const prior = await readFile(preview)
  const controller = new AbortController()
  await assert.rejects(
    render(project, {
      kind: 'preview',
      time: 30,
      output: preview,
      signal: controller.signal,
      onProgress: (p) => {
        if (p > 0.33) controller.abort()
      },
    }),
    /abort/i,
  )
  assert.deepEqual(await readFile(preview), prior)
})

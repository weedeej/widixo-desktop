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

test('automatic panels, source time and a gain ramp survive a production preview boundary', async (t) => {
  // Exercise the shipped worker and composition, also on a clean checkout.
  const bundle = 'dist/production/worker.cjs'
  const sources = [
    'src/main/render/composition.tsx',
    'src/main/render/worker.ts',
    'scripts/production.mjs',
  ]
  if (!existsSync(bundle) || sources.some((path) => statSync(path).mtimeMs > statSync(bundle).mtimeMs))
    execFileSync(process.execPath, ['scripts/production.mjs'])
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

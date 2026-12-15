import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { run } from '../process'
import { probeMedia } from './index'
import { inspectTimes, surveySheets } from './frames'

test('a survey preserves tile positions across sheets and omits missing or undecodable sources', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cutline survey '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const photo = join(dir, 'still.jpg')
  const movie = join(dir, 'movie.mp4')
  const corrupt = join(dir, 'corrupt.jpg')
  await writeFile(corrupt, 'invalid')
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=96x64', '-frames:v', '1', photo])
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=96x64:r=10:d=2', movie])
  const still = await probeMedia(photo, dir)
  const clip = await probeMedia(movie, dir)
  const sources = [
    { ...still, id: 'missing', path: join(dir, 'missing.jpg') },
    ...Array.from({ length: 25 }, (_, i) => ({ ...still, id: String(i) })),
    { ...still, id: 'corrupt', path: corrupt },
    clip,
    { ...clip, id: 'another' },
    still,
  ]
  const { images, tiles, unavailable } = await surveySheets(sources, dir, t.signal)
  assert.deepEqual(unavailable, ['missing', 'corrupt'])
  assert.equal(images.length, 2)
  assert.equal(tiles.length, 32)
  assert.deepEqual(tiles.slice(-4), [
    { mediaId: 'another', time: 0.24, sheet: 1, tile: 29 },
    { mediaId: 'another', time: 1, sheet: 1, tile: 30 },
    { mediaId: 'another', time: 1.76, sheet: 2, tile: 1 },
    { mediaId: still.id, time: 0, sheet: 2, tile: 2 },
  ])
  const pixels = await run('ffmpeg', [
    '-v',
    'error',
    '-i',
    images[1],
    '-vf',
    'scale=16:8:flags=area,format=rgb24',
    '-f',
    'rawvideo',
    'pipe:1',
  ])
  const left = (4 * 16 + 4) * 3
  const right = (4 * 16 + 12) * 3
  assert.ok(pixels[left + 2] > 200 && pixels[left] < 10)
  assert.ok(pixels[right] > 200 && pixels[right + 2] < 10)
  assert.deepEqual(inspectTimes(clip, [0.1779, 1.95, 2]), [0.177, 1.9])
  await assert.rejects(surveySheets(sources, dir, AbortSignal.abort()), { name: 'AbortError' })
})

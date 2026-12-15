import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { probeMedia } from './index'
import { trackObject } from './tracking'

test('tracking follows a moving box in source time and stops when the subject disappears', async (t) => {
  const python = process.env.CUTLINE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
  if (spawnSync(python, ['-I', '-c', 'import cv2'], { windowsHide: true }).status !== 0) {
    return t.skip('OpenCV is optional.')
  }
  const dir = await mkdtemp(join(tmpdir(), 'cutline tracking '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const video = join(dir, 'moving square.mp4')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    "color=black:s=320x180:d=2:r=8[bg];color=red:s=32x32:d=2:r=8[box];[bg][box]overlay=x='16+64*t':y=60:enable='lt(t,1.5)'",
    video,
  ])
  const media = await probeMedia(video, dir)
  const result = await trackObject(media, {
    time: 0.25,
    duration: 1.75,
    x: 32 / 320,
    y: 60 / 180,
    width: 32 / 320,
    height: 32 / 180,
  })
  assert.equal(result.track[0].time, 0.25)
  assert.equal(result.lostAt, 1.5)
  assert.ok(result.track.length > 2)
  for (const point of result.track) {
    assert.ok(Math.abs(point.x * 320 - (16 + 64 * point.time)) < 2)
    assert.ok(Math.abs(point.y * 180 - 60) < 2)
    assert.ok(point.confidence > 0.85)
  }
})

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { probeMedia } from './index'
import { trackObject } from './tracking'
import { ApiDesktopTools } from '../accounts/api-edit'
import { Store } from '../store'
import { Tools } from '../tools'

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
  const request = {
    time: 0.25,
    duration: 1.75,
    x: 32 / 320,
    y: 60 / 180,
    width: 32 / 320,
    height: 32 / 180,
  }
  const result = await trackObject(media, request)
  assert.equal(result.track[0].time, 0.25)
  assert.equal(result.lostAt, 1.5)
  assert.ok(result.track.length > 2)
  for (const point of result.track) {
    assert.ok(Math.abs(point.x * 320 - (16 + 64 * point.time)) < 2)
    assert.ok(Math.abs(point.y * 180 - 60) < 2)
    assert.ok(point.confidence > 0.85)
  }

  const store = new Store(join(dir, 'project'))
  store.putMedia([media])
  const api = new ApiDesktopTools(store)
  api.startAgent()
  const command = { tool: 'track_object', args: { mediaId: media.id, ...request } }
  const { time, duration, ...box } = request
  const track = [time, 0.75, 1.25].map((time) => ({
    ...box,
    time,
    x: (16 + 64 * time) / 320,
    confidence: 0.875,
  }))
  const lostAt = 1.5
  const times = [...track.map((p) => p.time), lostAt]
  const native = { track, lostAt }
  api.inspect = async (_, range, audioOnly) => {
    assert.deepEqual(range, { sourceIn: time, duration, tracking: box })
    assert.equal(audioOnly, false)
    return { times, heardAudio: false, observation: JSON.stringify(native) }
  }
  const position = (await api.execute(command, t.signal)).data as typeof result
  assert.deepEqual(position, { ...native, confidence: 0.625 })
  const manual = new Tools(store)
  await manual.execute(
    { tool: 'insert_clip', args: { mediaId: media.id, sourceIn: time, duration } },
    t.signal,
  )
  const clip = store.project.timeline.clips[0]
  for (const point of position.track) {
    await manual.execute(
      {
        tool: 'add_layer',
        args: {
          clipId: clip.id,
          layer: {
            kind: 'text',
            text: 'Box',
            start: point.time - clip.sourceIn,
            duration: 0.125,
            x: point.x + point.width / 2,
            y: point.y + point.height / 2,
          },
        },
      },
      t.signal,
    )
  }
  const layers = store.project.timeline.clips[0].scene!.layers
  assert.deepEqual(
    layers.map((l) => l.start),
    [0, 0.5, 1],
  )
  for (const layer of layers) {
    assert.ok(Math.abs(layer.x * 320 - (32 + 64 * (layer.start + time))) < 1e-6)
    assert.ok(Math.abs(layer.y * 180 - 76) < 1e-6)
  }
  for (const reading of [
    { times, observation: 'A moving red square' },
    { times: times.slice(0, -1), observation: JSON.stringify(native) },
    { times, observation: JSON.stringify({ track: [track[0], track[2], track[1]], lostAt }) },
    { times, observation: JSON.stringify({ track: [track[0], { ...track[1], x: 1 }], lostAt }) },
  ]) {
    api.inspect = async () => ({ ...reading, heardAudio: false })
    assert.deepEqual((await api.execute(command, t.signal)).data, result)
  }

  api.inspect = async () => {
    throw new Error('Provider offline')
  }
  assert.deepEqual((await api.execute(command, t.signal)).data, result)
  const cancelled = new AbortController()
  api.inspect = async () => {
    cancelled.abort(new Error('Stop'))
    throw cancelled.signal.reason
  }
  await assert.rejects(api.execute(command, cancelled.signal), /Stop/)
  const assistant = new Tools(store)
  assistant.startAgent()
  const observed = { tool: command.tool, args: { ...command.args, ...native } }
  assistant.reviewedRange = async () => true
  const sheet = await assistant.execute(
    { tool: 'inspect_frames', args: { mediaId: media.id, times } },
    t.signal,
  )
  assert.deepEqual((await assistant.execute(observed, t.signal)).data, result)
  sheet.delivered!()
  assert.deepEqual((await assistant.execute(observed, t.signal)).data, position)
  assistant.reviewedRange = async () => false
  assert.deepEqual((await assistant.execute(observed, t.signal)).data, result)
  api.inspect = async () => {
    await appendFile(video, 'changed')
    return { times, heardAudio: false, observation: JSON.stringify(native) }
  }
  await assert.rejects(api.execute(command, t.signal), /source changed/)
  assistant.reviewedRange = async () => true
  assert.deepEqual((await assistant.execute(observed, t.signal)).data, result)
})

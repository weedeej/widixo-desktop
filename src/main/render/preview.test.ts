import test from 'node:test'
import assert from 'node:assert/strict'
import { previewRange } from './preview'

test('progressive requests cover the whole cut with no gaps or partial frame joins', () => {
  for (const fps of [24, 30000 / 1001, 60]) {
    const duration = 126.024
    let time = 0
    while (time < duration - 1e-7) {
      const range = previewRange(duration, fps, time)
      assert.ok(Math.abs(range.start - time) < 1e-7)
      assert.ok(Math.abs(range.start * fps - Math.round(range.start * fps)) < 1e-7)
      assert.ok(range.length > 0 && range.length < duration)
      assert.deepEqual(previewRange(duration, fps, time + range.length / 2), range)
      time = range.start + range.length
    }
    assert.ok(Math.abs(time - duration) < 1e-7)
    const last = previewRange(duration, fps, duration)
    assert.ok(Math.abs(last.start + last.length - duration) < 1e-7)
  }
})

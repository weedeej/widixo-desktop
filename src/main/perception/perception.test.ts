import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { analyzeMotion, analyzeMusic, detectScenes, inspectFrames, probeMedia } from './index'

test('repeated contrasting melodies get candidate labels but loudness changes alone do not', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cutline motifs '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const verse = [262, 330, 294, 392]
  const chorus = [440, 392, 523, 494]
  for (const contrast of [true, false]) {
    const file = join(dir, contrast ? 'alternating.wav' : 'same melody.wav')
    const pcm = new Float32Array(8000 * 32)
    for (let i = 0; i < pcm.length; i++) {
      const time = i / 8000
      const loud = time % 16 >= 8
      const notes = contrast && loud ? chorus : verse
      const note = notes[Math.floor(time / 2) % 4]
      const kick = time % 0.5 < 0.06 ? (time % 2 < 0.06 ? 0.5 : 0.25) : 0
      pcm[i] =
        (loud ? 0.35 : 0.15) * Math.sin(2 * Math.PI * note * time) +
        kick * Math.sin(2 * Math.PI * 80 * time)
    }
    execFileSync(
      'ffmpeg',
      ['-v', 'error', '-f', 'f32le', '-ar', '8000', '-ac', '1', '-i', 'pipe:0', file],
      { input: Buffer.from(pcm.buffer) },
    )
    const { sections } = await analyzeMusic(await probeMedia(file, dir))
    if (contrast) {
      assert.deepEqual(
        sections.map((s) => [s.start, s.label]),
        [
          [0, 'verse candidate'],
          [8, 'chorus candidate'],
          [16, 'verse candidate'],
          [24, 'chorus candidate'],
        ],
      )
    } else {
      assert.ok(sections.every((s) => !s.label.includes('candidate')))
    }
  }
})

test('analysis preserves beat offset and distinguishes four-beat accents from ordinary kicks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cutline beat '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'pulse.wav')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    "aevalsrc='if(lt(mod(t+0.38,0.5),0.06),sin(2*PI*90*t)*if(lt(mod(t+0.38,2),0.06),0.8,0.35),0)':d=8:s=16000",
    file,
  ])
  const media = await probeMedia(file, dir)
  assert.equal(media.kind, 'audio')
  assert.ok(media.waveform?.some((n) => n > 0))
  const music = await analyzeMusic(media)
  assert.equal(music.bpm, 120)
  assert.equal(music.beats.length, 16)
  assert.ok(Math.abs(music.beats[0] - 0.12) < 0.02)
  assert.deepEqual(music.downbeats, [1.62, 3.62, 5.62, 7.62])

  // A track that starts later than its picture still uses the picture's clock.
  const video = join(dir, 'delayed audio.mp4')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=blue:s=120x80:d=8',
    '-itsoffset',
    '0.35',
    '-i',
    file,
    '-c:a',
    'aac',
    '-t',
    '8',
    video,
  ])
  const delayed = await analyzeMusic(await probeMedia(video, dir))
  assert.ok(Math.abs(delayed.beats[0] - 0.47) < 0.02)
})

test('relinking a JPEG changes the image the assistant sees while keeping the source ID', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cutline still '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const color of ['red', 'blue']) {
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=' + color,
      '-frames:v',
      '1',
      join(dir, color + '.jpg'),
    ])
  }
  const first = await probeMedia(join(dir, 'red.jpg'), dir)
  assert.equal(first.kind, 'image')
  assert.equal(first.duration, 0)
  const [red] = await inspectFrames(first, dir)
  const [blue] = await inspectFrames({ ...first, path: join(dir, 'blue.jpg') }, dir)
  assert.notDeepEqual(await readFile(red), await readFile(blue))
})

test('a hard cut between static shots is a scene boundary, not motion or a musical beat', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cutline cuts '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'two shots.mp4')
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
    '-f',
    'lavfi',
    '-i',
    'sine=d=2',
    '-filter_complex',
    '[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map',
    '[v]',
    '-map',
    '2:a',
    file,
  ])
  const media = await probeMedia(file, dir)
  assert.equal(media.kind, 'video')
  assert.equal(media.fps, 24)
  assert.ok(media.poster)
  const [sheet] = await inspectFrames(media, dir, [0.2, 1.2])
  assert.notEqual(sheet, media.poster)
  assert.equal((await readFile(sheet)).readUInt16BE(), 0xffd8)
  assert.deepEqual(await detectScenes(media), [1])
  assert.ok((await analyzeMotion(media)).every((frame) => frame.score === 0))
  assert.deepEqual((await analyzeMusic(media)).beats, [])
})

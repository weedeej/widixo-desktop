import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectNative } from '@widixo/core/assistant/api/analysis'
import { requestBytes } from '@widixo/core/assistant/api/model-context'
import { mediaRequest } from '@widixo/core/assistant/api/media-protocol'
import { detectCapabilities } from '@widixo/core/shared/capabilities'
import { Store } from '../store'
import { run } from '../process'
import { probeMedia } from '../perception'
import { desktopDecoder } from './api-media'
import { ApiDesktopTools } from './api-edit'

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'widixo-decode-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'private-original.mp4')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x180:rate=24:duration=2',
    '-f',
    'lavfi',
    '-i',
    'sine=duration=2',
    '-metadata',
    'title=private-tag',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    file,
  ])
  const store = new Store(join(dir, 'projects'))
  const media = await probeMedia(file, store.cache)
  store.putMedia([media])
  return { store, media, dir, signal: new AbortController().signal }
}

test('Desktop responds to Astra client video reads with requested local samples and no original paths, metadata or disabled audio', async (t) => {
  const { media, signal } = await fixture(t)
  const model = 'gpt-6.3-astra'
  const caps = detectCapabilities({ model, baseUrl: 'https://api.openai.com/v1' })
  for (const audio of [true, false]) {
    const result = await inspectNative(
      {
        connection: {
          vision: true,
          audio,
          connectionId: crypto.randomUUID(),
          provider: {
            connected: true,
            label: 'test',
            models: [model],
            activeModel: model,
            capabilities: { [model]: caps },
          },
        },
        open: async (item) => desktopDecoder(item, signal),
        update: () => assert.fail(),
        post: async (body) => {
          mediaRequest.parse(body)
          assert.doesNotMatch(JSON.stringify(body), /private-original|widixo-decode|private-tag/)
          if (body.kind === 'video')
            return {
              state: 'read',
              id: crypto.randomUUID(),
              remainingBytes: requestBytes,
              calls: [
                {
                  type: 'video_read_call',
                  execution: 'client',
                  call_id: 'read',
                  video_id: 'clip',
                  start_seconds: 0,
                  end_seconds: 1,
                  modalities: ['frames', 'audio'],
                  frames: { fps: 2, size: { width: 160, height: 90 } },
                },
              ],
            }
          assert.equal(body.kind, 'continue')
          const output = body.outputs[0].output
          assert.ok(typeof output !== 'string')
          assert.equal(output.frames?.length, 2)
          assert.equal(!!output.audio, audio)
          if (output.audio) {
            const wav = Buffer.from(output.audio.audio_url.split(',')[1], 'base64')
            assert.equal(wav.readUInt32LE(4), wav.length - 8)
            assert.equal(wav.readUInt32LE(24), 24000)
          }
          return { state: 'done', text: 'A moving pattern', sampled: true }
        },
      },
      media,
      { sourceIn: 0, duration: 1 },
      false,
      signal,
      () => {},
      () => {},
    )
    assert.deepEqual(result?.times, [0, 0.5])
    assert.equal(result?.heardAudio, audio)
  }
})

test('silent API video samples contain only requested frames and local tools cannot expose host actions or files', async (t) => {
  const { store, media, signal, dir } = await fixture(t)
  const decoder = desktopDecoder(media, signal)
  const clip = await decoder.video([0, 0.75, 1.5])
  const bytes = Buffer.from(clip.split(',')[1], 'base64')
  assert.equal(bytes.includes('private-tag'), false)
  const output = join(dir, 'sample.mp4')
  await writeFile(output, bytes)
  const { streams } = JSON.parse(
    (
      await run('ffprobe', [
        '-v',
        'error',
        '-count_frames',
        '-show_entries',
        'stream=codec_type,nb_read_frames,duration',
        '-of',
        'json',
        output,
      ])
    ).toString(),
  )
  assert.equal(streams.length, 1)
  assert.equal(streams[0].codec_type, 'video')
  assert.equal(Number(streams[0].nb_read_frames), 3)
  assert.equal(Number(streams[0].duration), 3)
  await assert.rejects(
    decoder.frames([0], { fps: 1, crop: { x: 320, y: 0, width: 4, height: 8 } }, requestBytes),
    /Crop/,
  )
  await assert.rejects(
    decoder.frames([0], { fps: 1, size: { width: 4096, height: 4096 } }, requestBytes),
    /smaller/,
  )
  await assert.rejects(decoder.frames([0], null, 1))
  decoder.close()
  await assert.rejects(decoder.audio(0, 1, requestBytes))
  const tools = new ApiDesktopTools(store)
  tools.startAgent()
  await assert.rejects(tools.execute({ tool: 'run_command', args: {} }, signal), /available/)
  const frames = await tools.execute(
    { tool: 'inspect_frames', args: { mediaId: media.id, times: [0, 0.5] } },
    signal,
  )
  assert.match(frames.images![0], /^data:image\/jpeg;base64,\/9j/)
  assert.doesNotMatch(JSON.stringify(frames.data), /widixo-decode|private-original/)
})

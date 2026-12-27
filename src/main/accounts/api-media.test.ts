import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { appendFile, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectNative } from '@widixo/core/assistant/api/analysis'
import { apiSession, type BrokerRequest } from '@widixo/core/assistant/api/session'
import { requestBytes } from '@widixo/core/assistant/api/model-context'
import { mediaRequest } from '@widixo/core/assistant/api/media-protocol'
import { detectCapabilities } from '@widixo/core/shared/capabilities'
import { Store } from '../store'
import { run } from '../process'
import { probeMedia } from '../perception'
import { desktopDecoder } from './api-media'
import { ApiDesktopTools } from './api-edit'
import { DesktopProviders } from './providers'
import { AccountClient } from './client'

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

test('Desktop reloads account sharing and sends originals only for an authorized model', async (t) => {
  const { media, dir, signal } = await fixture(t)
  const apiId = crypto.randomUUID()
  const astra = 'gpt-6.3-astra'
  const enabled = { vision: true, audio: true, originals: true }
  const disabled = { vision: false, audio: false, originals: false }
  const legacy = { vision: true, audio: true }
  const first = new DesktopProviders(dir, async () => ({ provider: { apiId, connected: true } }))
  await first.command('cloud_use', { id: apiId }, false, () => {})
  first.close()

  async function inspect(flags: typeof legacy & { originals?: boolean }, model: string) {
    const connectionId = crypto.randomUUID()
    const transfers: string[] = []
    const request: BrokerRequest = async (path, body) => {
      assert.equal(body.providerId, apiId)
      if (path === '/provider')
        return {
          ...flags,
          connectionId,
          hostedVideoBytes: requestBytes,
          provider: {
            apiId,
            connected: true,
            activeModel: model,
            models: [model],
            capabilities: {
              [model]: detectCapabilities({ model, baseUrl: 'https://api.openai.com/v1' }),
            },
          },
        }
      assert.equal(body.model, model)
      assert.equal(body.connectionId, connectionId)
      transfers.push(path)
      if (path === '/analysis/original') {
        assert.ok(body.original instanceof Blob)
        assert.deepEqual(Buffer.from(await body.original.arrayBuffer()), await readFile(media.path))
      } else {
        assert.equal(body.kind, 'video')
        assert.equal(body.original, undefined)
      }
      return { state: 'done', sampled: true, text: 'Pattern', times: [0] }
    }
    const reopened = new DesktopProviders(dir, request)
    t.after(() => reopened.close())
    assert.ok(reopened.id)
    const { analysis } = await apiSession(
      reopened.id,
      reopened.request,
      signal,
      () => {},
      async (item) => desktopDecoder(item, signal),
    )
    assert.ok(analysis)
    await inspectNative(
      analysis,
      media,
      { sourceIn: 0, duration: 1 },
      false,
      signal,
      () => {},
      () => {},
    )
    return transfers
  }

  assert.deepEqual(await inspect(enabled, astra), ['/analysis/original'])
  assert.deepEqual(await inspect(disabled, astra), [])
  assert.deepEqual(await inspect(legacy, astra), ['/analysis'])
  assert.deepEqual(await inspect(enabled, 'gpt-4o'), [])
})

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

test('Desktop streams an authorized original with session and model binding, without sending a local path', async (t) => {
  const { media, signal } = await fixture(t)
  // A valid MP4 padding box makes the original exceed the JSON request limit.
  const free = Buffer.alloc(requestBytes)
  free.writeUInt32BE(free.length)
  free.write('free', 4)
  await appendFile(media.path, free)
  const decoder = desktopDecoder(media, signal)
  t.after(() => decoder.close())
  const original = await decoder.original!()
  assert.ok(original && original.size > requestBytes)
  assert.equal(original.type, 'video/mp4')
  const binding = {
    providerId: crypto.randomUUID(),
    connectionId: crypto.randomUUID(),
    model: 'gpt-6.3-astra',
    kind: 'video',
    mime: original.type,
    duration: media.duration,
    hasAudio: true,
    start: 0,
    end: 1,
  }
  const id = 'a'.repeat(64)
  const cookie = 'cutline_account_123=' + 'b'.repeat(64)
  const view = 'c'.repeat(32)
  const requests: { url?: string; headers: IncomingHttpHeaders; data: Buffer }[] = []
  let status = 200
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    if (status !== 200) {
      res.writeHead(status, { 'Content-Type': 'text/html' })
      return res.end('<html>Rejected</html>')
    }
    const value =
      req.url === '/auth/status'
        ? { accountId: id, email: 'test@example.com', providers: true, view }
        : { state: 'done' }
    if (req.url !== '/auth/status')
      requests.push({ url: req.url, headers: req.headers, data: Buffer.concat(chunks) })
    res.end(JSON.stringify({ ok: true, value }))
  })
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const origin = 'http://127.0.0.1:' + address.port
  const client = await AccountClient.resume(origin, { origin, cookie, id })
  const upload = (signal: AbortSignal) =>
    client.request('/analysis/original', { ...binding, original }, signal)
  await assert.rejects(upload(AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(await upload(signal), { state: 'done' })
  assert.equal(requests.length, 1)
  const { url, headers, data } = requests[0]
  assert.equal(url, '/analysis/original')
  assert.equal(headers['content-type'], 'application/octet-stream')
  assert.equal(headers.cookie, cookie)
  assert.equal(headers['x-cutline-session'], view)
  assert.equal(headers.origin, origin)
  assert.equal(headers['x-cutline'], '1')
  assert.deepEqual(JSON.parse(decodeURIComponent(String(headers['x-widixo-original']))), binding)
  assert.doesNotMatch(JSON.stringify(headers), /widixo-decode|private-original/)
  assert.deepEqual(data, await readFile(media.path))
  status = 413
  assert.deepEqual(await upload(signal), { state: 'done', sampled: false, text: '' })
  status = 429
  await assert.rejects(upload(signal), /provider request failed/)
})

test('Desktop verifies original audio against actual tracks even when source metadata is wrong', async (t) => {
  const { media, dir, signal } = await fixture(t)
  const invalid = desktopDecoder({ ...media, kind: 'audio' }, signal)
  assert.equal(await invalid.original!(), undefined)
  invalid.close()
  const path = join(dir, 'song.wav')
  await run('ffmpeg', ['-v', 'error', '-i', media.path, '-vn', path])
  const audio = desktopDecoder({ ...media, kind: 'audio', path }, signal)
  const original = await audio.original!()
  assert.ok(original)
  assert.equal(original.type, 'audio/wav')
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), await readFile(path))
  audio.close()
  await assert.rejects(audio.original!(), { name: 'AbortError' })
})

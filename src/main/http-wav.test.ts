import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ApiDesktopTools } from './accounts/api-edit'
import { run } from './process'
import { Store } from './store'
import { Tools } from './tools'

async function fixture(t: TestContext, respond: (res: ServerResponse) => void) {
  const root = await mkdtemp(join(tmpdir(), 'widixo HTTP audio '))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  const store = new Store(root)
  const received: string[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    received.push(req.method + ' ' + req.url + ' ' + body)
    respond(res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const command = {
    tool: 'http_request',
    args: {
      method: 'POST',
      url: 'http://127.0.0.1:' + address.port + '/private-speech',
      body: '{"text":"private narration"}',
      headers: [{ name: 'Content-Type', value: 'application/json' }],
    },
  }
  const folder = join(root, 'downloads', store.project.id)
  return { store, received, command, folder }
}

const tone = (format = 'wav') =>
  run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=0.5', '-f', format, 'pipe:1'])

const files = (folder: string) => (existsSync(folder) ? readdir(folder) : [])

for (const [provider, Client] of [
  ['Codex', Tools],
  ['API', ApiDesktopTools],
] as const) {
  test(`${provider} imports the original WAV response as editable audio from a single POST`, async (t) => {
    const audio = await tone()
    const { store, received, command, folder } = await fixture(t, (res) => {
      res.writeHead(200, {
        'Content-Type': 'Audio/WAV; rate=44100',
        'Content-Disposition': 'attachment; filename="../../private-name.wav"',
      })
      res.write(audio.subarray(0, 8))
      res.end(audio.subarray(8))
    })
    const tools = new Client(store)
    tools.startAgent()
    store.configure({ hostAccess: 'full' })
    tools.confirmHost = async () => assert.fail('Unexpected approval')
    if (provider === 'API') command.args.headers.push({ name: 'Accept', value: 'audio/wav' })
    const { data } = await tools.execute(command, t.signal)
    assert.deepEqual(received, ['POST /private-speech ' + command.args.body])
    assert.equal(store.project.media.length, 1)
    const [media] = store.project.media
    assert.equal(media.kind, 'audio')
    assert.ok(media.hasAudio && media.duration > 0 && media.waveform?.some((peak) => peak > 0))
    assert.equal(dirname(media.path), folder)
    assert.match(media.path, /\.wav$/)
    assert.deepEqual(await readFile(media.path), audio)
    assert.deepEqual(await readdir(folder), [basename(media.path)])
    assert.deepEqual(data, {
      status: 200,
      ok: true,
      contentType: 'audio/wav',
      mediaId: media.id,
      name: media.name,
      kind: 'audio',
      duration: media.duration,
      hasAudio: true,
    })
    assert.doesNotMatch(JSON.stringify(data), /private|127\.0\.0\.1|widixo HTTP audio/)
    assert.equal(store.project.timeline.clips.length, 0)
    await tools.execute({ tool: 'analyze_music', args: { mediaId: media.id } }, t.signal)
    await tools.execute({ tool: 'add_audio_track', args: { mediaId: media.id, start: 0 } }, t.signal)
    const saved = new Store(store.root)
    assert.equal(saved.project.timeline.clips[0].mediaId, media.id)
    assert.equal(saved.project.timeline.clips[0].track, 'audio')
    assert.doesNotMatch(JSON.stringify(saved.project), /private|127\.0\.0\.1/)
  })
}

test('WAV import respects the original HTTP decision without a second prompt or request', async (t) => {
  const audio = await tone()
  const { store, command, received, folder } = await fixture(t, (res) =>
    res.writeHead(201, { 'Content-Type': 'audio/x-wav' }).end(audio),
  )
  const tools = new Tools(store)
  tools.startAgent()
  let prompts = 0
  tools.confirmHost = async ({ detail }) => {
    assert.match(detail, /WAV audio.*Media/)
    prompts++
    return prompts === 2
  }
  await assert.rejects(tools.execute(command, t.signal), /declined/)
  assert.deepEqual(received, [])
  assert.deepEqual(await files(folder), [])
  await tools.execute(command, t.signal)
  assert.equal(prompts, 2)
  assert.equal(received.length, 1)
  assert.equal(store.project.media.length, 1)
})

test('error statuses and other binary responses do not import WAV media', async (t) => {
  const audio = await tone()
  let status = 500
  const { store, command, received, folder } = await fixture(t, (res) => {
    const contentType = status === 500 ? 'audio/wav' : 'application/octet-stream'
    res.writeHead(status, { 'Content-Type': contentType }).end(audio)
  })
  const tools = new ApiDesktopTools(store)
  tools.startAgent()
  tools.confirmHost = async () => true
  command.args.headers.push({ name: 'Accept', value: 'audio/wav' })
  for (status of [500, 200]) {
    const { data } = await tools.execute(command, t.signal)
    assert.deepEqual(data, {
      status,
      ok: status === 200,
      contentType: status === 500 ? 'audio/wav' : 'application/octet-stream',
      omitted: 'Non-text response',
    })
  }
  assert.equal(received.length, 2)
  assert.deepEqual(await files(folder), [])
  assert.deepEqual(store.project.media, [])
})

test('malformed, mislabeled, partial and oversized WAV responses fail privately without saving files', async (t) => {
  const audio = await tone()
  const other = await tone('mp3')
  const cases = ['malformed', 'mislabeled', 'partial', 'oversized'] as const
  const { store, command, received, folder } = await fixture(t, (res) => {
    const reason = cases[received.length - 1]
    res.setHeader('Content-Type', 'audio/wav')
    if (reason === 'oversized') {
      res.setHeader('Content-Length', 8 * 1024 ** 3 + 1)
      res.write(audio)
    } else if (reason === 'partial') res.writeHead(206).end(audio)
    else if (reason === 'mislabeled') res.end(other)
    else res.end('ffconcat version 1.0\nfile private.wav')
  })
  const tools = new Tools(store)
  tools.startAgent()
  tools.confirmHost = async () => true
  for (const reason of cases) {
    await assert.rejects(
      tools.execute(command, t.signal),
      (error: Error) => {
        assert.match(error.message, /could not import.*WAV/i)
        assert.doesNotMatch(error.message, /ffprobe|private|127\.0\.0\.1|widixo HTTP audio/)
        return true
      },
      reason,
    )
    assert.deepEqual(await files(folder), [], reason)
    assert.deepEqual(store.project.media, [], reason)
  }
  assert.equal(received.length, cases.length)
})

test('cancelling or changing projects during WAV delivery leaves no partial file or media', async (t) => {
  const audio = await tone()
  const { store, command, received, folder } = await fixture(t, (res) => {
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': audio.length })
    res.write(audio.subarray(0, audio.length / 2))
    res.end(audio.subarray(audio.length / 2))
  })
  const tools = new ApiDesktopTools(store)
  tools.startAgent()
  tools.confirmHost = async () => true
  const stop = new AbortController()
  await assert.rejects(
    tools.execute(command, stop.signal, () => stop.abort()),
    { name: 'AbortError' },
  )
  assert.deepEqual(await files(folder), [])
  assert.deepEqual(store.project.media, [])
  const id = store.project.id
  await assert.rejects(
    tools.execute(command, t.signal, () => {
      if (store.project.id === id) store.create('Another project')
    }),
    /could not import.*WAV/i,
  )
  assert.notEqual(store.project.id, id)
  assert.deepEqual(await files(folder), [])
  assert.deepEqual(store.project.media, [])
  assert.equal(received.length, 2)
})

import assert from 'node:assert/strict'
import dns from 'node:dns'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import type { BrowserWindow } from 'electron'
import type { Event } from '@widixo/core/shared/bridge'
import { MediaSignInRequired } from '@widixo/core/assistant/media-replacement'
import { Controller } from './controller'
import { Guidance } from './codex/guidance'
import { run } from './process'
import { Store } from './store'
import { downloadMedia } from './url-media'
import { assist } from './codex/agent'
import { discover, McpTurn } from './extensions/mcp'
import { dynamicTools, Tools } from './tools'

const signed = 'https://results.example.test/get?signature=a%2Bb%3D&expires=123'
const destination = 'https://files.example.test/object?token=b+1%2F2'
const publicIP = { address: '1.1.1.1', family: 4 }
type Reply = { status?: number; headers?: Record<string, string | undefined>; body?: Buffer[] }

// Fake only DNS and HTTPS. Exercise address validation, local streaming,
// container identification, probing, audio decoding and poster generation.
async function fixture(t: TestContext, respond: (url: URL) => Reply) {
  const root = await mkdtemp(join(tmpdir(), 'widixo media url '))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  const store = new Store(root)
  const folder = join(root, 'downloads', store.project.id)
  const files = () => readdir(folder)
  const requests: string[] = []
  const resolutions: string[] = []
  t.mock.method(
    dns,
    'lookup',
    (
      host: string,
      options: dns.LookupOptions,
      reply: (error: null, records: dns.LookupAddress[]) => void,
    ) => {
      assert.ok(options.all)
      resolutions.push(host)
      reply(
        null,
        host === 'mixed.example.test'
          ? [publicIP, { address: '::ffff:10.0.0.1', family: 6 }]
          : [publicIP],
      )
    },
  )
  t.mock.method(
    https,
    'get',
    (url: URL, options: https.RequestOptions, receive: (value: Readable) => void) => {
      assert.equal(options.agent, false)
      assert.equal(options.rejectUnauthorized, true)
      assert.equal(options.headers, undefined)
      const client = new EventEmitter()
      queueMicrotask(() => {
        options.lookup!(url.hostname, { all: true }, (error, addresses) => {
          if (error) return client.emit('error', error)
          assert.deepEqual(addresses, [publicIP])
          requests.push(url.href)
          const { status = 200, headers = {}, body = [] } = respond(url)
          receive(Object.assign(Readable.from(body), { statusCode: status, headers }))
        })
      })
      return client
    },
  )
  return { root, store, files, requests, resolutions }
}

test('signed HTTPS redirects preserve exact query bytes and import extensionless narration locally', async (t) => {
  const audio = await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=d=0.5',
    '-f',
    'mp3',
    'pipe:1',
  ])
  const { store, files, requests, resolutions } = await fixture(t, (url) =>
    url.href === signed
      ? { status: 307, headers: { location: destination, 'set-cookie': 'private' } }
      : {
          headers: {
            'content-length': String(audio.length),
            'content-type': 'application/octet-stream',
          },
          body: [audio],
        },
  )
  const progress: number[] = []
  const media = await downloadMedia(signed, store, t.signal, (n) => progress.push(n))
  assert.deepEqual(requests, [signed, destination])
  assert.deepEqual(resolutions, ['results.example.test', 'files.example.test'])
  assert.deepEqual(await files(), [basename(media.path)])
  assert.deepEqual(await readFile(media.path), audio)
  assert.equal(media.kind, 'audio')
  assert.equal(media.name, 'Imported audio.mp3')
  assert.ok(media.duration > 0 && media.hasAudio && media.waveform?.length)
  assert.doesNotMatch(JSON.stringify(media), /example\.test|token|signature/)
  assert.equal(progress.at(-1), 1)
  assert.equal(store.project.media.length, 0)
})

async function speechTool(t: TestContext, root: string) {
  const signal = t.signal
  const server = join(root, 'speech.cjs')
  await writeFile(
    server,
    `
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params} = JSON.parse(line)
      const reply = result => console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
      if (method==='initialize') reply({protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'speech',version:'1'}})
      if (method==='tools/list') reply({tools:[{name:'narrate',inputSchema:{type:'object',properties:{}}}]})
      if (method==='tools/call') reply({content:[{type:'text',text:'Ready'}],structuredContent:{audio:{url:${JSON.stringify(signed)}}}})
    })
  `,
  )
  const config = {
    name: 'speech',
    description: '',
    transport: 'stdio' as const,
    command: process.execPath,
    args: [server],
    env: [],
    url: '',
  }
  const mcp = new McpTurn()
  const grants = await discover(config, root, signal)
  await mcp.attach(config, root, grants, signal)
  const previous = process.env.CUTLINE_CODEX
  t.after(async () => {
    if (previous === undefined) delete process.env.CUTLINE_CODEX
    else process.env.CUTLINE_CODEX = previous
    await mcp.close()
  })
  const cwd = join(root, 'assistant')
  await mkdir(cwd)
  process.env.CUTLINE_CODEX = process.execPath
  return { cwd, mcp }
}

test('a tool handle never requests user input even for the same signed URL', async (t) => {
  const { root, store, requests } = await fixture(t, () => ({ status: 401 }))
  const { cwd, mcp } = await speechTool(t, root)
  await writeFile(
    join(cwd, 'app-server'),
    `
    const send = packet => console.log(JSON.stringify(packet))
    const call = (id,tool,args) => send({id,method:'item/tool/call',params:{tool,arguments:args}})
    let handle
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,result} = JSON.parse(line)
      if (id === undefined) return
      const reply = result => send({id,result})
      if (method === 'config/read') return reply({config:{}})
      if (method === 'thread/start') return reply({thread:{id:'thread'}})
      if (method === 'turn/start') {
        reply({turn:{id:'edit'}})
        return call('speech','ext_0_narrate',{})
      }
      if (id === 'speech') {
        handle = JSON.parse(result.contentItems[0].text).mediaLinks[0].handle
        return call('find','find_tools',{query:'import_url'})
      }
      if (id === 'find') return call('import','run_tool',{name:'import_url',arguments:{handle}})
      if (id === 'import') {
        if (result.success || !result.contentItems[0].text.includes('fresh link')) process.exit(4)
        return send({method:'turn/completed',params:{turn:{status:'completed'}}})
      }
      reply({})
    })
  `,
  )
  try {
    await assist(
      new Tools(store),
      'Import @speech ' + signed,
      t.signal,
      (event) => {
        if (event.type === 'progress') assert.equal(event.value?.mediaLink, undefined)
      },
      {},
      undefined,
      undefined,
      { mcp, guides: [], references: [] },
      new Guidance(store),
    )
  } finally {
    await mcp.close()
  }
  assert.deepEqual(requests, [signed])
  assert.equal(store.project.media.length, 0)
})

test('an MCP narration result can be imported and edited without sharing its signed link', async (t) => {
  const audio = await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=d=0.5',
    '-f',
    'mp3',
    'pipe:1',
  ])
  const { root, store, requests } = await fixture(t, () => ({ body: [audio] }))
  const signal = t.signal
  const { cwd, mcp } = await speechTool(t, root)
  await writeFile(
    join(cwd, 'app-server'),
    `
    const send = msg => console.log(JSON.stringify(msg))
    const call = (tool,args) => send({id:tool,method:'item/tool/call',params:{tool,arguments:args}})
    let mediaId
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params,result} = JSON.parse(line)
      if (line.includes('signature=')) process.exit(2)
      if (method==='initialize') send({id,result:{}})
      if (method==='config/read') send({id,result:{config:{}}})
      if (method==='thread/start') {
        if (!['find_tools','run_tool'].every(name=>params.dynamicTools.some(t => t.name===name))) process.exit(3)
        send({id,result:{thread:{id:'mock'}}})
      }
      if (method==='turn/start') {
        send({id,result:{}})
        call('ext_0_narrate',{})
      }
      if (!result) return
      if (!result.success) return send({method:'turn/completed',params:{turn:{status:'failed',error:{message:id + ' ' + result.contentItems[0]?.text}}}})
      const data = JSON.parse(result.contentItems[0].text)
      if (id==='ext_0_narrate') {
        call.handle = data.mediaLinks[0].handle
        return call('find_tools',{query:'import_url, music_map, add_audio_track'})
      }
      if (id==='find_tools') {
        for (const name of ['import_url','music_map','add_audio_track'])
          if (!data.tools.some(t=>t.name===name)) process.exit(4)
        return call('run_tool',{name:'import_url',arguments:{handle:call.handle,name:'Opening'}})
      }
      if (id==='run_tool' && !mediaId) {
        mediaId = data.mediaId
        return call('run_tool',{name:'music_map',arguments:{mediaId}})
      }
      if (id==='run_tool' && !call.placed) {
        call.placed = true
        return call('run_tool',{name:'add_audio_track',arguments:{mediaId,start:0}})
      }
      if (id==='run_tool') send({method:'turn/completed',params:{turn:{status:'completed'}}})
    })
  `,
  )
  const tools = new Tools(store)
  assert.ok(!dynamicTools(true).some(({ name }) => name === 'import_url'))
  try {
    await assist(tools, 'Use @speech for the opening', signal, () => {}, {}, undefined, undefined, {
      mcp,
      guides: [],
      references: [],
    })
  } finally {
    await mcp.close()
  }
  assert.deepEqual(requests, [signed])
  const saved = new Store(root)
  assert.equal(saved.project.media[0].name, 'Opening.mp3')
  assert.equal(saved.project.timeline.clips[0].mediaId, saved.project.media[0].id)
  assert.equal(saved.project.timeline.clips[0].track, 'audio')
  assert.doesNotMatch(JSON.stringify(saved.snapshot), /example\.test|signature=|mediaLinks/)
})

test('actual content determines video and still formats, regardless of file suffix or MIME', async (t) => {
  const still = await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=96x64',
    '-frames:v',
    '1',
    '-f',
    'image2pipe',
    '-c:v',
    'png',
    'pipe:1',
  ])
  const movie = await readFile(join('assets', 'demo', 'Summit.mp4'))
  const { store } = await fixture(t, (url) => ({
    headers: { 'content-type': 'audio/mpeg' },
    body: [url.href === signed ? still : movie],
  }))
  const image = await downloadMedia(signed, store, t.signal, () => {})
  assert.equal(image.kind, 'image')
  assert.ok(image.poster && image.width === 96 && image.path.endsWith('.png'))
  const video = await downloadMedia(
    destination.replace('/object', '/track.mp3'),
    store,
    t.signal,
    () => {},
  )
  assert.equal(video.kind, 'video')
  assert.ok(video.poster && video.duration > 0 && video.path.endsWith('.mp4'))
})

test('changing projects during a download discards the file and generated poster', async (t) => {
  const video = await readFile(join('assets', 'demo', 'Summit.mp4'))
  const { store, files } = await fixture(t, () => ({ body: [video] }))
  const cache = store.cache
  await assert.rejects(
    downloadMedia(signed, store, t.signal, () => store.create('Another project')),
    /project changed/,
  )
  assert.deepEqual(await files(), [])
  assert.deepEqual(await readdir(cache), [])
})

test('rejects credentials, local addresses, unsafe redirects and mixed DNS before sending a request', async (t) => {
  const { store, files, requests, resolutions } = await fixture(t, (url) => ({
    status: 302,
    headers: {
      location: url.href === signed ? 'https://mixed.example.test/audio' : 'http://other.example.test/',
    },
  }))
  for (const link of [
    'file:///x.wav',
    'http://files.example.test',
    'https://name:token@files.example.test',
    'https://127.1',
    'https://0x7f000001',
    'https://169.254.169.254',
    'https://[::1]',
    'https://[::ffff:192.168.0.1]',
    'https://[fc00::1]',
    'https://[64:ff9b::7f00:1]',
    signed,
    destination,
  ]) {
    await assert.rejects(
      downloadMedia(link, store, t.signal, () => {}),
      /public HTTPS/,
    )
  }
  assert.deepEqual(requests, [signed, destination])
  assert.deepEqual(resolutions, ['results.example.test', 'mixed.example.test', 'files.example.test'])
  assert.deepEqual(await files(), [])
})

test('bad status, oversized, incomplete, cancelled and playlist responses leave no media or signed links', async (t) => {
  const { store, files } = await fixture(t, (url) => {
    switch (url.pathname) {
      case '/expired':
        return { status: 403 }
      case '/large':
        return { headers: { 'content-length': String(8 * 1024 ** 3 + 1) } }
      case '/playlist':
        return { body: [Buffer.from('ffconcat version 1.0\nfile ' + signed + '\n')] }
      default:
        return { headers: { 'content-length': '100' }, body: [Buffer.alloc(50)] }
    }
  })
  for (const [path, message] of [
    ['/expired', /expired/],
    ['/large', /8 GiB/],
    ['/partial', /incomplete/],
    ['/playlist', /supported audio/],
  ] as const) {
    const url = signed.replace('/get', path)
    await assert.rejects(
      downloadMedia(url, store, t.signal, () => {}),
      (error: Error) => {
        assert.match(error.message, message)
        assert.doesNotMatch(error.message, /signature|example\.test/)
        return true
      },
    )
  }
  const controller = new AbortController()
  await assert.rejects(
    downloadMedia(signed, store, controller.signal, () => controller.abort()),
    {
      name: 'AbortError',
    },
  )
  assert.deepEqual(await files(), [])
})

test('only sign-in challenges request a replacement', async (t) => {
  const { store } = await fixture(t, (url) =>
    url.pathname === '/challenge'
      ? { status: 403, headers: { 'www-authenticate': 'Bearer' } }
      : { status: 503 },
  )
  const download = (path: string) => downloadMedia(new URL(path, signed).href, store, t.signal, () => {})
  await assert.rejects(download('/challenge'), MediaSignInRequired)
  await assert.rejects(
    download('/unavailable'),
    (error) => error instanceof Error && !(error instanceof MediaSignInRequired),
  )
})

test('Codex resumes the same import after a public reply and rejects stopped or stale replies', async (t) => {
  const audio = await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=d=0.5',
    '-f',
    'mp3',
    'pipe:1',
  ])
  const { store, requests } = await fixture(t, (url) =>
    url.href === signed ? { status: 401 } : { body: [audio] },
  )
  const events = new EventEmitter()
  const controller = new Controller(store, {
    isDestroyed: () => false,
    webContents: {
      send(_channel: string, event: Event) {
        if (event.type === 'progress' && event.value?.mediaLink)
          events.emit('link', event.value.mediaLink.id)
      },
    },
  } as BrowserWindow)
  const previous = process.env.CUTLINE_CODEX
  t.after(() => {
    controller.dispose()
    if (previous === undefined) delete process.env.CUTLINE_CODEX
    else process.env.CUTLINE_CODEX = previous
  })
  process.env.CUTLINE_CODEX = process.execPath
  const dir = join(store.root, 'assistant')
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'app-server'),
    `
    const send = packet => console.log(JSON.stringify(packet))
    const call = (id,tool,args) => send({id,method:'item/tool/call',params:{tool,arguments:args}})
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,result} = JSON.parse(line)
      if (line.includes('token=b')) process.exit(3)
      if (id === undefined) return
      const reply = result => send({id,result})
      if (method === 'config/read') return reply({config:{}})
      if (method === 'thread/start') return reply({thread:{id:'thread'}})
      if (method === 'turn/start') {
        reply({turn:{id:'edit'}})
        return call('find','find_tools',{query:'import_url'})
      }
      if (id === 'find') return call('import','run_tool',{name:'import_url',arguments:{url:${JSON.stringify(signed)},name:'Intro'}})
      if (id === 'import') {
        if (!result.success || !JSON.parse(result.contentItems[0].text).mediaId) process.exit(4)
        send({method:'item/completed',params:{item:{type:'agentMessage',text:'Imported'}}})
        return send({method:'turn/completed',params:{turn:{status:'completed'}}})
      }
      reply({})
    })
  `,
  )
  await controller.command('host_access', { mode: 'ask' })
  async function start() {
    const prompt = once(events, 'link')
    const turn = controller.command('assist', { prompt: 'Import ' + signed })
    const [id] = await Promise.race([prompt, turn.then(() => assert.fail(store.messages.at(-1)?.text))])
    return { id, turn }
  }
  const stopped = await start()
  await controller.command('cancel', {})
  await stopped.turn
  const answer = (id: string) => controller.command('answer_media_link', { id, url: destination })
  await assert.rejects(answer(stopped.id))
  const next = await start()
  await assert.rejects(answer(stopped.id))
  await answer(next.id)
  await next.turn
  assert.deepEqual(requests, [signed, signed, destination])
  assert.equal(store.messages.at(-1)?.text, 'Imported')
  assert.deepEqual(
    store.project.media.map((m) => m.name),
    ['Intro.mp3'],
  )
  assert.doesNotMatch(JSON.stringify(store.snapshot), /token=b/)
})

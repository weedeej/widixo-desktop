import assert from 'node:assert/strict'
import childProcess, { type SpawnOptions } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { run } from './process'
import { Production } from './production'
import { Store } from './store'
import { Dependencies } from './dependencies/manager'
import { dynamicTools, Tools } from './tools'
import {
  convertYoutube,
  importYoutube,
  searchYoutube,
  youtubeArgs,
  youtubeId,
  youtubeInput,
  youtubeSearchInput,
} from './youtube'

const id = 'Abc_12-xyZ9'
const url = 'https://www.youtube.com/watch?v=' + id

async function localDownloader(root: string, signal: AbortSignal) {
  const path = join(root, 'yt-dlp.exe')
  await writeFile(path, 'offline fixture')
  await new Dependencies(root).select('yt-dlp', path, signal)
}

test('only a single canonical YouTube video URL reaches the downloader', () => {
  for (const value of [
    url + '&list=ignored&t=61&index=4',
    'https://youtu.be/' + id + '?si=ignored',
    'http://m.youtube.com/shorts/' + id + '/',
    'https://www.youtube-nocookie.com/embed/' + id,
    'https://music.youtube.com/watch?v=' + id,
    'https://youtube.com/live/' + id + '#ignored',
  ]) {
    assert.equal(youtubeId(value), id)
    const args = youtubeArgs(youtubeInput.parse({ url: value }))
    assert.deepEqual(args.slice(-2), ['--', url])
    assert.ok(!args.join(' ').includes('ignored'))
  }
  for (const value of [
    id,
    'https://youtube.com.example/watch?v=' + id,
    'https://example.com@youtube.com/watch?v=' + id,
    'https://www.youtube.com:8090/watch?v=' + id,
    'file://youtube.com/watch?v=' + id,
    'https://youtube.com/playlist?list=' + id,
    'https://youtube.com/redirect?q=' + encodeURIComponent(url),
    'https://youtu.be/' + id + '/another',
    'https://youtu.be/' + id.slice(1),
    url + '%26list%3Dextra',
  ])
    assert.throws(() => youtubeId(value), /YouTube/, value)
})

test('YouTube format, quality and time range options are constrained', () => {
  const input = youtubeInput.parse({ url: '  ' + url + '  ' })
  assert.deepEqual(input, { url, format: 'mp4', maxHeight: 1080 })
  for (const invalid of [
    { format: 'exe' },
    { maxHeight: 777 },
    { start: -1 },
    { end: 0 },
    { end: 86401 },
    { output: '../elsewhere' },
    { cookies: 'profile' },
  ])
    assert.equal(youtubeInput.safeParse({ url, ...invalid }).success, false)
  for (const end of [1, 2]) assert.throws(() => youtubeArgs({ ...input, start: 2, end }), /after start/)

  const full = youtubeArgs({ ...input, maxHeight: 720 })
  for (const flag of ['--ignore-config', '--no-plugin-dirs', '--no-playlist'])
    assert.ok(full.includes(flag))
  assert.match(full[full.indexOf('-f') + 1], /720/)
  assert.ok(!full.includes('--download-sections'))
  for (const [range, expected] of [
    [{ start: 1.5, end: 8 }, '*1.5-8'],
    [{ start: 5 }, '*5-inf'],
    [{ end: 2.25 }, '*0-2.25'],
  ] as const) {
    const args = youtubeArgs({ ...input, format: 'wav', ...range })
    assert.equal(args[args.indexOf('--download-sections') + 1], expected)
    assert.equal(args[args.indexOf('-f') + 1], 'ba/b')
  }
})

test('YouTube search accepts only public keywords and a bounded result count in editing turns', async (t) => {
  const tool = dynamicTools().find((entry) => entry.name === 'search_youtube')
  assert.deepEqual(Object.keys(tool?.inputSchema.properties ?? {}).sort(), ['limit', 'query'])
  assert.ok(!dynamicTools(true).some((entry) => entry.name === 'search_youtube'))
  assert.deepEqual(youtubeSearchInput.parse({ query: ' film ' }), { query: 'film', limit: 5 })
  for (const query of ['', '  ', 'one\n--exec', 'x\0y', 'a'.repeat(301)])
    await assert.rejects(searchYoutube({ query }, t.signal, ''), { name: 'ZodError' })
  for (const limit of [0, -1, 1.1, 13, Infinity])
    await assert.rejects(searchYoutube({ query: 'film', limit }, t.signal, ''), { name: 'ZodError' })
  for (const extra of [
    { source: 'chrome' },
    { source: 'chatgpt' },
    { cookies: 'profile' },
    { code: 'x' },
  ])
    await assert.rejects(searchYoutube({ query: 'film', ...extra }, t.signal, ''), { name: 'ZodError' })
  await assert.rejects(searchYoutube({ query: 'film' }, AbortSignal.abort(), ''), { name: 'AbortError' })
})

test('Assistant searches with yt-dlp alone and returns unique links without importing media', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cutline-search-'))
  await localDownloader(root, t.signal)
  const store = new Store(join(root, 'projects'))
  const tools = new Tools(store)
  t.after(async () => {
    await tools.workshop?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const spawn = childProcess.spawn
  const term = '--exec "shell" & vacations 🌊'
  const command = { tool: 'search_youtube', args: { query: '  ' + term + '  ', limit: 2 } }
  store.configure({ linked: true })
  await assert.rejects(tools.execute(command, t.signal), /active editing assistant/)
  tools.startAgent()
  const entry = { id, ie_key: 'Youtube', title: 'Short\nfilm', channel: 'Studio', duration: 301.25 }
  const raw = [
    { ...entry, ie_key: 'YoutubeTab' },
    { ...entry, id: 'xyz&cookie=' },
    { ...entry, live_status: 'is_live' },
    { ...entry, availability: 'private' },
    { ...entry, title: '   ' },
    { ...entry, url: 'https://example.net', description: 'irrelevant' },
    { ...entry, title: 'Duplicate' },
    { id: 'zz-12345678', ie_key: 'Youtube', title: 'a'.repeat(500), uploader: 'b'.repeat(500) },
    { ...entry, id: 'zz-87654321' },
  ]
    .map((item) => JSON.stringify(item))
    .join('\r\n')
  const intercept = t.mock.method(
    childProcess,
    'spawn',
    (command: string, args: string[], options: SpawnOptions) => {
      assert.equal(basename(command), 'yt-dlp.exe')
      assert.deepEqual(args.slice(-2), ['--', 'ytsearch2:' + term])
      for (const flag of [
        '--simulate',
        '--flat-playlist',
        '--no-plugin-dirs',
        '--no-cache-dir',
        '--ignore-config',
      ])
        assert.ok(args.includes(flag))
      assert.ok(!args.slice(0, -1).some((arg) => /cookie|browser|--exec|--output/i.test(arg)))
      return spawn(
        process.execPath,
        ['-e', 'process.stdout.write(process.argv[1])', 'invalid\n' + raw],
        options,
      )
    },
  )
  syncBuiltinESMExports()
  t.after(() => {
    intercept.mock.restore()
    syncBuiltinESMExports()
  })
  const { data } = await tools.execute(command, t.signal)
  assert.equal(intercept.mock.callCount(), 1)
  assert.deepEqual(data, {
    source: 'yt-dlp',
    activity: 'yt-dlp · 2 results',
    videos: [
      { title: 'Short film', url, channel: 'Studio', duration: 301.25 },
      {
        title: 'a'.repeat(240),
        url: 'https://www.youtube.com/watch?v=zz-12345678',
        channel: 'b'.repeat(120),
        duration: null,
      },
    ],
  })
  assert.equal(store.project.media.length, 0)
})

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'cutline youtube '))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  const source = join(root, 'tiny.mkv')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=96x64:rate=12:duration=0.5',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=44100:duration=0.5',
    '-c:v',
    'ffv1',
    '-c:a',
    'pcm_s16le',
    source,
  ])
  return { root, source }
}

test(
  'Stop terminates the Windows downloader and its child processes',
  { skip: process.platform !== 'win32', timeout: 15000 },
  async () => {
    const abort = new AbortController()
    let nested = 0
    const launcher =
      "require('node:child_process').spawn(process.execPath, ['-e', 'console.log(process.pid);setTimeout(()=>{},10000)'], {stdio:'inherit', windowsHide:true})"
    await assert.rejects(
      run(process.execPath, ['-e', launcher], {
        signal: abort.signal,
        stopChildren: true,
        onData: (data) => {
          nested = Number(data.toString().trim())
          abort.abort()
        },
      }),
      { name: 'AbortError' },
    )
    assert.ok(nested > 0)
    assert.throws(() => process.kill(nested, 0), { code: 'ESRCH' })
  },
)

test('local conversion creates audio-only MP3, M4A and WAV files at 48 kHz', async (t) => {
  const { root, source } = await fixture(t)
  const codecs = { mp3: 'mp3', m4a: 'aac', wav: 'pcm_s16le' }
  for (const format of ['mp3', 'm4a', 'wav'] as const) {
    const output = join(root, 'converted.' + format)
    await convertYoutube(source, output, format, t.signal)
    const result = await run('ffprobe', [
      '-v',
      'error',
      '-of',
      'json',
      '-show_entries',
      'stream=codec_name,sample_rate',
      output,
    ])
    assert.deepEqual(JSON.parse(result.toString()).streams, [
      { codec_name: codecs[format], sample_rate: '48000' },
    ])
  }
})

test('offline YouTube import registers converted video and cleans transfers on success and cancellation', async (t) => {
  // Replace only the network process. Keep binary verification, FFmpeg,
  // probing, thumbnails, waveform generation and project persistence real.
  const spawn = childProcess.spawn
  let downloads = 0
  const intercept = t.mock.method(
    childProcess,
    'spawn',
    (command: string, args: string[], options: SpawnOptions) => {
      if (command === 'ffmpeg' || command === 'ffprobe') return spawn(command, args, options)
      assert.equal(basename(command), 'yt-dlp.exe')
      assert.equal(args.at(-1), url)
      downloads++
      return spawn(
        process.execPath,
        [
          '-e',
          'require("node:fs").copyFileSync(process.argv[1], "source.mkv"); console.log(JSON.stringify("Test: clip"))',
          source,
        ],
        options,
      )
    },
  )
  syncBuiltinESMExports()
  t.after(() => {
    intercept.mock.restore()
    syncBuiltinESMExports()
  })
  const { root, source } = await fixture(t)
  await localDownloader(root, t.signal)
  assert.ok(intercept.mock.callCount(), 'Verify the subprocess interceptor before importing')
  const store = new Store(join(root, 'projects'))
  const production = new Production(store)
  const input = youtubeInput.parse({ url })
  const progress: number[] = []
  const { data } = await importYoutube(production, input, t.signal, (n) => progress.push(n))
  assert.equal(downloads, 1)
  assert.equal(progress.at(-1), 1)
  assert.equal(data.kind, 'video')
  assert.equal(data.hasAudio, true)
  assert.equal(data.width, 96)
  assert.equal(data.height, 64)
  assert.ok(data.duration > 0.4 && data.duration < 0.7)
  assert.match(data.name, /^Test\s+clip\.mp4$/)
  const [media] = store.project.media
  assert.equal(media.id, data.mediaId)
  assert.ok(media.poster && media.waveform?.length)
  assert.equal(store.project.timeline.clips.length, 0)
  assert.deepEqual(await readdir(dirname(media.path)), [basename(media.path)])
  const abort = new AbortController()
  await assert.rejects(
    importYoutube(production, input, abort.signal, (fraction) => {
      if (fraction >= 0.55) abort.abort()
    }),
    { name: 'AbortError' },
  )
  assert.equal(downloads, 2)
  assert.deepEqual(await readdir(dirname(media.path)), [basename(media.path)])
  assert.deepEqual(
    new Store(store.root).project.media.map((m) => m.id),
    [media.id],
  )
})

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { addDemo } from '../media'
import { Store } from '../store'
import { WindowsMedia } from './media'

async function profile(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'Widixo media tools '))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return root
}

test('installed media tools stay usable offline without provisioning replacements', async (t) => {
  const root = await profile(t)
  const folder = join(root, 'existing tools')
  await mkdir(folder)
  const files = ['ffmpeg', 'ffprobe'] as const
  for (const name of files) await writeFile(join(folder, name + '.exe'), 'installed')
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('offline')
  })
  const tools = new WindowsMedia(root, folder)
  await tools.prepare(t.signal)
  for (const name of files) assert.equal(tools.executable(name), join(folder, name + '.exe'))
  assert.deepEqual(await readdir(root), ['existing tools'])
})

test('an invalid media download leaves no executable, and a subsequent operation can retry', async (t) => {
  const root = await profile(t)
  const tools = new WindowsMedia(root, '')
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('damaged zip'))
  await assert.rejects(tools.prepare(t.signal), /FFmpeg and FFprobe/)
  await assert.rejects(tools.prepare(t.signal), /FFmpeg and FFprobe/)
  assert.equal(fetch.mock.callCount(), 2)
  assert.equal(tools.executable('ffprobe'), undefined)
  assert.equal(tools.executable('ffmpeg'), undefined)
  const files = await readdir(root, { recursive: true, withFileTypes: true })
  assert.equal(
    files.some((entry) => entry.isFile()),
    false,
  )
})

test('cancelling an import stops waiting without interrupting concurrent media preparation', async (t) => {
  const root = await profile(t)
  const tools = new WindowsMedia(root, '')
  const abort = new AbortController()
  let finish!: (response: Response) => void
  const download = new Promise<Response>((resolve) => {
    finish = resolve
  })
  const fetch = t.mock.method(globalThis, 'fetch', () => {
    abort.abort()
    return download
  })
  const setup = tools.prepare()
  await assert.rejects(tools.prepare(abort.signal), { name: 'AbortError' })
  finish(new Response('', { status: 404 }))
  await assert.rejects(setup, /FFmpeg and FFprobe/)
  assert.equal(fetch.mock.callCount(), 1)
})

test('background demo preparation never replaces a project edited during first launch', async (t) => {
  const root = await profile(t)
  const store = new Store(join(root, 'projects'))
  const demo = addDemo(store, join(__dirname, '../../../assets/demo'))
  store.rename('My first edit')
  await demo
  assert.equal(store.project.name, 'My first edit')
  assert.deepEqual(store.project.media, [])
  assert.deepEqual(store.project.timeline.clips, [])
})

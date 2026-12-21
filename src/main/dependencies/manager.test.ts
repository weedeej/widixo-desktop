import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Dependencies } from './manager'

const body = 'official-release'
const file = {
  filename: 'yt-dlp.exe',
  version: '1',
  url: 'https://example.invalid/yt-dlp.exe',
  sha256: createHash('sha256').update(body).digest('hex'),
  size: body.length,
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'managed-downloader-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const deps = new Dependencies(root, () => file)
  return { root, deps, dir: join(root, 'tools', 'yt-dlp', file.version) }
}

test('first use installs a pinned release, reuses it and repairs an altered executable', async (t) => {
  const { deps, dir } = await fixture(t)
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, file.url)
    return new Response(body)
  })
  assert.equal(await deps.selected('yt-dlp'), '')
  assert.equal(fetch.mock.callCount(), 0)
  const target = await deps.ensure('yt-dlp', t.signal)
  assert.equal(target, join(dir, 'yt-dlp.exe'))
  assert.equal(await deps.ensure('yt-dlp', t.signal), target)
  assert.equal(fetch.mock.callCount(), 1)
  await writeFile(target, 'X' + body.slice(1))
  assert.equal(await deps.ensure('yt-dlp', t.signal), target)
  assert.equal(await readFile(target, 'utf8'), body)
  assert.equal(fetch.mock.callCount(), 2)
  assert.deepEqual(await readdir(dir), ['yt-dlp.exe'])
})

test('failed, oversized, truncated and mismatched releases never leave an executable or a partial', async (t) => {
  const { deps, dir } = await fixture(t)
  const failures = [
    new Response('', { status: 404 }),
    new Response(body + '!'),
    new Response('short'),
    new Response('X' + body.slice(1)),
  ]
  t.mock.method(globalThis, 'fetch', async () => failures.shift())
  while (failures.length) {
    await assert.rejects(deps.ensure('yt-dlp', t.signal), /download and verify/)
    assert.deepEqual(await readdir(dir), [])
  }
})

test('cancellation during a managed download removes temporary files', async (t) => {
  const { deps, dir } = await fixture(t)
  const abort = new AbortController()
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    assert.ok(options.signal)
    abort.abort()
    assert.equal(options.signal.aborted, true)
    return new Response(body)
  })
  await assert.rejects(deps.ensure('yt-dlp', abort.signal), { name: 'AbortError' })
  assert.deepEqual(await readdir(dir), [])
})

test('an explicit local selection survives restart and must be reselected if updated', async (t) => {
  const { deps, root } = await fixture(t)
  const target = join(root, 'installed.exe')
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(body))
  await writeFile(target, 'local')
  await deps.select('yt-dlp', target, t.signal)
  const restarted = new Dependencies(root, () => file)
  assert.equal(await restarted.selected('yt-dlp'), target)
  assert.equal(await restarted.ensure('yt-dlp', t.signal), target)
  await writeFile(target, 'other')
  await assert.rejects(restarted.ensure('yt-dlp', t.signal), /changed or is missing/)
  assert.equal(fetch.mock.callCount(), 0)
  await restarted.select('yt-dlp', undefined, t.signal)
  assert.notEqual(await deps.ensure('yt-dlp', t.signal), target)
  assert.equal(fetch.mock.callCount(), 1)
})

test('Setup prepares a shared offline downloader and keeps account selections separate', async (t) => {
  const { deps, root } = await fixture(t)
  const guest = join(root, 'guest.exe')
  await writeFile(guest, 'guest selection')
  await deps.select('yt-dlp', guest, t.signal)
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(body))
  const managed = await deps.prepare('yt-dlp', t.signal)
  assert.equal(await readFile(managed, 'utf8'), body)
  fetch.mock.mockImplementation(async () => {
    throw new Error('network unavailable')
  })
  const signedIn = new Dependencies(join(root, 'account'), () => file, root)
  assert.equal(await signedIn.ensure('yt-dlp', t.signal), managed)
  assert.equal(await deps.ensure('yt-dlp', t.signal), guest)
  await deps.select('yt-dlp', undefined, t.signal)
  assert.equal(await deps.ensure('yt-dlp', t.signal), managed)
})

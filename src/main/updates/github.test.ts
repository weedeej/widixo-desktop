import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { GitHubUpdates } from './github'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const api = 'https://api.github.com/repos/weedeej/widixo-desktop/releases/latest'
const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/test'
const current = '0.10.9'
const version = '0.10.10'
const names = [
  'Widixo-Standard-Setup-0.10.10.exe',
  'Widixo-Local-Setup-0.10.10.exe',
  'Widixo-Standard-Portable-0.10.10.zip',
  'Widixo-Local-Portable-0.10.10.zip',
]
const content = (name: string) => 'test bytes for ' + name
function release(files = names) {
  const entries = files.map((name) => ({
    name,
    size: content(name).length,
    sha256: createHash('sha256').update(content(name)).digest('hex'),
  }))
  const bytes = Buffer.from(JSON.stringify({ schema: 1, version, files: entries }))
  const signed = JSON.stringify({
    payload: bytes.toString('base64'),
    signature: sign('sha256', bytes, privateKey).toString('base64'),
  })
  return {
    tag_name: 'v' + version,
    draft: false,
    prerelease: false,
    body: 'Changes\n\n<!-- widixo-update:' + signed + ' -->\n',
    assets: entries.map(({ name, size, sha256 }) => ({
      name,
      size,
      digest: 'sha256:' + sha256,
      state: 'uploaded',
      browser_download_url:
        'https://github.com/weedeej/widixo-desktop/releases/download/v' + version + '/' + name,
    })),
  }
}

test('each Windows distribution offers only its signed GitHub asset and downloads it on request', async (t) => {
  const data = release()
  const root = await mkdtemp(join(tmpdir(), 'Widixo download '))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const asset of data.assets) {
    let downloads = 0
    const feed = new GitHubUpdates(
      current,
      asset.name.includes('Standard') ? 'Standard' : 'Local',
      asset.name.endsWith('.exe') ? 'Setup' : 'Portable',
      publicKey,
      async (url, init) => {
        assert.equal(init.credentials, 'omit')
        assert.equal(new Headers(init.headers).has('authorization'), false)
        if (url === api) return Response.json(data)
        if (url === cdn) {
          assert.equal(init.redirect, 'error')
          return new Response(content(asset.name))
        }
        assert.equal(url, asset.browser_download_url)
        assert.equal(init.redirect, 'manual')
        downloads++
        return Response.redirect(cdn)
      },
    )
    assert.deepEqual(await feed.check(), {
      current,
      state: 'available',
      latest: version,
      bytes: asset.size,
    })
    assert.equal(downloads, 0)
    const progress: number[] = []
    const file = await feed.download(version, root, t.signal, (n) => progress.push(n))
    assert.equal(downloads, 1)
    assert.equal(basename(file), asset.name)
    assert.equal(await readFile(file, 'utf8'), content(asset.name))
    assert.equal(progress.at(-1), 1)
  }
})

test('old unsigned releases are current, automatic checks share results, manual checks refresh', async () => {
  let calls = 0
  const feed = new GitHubUpdates(current, 'Local', 'Setup', publicKey, async () => {
    calls++
    const result = calls === 1 ? { tag_name: 'v' + current, draft: false, prerelease: false } : release()
    return Response.json(result, { headers: { 'cache-control': 'public, max-age=60' } })
  })
  const replies = await Promise.all([feed.check(), feed.check()])
  for (const status of [...replies, await feed.check()]) assert.equal(status.state, 'current')
  assert.equal(calls, 1)
  assert.equal((await feed.check(true)).state, 'available')
  const old = new GitHubUpdates('0.11.0', 'Standard', 'Portable', publicKey, async () =>
    Response.json({ ...release(), body: null }),
  )
  assert.deepEqual(await old.check(), { current: '0.11.0', state: 'current' })
})

test('an untrusted or incomplete release never produces an update notification', async () => {
  const data = release()
  const [first, ...others] = data.assets
  const invalid = [
    { draft: true },
    { prerelease: true },
    { tag_name: 'v0.10.10-rc' },
    { tag_name: 'v0.10.11' },
    { body: '' },
    { body: data.body + data.body },
    { body: data.body.replace('"signature":"', '"signature":"AAAA') },
    release([names[0], names[1], names[2], 'other.zip']),
    { assets: others },
    { assets: [...data.assets, first] },
    ...[
      { size: first.size + 1 },
      { digest: 'sha256:' + '0'.repeat(64) },
      { state: 'open' },
      { browser_download_url: 'https://example.org/installer.exe' },
    ].map((change) => ({ assets: [{ ...first, ...change }, ...others] })),
  ]
  for (const change of invalid) {
    const feed = new GitHubUpdates(current, 'Standard', 'Setup', publicKey, async () =>
      Response.json({ ...data, ...change }),
    )
    await assert.rejects(feed.check(), /could not be verified/)
  }
})

test('declines changed versions, off-site redirects and corrupted downloads without leaving partial files', async (t) => {
  const data = release()
  const first = data.assets[0]
  const root = await mkdtemp(join(tmpdir(), 'Widixo invalid download '))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const reply of [
    Response.redirect('https://example.org/installer.exe'),
    Response.redirect(cdn.replace('https:', 'http:')),
    new Response('short'),
    new Response('x'.repeat(first.size)),
    new Response('x'.repeat(first.size + 1)),
    new Response(content(first.name), { headers: { 'content-length': '1' } }),
  ]) {
    const urls: string[] = []
    const feed = new GitHubUpdates(current, 'Standard', 'Setup', publicKey, async (url) => {
      if (url === api) return Response.json(data)
      urls.push(url)
      return reply
    })
    await assert.rejects(
      feed.download('0.10.11', root, t.signal, () => {}),
      /available version changed/,
    )
    await assert.rejects(feed.download(version, root, t.signal, () => {}))
    assert.deepEqual(urls, [first.browser_download_url])
    assert.deepEqual(await readdir(root), [])
  }
})

test('stopping an active download removes partial bytes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'Widixo cancelled download '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const controller = new AbortController()
  const feed = new GitHubUpdates(current, 'Standard', 'Setup', publicKey, async (url) =>
    url === api ? Response.json(release()) : new Response('partial bytes'),
  )
  await assert.rejects(
    feed.download(version, root, controller.signal, () => controller.abort()),
    { name: 'AbortError' },
  )
  assert.deepEqual(await readdir(root), [])
})

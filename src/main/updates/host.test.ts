import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { GitHubUpdates } from './github'
import { CompanionHostUpdates } from './host'
import { signedHostName } from './manifests'

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const repo = 'weedeej/widixo-companion'
const api = 'https://api.github.com/repos/' + repo + '/releases/latest'
const current = '0.11.4'
const version = '0.11.6'

function signed(body: unknown) {
  const bytes = Buffer.from(JSON.stringify(body))
  return JSON.stringify({
    payload: bytes.toString('base64'),
    signature: sign('sha256', bytes, privateKey).toString('base64'),
  })
}
function describe(bytes: Buffer) {
  return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}
async function host(dir: string, version: string) {
  const files = [{ path: signedHostName, ...describe(Buffer.from(version)) }]
  const root = join(dir, 'versions', version)
  await mkdir(root, { recursive: true })
  await writeFile(join(root, signedHostName), version)
  await writeFile(join(dir, 'cutline-update.json'), signed({ schema: 1, version, files }))
}
async function installation(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'Widixo kit test '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'installed')
  await host(home, current)
  await host(root, '0.11.5')
  return { home, root }
}
function release(bytes: Buffer, name = 'Widixo-Companion-Kit-' + version + '.zip') {
  const file = { name, ...describe(bytes) }
  const url = 'https://github.com/' + repo + '/releases/download/v' + version + '/' + name
  const manifest = signed({ schema: 1, version, files: [file] })
  return {
    tag_name: 'v' + version,
    draft: false,
    prerelease: false,
    body: '<!-- widixo-update:' + manifest + ' -->',
    assets: [
      {
        name,
        state: 'uploaded',
        size: file.size,
        digest: 'sha256:' + file.sha256,
        browser_download_url: url,
      },
    ],
  }
}

test('a packaged host jumps directly to the latest signed kit over a local intermediate release', async (t) => {
  const { home, root } = await installation(t)
  const name = 'Widixo-Host-' + version
  await host(join(root, name), version)
  const zip = join(root, 'kit.zip')
  execFileSync('tar.exe', ['-acf', zip, '-C', root, name], { windowsHide: true })
  const bytes = await readFile(zip)
  const data = release(bytes)
  const remote = new GitHubUpdates(current, 'Standard', 'Kit', publicKey, async (url, init) => {
    assert.equal(init.credentials, 'omit')
    if (url === api) return Response.json(data)
    assert.equal(url, data.assets[0].browser_download_url)
    return new Response(new Uint8Array(bytes))
  })
  const updates = new CompanionHostUpdates(home, current, publicKey, remote)
  const status = await updates.check()
  assert.equal(status.state, 'available')
  assert.equal(status.latest, version)
  assert.equal(await updates.stage(version, t.signal, () => {}), version)
  assert.deepEqual((await readdir(join(home, 'versions'))).sort(), [current, version])
  for (const v of [current, version])
    assert.equal(await readFile(join(home, 'versions', v, signedHostName), 'utf8'), v)
})

test('offline and explicitly chosen signed folders can update a host, invalid GitHub releases cannot', async (t) => {
  const { home, root } = await installation(t)
  const wrongName = release(Buffer.from('kit'), 'other.zip')
  const remote = new GitHubUpdates(current, 'Standard', 'Kit', publicKey, async () =>
    Response.json(wrongName),
  )
  const updates = new CompanionHostUpdates(home, current, publicKey, remote)
  assert.equal((await updates.check()).state, 'invalid')
  const manual = await updates.choose(root)
  assert.equal(manual.state, 'available')
  assert.equal(manual.latest, '0.11.5')
  const offline = new GitHubUpdates(current, 'Standard', 'Kit', publicKey, async () => Response.error())
  const fallback = new CompanionHostUpdates(home, current, publicKey, offline)
  assert.deepEqual(await fallback.check(), manual)
  assert.equal(await fallback.stage(manual.latest, t.signal, () => {}), manual.latest)
})

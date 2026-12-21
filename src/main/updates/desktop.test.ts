import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { DesktopUpdates, confirmStartup, installRoot, launcherPath } from './desktop'
import { signedHostName } from './manifests'
import { legacyProduct } from '../user-data'
import { updateServer } from '../companion/updates'
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
function signed(info: unknown) {
  const payload = Buffer.from(JSON.stringify(info))
  return JSON.stringify({
    payload: payload.toString('base64'),
    signature: sign('sha256', payload, privateKey).toString('base64'),
  })
}
function describe(path: string, contents: string) {
  return {
    path,
    sha256: createHash('sha256').update(contents).digest('hex'),
    size: Buffer.byteLength(contents),
  }
}
const exe = describe(signedHostName, 'editor')
const project = describe('resources/edit.js', 'new')
const manifest = signed({ schema: 1, version: '0.6.10', files: [exe, project] })

test('a signed release reuses unchanged local components and waits for a successful editor launch', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'Widixo update '))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const home = join(root, legacyProduct + '-Desktop')
  const old = join(home, 'versions', '0.6.9')
  await mkdir(old, { recursive: true })
  await writeFile(join(home, signedHostName), 'legacy launcher')
  assert.equal(await launcherPath(home), join(home, signedHostName))
  await writeFile(join(home, 'Widixo.exe'), 'new launcher')
  assert.equal(await launcherPath(home), join(home, 'Widixo.exe'))
  await writeFile(join(old, signedHostName), 'editor')
  await writeFile(
    join(old, '.cutline-release.json'),
    signed({ schema: 1, version: '0.6.9', files: [exe] }),
  )
  const release = new DesktopUpdates(home, '0.6.9', publicKey)
  assert.equal((await release.check()).state, 'no-feed')
  const dir = join(root, 'Widixo-Host-0.6.10', 'versions', '0.6.10')
  await mkdir(join(dir, 'resources'), { recursive: true })
  // Do not even provide a usable copy of the unchanged executable in the feed.
  await writeFile(join(dir, signedHostName), '')
  await writeFile(join(dir, project.path), 'new')
  await writeFile(join(root, 'cutline-update.json'), manifest)
  assert.deepEqual(await release.check(), {
    state: 'available',
    current: '0.6.9',
    folder: root,
    latest: '0.6.10',
    bytes: 3,
  })
  const stops = new AbortController()
  await assert.rejects(release.stage('0.6.10', stops.signal, () => stops.abort()))
  assert.deepEqual(await readdir(join(home, 'versions')), ['0.6.9'])
  await release.stage('0.6.10', t.signal, () => {})
  const target = join(home, 'versions', '0.6.10')
  assert.equal(await readFile(join(target, signedHostName), 'utf8'), 'editor')
  assert.equal(await readFile(join(target, project.path), 'utf8'), 'new')
  assert.equal(await readFile(join(target, '.cutline-release.json'), 'utf8'), manifest)
  await assert.rejects(readFile(join(home, 'active.txt')))
  const env = { CUTLINE_INSTALL_DIR: home, CUTLINE_ACTIVE_VERSION: '0.6.10' }
  assert.equal(installRoot(join(target, signedHostName), '0.6.10', env), home)
  assert.equal(installRoot(join(old, signedHostName), '0.6.10', env), undefined)
  const boot = join(home, '.boot-' + 'a'.repeat(32))
  await confirmStartup(home, join(root, 'not-allowed'))
  await assert.rejects(readFile(join(root, 'not-allowed')))
  await confirmStartup(home, boot)
  assert.equal(await readFile(boot, 'utf8'), 'ready')
  const current = new DesktopUpdates(home, '0.6.10', publicKey)
  assert.equal((await current.check()).state, 'current')
  await assert.rejects(
    current.stage('0.6.10', t.signal, () => {}),
    /available version changed/,
  )
})
test('an invalid signature, traversal, downgrade or damaged file cannot replace an installation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'Widixo reject '))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const home = join(root, 'app')
  const folder = join(root, 'signed kit')
  const dir = join(folder, 'versions', '0.6.10')
  await mkdir(join(home, 'versions', '0.6.0'), { recursive: true })
  await mkdir(join(dir, 'resources'), { recursive: true })
  await writeFile(join(dir, signedHostName), 'editor')
  await writeFile(join(dir, project.path), 'bad')
  const feed = join(folder, 'cutline-update.json')
  const releases = new DesktopUpdates(home, '0.6.0', publicKey)
  await writeFile(
    feed,
    JSON.stringify({ ...JSON.parse(manifest), signature: Buffer.from('tamper').toString('base64') }),
  )
  await assert.rejects(releases.choose(folder), /not signed/)
  for (const path of [
    '../file',
    'C:/Users/file',
    'a/../b',
    '/tmp/extra',
    'test:another',
    '.cutline-release.json',
    'a\\sub',
    legacyProduct + '.EXE',
  ]) {
    await writeFile(feed, signed({ schema: 1, version: '0.6.10', files: [exe, { ...project, path }] }))
    await assert.rejects(releases.choose(folder))
  }
  await writeFile(feed, signed({ schema: 1, version: '0.5.9', files: [exe] }))
  await releases.choose(folder)
  await assert.rejects(
    releases.stage('0.5.9', t.signal, () => {}),
    /available version changed/,
  )
  await writeFile(feed, manifest)
  await assert.rejects(
    releases.stage('0.6.10', t.signal, () => {}),
    /verification/,
  )
  assert.deepEqual(await readdir(join(home, 'versions')), ['0.6.0'])
})

test('phone delivery serves only signed interface digests and the advertised companion package', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'Widixo phone '))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const page = describe('index.html', 'Widixo')
  const apk = describe('companion.apk', 'package')
  await mkdir(join(root, 'ui'))
  await writeFile(join(root, 'ui', 'index.html'), 'Desktop')
  await mkdir(join(root, 'companion', 'ui'), { recursive: true })
  await writeFile(join(root, 'companion', 'ui', 'index.html'), 'Widixo')
  await writeFile(join(root, 'companion.apk'), 'package')
  await writeFile(join(root, 'web-key.der'), publicKey.export({ format: 'der', type: 'spki' }))
  const data = signed({
    schema: 1,
    revision: 60000,
    bridge: 1,
    version: '0.6.0',
    files: [page],
    apk: { versionCode: 8, version: '0.6.0', sha256: apk.sha256, size: apk.size },
  })
  await writeFile(join(root, 'companion-update.json'), data)
  const serve = updateServer(root)
  const server = createServer((req, res) => {
    void serve(req.url!, res, t.signal)
  })
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const request = (path: string) => fetch('http://127.0.0.1:' + address.port + '/updates/' + path)
  assert.equal(await (await request('manifest')).text(), data)
  assert.equal(await (await request('files/' + page.sha256)).text(), 'Widixo')
  assert.equal(await (await request('apk')).text(), 'package')
  for (const path of [
    'files/index.html',
    'files/' + apk.sha256,
    'files/web-key.der',
    'files/' + page.sha256 + '?path=private',
  ]) {
    assert.equal((await request(path)).status, 404)
  }
})

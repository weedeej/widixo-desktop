import assert from 'node:assert/strict'
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createServer, get } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { webIdentity } from './web-certificate'

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'cutline-cert-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  // The test keyring writes only an opaque handle to disk.
  const entries = new Map<string, string>()
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (plain: string) => {
      const id = randomBytes(16)
      entries.set(id.toString('hex'), plain)
      return id
    },
    decryptStringAsync: async (id: Buffer) => ({
      result: entries.get(id.toString('hex'))!,
      shouldReEncrypt: false,
    }),
  }
  return { dir, storage, entries }
}

test('the exported Widixo CA verifies its HTTPS listener and is never saved as a private key', async (t) => {
  const { dir, storage, entries } = await fixture(t)
  const identity = await webIdentity('127.0.0.1', dir, storage)
  assert.equal(identity.persisted, true)
  assert.deepEqual(await webIdentity('127.0.0.1', dir, storage), identity)
  const [file] = await readdir(dir)
  const handle = (await readFile(join(dir, file))).toString('hex')
  const saved = JSON.parse(entries.get(handle)!)
  assert.deepEqual(Object.keys(saved).sort(), ['ca', 'cert', 'key'])
  const leaf = new X509Certificate(identity.cert)
  const root = new X509Certificate(identity.ca)
  assert.equal(root.fingerprint256, identity.fingerprint)
  assert.equal(root.ca, true)
  assert.equal(root.checkPrivateKey(createPrivateKey(saved.key)), false)
  assert.equal(leaf.checkPrivateKey(createPrivateKey(saved.key)), true)
  assert.equal(leaf.checkHost('localhost'), 'localhost')
  assert.equal(leaf.ca, false)
  assert.deepEqual(leaf.keyUsage, ['1.3.6.1.5.5.7.3.1'])

  const server = createServer({ key: identity.key, cert: identity.cert }, (_, res) => res.end())
  t.after(() => {
    server.close()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const connect = (ca: string | string[], servername?: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      get(
        {
          host: '127.0.0.1',
          port: address.port,
          ca,
          agent: false,
          servername,
          rejectUnauthorized: true,
        },
        (res) => {
          res.resume()
          resolve(res.statusCode)
        },
      ).on('error', reject)
    })
  assert.equal(await connect(identity.ca), 200)
  assert.equal(await connect(identity.ca, 'localhost'), 200)
  await assert.rejects(connect([]), /certificate|issuer/i)
  await assert.rejects(connect(identity.ca, 'other.invalid'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
})

test('LAN certificates stay scoped to one IPv4 address and rotate on expiry', async (t) => {
  const { dir, storage } = await fixture(t)
  await assert.rejects(webIdentity('../127.0.0.1', dir, storage), /IPv4/)
  const original = await webIdentity('192.168.1.12', dir, storage)
  const leaf = new X509Certificate(original.cert)
  assert.equal(leaf.subjectAltName, 'IP Address:192.168.1.12')
  const other = await webIdentity('192.168.1.13', dir, storage)
  assert.notEqual(other.fingerprint, original.fingerprint)
  assert.equal((await webIdentity('192.168.1.12', dir, storage)).fingerprint, original.fingerprint)
  t.mock.method(Date, 'now', () => Date.parse(original.expires) + 1000)
  const renewed = await webIdentity('192.168.1.12', dir, storage)
  assert.notEqual(renewed.fingerprint, original.fingerprint)
  assert.equal(renewed.persisted, true)
  assert.ok(Date.parse(renewed.expires) > Date.now())
  assert.deepEqual(await webIdentity('192.168.1.12', dir, storage), renewed)
})

test('unavailable or insecure OS storage never writes plaintext or replaces an existing identity', async (t) => {
  const { dir, storage, entries } = await fixture(t)
  const ip = '127.0.0.1'
  const transient = await webIdentity(ip, dir, {
    ...storage,
    getSelectedStorageBackend: () => 'basic_text',
  })
  assert.equal(transient.persisted, false)
  assert.deepEqual(await readdir(dir), [])
  assert.equal(entries.size, 0)
  const original = await webIdentity(ip, dir, storage)
  const locked = await webIdentity(ip, dir, {
    ...storage,
    decryptStringAsync: async () => {
      throw new Error('Keychain locked')
    },
  })
  assert.equal(locked.persisted, false)
  assert.notEqual(locked.fingerprint, original.fingerprint)
  assert.deepEqual(await webIdentity(ip, dir, storage), original)
  assert.equal(entries.size, 1)
})

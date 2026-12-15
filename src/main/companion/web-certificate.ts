import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import { safeStorage } from 'electron'
import { md, pki } from 'node-forge'

export interface WebIdentity {
  key: string
  cert: string
  ca: string
  fingerprint: string
  expires: string
  persisted: boolean
}

type Chain = Pick<WebIdentity, 'key' | 'cert' | 'ca'>
type WebStorage = Pick<
  Electron.SafeStorage,
  'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync'
> &
  Partial<Pick<Electron.SafeStorage, 'getSelectedStorageBackend'>>

function keys() {
  return new Promise<pki.rsa.KeyPair>((resolve, reject) => {
    pki.rsa.generateKeyPair({ bits: 2048 }, (error, pair) => (error ? reject(error) : resolve(pair)))
  })
}

// The issuer signs exactly one server certificate. Only its public certificate
// leaves this function, so the saved server key cannot issue new identities.
async function issue(ip: string): Promise<Chain> {
  const [issuerKeys, serverKeys] = await Promise.all([keys(), keys()])
  const root = pki.createCertificate()
  const leaf = pki.createCertificate()
  const now = Date.now()
  for (const item of [root, leaf]) {
    item.serialNumber = '01' + randomBytes(16).toString('hex')
    item.validity.notBefore = new Date(now - 60 * 60 * 1000)
    item.validity.notAfter = new Date(now + 730 * 86400000)
  }
  const issuer = [{ name: 'commonName', value: 'Widixo ' + ip + ' ' + root.serialNumber.slice(-8) }]
  root.publicKey = issuerKeys.publicKey
  root.setSubject(issuer)
  root.setIssuer(issuer)
  root.setExtensions([
    { name: 'basicConstraints', critical: true, cA: true, pathLenConstraint: 0 },
    { name: 'keyUsage', critical: true, keyCertSign: true, cRLSign: true },
    { name: 'subjectKeyIdentifier' },
  ])
  root.sign(issuerKeys.privateKey, md.sha256.create())

  leaf.publicKey = serverKeys.publicKey
  leaf.setSubject([{ name: 'commonName', value: ip }])
  leaf.setIssuer(issuer)
  leaf.setExtensions([
    { name: 'basicConstraints', critical: true, cA: false },
    { name: 'keyUsage', critical: true, digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectKeyIdentifier' },
    { name: 'authorityKeyIdentifier', keyIdentifier: root.generateSubjectKeyIdentifier().getBytes() },
    {
      name: 'subjectAltName',
      altNames: [{ type: 7, ip }, ...(ip === '127.0.0.1' ? [{ type: 2, value: 'localhost' }] : [])],
    },
  ])
  leaf.sign(issuerKeys.privateKey, md.sha256.create())
  return {
    key: pki.privateKeyToPem(serverKeys.privateKey),
    cert: pki.certificateToPem(leaf),
    ca: pki.certificateToPem(root),
  }
}

function inspect({ key, cert, ca }: Chain, ip: string, persisted: boolean): WebIdentity | undefined {
  const leaf = new X509Certificate(cert)
  const root = new X509Certificate(ca)
  const now = Date.now()
  const expires = Math.min(Date.parse(leaf.validTo), Date.parse(root.validTo))
  if (
    !(now >= Date.parse(leaf.validFrom) && now >= Date.parse(root.validFrom) && now < expires) ||
    leaf.ca ||
    !root.ca ||
    !leaf.checkIP(ip) ||
    !leaf.checkPrivateKey(createPrivateKey(key)) ||
    !leaf.checkIssued(root) ||
    !leaf.verify(root.publicKey) ||
    !root.verify(root.publicKey)
  )
    return
  return {
    key,
    cert,
    ca,
    fingerprint: root.fingerprint256,
    expires: new Date(expires).toISOString(),
    persisted,
  }
}

export async function webIdentity(
  ip: string,
  directory: string,
  storage: WebStorage | null = safeStorage,
): Promise<WebIdentity> {
  if (!isIPv4(ip)) throw new Error('Select an IPv4 address for the web companion.')
  const file = join(directory, 'web-' + ip + '.dat')
  let canSave = false
  if (storage && directory) {
    try {
      canSave =
        (await storage.isAsyncEncryptionAvailable()) &&
        storage.getSelectedStorageBackend?.() !== 'basic_text'
      if (canSave) {
        const saved = await readFile(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
        })
        if (saved) {
          const { result } = await storage.decryptStringAsync(saved)
          const identity = inspect(JSON.parse(result), ip, true)
          if (identity) return identity
        }
      }
    } catch {
      // Preserve an unreadable record if the OS keyring is temporarily locked.
      canSave = false
    }
  }
  const chain = await issue(ip)
  const identity = inspect(chain, ip, false)
  if (!identity) throw new Error('Could not create the web companion certificate.')
  if (storage && canSave) {
    const temp = file + '.' + randomBytes(8).toString('hex') + '.tmp'
    try {
      const encrypted = await storage.encryptStringAsync(JSON.stringify(chain))
      await mkdir(directory, { recursive: true })
      await writeFile(temp, encrypted, { mode: 0o600, flag: 'wx', flush: true })
      await rename(temp, file)
      identity.persisted = true
    } catch {
      await unlink(temp).catch(() => {})
    }
  }
  return identity
}

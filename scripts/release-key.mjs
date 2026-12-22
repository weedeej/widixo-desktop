import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { createReadStream, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export async function describeFile(file) {
  const hash = createHash('sha256')
  const stream = createReadStream(file)
  for await (const data of stream) hash.update(data)
  return { size: stream.bytesRead, sha256: hash.digest('hex') }
}

// This key signs our desktop releases and UI payloads. It is never copied
// into dist, the Android project or the update feed.
const override = process.env.WIDIXO_RELEASE_KEY || process.env.CUTLINE_RELEASE_KEY
// Desktop and companion must continue signing with the same key across upgrades.
const file = override || join(homedir(), '.cutline', 'signing', 'updates.pem')
export async function releaseKey() {
  if (!existsSync(file)) {
    if (override || existsSync('release/cutline-update.json') || existsSync('dist/web-key.der')) {
      throw new Error(
        'Restore the existing Widixo update signing key or set WIDIXO_RELEASE_KEY to its private PEM path.',
      )
    }
    await mkdir(join(homedir(), '.cutline', 'signing'), { recursive: true, mode: 0o700 })
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 })
    await writeFile(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), {
      flag: 'wx',
      mode: 0o600,
    })
    console.log(
      'Created an update signing key in the user profile. Back it up before distributing a build.',
    )
  }
  const key = createPrivateKey(await readFile(file))
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048)
    throw new Error('Use an RSA release key of at least 2048 bits.')
  const publicKey = createPublicKey(key)
  const der = publicKey.export({ type: 'spki', format: 'der' })
  if (existsSync('dist/web-key.der') && !(await readFile('dist/web-key.der')).equals(der))
    throw new Error('The update signing key changed. Restore the original signing key.')
  return {
    publicKey,
    der,
    signManifest(value) {
      const body = Buffer.from(JSON.stringify(value))
      return JSON.stringify({
        payload: body.toString('base64'),
        signature: sign('sha256', body, key).toString('base64'),
      })
    },
  }
}
export async function prepareReleaseKey() {
  const { der } = await releaseKey()
  await mkdir('dist', { recursive: true })
  await writeFile('dist/web-key.der', der)
}

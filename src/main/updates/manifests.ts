import { createPublicKey, verify, type KeyObject } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { z } from 'zod'
import { legacyProduct } from '../user-data'

// The launcher shipped before the rename signs and checks this file path.
export const signedHostName = legacyProduct + '.exe'

const version = z.string().regex(/^(?:0|[1-9]\d{0,3})(?:\.(?:0|[1-9]\d{0,3})){2}$/)
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const length = z
  .int()
  .min(0)
  .max(1024 ** 3)
const file = z.strictObject({ path: z.string().min(1).max(512), sha256: digest, size: length })
const envelope = z.strictObject({ payload: z.base64(), signature: z.base64() })
export const maxManifestBytes = 2 * 1024 ** 2

export function newer(candidate: string, current: string) {
  const [a, b] = [candidate, current].map((v) => version.parse(v).split('.').map(Number))
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return false
}
export async function readKey(path: string) {
  return createPublicKey({ key: await readFile(path), type: 'spki', format: 'der' })
}

export async function signedFile(path: string, key: KeyObject) {
  const info = await stat(path)
  if (!info.isFile() || info.size > maxManifestBytes) throw new Error('Invalid Widixo update file.')
  const bytes = await readFile(path)
  return { bytes, body: signedBody(bytes.toString('utf8'), key) }
}
export function signedBody(text: string, key: KeyObject): unknown {
  const { payload, signature } = envelope.parse(JSON.parse(text))
  const buffer = Buffer.from(payload, 'base64')
  if (!verify('sha256', buffer, key, Buffer.from(signature, 'base64')))
    throw new Error('This update was not signed with the Widixo release key.')
  return JSON.parse(buffer.toString('utf8'))
}
const releaseFiles = z.array(
  z.strictObject({ name: z.string(), sha256: digest, size: length.positive() }),
)
export const githubManifest = z.strictObject({
  schema: z.literal(1),
  version,
  files: releaseFiles.length(4),
})
export const kitManifest = githubManifest.extend({ files: releaseFiles.length(1) })
const safe = file.refine(
  ({ path }) =>
    path
      .split('/')
      .every(
        (segment) =>
          !!segment &&
          !/[<>:"\\|?*\p{C}]/u.test(segment) &&
          !/[ .]$/.test(segment) &&
          !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment),
      ) && path.toLowerCase() !== '.cutline-release.json',
)
export const desktopManifest = z
  .strictObject({
    schema: z.literal(1),
    version,
    files: z.array(safe).min(1).max(6000),
  })
  .refine(
    ({ files }) =>
      files.some((f) => f.path === signedHostName) &&
      new Set(files.map((f) => f.path.toLowerCase())).size === files.length &&
      files.reduce((sum, f) => sum + f.size, 0) <= 4 * 1024 ** 3,
  )
export type DesktopManifest = z.infer<typeof desktopManifest>
export const phoneManifest = z
  .strictObject({
    schema: z.literal(1),
    version,
    revision: z.int().positive(),
    bridge: z.int().positive(),
    apk: z
      .strictObject({ versionCode: z.int().positive(), version, sha256: digest, size: length })
      .optional(),
    files: z
      .array(
        file.extend({
          path: z.string().regex(/^(?:index\.html|assets\/[a-zA-Z0-9_.-]+\.(?:js|css|woff2|png|svg))$/),
        }),
      )
      .min(1)
      .max(256),
  })
  .refine(
    ({ files }) =>
      files.some((f) => f.path === 'index.html') &&
      new Set(files.map((f) => f.path)).size === files.length,
  )

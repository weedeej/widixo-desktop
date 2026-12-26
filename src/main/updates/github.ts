import type { KeyObject } from 'node:crypto'
import { open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { verified } from '../dependencies/verification'
import { githubManifest, kitManifest, maxManifestBytes, newer, signedBody } from './manifests'

const desktopRepo = 'weedeej/widixo-desktop'
export const companionRepo = 'weedeej/widixo-companion'
const invalid = 'This update could not be verified.'
const offline = 'Could not check GitHub for updates.'
const failed = 'Could not download the Widixo update.'
export class GitHubUnavailable extends Error {}
type Edition = 'Standard' | 'Local'
type Kind = 'Setup' | 'Portable' | 'Kit'
type Request = (url: string, options: RequestInit) => Promise<Response>
type Update = { version: string; url: string; name: string; sha256: string; size: number }

const release = z.object({
  tag_name: z.string().startsWith('v'),
  draft: z.literal(false),
  prerelease: z.literal(false),
})
const published = z.object({
  body: z.string(),
  assets: z.array(
    z.object({
      name: z.string(),
      size: z.number(),
      state: z.string(),
      digest: z.string().nullable(),
      browser_download_url: z.string(),
    }),
  ),
})

function fileName(edition: Edition, kind: Kind, version: string) {
  if (kind === 'Kit') return 'Widixo-Companion-Kit-' + version + '.zip'
  return ['Widixo', edition, kind, version].join('-') + (kind === 'Setup' ? '.exe' : '.zip')
}

function candidate(data: unknown, current: string, edition: Edition, kind: Kind, key: KeyObject) {
  const tag = release.parse(data).tag_name
  const version = tag.slice(1)
  if (!newer(version, current)) return
  const { body, assets } = published.parse(data)
  // The release notes carry a signed index so checking for updates never
  // fetches an asset or increments the public download count.
  const parts = body.split('<!-- widixo-update:')
  if (parts.length !== 2 || !parts[1].includes('-->')) throw new Error(invalid)
  const repo = kind === 'Kit' ? companionRepo : desktopRepo
  const schema = kind === 'Kit' ? kitManifest : githubManifest
  const signed = schema.parse(signedBody(parts[1].split('-->')[0], key))
  if (signed.version !== version) throw new Error(invalid)
  const name = fileName(edition, kind, version)
  if (kind === 'Kit' && signed.files[0].name !== name) throw new Error(invalid)
  const files = new Map<string, Update>()
  for (const item of signed.files) {
    const url = 'https://github.com/' + repo + '/releases/download/' + tag + '/' + item.name
    const matches = assets.filter((asset) => asset.name === item.name)
    const [asset] = matches
    if (
      matches.length !== 1 ||
      asset.state !== 'uploaded' ||
      asset.browser_download_url !== url ||
      asset.size !== item.size ||
      asset.digest !== 'sha256:' + item.sha256
    )
      throw new Error(invalid)
    files.set(item.name, { ...item, version, url })
  }
  if (kind !== 'Kit') {
    for (const e of ['Standard', 'Local'] as const)
      for (const k of ['Setup', 'Portable'] as const)
        if (!files.has(fileName(e, k, version))) throw new Error(invalid)
  }
  return files.get(name)!
}

async function read(
  response: Response,
  max: number,
  signal: AbortSignal,
  consume: (chunk: Uint8Array, bytes: number) => Promise<void>,
) {
  if (!response.body) throw new Error(invalid)
  const reader = response.body.getReader()
  let bytes = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) return bytes
      bytes += value.byteLength
      if (bytes > max) throw new Error(invalid)
      await consume(value, bytes)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export class GitHubUpdates {
  private cached?: { expires: number; update?: Update }
  private pending?: Promise<Update | undefined>

  constructor(
    private current: string,
    private edition: Edition,
    private kind: Kind,
    private key: KeyObject,
    private request: Request = fetch,
  ) {}

  private async lookup(cancel?: AbortSignal) {
    const timeout = AbortSignal.timeout(30000)
    const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout
    const chunks: Uint8Array[] = []
    let response: Response
    try {
      signal.throwIfAborted()
      const repo = this.kind === 'Kit' ? companionRepo : desktopRepo
      response = await this.request('https://api.github.com/repos/' + repo + '/releases/latest', {
        signal,
        redirect: 'error',
        credentials: 'omit',
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Widixo' },
      })
      if (response.status !== 200) {
        await response.body?.cancel()
        throw new Error(offline)
      }
      await read(response, maxManifestBytes, signal, async (chunk) => {
        chunks.push(chunk)
      })
    } catch {
      cancel?.throwIfAborted()
      throw new GitHubUnavailable(offline)
    }
    try {
      const json = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const update = candidate(json, this.current, this.edition, this.kind, this.key)
      const ttl = response.headers.get('cache-control')?.match(/\bmax-age=(\d+)/i)
      this.cached = { expires: Date.now() + Number(ttl?.[1] ?? 0) * 1000, update }
      return update
    } catch {
      throw new Error(invalid)
    }
  }

  async check(refresh = false) {
    const current = this.current
    if (!this.pending && (refresh || !this.cached || Date.now() >= this.cached.expires)) {
      this.cached = undefined
      this.pending = this.lookup().finally(() => {
        this.pending = undefined
      })
    }
    const update = this.pending ? await this.pending : this.cached?.update
    return update
      ? { state: 'available' as const, current, latest: update.version, bytes: update.size }
      : { state: 'current' as const, current }
  }

  private async asset(file: Update, signal: AbortSignal) {
    try {
      const init = { signal, credentials: 'omit' } as const
      let res = await this.request(file.url, { ...init, redirect: 'manual' })
      if (res.status === 302) {
        await res.body?.cancel()
        const url = new URL(res.headers.get('location') ?? '')
        if (
          url.origin !== 'https://release-assets.githubusercontent.com' ||
          url.username ||
          url.password ||
          !url.pathname.startsWith('/github-production-release-asset/')
        )
          throw new Error(failed)
        res = await this.request(url.href, { ...init, redirect: 'error' })
      }
      const length = res.headers.get('content-length')
      if (res.status !== 200 || (length !== null && Number(length) !== file.size)) {
        await res.body?.cancel()
        throw new Error(failed)
      }
      return res
    } catch {
      signal.throwIfAborted()
      throw new Error(failed)
    }
  }

  async download(
    version: string,
    directory: string,
    signal: AbortSignal,
    progress: (n: number) => void,
  ) {
    const file = await this.lookup(signal)
    if (!file || file.version !== version)
      throw new Error('The available version changed. Check for updates again.')
    const path = join(directory, file.name)
    const part = path + '.part'
    const output = await open(part, 'wx', 0o600)
    try {
      try {
        const response = await this.asset(file, signal)
        let percent = 0
        await read(response, file.size, signal, async (chunk, bytes) => {
          await output.writeFile(chunk, { signal })
          const next = Math.floor((bytes / file.size) * 100)
          if (next > percent && next < 100) {
            percent = next
            progress(next / 100)
          }
        })
      } finally {
        await output.close()
      }
      if (!(await verified(part, file, signal))) throw new Error(invalid)
      signal.throwIfAborted()
      await rename(part, path)
      progress(1)
      return path
    } catch (error) {
      await rm(part, { force: true })
      throw error
    }
  }
}

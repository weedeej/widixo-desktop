import { originalFetch } from '@widixo/core/assistant/api/media-protocol'
import type { BrokerPath } from '@widixo/core/assistant/api/session'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { z } from 'zod'

const bytes = () => randomBytes(32).toString('base64url')
const base = z.uuid().nullable()
export const snapshot = z.object({
  revision: base,
  files: z.record(
    z.union([z.literal('library.json'), z.string().regex(/^(?:context-)?[a-f0-9-]{36}\.json$/)]),
    z.string(),
  ),
})
export type Snapshot = z.infer<typeof snapshot>
export interface Cloud {
  read(): Promise<Snapshot>
  save(change: Snapshot): Promise<string>
}

const status = z.object({
  accountId: z.string().regex(/^[0-9a-f]{64}$/),
  email: z.email(),
  providers: z.boolean().optional(),
  view: z.string().regex(/^[0-9a-f]{32}$/),
})
export class SessionExpired extends Error {
  constructor() {
    super('Your session ended. Sign in again to sync.')
  }
}
export class Conflict extends Error {
  constructor() {
    super(
      'Another device edited this workspace. Loading the synced copy saves a local backup of your edits.',
    )
  }
}

const defaultOrigin = 'https://widixo.weedeej.dev'
const brokerTimeout = 180000

// The broker can send leading JSON whitespace while the model is working.
// Discard it as it arrives and only expose the final, complete envelope.
async function modelReply(response: Response, progress: () => void) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Unexpected response from Widixo Web.')
  const decoder = new TextDecoder()
  let json = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value.byteLength) continue
    progress()
    const chunk = decoder.decode(value, { stream: true })
    json += json ? chunk : chunk.trimStart()
  }
  try {
    return JSON.parse(json + decoder.decode())
  } catch {
    throw new Error('Unexpected response from Widixo Web.')
  }
}

export function accountOrigin(value = process.env.WIDIXO_ACCOUNT_ORIGIN || defaultOrigin) {
  const url = URL.parse(value)
  if (
    !url ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))
  )
    throw new Error('Set WIDIXO_ACCOUNT_ORIGIN to your HTTPS service or local Widixo Web address.')
  return url.origin
}

// Only the system browser handles passwords and provider consent. The loopback
// receiver accepts one opaque code and does not receive account credentials.
export async function authorize(
  origin: string,
  open: (address: string) => Promise<void>,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const state = bytes()
  const verifier = bytes()
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const listener = createServer()
  try {
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening', { signal })
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('Could not start sign-in.')
    const host = '127.0.0.1:' + address.port
    const redirect = 'http://' + host
    let complete!: (code: string) => void
    let fail!: (reason: unknown) => void
    const result = new Promise<string>((resolve, reject) => {
      complete = resolve
      fail = reject
    })
    let accepted = false
    listener.on('request', (req, res) => {
      const url = URL.parse(req.url ?? '', redirect)
      const code = url?.searchParams.get('code')
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Content-Security-Policy', "default-src 'none'")
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      if (
        accepted ||
        req.method !== 'GET' ||
        req.headers.origin !== origin ||
        req.headers.host !== host ||
        url?.origin !== redirect ||
        url.pathname !== '/callback' ||
        url.searchParams.get('state') !== state ||
        !code ||
        !/^[A-Za-z0-9_-]{43}$/.test(code)
      ) {
        res.writeHead(400)
        res.end('Invalid request.')
        return
      }
      accepted = true
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.end('Return to Widixo Desktop to finish signing in.', () => complete(code))
    })
    const request = new URL(origin)
    request.search = new URLSearchParams({
      desktop: state,
      providers: '1',
      port: String(address.port),
      challenge,
    }).toString()
    await open(request.href)
    signal.throwIfAborted()
    const cancel = () => fail(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      return { code: await result, verifier }
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  } finally {
    listener.close()
    listener.closeAllConnections()
  }
}

export class AccountClient implements Cloud {
  private constructor(
    readonly origin: string,
    private cookie: string,
  ) {}
  private view?: string
  private user?: z.infer<typeof status>
  get account() {
    if (!this.user) throw new SessionExpired()
    return this.user
  }
  get key() {
    // Both production names serve the same accounts. Keep the original directory
    // for media links and pending edits, but never reuse a cookie on another host.
    const profileOrigin = this.origin === defaultOrigin ? 'https://widixo.a2aletheia.com' : this.origin
    return createHash('sha256')
      .update(profileOrigin + '\0' + this.account.accountId)
      .digest('hex')
  }
  get credential() {
    return { origin: this.origin, cookie: this.cookie, id: this.account.accountId }
  }
  static async check(origin: string) {
    const result = await new AccountClient(accountOrigin(origin), '').post('/auth/status')
    if (result?.email !== null) throw new Error('Check the Widixo Web account address.')
  }
  static async connect(origin: string, grant: Awaited<ReturnType<typeof authorize>>) {
    const client = new AccountClient(accountOrigin(origin), '')
    await client.post('/auth/desktop/exchange', grant)
    await client.identify()
    return client
  }
  static async resume(origin: string, saved: unknown) {
    const session = z
      .object({
        origin: z.literal(accountOrigin(origin)),
        cookie: z.string().regex(/^cutline_account_[0-9]+=[0-9a-f]{64}$/),
        id: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .parse(saved)
    const client = new AccountClient(session.origin, session.cookie)
    await client.identify()
    if (client.account.accountId !== session.id) throw new SessionExpired()
    return client
  }
  request(path: BrokerPath, data: Record<string, unknown>, signal?: AbortSignal) {
    if (!this.account.providers) throw new Error('Sign in again to use saved API providers.')
    const idle = new AbortController()
    const expire = () => idle.abort(new Error('The connection to Widixo Web timed out.'))
    let timer = setTimeout(expire, brokerTimeout)
    const progress = () => {
      clearTimeout(timer)
      timer = setTimeout(expire, brokerTimeout)
    }
    const running = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal
    return this.post(path, data, {
      signal: running,
      progress: path !== '/provider' || data.tool === 'cloud_capabilities' ? progress : undefined,
    })
      .catch((error) => {
        running.throwIfAborted()
        throw error
      })
      .finally(() => clearTimeout(timer))
  }
  private async post(
    path: string,
    data: unknown = {},
    broker?: { signal: AbortSignal; progress?: () => void },
  ) {
    const original = path === '/analysis/original' ? originalFetch(data) : undefined
    const res = await fetch(this.origin + path, {
      method: 'POST',
      headers: {
        ...(original?.headers ?? { 'Content-Type': 'application/json' }),
        'X-Cutline': '1',
        Origin: this.origin,
        ...(this.view && { 'X-Cutline-Session': this.view }),
        ...(this.cookie && { Cookie: this.cookie }),
      },
      body: original?.body ?? JSON.stringify(data),
      redirect: 'error',
      signal: broker?.signal ?? AbortSignal.timeout(30000),
    }).catch(() => {
      throw new Error('Could not reach Widixo Web. Check your connection and try again.')
    })
    if (res.status === 401) throw new SessionExpired()
    if (original && res.status === 413) {
      await res.body?.cancel()
      return { state: 'done', sampled: false, text: '' }
    }
    if (broker && !res.ok) {
      const reply = await res.json().catch(() => undefined)
      throw new Error(typeof reply?.error === 'string' ? reply.error : 'The provider request failed.')
    }
    if (res.status === 409) throw new Conflict()
    if (res.status === 413) throw new Error('Project metadata exceeds the workspace limit.')
    if (!res.ok) throw new Error('Widixo Web could not complete this request.')
    if (path === '/auth/desktop/exchange') {
      const cookie = res.headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .find((c) => /^cutline_account_[0-9]+=[0-9a-f]{64}$/.test(c))
      if (!cookie) throw new SessionExpired()
      this.cookie = cookie
    }
    const reply = broker?.progress ? await modelReply(res, broker.progress) : await res.json()
    if (broker?.progress && reply?.ok === false && typeof reply.error === 'string')
      throw new Error(reply.error)
    if (reply?.ok !== true) throw new Error('Unexpected response from Widixo Web.')
    return reply.value
  }
  private async identify() {
    const result = status.safeParse(await this.post('/auth/status'))
    if (!result.success) throw new SessionExpired()
    this.user = result.data
    this.view = result.data.view
  }
  async read() {
    return snapshot.parse(await this.post('/session'))
  }
  async changed(since: Snapshot['revision']) {
    return snapshot.nullable().parse(await this.post('/session', { since }))
  }
  async save(change: Snapshot) {
    return z.uuid().parse(await this.post('/sync', change))
  }
  async logout() {
    await this.post('/auth/logout')
  }
}

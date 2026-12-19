import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server } from 'node:https'
import { basename, join, resolve } from 'node:path'
import type { CompanionStatus } from '@widixo/core/shared/bridge'
import { webIdentity, type WebIdentity } from './web-certificate'

const dist = basename(__dirname) === 'dist' ? __dirname : resolve(__dirname, '../../../dist')
const resources = new Map([
  ['index.html', 'text/html; charset=utf-8'],
  ['offline.html', 'text/html; charset=utf-8'],
  ['manifest.webmanifest', 'application/manifest+json'],
  ['sw.js', 'text/javascript; charset=utf-8'],
  ['touch.css', 'text/css; charset=utf-8'],
  ['touch.js', 'text/javascript; charset=utf-8'],
  ['icon-180.png', 'image/png'],
  ['icon-192.png', 'image/png'],
  ['icon-512.png', 'image/png'],
  ['maskable-512.png', 'image/png'],
])
const assetTypes = new Map([
  ['js', 'text/javascript; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'],
  ['woff2', 'font/woff2'],
  ['png', 'image/png'],
  ['svg', 'image/svg+xml'],
])
const routes = new Set([
  'GET /status',
  'GET /events',
  'POST /pair',
  'POST /command',
  'POST /upload',
  'POST /disconnect',
])
const policy = [
  "default-src 'self'",
  "script-src 'self'",
  "img-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ')

function refuse(res: ServerResponse, status: number, error: string) {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ ok: false, error }))
}

// The only web-accessible files are the installation resources and compiled
// editor assets. In particular there is no generic path, file or update route.
async function resource(path: string, req: IncomingMessage, res: ServerResponse) {
  const name = path === '/' ? 'index.html' : path.slice(1)
  const asset = /^assets\/[\w.-]+\.(js|css|woff2|png|svg)$/.exec(name)
  const mime = asset ? assetTypes.get(asset[1]) : resources.get(name)
  if (!mime) return refuse(res, 404, 'Page unavailable.')
  const bytes = await readFile(join(dist, asset ? 'ui' : 'web', name)).catch(() => undefined)
  if (!bytes) return refuse(res, 404, 'Page unavailable.')
  res.setHeader('Content-Security-Policy', policy)
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': bytes.length,
    'Cache-Control': asset ? 'public, max-age=31536000, immutable' : 'no-cache',
  })
  res.end(req.method === 'HEAD' ? undefined : bytes)
}

export interface BrowserAccess {
  token: string
  cookie: (state: 'session' | 'remember' | 'clear') => void
}
const prefix = 'web:'
export function isWebToken(token?: string) {
  return !!token?.startsWith(prefix)
}
type API = (
  req: IncomingMessage,
  res: ServerResponse,
  certificate: Buffer,
  access: BrowserAccess,
) => Promise<void>

function proxyOrigin() {
  const value = process.env.WIDIXO_COMPANION_WEB_ORIGIN?.trim()
  if (!value) return
  const url = URL.parse(value)
  if (!url || !/^https:\/\/[^\/\\?#@\s]+\/?$/i.test(value) || url.pathname !== '/')
    throw new Error('Set WIDIXO_COMPANION_WEB_ORIGIN to one HTTPS origin without a path.')
  return url.href
}

// Android continues to use its pinned TLS identity and bearer-only endpoint.
// A separate listener prevents a browser from accepting a native credential.
export class WebServer {
  private server?: Server
  private identity?: WebIdentity
  private stopped = false
  status?: NonNullable<CompanionStatus['web']>

  async start(ip: string, port: number, directory: string, api: API, failed: () => void) {
    const externalUrl = proxyOrigin()
    const identity = await webIdentity(ip, directory)
    if (this.stopped) throw new Error('Web app stopped.')
    const leaf = new X509Certificate(identity.cert).raw
    const server = createServer(
      {
        key: identity.key,
        cert: identity.cert,
        minVersion: 'TLSv1.2',
        requestTimeout: 30 * 60 * 1000,
        headersTimeout: 15000,
      },
      (req, res) => {
        this.handle(req, res, leaf, api).catch((error) => {
          refuse(res, 400, error instanceof Error ? error.message : 'Request failed.')
        })
      },
    )
    this.server = server
    server.maxConnections = 48
    await new Promise<void>((done, reject) => {
      const closed = () => reject(new Error('Web app stopped.'))
      server.once('close', closed)
      server.once('error', reject)
      server.listen(port, ip, () => {
        server.off('error', reject)
        server.off('close', closed)
        done()
      })
    })
    const bound = server.address()
    if (!bound || typeof bound === 'string' || this.stopped) throw new Error('Web app stopped.')
    this.identity = identity
    this.status = {
      url: 'https://' + ip + ':' + bound.port + '/',
      externalUrl,
      fingerprint: identity.fingerprint,
      expires: identity.expires,
      persisted: identity.persisted,
    }
    server.on('error', () => {
      if (!this.stopped) failed()
    })
  }

  certificate() {
    if (!this.identity) throw new Error('Start the web app first.')
    return new X509Certificate(this.identity.ca).raw
  }

  stop() {
    this.stopped = true
    this.status = undefined
    this.identity = undefined
    this.server?.close()
    this.server?.closeAllConnections()
    this.server = undefined
  }

  private async handle(req: IncomingMessage, res: ServerResponse, leaf: Buffer, api: API) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('X-Frame-Options', 'DENY')
    // A trusted reverse proxy must retain the exact Host and Origin. Never
    // derive an allowed origin from Forwarded or X-Forwarded-* headers.
    const local = this.status && new URL(this.status.url)
    const external = this.status?.externalUrl && new URL(this.status.externalUrl)
    const base = external && req.headers.host === external.host ? external : local
    const raw = req.url ?? ''
    if (
      !base ||
      req.headers.host !== base.host ||
      !raw.startsWith('/') ||
      raw.startsWith('//') ||
      raw.includes('\\') ||
      req.headers.authorization !== undefined
    )
      return refuse(res, 403, 'Use the web address shown on the desktop.')
    const url = new URL(raw, base)
    if (url.origin !== base.origin || raw.split('?')[0] !== url.pathname)
      return refuse(res, 400, 'Invalid link.')
    const method = req.method
    const path = url.pathname
    const get = method === 'GET' || method === 'HEAD'
    const media = get && /^\/media\/[a-f0-9]{64}$/.test(path)
    if (!media && !routes.has(method + ' ' + path)) {
      if (!get) return refuse(res, 405, 'Method not allowed.')
      return resource(path, req, res)
    }
    const origin = req.headers.origin
    const site = req.headers['sec-fetch-site']
    if (
      (origin !== undefined && origin !== base.origin) ||
      (method === 'POST' && origin !== base.origin) ||
      (site && site !== 'same-origin' && site !== 'none') ||
      (!media && req.headers['x-cutline'] !== '1')
    )
      return refuse(res, 403, 'Open the editor on this desktop host.')
    // Bind browser credentials to this port and separate their token space
    // from the native bearer API. The raw secret never enters page JavaScript.
    const name = '__Host-cutline-' + (base.port || '443')
    const cookies = req.headers.cookie?.split(';').map((v) => v.trim()) ?? []
    const existing = cookies.find((v) => v.startsWith(name + '='))?.slice(name.length + 1)
    const secret = path === '/pair' ? randomBytes(32).toString('hex') : existing
    if (!secret || !/^[a-f0-9]{64}$/.test(secret)) {
      if (path !== '/status' && path !== '/disconnect')
        return refuse(res, 401, 'Pair this device first.')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, value: path === '/status' ? { status: 'denied' } : true }))
      return
    }
    return api(req, res, leaf, {
      // Native bearer credentials must be exactly 64 hex digits. Even the
      // derived browser identity cannot be presented to the Android listener.
      token:
        prefix +
        createHash('sha256')
          .update(leaf)
          .update(base.origin === local?.origin ? '' : base.origin)
          .update(secret, 'ascii')
          .digest('hex'),
      cookie(state) {
        const age = state === 'remember' ? '; Max-Age=31536000' : state === 'clear' ? '; Max-Age=0' : ''
        res.setHeader(
          'Set-Cookie',
          name +
            '=' +
            (state === 'clear' ? '' : secret) +
            '; Path=/; Secure; HttpOnly; SameSite=Strict' +
            age,
        )
      },
    })
  }
}

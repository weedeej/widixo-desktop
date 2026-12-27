import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, rmdir, unlink } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server } from 'node:https'
import { networkInterfaces } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { md, pki } from 'node-forge'
import { z } from 'zod'
import { mediaExtensions, type CompanionStatus, type Event } from '@widixo/core/shared/bridge'
import { editSchemas } from '@widixo/core/shared/edit'
import type { Controller } from '../controller'
import { extensionActions } from '../extensions/management'
import { versionsError } from '../extensions/libraries'
import { streamFile } from '../media'
import { Session } from './session'
import { Trust } from './trust'
import { serveUpdate } from './updates'
import { WebServer, isWebToken, type BrowserAccess } from './web-server'

const commands = new Set([
  'workshop_status',
  'prepare_workshop',
  'provider',
  'engines',
  'cancel',
  'preview',
  'stop_preview',
  'source_preview',
  'stop_source_preview',
  'model',
  'cloud_active_models',
  'cloud_select_model',
  'inference',
  'save_inference',
  'create',
  'switch',
  'rename',
  'remove_media',
  'context',
  'clear_chat',
  'remove_checkpoint',
  'assist',
  'answer_media_link',
  'answer_brief',
  'steer',
  'save_direction',
  'suggest_direction',
  'remove_direction',
  'discover_moments',
  'annotate_moment',
  'music_map',
  'set_renderer',
  'explain_scene',
  'lock_scene',
  'review_storyboard',
  'apply_storyboard',
  'discard_storyboard',
  'export',
  'inspect_frames',
  'generate_music',
  'import_youtube',
  'import_url',
  'analyze_music',
  'detect_beats',
  'detect_downbeats',
  'detect_scenes',
  'analyze_motion',
  'track_object',
  'transcribe',
  'get_timeline',
  'evaluate_sync',
  'validate_timeline',
  'undo',
  'redo',
  'checkpoint',
  'restore_checkpoint',
  'inspect_template',
  'render_frame',
  'render_preview',
  ...Object.keys(editSchemas),
])
const library = new Set([
  'extensions',
  'skill_inspect',
  'server_list',
  'library_search',
  'library_versions',
  ...Object.keys(extensionActions),
])
const call = z.strictObject({
  tool: z.string(),
  args: z.record(z.string(), z.unknown()).default({}),
  projectId: z.string().optional(),
})
const uploadLimit = 8 * 1024 ** 3

function interfaces() {
  return Object.entries(networkInterfaces())
    .flatMap(([label, items]) =>
      (items ?? []).flatMap(({ address: ip, family }) => {
        if (
          family !== 'IPv4' ||
          !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.0\.0\.1$)/.test(
            ip,
          )
        )
          return []
        return [{ label: ip === '127.0.0.1' ? 'USB / loopback' : label, ip }]
      }),
    )
    .sort((a, b) => priority(a.label) - priority(b.label))
}
function priority(label: string) {
  return /wi-?fi|wlan/i.test(label) ? 0 : /loopback|vmware|virtual|vethernet/i.test(label) ? 2 : 1
}
function identity() {
  const { privateKey, publicKey } = pki.rsa.generateKeyPair(2048)
  const certificate = pki.createCertificate()
  certificate.serialNumber = '01' + randomBytes(16).toString('hex')
  certificate.publicKey = publicKey
  certificate.validity.notBefore = new Date(Date.now() - 86400000)
  certificate.validity.notAfter = new Date(Date.now() + 10 * 365 * 86400000)
  const subject = [{ name: 'commonName', value: 'Widixo companion' }]
  certificate.setIssuer(subject)
  certificate.setSubject(subject)
  certificate.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
  ])
  certificate.sign(privateKey, md.sha256.create())
  return { key: pki.privateKeyToPem(privateKey), cert: pki.certificateToPem(certificate) }
}
async function json(req: IncomingMessage) {
  let size = 0
  const buffers: Buffer[] = []
  for await (const chunk of req) {
    if ((size += chunk.length) > 128 * 1024) throw new Error('Message too large')
    buffers.push(chunk)
  }
  return JSON.parse(Buffer.concat(buffers).toString('utf8'))
}
function send(res: ServerResponse, value: unknown, status = 200) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  res.end(
    JSON.stringify(status === 200 ? { ok: true, value: value ?? null } : { ok: false, error: value }),
  )
}

export class CompanionHost {
  private server?: Server
  private web?: WebServer
  private readonly webRoot?: string
  private address?: string
  private adapter?: { ip: string; label: string }
  private credentials?: ReturnType<typeof identity>
  private warning?: string
  private pending?: { name: string; code: string; token: string; expires: number }
  private session?: Session
  private lastPair = 0
  private uploading = false
  private downloads = 0
  private closed = false
  private lastProgress?: Event
  constructor(
    private controller: Controller,
    private trust = new Trust(),
    companionRoot = join(__dirname, 'companion'),
  ) {
    if (
      existsSync(join(companionRoot, 'web', 'index.html')) &&
      existsSync(join(companionRoot, 'ui', 'assets'))
    )
      this.webRoot = companionRoot
  }
  get busy() {
    return this.uploading || this.downloads > 0
  }
  get status(): CompanionStatus {
    const pending = this.request()
    return {
      interfaces: interfaces(),
      address: this.address,
      webAvailable: !!this.webRoot,
      web: this.web?.status,
      pending: pending && { name: pending.name, code: pending.code },
      connected: this.session?.name,
      activeId: this.session && this.trust.find(this.session.token)?.id,
      canRemember:
        this.trust.available && (!isWebToken(pending?.token) || !!this.web?.status?.persisted),
      startup: this.trust.startup,
      trusted: this.trust.devices,
      warning: this.warning ?? this.trust.warning,
    }
  }
  private request() {
    if (this.pending && this.pending.expires < Date.now()) this.pending = undefined
    return this.pending
  }
  publish(event: Event) {
    if (event.type === 'progress') this.lastProgress = event
    this.session?.publish(event)
  }
  async restore(port = 49461) {
    await this.trust.ready
    const saved = this.trust.startup
    if (!saved || this.closed || this.server) return
    if (!interfaces().some((item) => item.ip === saved.ip && item.label === saved.label)) {
      this.warning = 'The saved network adapter or address changed. Choose an adapter to start the host.'
      return
    }
    try {
      await this.start(saved.ip, port)
      if (saved.web && this.webRoot)
        await this.startWeb().catch(() => {
          this.warning =
            'Android is available. Could not restart the web app. Check the web port and retry.'
        })
    } catch {
      this.warning = 'Could not automatically start the companion host. Check the address and try again.'
    }
  }
  async startup(enable: boolean) {
    const adapter = this.adapter
    if (enable && !adapter) throw new Error('Start the host first.')
    if (enable || this.trust.startup)
      await this.trust.setStartup(
        enable && adapter ? { ...adapter, ...(this.web?.status && { web: true }) } : undefined,
        () => !enable || this.adapter === adapter,
      )
    if (!enable) this.warning = undefined
    return this.status
  }
  async start(ip: string, port = 49461) {
    await this.trust.ready
    if (this.closed) throw new Error('Host stopped.')
    if (this.server) throw new Error('The companion host is already running.')
    const adapter = interfaces().find((item) => item.ip === ip)
    if (!adapter) throw new Error('Choose a local network address.')
    const credentials = this.trust.identity ?? identity()
    const certificate = new X509Certificate(credentials.cert).raw
    const server = (this.server = createServer(
      { ...credentials, minVersion: 'TLSv1.2', requestTimeout: 30 * 60 * 1000, headersTimeout: 15000 },
      (req, res) => {
        this.handle(req, res, certificate).catch((error) => {
          if (res.headersSent) return res.destroy()
          send(res, error instanceof Error ? error.message : 'Request failed', 400)
        })
      },
    ))
    server.maxConnections = 24
    try {
      await new Promise<void>((accept, reject) => {
        server.once('error', reject)
        server.listen(port, ip, () => {
          server.off('error', reject)
          accept()
        })
      })
      const bound = server.address()
      if (!bound || typeof bound === 'string' || this.server !== server) throw new Error('Host stopped.')
      this.address = ip + ':' + bound.port
      this.credentials = credentials
      this.adapter = adapter
      this.warning = undefined
      server.on('error', () => {
        if (this.server === server) this.stop()
      })
      if (
        this.trust.startup &&
        (this.trust.startup.ip !== ip || this.trust.startup.label !== adapter.label)
      )
        await this.startup(false)
      return this.status
    } catch (error) {
      if (this.server === server) this.stop()
      throw error
    }
  }
  async startWeb(port = 49462) {
    if (!this.adapter || !this.server || this.closed) throw new Error('Start the companion host first.')
    if (!this.webRoot) throw new Error('This desktop build does not include the web companion.')
    if (this.web) throw new Error('The web app is already running.')
    const web = (this.web = new WebServer(this.webRoot))
    try {
      await web.start(
        this.adapter.ip,
        port,
        join(dirname(this.controller.store.root), 'web-certificates'),
        (req, res, cert, access) => this.handle(req, res, cert, access),
        () => {
          if (this.web !== web) return
          this.closeWeb()
          this.warning = 'The web app stopped. Start it again to reconnect.'
        },
      )
      if (this.web !== web) throw new Error('Web app stopped.')
      if (this.trust.startup && !this.trust.startup.web) await this.startup(true)
      this.warning = undefined
      return this.status
    } catch (error) {
      if (this.web === web) this.closeWeb()
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE')
        throw new Error('The web port is in use. Close the other host and try again.')
      throw error
    }
  }
  webCertificate() {
    if (!this.web) throw new Error('Start the web app first.')
    return this.web.certificate()
  }
  private closeWeb() {
    if (isWebToken(this.pending?.token) || isWebToken(this.session?.token)) this.release()
    this.web?.stop()
    this.web = undefined
  }
  async stopWeb() {
    this.closeWeb()
    if (this.trust.startup?.web && this.adapter) await this.startup(true)
    return this.status
  }
  private activate(token: string, name: string) {
    this.session = new Session(token, name, this.controller.store)
    if (this.lastProgress) this.session.publish(this.lastProgress)
  }
  decide(code: string, accept: boolean, remember = false) {
    const pending = this.request()
    if (!pending || pending.code !== code) throw new Error('Pairing request expired. Connect again.')
    const finish = () => {
      this.pending = undefined
      if (accept) this.activate(pending.token, pending.name)
      return this.status
    }
    if (accept && remember && !this.status.canRemember)
      throw new Error('Secure storage is unavailable. Choose Allow once.')
    if (accept && remember && this.credentials)
      return this.trust
        .remember(pending.token, pending.name, this.credentials, () => this.request() === pending)
        .then(finish)
    return finish()
  }
  private release() {
    if (this.session) this.controller.stopSourcePreview(true)
    this.session?.close()
    this.session = undefined
    this.pending = undefined
  }
  async revoke(id?: string) {
    const current = this.session
    const connected = current && this.trust.find(current.token)
    const target = id ?? connected?.id
    if (target) await this.trust.forget(target)
    if (!id || id === connected?.id) this.release()
    return this.status
  }
  dispose() {
    this.closed = true
    this.stop()
  }
  stop() {
    this.closeWeb()
    this.release()
    this.server?.close()
    this.server?.closeAllConnections()
    this.address = undefined
    this.server = undefined
    this.adapter = undefined
    this.credentials = undefined
  }
  private async handle(
    req: IncomingMessage,
    res: ServerResponse,
    certificate: Buffer,
    web?: BrowserAccess,
  ) {
    const token = web?.token ?? req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
    if (!token || (!web && req.headers.origin !== undefined) || !req.url?.startsWith('/'))
      return send(res, 'Pair from the Widixo companion.', 401)
    const url = new URL(req.url, 'https://cutline.local')
    const route = req.method + ' ' + url.pathname
    if (this.controller.restarting && route !== 'POST /disconnect')
      return send(res, 'Widixo is restarting. Reconnect in a moment.', 503)
    if (route === 'POST /pair') {
      const { name } = z.object({ name: z.string().trim().min(1).max(100) }).parse(await json(req))
      if (res.destroyed) return
      if (this.session || this.request() || Date.now() - this.lastPair < 1500)
        return send(res, 'Another device is connected or waiting for approval.', 409)
      this.lastPair = Date.now()
      const code = createHash('sha256')
        .update(certificate)
        .update(token, 'ascii')
        .digest('hex')
        .slice(0, 10)
        .toUpperCase()
      this.pending = {
        name: (web ? 'Web · ' : '') + (name.replace(/[\p{C}]/gu, '').slice(0, 94) || 'Mobile device'),
        token,
        code,
        expires: Date.now() + 90000,
      }
      web?.cookie('session')
      return send(res, web ? { status: 'pending', code } : { status: 'pending' })
    }
    // A saved device must establish a fresh session before it can use media,
    // updates or commands. Another device's live session is never displaced.
    if (route === 'GET /status' && this.session?.token !== token) {
      const saved = this.trust.find(token)
      if (saved) {
        if (this.session || this.request()) return send(res, { status: 'busy' })
        this.activate(token, saved.name)
      }
    }
    const session = this.session?.token === token ? this.session : undefined
    if (route === 'GET /status') {
      if (session) {
        if (web && this.trust.find(token)) web.cookie('remember')
        return send(res, { status: 'connected' })
      }
      const pending = this.request()
      if (pending?.token === token)
        return send(res, web ? { status: 'pending', code: pending.code } : { status: 'pending' })
      web?.cookie('clear')
      return send(res, { status: 'denied' })
    }
    if (route === 'POST /disconnect') {
      web?.cookie('clear')
      if (session || this.request()?.token === token) await this.revoke()
      else {
        const saved = this.trust.find(token)
        if (saved) await this.revoke(saved.id)
      }
      return send(res, true)
    }
    if (!session) return send(res, 'Device disconnected. Pair again in desktop Settings.', 401)
    if (route.startsWith('GET /updates/')) {
      this.downloads++
      try {
        return await serveUpdate(url.pathname, res, session.abort.signal)
      } finally {
        this.downloads--
      }
    }
    if (route === 'GET /events') {
      const cancel = new AbortController()
      res.once('close', () => cancel.abort())
      const since = z.coerce.number().int().nonnegative().parse(url.searchParams.get('since'))
      return send(res, await session.changes(since, cancel.signal))
    }
    if (route === 'POST /command') {
      const { tool, args, projectId } = call.parse(await json(req))
      session.abort.signal.throwIfAborted()
      if (this.controller.restarting)
        return send(res, 'Widixo is restarting. Reconnect in a moment.', 503)
      if (tool === 'state') return send(res, session.workspace(this.controller.store.snapshot))
      if (tool === 'older_messages') {
        this.checkProject(projectId)
        const page = this.controller.store.olderMessages(args.projectId, args.before)
        return send(res, { ...page, messages: session.chat(page.messages) })
      }
      if (library.has(tool)) {
        this.checkProject(projectId)
        const request = new AbortController()
        res.once('close', () => request.abort())
        const active = AbortSignal.any([session.abort.signal, request.signal])
        try {
          const result = await this.controller.command(tool, args, true, active)
          active.throwIfAborted()
          return send(res, result)
        } catch (error) {
          // Host exceptions can contain a program, file path or credential. Only
          // relay known-safe actionable messages from our own command handlers.
          const safe = [
            versionsError,
            'Desktop approval declined.',
            'This server changed. Review its tools again.',
            'Choose a different name for this server.',
            'Choose at least one tool first.',
            'Wait for the current task or stop it first.',
            'Stopped',
          ]
          const message =
            error instanceof Error && safe.includes(error.message)
              ? error.message
              : 'Could not complete this action. Check the settings on the desktop.'
          return send(res, message, 400)
        }
      }
      if (!commands.has(tool)) return send(res, 'That action is only available on the host.', 403)
      if (!['provider', 'engines', 'stop_preview'].includes(tool)) this.checkProject(projectId)
      const result = await this.controller.command(tool, args, true)
      session.abort.signal.throwIfAborted()
      if (result && typeof result === 'object' && ('file' in result || 'images' in result)) {
        return send(res, {
          ...result,
          file: result.file ? session.output(result.file) : undefined,
          images: 'images' in result ? result.images?.map((path) => session.output(path)) : undefined,
        })
      }
      return send(res, result)
    }
    if (route === 'POST /upload') return send(res, await this.upload(req, url, session))
    const key = route.match(/^(?:GET|HEAD) \/media\/([a-f0-9]{64})$/)?.[1]
    const path = key && session.resolve(key)
    if (!path) return send(res, 'Media unavailable.', 404)
    this.downloads++
    try {
      const stream = await streamFile(path, req.headers.range)
      if (web && url.searchParams.has('download')) {
        const filename = url.searchParams.get('download')!.replace(/[<>:"/\\|?*\p{C}]/gu, '_')
        const extension = extname(path).toLowerCase()
        const stem = basename(filename, extname(filename)).trim().slice(0, 130) || 'Widixo'
        const encoded = encodeURIComponent(stem + extension).replace(
          /['()*]/g,
          (c) => '%' + c.charCodeAt(0).toString(16),
        )
        res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encoded)
      }
      if (web) res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
      res.writeHead(stream.status, Object.fromEntries(stream.headers.entries()))
      if (req.method === 'HEAD') {
        await stream.body?.cancel()
        res.end()
        return
      }
      if (!stream.body) {
        res.end()
        return
      }
      await pipeline(Readable.fromWeb(stream.body as import('node:stream/web').ReadableStream), res, {
        signal: session.abort.signal,
      })
    } finally {
      this.downloads--
    }
  }
  private checkProject(projectId?: string | null) {
    if (this.controller.store.project.id !== projectId)
      throw new Error('The active project changed. Try again.')
  }
  private async upload(req: IncomingMessage, url: URL, session: Session) {
    if (this.uploading) throw new Error('A transfer is already in progress.')
    const id = url.searchParams.get('id')
    const project = url.searchParams.get('projectId')
    this.checkProject(project)
    const name = basename(url.searchParams.get('name') ?? '').replace(/[<>:"/\\|?*\p{C}]/gu, '_')
    if (name.length > 150 || !mediaExtensions.includes(extname(name).slice(1).toLowerCase()))
      throw new Error('Unsupported media file.')
    if (Number(req.headers['content-length']) > uploadLimit) throw new Error('File exceeds 8 GiB.')
    const root = join(this.controller.store.root, 'uploads')
    this.uploading = true
    try {
      await mkdir(root, { recursive: true })
      const folder = await mkdtemp(join(root, 'media-'))
      const file = join(folder, name)
      let bytes = 0
      try {
        const limit = new Transform({
          transform(chunk, encoding, done) {
            bytes += chunk.length
            if (bytes > uploadLimit) done(new Error('File exceeds 8 GiB.'))
            else done(null, chunk)
          },
        })
        await pipeline(req, limit, createWriteStream(file, { flags: 'wx' }), {
          signal: session.abort.signal,
        })
        session.abort.signal.throwIfAborted()
        this.checkProject(project)
        if (id) await this.controller.relink(id, file)
        else await this.controller.import([file])
        return true
      } catch (e) {
        if (!this.controller.store.project.media.some((m) => m.path === file)) {
          await unlink(file).catch(() => {})
          await rmdir(folder).catch(() => {})
        }
        throw e
      }
    } finally {
      this.uploading = false
    }
  }
}

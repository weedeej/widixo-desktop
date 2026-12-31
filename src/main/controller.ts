import { dialog, Notification, shell, type BrowserWindow } from 'electron'
import { AssistantNotifications } from '@widixo/core/shared/assistant-status'
import { apiEditLimitsSchema } from '@widixo/core/shared/cloud-provider'
import { existsSync } from 'node:fs'
import { readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { Extensions } from './extensions'
import { libraryName } from './extensions/libraries'
import {
  companionDetails,
  extensionActions,
  isExtensionAction,
  manageExtension,
} from './extensions/management'
import { z } from 'zod'
import {
  changeModel,
  mediaExtensions,
  timelineFor,
  type Event,
  type Provider,
  type TimelineTab,
} from '@widixo/core/shared/bridge'
import { durationOf, type Media } from '@widixo/core/shared/model'
import { directionSchema, requiredLibrariesSchema } from '@widixo/core/shared/direction'
import { desktopSelectionSchema } from '@widixo/core/shared/production'
import { acceptStory, lockScene, previewKey } from './production'
import { canvas } from '@widixo/core/shared/edit/validation'
import { toOtio, validateTimeline } from '@widixo/core/shared/edit'
import { assist } from './codex/agent'
import { CodexClient } from './codex/client'
import { codexExecutable, installCodex } from './codex/install'
import { Guidance } from './codex/guidance'
import type { AccountClient } from './accounts/client'
import type { DesktopProviders } from './accounts/providers'
import type { ApiEdit } from './accounts/api-edit'
import { accountTools } from './workspace'
import { LiveExtensions } from './extensions/updates'
import { CodexCatalog, turnOptions } from './codex/options'
import { probeMedia } from './perception'
import { Tools } from './tools'
import { canRead } from './media'
import { sourcePreview } from './source-preview'
import { previewRange } from './render/preview'
import type { Store } from './store'
import { run } from './process'
import { checkOriginal, workshopStatus, workspaceRoot } from './workshop/engine'
import { HostApprovals } from './workshop/approvals'
import { CompanionHost } from './companion/host'
import { Trust } from './companion/trust'
import { UpdateService } from './updates/service'
import { openFeedback } from './feedback'
import { Dependencies } from './dependencies/manager'

const name = z.string().trim().min(1).max(80)
const message = (e: unknown) =>
  e instanceof z.ZodError
    ? e.issues.map((i) => i.path.join('.') + ' ' + i.message).join(', ')
    : e instanceof Error
      ? e.message
      : String(e)

export class Controller {
  readonly updates = new UpdateService()
  restarting = false
  readonly tools: Tools
  readonly extensions: Extensions
  readonly companion: CompanionHost
  private task?: AbortController
  private notification?: Notification
  private notifications = new AssistantNotifications((event) => {
    if (this.disposed) return
    this.companion.publish(event)
    try {
      this.notification?.close()
      if (!event.value || !Notification?.isSupported()) return
      const { status, project } = event.value
      const notice = new Notification({ title: status + ': ' + project })
      notice.on('click', () => {
        if (this.window.isDestroyed()) return
        if (this.window.isMinimized()) this.window.restore()
        this.window.show()
        this.window.focus()
      })
      this.notification = notice
      notice.show()
    } catch {
      // OS notification availability must not change the result of an edit.
    }
  })
  private readonly approvals: HostApprovals
  private codexEdit?: { guidance: Guidance; nativeCodex: boolean }
  private apiEdit?: ApiEdit
  private readonly providers?: DesktopProviders
  private monitors = new Map<boolean, { task: AbortController; requestId?: string }>()
  private sources = new Map<
    boolean,
    { task: AbortController; requestId: string; projectId: string; media: Media }
  >()
  private previews = new Map<
    string,
    { output: Promise<string>; task: AbortController; waiting: Set<AbortSignal> }
  >()
  private clients = new Set<CodexClient>()
  private catalog: Provider = { connected: false, label: '', models: [] }
  private capabilities = new CodexCatalog()
  private connectingCodex = false
  constructor(
    readonly store: Store,
    readonly window: BrowserWindow,
    account?: Pick<AccountClient, 'request'> & { account: { providers?: boolean } },
    companionRoot?: string,
  ) {
    if (accountTools && account?.account.providers)
      this.providers = new accountTools.DesktopProviders(dirname(store.root), (path, body, signal) =>
        account.request(path, body, signal),
      )
    this.tools = new Tools(store)
    // Keep code, HTTP details, decision IDs and responses on the trusted desktop.
    this.approvals = new HostApprovals((value) => {
      this.notifications.observe({ type: 'host_approval', value })
      if (!this.window.isDestroyed())
        this.window.webContents.send('change', { type: 'host_approval', value } satisfies Event)
    }, dirname(store.root))
    this.extensions = new Extensions(dirname(store.root), this.approvals.request, () =>
      this.emit({ type: 'extensions_changed', value: null }),
    )
    this.companion = new CompanionHost(
      this,
      store.documents ? new Trust(join(dirname(store.root), 'companion.dat')) : undefined,
      companionRoot,
    )
    void this.companion.restore()
    store.onChange = (value) => this.emit({ type: 'state', value })
  }
  private emit = (event: Event) => {
    if (this.disposed) return
    if (event.type === 'state') {
      const { project } = event.value
      for (const { task, media, projectId } of this.sources.values())
        if (
          projectId !== project.id ||
          !project.media.some((m) => m.id === media.id && m.path === media.path)
        )
          task.abort()
    }
    const steerId = (this.apiEdit ?? this.codexEdit?.guidance)?.steerId
    if (event.type === 'progress' && event.value && steerId)
      event = { type: 'progress', value: { ...event.value, steerId } }
    this.notifications.observe(event)
    // Only the initiating desktop can direct a turn using its native Codex tools.
    if (this.codexEdit?.nativeCodex && event.type === 'progress' && event.value)
      this.companion.publish({
        type: 'progress',
        value: { ...event.value, steerId: undefined, brief: undefined, mediaLink: undefined },
      })
    else this.companion.publish(event)
    if (!this.window.isDestroyed()) this.window.webContents.send('change', event)
  }
  private disposed = false
  get busy() {
    return (
      !!this.task ||
      this.connectingCodex ||
      !!this.providers?.busy ||
      this.companion.busy ||
      this.restarting
    )
  }
  dispose() {
    this.disposed = true
    this.notification?.close()
    this.task?.abort()
    this.providers?.close()
    this.companion.dispose()
    for (const monitor of this.monitors.values()) monitor.task.abort()
    for (const source of this.sources.values()) source.task.abort()
    for (const c of this.clients) c.stop()
  }
  private publishProvider = (value: Provider) => {
    if (this.disposed) return value
    this.catalog = this.providers ? { ...value, accountProviders: true } : value
    this.emit({ type: 'provider', value: this.catalog })
    return this.catalog
  }
  private async provider(login = false): Promise<Provider> {
    const providers = this.providers
    if (providers?.usesApi) {
      const id = providers.id
      const current = await providers.current().catch(() => providers.unavailable())
      return id === providers.id ? this.publishProvider(current) : this.catalog
    }
    const executable = codexExecutable()
    const offline = { connected: false, models: [] }
    if (!executable)
      return this.publishProvider({
        ...offline,
        codexStatus: 'missing',
        label: 'Codex is not installed.',
      })
    if (!this.store.settings.linked && !login)
      return this.publishProvider({ ...offline, codexStatus: 'unlinked', label: 'Disconnected' })
    const capabilities = this.capabilities
    let value: Provider
    let client: CodexClient | undefined
    try {
      client = new CodexClient(this.store.root, false, 'media', executable)
      this.clients.add(client)
      await client.connect()
      value = await client.info(capabilities)
      // Reconnecting an unlinked profile may find an existing CLI session.
      if (login && value.codexStatus === 'signedOut') {
        try {
          await client.signIn((url) => shell.openExternal(url))
          value = await client.info(capabilities)
        } catch {
          // The browser can be closed, the request denied or the login expire.
          // Keep the sign-in button available without exposing CLI error details.
          value.label = 'ChatGPT sign-in did not finish. Please try again.'
        }
      }
    } catch {
      value = {
        ...offline,
        codexStatus: 'error',
        label: 'Could not connect to Codex. Check your installation and try again.',
      }
    } finally {
      if (client) {
        client.stop()
        this.clients.delete(client)
      }
    }
    // An earlier status check must not undo a newer connection or provider choice.
    if (this.disposed || providers?.usesApi || capabilities !== this.capabilities) return this.catalog
    if (login && value.connected && !this.store.settings.linked) this.store.configure({ linked: true })
    return this.publishProvider(value)
  }
  private async connectCodex(install: boolean) {
    this.connectingCodex = true
    try {
      if (install)
        await installCodex().catch(() => {
          throw new Error(
            'Could not install Codex. Check your connection and free disk space, then try again.',
          )
        })
      if (this.disposed) throw new Error('The workspace has closed.')
      if (install && !this.store.settings.linked) this.store.configure({ linked: true })
      this.capabilities = new CodexCatalog()
      const provider = await this.provider(!install)
      if (!provider.connected && !(install && provider.codexStatus === 'signedOut'))
        throw new Error(provider.label)
      return provider
    } finally {
      this.connectingCodex = false
    }
  }
  private apiAssistant(args: Record<string, unknown>, extractOnly = false) {
    if (!accountTools || !this.providers) throw new Error('No saved provider is available.')
    const { ApiEdit } = accountTools
    const providers = this.providers
    if (providers.busy) throw new Error('Wait for the provider change to finish.')
    return this.job(
      extractOnly ? 'Reading editorial decisions' : 'Preparing your edit',
      async (signal) => {
        const turn = new ApiEdit(this.store, this.extensions)
        if (!extractOnly) this.apiEdit = turn
        try {
          return await this.notifications.run(this.store.project.name, signal, () =>
            turn.run(
              providers,
              args,
              signal,
              this.emit,
              this.publishProvider,
              this.approvals.request,
              extractOnly,
            ),
          )
        } catch (e) {
          if (extractOnly) throw e
          this.store.log({ role: 'error', text: signal.aborted ? 'Stopped' : message(e) })
        } finally {
          this.apiEdit = undefined
        }
      },
    )
  }
  private async job<T>(
    label: string,
    fn: (signal: AbortSignal, progress: (fraction: number) => void) => Promise<T>,
    kind?: 'export',
  ) {
    if (this.task || this.restarting) throw new Error('Wait for the current task or stop it first.')
    const task = (this.task = new AbortController())
    const progress = (fraction?: number) =>
      this.emit({ type: 'progress', value: { label, fraction, kind } })
    progress()
    try {
      return await fn(task.signal, progress)
    } catch (e) {
      throw new Error(task.signal.aborted ? 'Stopped' : message(e))
    } finally {
      this.task = undefined
      this.emit({ type: 'progress', value: null })
    }
  }

  private async choose(multiple = true) {
    const result = await dialog.showOpenDialog(this.window, {
      properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
      filters: [{ name: 'Media', extensions: mediaExtensions }],
    })
    return result.filePaths
  }
  async import(paths: string[]) {
    if (!paths.length) return
    return this.job('Importing media', async (signal, progress) => {
      const items: Media[] = [],
        failed: string[] = []
      for (const path of new Set(paths)) {
        signal.throwIfAborted()
        if (this.store.project.media.some((m) => m.path === path)) continue
        try {
          if (!mediaExtensions.includes(extname(path).slice(1).toLowerCase()))
            throw new Error('Unsupported file type')
          await checkOriginal(this.store, path)
          items.push(await probeMedia(path, this.store.cache, signal))
        } catch (e) {
          failed.push(basename(path) + ' · ' + message(e))
        }
        progress((items.length + failed.length) / paths.length)
      }
      signal.throwIfAborted()
      if (items.length) this.store.putMedia(items)
      if (failed.length) throw new Error(failed.join('\n'))
    })
  }

  // Library playback has its own lifetime. It can run during an agent edit
  // without interrupting the monitor or acquiring the editing job lock.
  stopSourcePreview(phone: boolean, requestId?: string) {
    const current = this.sources.get(phone)
    if (current && (!requestId || requestId === current.requestId)) current.task.abort()
  }
  private async previewSource(media: Media, phone: boolean, requestId: string) {
    this.stopSourcePreview(phone)
    const task = new AbortController()
    this.sources.set(phone, { task, requestId, projectId: this.store.project.id, media })
    try {
      const file = await sourcePreview(media, this.store.cache, task.signal)
      return task.signal.aborted ? null : { file }
    } catch {
      if (task.signal.aborted) return null
      throw new Error('Could not prepare this source. Check the file and FFmpeg on the host.')
    } finally {
      if (this.sources.get(phone)?.task === task) this.sources.delete(phone)
    }
  }

  private async preview(
    time: number,
    phone: boolean,
    requestId?: string,
    tab?: TimelineTab,
    progressive = false,
  ) {
    this.monitors.get(phone)?.task.abort()
    const monitor = new AbortController()
    this.monitors.set(phone, { task: monitor, requestId })
    const { signal } = monitor
    const { cache } = this.store
    // Older clients show the live project and omit the tab. Never accept a
    // timeline, media path or draft payload from the requesting device.
    const timeline = tab ? timelineFor(this.store, tab) : this.store.project.timeline
    if (!timeline) return null
    const project = { ...this.store.project, timeline }
    const duration = durationOf(project.timeline)
    if (!duration) return null
    const digest = await previewKey(project)
    const reviewed = join(cache, 'review-' + digest + '.mp4')
    if (signal.aborted) return null
    if (existsSync(reviewed)) return { file: reviewed, start: 0, length: duration }
    // Older monitors cannot advance at host-selected boundaries, so give
    // them a single playable file. Never mistake a legacy cached slice for it.
    const whole = join(cache, 'monitor-' + digest + '-full.mp4')
    if (existsSync(whole)) return { file: whole, start: 0, length: duration }
    const { start, length } = progressive
      ? previewRange(duration, timeline.fps, time)
      : { start: 0, length: duration }
    const file = length === duration ? whole : join(cache, `monitor-${digest}-${start}-${length}.mp4`)
    if (!existsSync(file)) {
      // A simultaneous desktop and phone preview shares one encode. Seeking
      // cancels only that screen's subscription while the other is watching.
      let render = this.previews.get(file)
      if (!render) {
        const task = new AbortController()
        const output = this.tools
          .output(project, 'preview', task.signal, () => {}, {
            time: start,
            duration: length,
            output: file,
            progressive,
          })
          .finally(() => {
            if (this.previews.get(file) === render) this.previews.delete(file)
          })
        render = { output, task, waiting: new Set() }
        this.previews.set(file, render)
      }
      const { task, waiting, output } = render
      waiting.add(signal)
      signal.addEventListener(
        'abort',
        () => {
          waiting.delete(signal)
          if (!waiting.size && this.previews.get(file) === render) {
            this.previews.delete(file)
            task.abort()
          }
        },
        { once: true },
      )
      try {
        await output
      } catch (e) {
        if (!signal.aborted) throw e
      }
      if (signal.aborted) return null
    }
    return { file, start, length }
  }
  async prune() {
    const { cache } = this.store
    const files = await Promise.all(
      (await readdir(cache))
        .filter((f) => f.endsWith('.mp4') || /^source-[a-f0-9]{64}\.(m4a|jpg)$/.test(f))
        .map(async (f) => {
          const path = join(cache, f)
          return { path, ...(await stat(path)) }
        }),
    )
    let total = 0
    for (const file of files.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
      total += file.size
      if (total > 1024 ** 3) await unlink(file.path).catch(() => {})
    }
  }

  async relink(id: string, path: string) {
    const old = this.tools.media(id)
    return this.job('Relinking', async (signal) => {
      await checkOriginal(this.store, path)
      const replacement = await probeMedia(path, this.store.cache, signal)
      const restored = this.store.documents
        ? await this.store.documents.relink(this.store.project.id, old, replacement)
        : { ...replacement, id: old.id, context: old.context }
      if (
        restored.kind !== old.kind ||
        restored.duration + 1e-7 < old.duration ||
        (!restored.hasAudio && old.hasAudio)
      ) {
        throw new Error(
          'Choose the same media type with at least the original duration and audio tracks.',
        )
      }
      signal.throwIfAborted()
      this.store.putMedia([restored])
    })
  }
  private extensionsChanged(phone: boolean) {
    if (this.disposed) return
    // The initiating client already refreshes its catalog when the command resolves.
    const event: Event = { type: 'extensions_changed', value: null }
    if (!phone) this.companion.publish(event)
    else if (!this.window.isDestroyed()) this.window.webContents.send('change', event)
  }
  async command(tool: string, a: Record<string, any>, phone = false, session?: AbortSignal) {
    if (this.restarting || this.disposed) throw new Error('Widixo is restarting.')
    const { store, tools } = this
    const { project } = store
    if (tool.startsWith('cloud_') || tool === 'use_codex') {
      if (!this.providers) throw new Error('Sign in again to use saved API providers.')
      if ((this.task || this.connectingCodex) && !['cloud_status', 'cloud_active_models'].includes(tool))
        throw new Error('Wait for the current task or stop it first.')
      if (tool === 'use_codex') {
        if (phone) throw new Error('Select Codex on the paired desktop.')
        this.providers.useCodex()
        store.configure({ linked: true })
        this.capabilities = new CodexCatalog()
        return this.provider()
      }
      return this.providers.command(tool, a, phone, this.publishProvider)
    }
    if (['link', 'login', 'install_codex'].includes(tool)) {
      if (phone) throw new Error('Set up Codex on the desktop.')
      if (this.connectingCodex || this.providers?.busy)
        throw new Error('Wait for the provider change to finish.')
    }
    if (
      this.providers?.usesApi &&
      ['link', 'login', 'install_codex', 'model', 'inference', 'save_inference'].includes(tool)
    )
      throw new Error('Switch to Codex on the desktop first.')
    if (tool === 'skill_inspect') return this.extensions.skills.inspect(z.string().parse(a.id))
    if (tool === 'library_search')
      return this.extensions.libraries.search(
        z.string().trim().min(1).parse(a.query),
        session ?? new AbortController().signal,
      )
    if (tool === 'library_versions')
      return this.extensions.libraries.versions(
        libraryName.parse(a.name),
        session ?? new AbortController().signal,
      )
    if (tool === 'server_list') {
      const servers = await this.extensions.servers.details()
      return phone ? servers.map(companionDetails) : servers
    }
    if (isExtensionAction(tool)) {
      return this.job(extensionActions[tool], async (signal) => {
        if (phone && !session) throw new Error('Pair with this desktop first.')
        const result = await manageExtension(
          this.extensions,
          tool,
          a,
          session ? AbortSignal.any([session, signal]) : signal,
          phone
            ? async (action, pending) => {
                this.emit({ type: 'progress', value: { label: 'Waiting for desktop approval' } })
                const approved = await this.approvals.request(action, pending)
                if (approved) this.emit({ type: 'progress', value: { label: extensionActions[tool] } })
                return approved
              }
            : undefined,
        )
        this.extensionsChanged(phone)
        return result
      })
    }
    if (!phone)
      switch (tool) {
        case 'open_feedback':
          return openFeedback(a, (url) => shell.openExternal(url))
        case 'library_open':
          return shell.openExternal('https://www.npmjs.com/package/' + libraryName.parse(a.name))
        case 'pending_host_approval':
          return this.approvals.pending
        case 'answer_host_approval':
          return this.approvals.answer(
            z.uuid().parse(a.id),
            z.boolean().parse(a.accept),
            z.boolean().optional().parse(a.always),
          )
        case 'list_http_approvals':
          return this.approvals.listHttpApprovals()
        case 'revoke_http_approval':
          return this.approvals.revokeHttpApproval(z.hash('sha256').parse(a.key))
        case 'clear_http_approvals':
          return this.approvals.clearHttpApprovals()
        case 'host_access': {
          if (this.task) throw new Error('Wait for the current task or stop it first.')
          store.configure({ hostAccess: z.enum(['ask', 'full']).parse(a.mode) })
          return
        }
        case 'youtube_downloader':
          return new Dependencies(dirname(store.root)).selected('yt-dlp')
        case 'choose_downloader':
        case 'reset_downloader':
          return this.job('Updating YouTube downloader', async (signal) => {
            const dependencies = new Dependencies(dirname(store.root))
            let path: string | undefined
            if (tool === 'choose_downloader') {
              const result = await dialog.showOpenDialog(this.window, {
                title: 'Choose a trusted yt-dlp executable',
                properties: ['openFile'],
                filters: process.platform === 'win32' ? [{ name: 'yt-dlp', extensions: ['exe'] }] : [],
              })
              if (result.canceled || !result.filePaths[0]) return dependencies.selected('yt-dlp')
              path = result.filePaths[0]
            }
            await dependencies.select('yt-dlp', path, signal)
            return dependencies.selected('yt-dlp')
          })
        case 'skill_import':
          return this.job('Importing skill', async () => {
            const result = await dialog.showOpenDialog(this.window, {
              properties: ['openFile'],
              filters: [{ name: 'Markdown skill', extensions: ['md'] }],
            })
            if (!result.canceled && result.filePaths[0]) {
              const skill = await this.extensions.skills.install(result.filePaths[0])
              this.extensionsChanged(false)
              return skill
            }
          })
        case 'editor_ready':
          return this.updates.ready()
        case 'check_update':
        case 'choose_updates':
          return this.updates.check(this.window, tool === 'choose_updates', a.manual === true)
        case 'apply_update':
          if (this.companion.busy)
            throw new Error('Wait for the phone transfer to finish before updating.')
          return this.job(
            this.updates.standalone ? 'Downloading update' : 'Verifying update',
            async (signal, progress) => {
              try {
                return await this.updates.apply(z.string().parse(a.version), signal, progress, () => {
                  if (this.companion.busy)
                    throw new Error('Wait for the phone transfer to finish before restarting.')
                  this.restarting = true
                })
              } catch (error) {
                this.restarting = false
                throw error
              }
            },
          )
        case 'open_workshop': {
          const error = await shell.openPath(await workspaceRoot(store))
          if (error) throw new Error('Could not open the project folder.')
          return true
        }
        case 'companion_status':
          return this.companion.status
        case 'companion_start':
          return this.companion.start(z.string().parse(a.ip))
        case 'companion_web_start':
          return this.companion.startWeb()
        case 'companion_web_stop':
          return this.companion.stopWeb()
        case 'companion_certificate': {
          const certificate = this.companion.webCertificate()
          const result = await dialog.showSaveDialog(this.window, {
            title: 'Save the public web companion certificate',
            defaultPath: 'Widixo-' + this.companion.status.address?.split(':')[0] + '.cer',
            filters: [{ name: 'Public certificate', extensions: ['cer'] }],
          })
          if (result.filePath && !result.canceled) {
            if (!certificate.equals(this.companion.webCertificate()))
              throw new Error('The web certificate changed. Save it again.')
            await writeFile(result.filePath, certificate)
          }
          return this.companion.status
        }
        case 'companion_stop':
          this.companion.stop()
          return this.companion.startup(false)
        case 'companion_startup':
          return this.companion.startup(z.boolean().parse(a.enable))
        case 'companion_decide':
          return this.companion.decide(
            z.string().parse(a.code),
            z.boolean().parse(a.accept),
            z.boolean().optional().parse(a.remember),
          )
        case 'companion_revoke':
          return this.companion.revoke(z.uuid().optional().parse(a.id))
      }
    switch (tool) {
      case 'extensions':
        return this.extensions.catalog()
      case 'state':
        return store.snapshot
      case 'older_messages':
        return store.olderMessages(a.projectId, a.before)
      case 'workshop_status':
        return workshopStatus(store, AbortSignal.timeout(20000))
      case 'prepare_workshop':
        return this.job('Preparing production tools', (signal) => workshopStatus(store, signal, true))
      case 'provider':
        return this.connectingCodex ? this.catalog : this.provider()
      case 'cancel':
        this.task?.abort()
        return
      case 'answer_media_link':
      case 'answer_brief':
      case 'steer': {
        const guidance = this.apiEdit ?? this.codexEdit?.guidance
        if (!guidance || this.task?.signal.aborted)
          throw new Error('The assistant has finished. Send a new request.')
        if (phone && this.codexEdit?.nativeCodex)
          throw new Error('Continue this Codex request on the desktop.')
        if (tool === 'answer_media_link') return guidance.mediaReplacement.answer(a)
        if (tool === 'answer_brief') return guidance.answer(a)
        return guidance.steer(a)
      }
      case 'source_preview':
        return this.previewSource(
          tools.media(z.string().parse(a.mediaId)),
          phone,
          z.uuid().parse(a.requestId),
        )
      case 'stop_source_preview':
        return this.stopSourcePreview(phone, z.uuid().parse(a.requestId))
      case 'preview':
        return this.preview(
          z.number().parse(a.time),
          phone,
          z.string().max(80).optional().parse(a.requestId),
          z.enum(['timeline', 'agent']).optional().parse(a.tab),
          z.boolean().optional().parse(a.progressive),
        )
      case 'stop_preview': {
        // The phone can deliver a stale cancellation after the next request.
        const monitor = this.monitors.get(phone)
        if (monitor && monitor.requestId === a.requestId) monitor.task.abort()
        return
      }
      case 'engines':
        return Promise.all(
          ['ffmpeg', 'ffprobe'].map(async (c) => {
            try {
              return (await run(c, ['-version'])).toString().split(' ').slice(0, 3).join(' ')
            } catch {
              return c + ' unavailable'
            }
          }),
        )
      case 'reveal':
        if (canRead(store, a.file) || store.messages.some((m) => m.file === a.file)) {
          if (!existsSync(a.file)) throw new Error('This file is no longer available.')
          shell.showItemInFolder(a.file)
        }
        return
      case 'exports':
        return shell.openPath(store.exports)
      case 'tour_done':
        store.configure({ tourDone: true })
        return
    }
    if (this.task) throw new Error('Wait for the current task or stop it first.')
    switch (tool) {
      case 'api_edit_limits': {
        if (phone || !this.providers?.usesApi || this.providers.busy)
          throw new Error('Choose an API provider on the desktop first.')
        store.configure({ apiEditLimits: apiEditLimitsSchema.parse(a) })
        return
      }
      case 'media_sharing': {
        if (phone) throw new Error('Media sharing can only be changed on this computer.')
        const { enabled } = z.strictObject({ enabled: z.boolean() }).parse(a)
        store.configure({ shareAudio: enabled, shareVideo: enabled })
        return
      }
      case 'link':
        store.configure({ linked: z.boolean().parse(a.linked) })
        this.capabilities = new CodexCatalog()
        return this.provider()
      case 'install_codex':
      case 'login':
        return this.connectCodex(tool === 'install_codex')
      case 'model':
        store.configure(changeModel(this.catalog, store.settings, z.string().max(150).parse(a.model)))
        return
      case 'save_inference': {
        // Validate the complete selection before publishing a single state update.
        const selection = z
          .strictObject({
            model: z.string().max(150),
            effort: z.string().max(80),
            serviceTier: z.string().max(80),
          })
          .parse(a)
        turnOptions(this.catalog, selection)
        store.configure(selection)
        return
      }
      case 'inference': {
        const field = z.enum(['effort', 'serviceTier']).parse(a.field)
        const value = z.string().max(80).parse(a.value)
        const patch = { [field]: value }
        if (value) turnOptions(this.catalog, { ...store.settings, ...patch })
        store.configure(patch)
        return
      }
      case 'create':
        store.create(name.parse(a.name))
        return
      case 'switch':
        store.switch(a.id)
        return
      case 'rename':
        return store.rename(name.parse(a.name))
      case 'import':
        return this.import(await this.choose())
      case 'remove_media':
        return store.removeMedia(a.id)
      case 'context':
        return store.putMedia([{ ...tools.media(a.id), context: z.string().max(3000).parse(a.context) }])
      case 'relink': {
        const [path] = await this.choose(false)
        if (!path) return
        return this.relink(a.id, path)
      }
      case 'clear_chat':
        return store.clearChat()
      case 'remove_checkpoint':
        return store.removeCheckpoint(a.id)
      case 'save_direction':
        return store.saveDirection(
          z
            .strictObject({
              name,
              direction: directionSchema,
              requiredLibraries: requiredLibrariesSchema.optional(),
              id: z.string().min(1).optional(),
              version: z.int().positive().optional(),
            })
            .parse(a),
        )
      case 'remove_direction':
        return store.removeDirection(z.string().min(1).parse(a.id))
      case 'discard_storyboard': {
        store.requireStory(z.uuid().parse(a.revision))
        return store.stage()
      }
      case 'lock_scene':
        return lockScene(
          store,
          z.uuid().parse(a.revision),
          z.string().min(1).parse(a.id),
          z.boolean().parse(a.locked),
        )
      case 'review_storyboard':
        return this.job('Reviewing rough cut', (signal, p) =>
          new Tools(store).execute({ tool, args: { revision: z.uuid().parse(a.revision) } }, signal, p),
        )
      case 'apply_storyboard':
        return this.job('Checking preview', () => acceptStory(store, z.uuid().parse(a.revision)))
      case 'set_renderer': {
        const renderer = z.enum(['quick', 'production']).parse(a.renderer)
        if (renderer === 'quick' && project.timeline.clips.some((c) => c.scene || c.envelope?.length))
          throw new Error('Layered scenes and volume automation require Production.')
        return store.commit({
          ...project.timeline,
          ...canvas.parse({ width: a.width, height: a.height, fps: a.fps }),
          renderer,
        })
      }
      case 'suggest_direction': {
        if (!project.timeline.clips.length) throw new Error('Choose an edited timeline first.')
        if (this.providers?.usesApi) return this.apiAssistant(a, true)
        if (!store.settings.linked) throw new Error('Link Codex in Settings first.')
        const turn = new Tools(store, undefined, true)
        const options = turnOptions(this.catalog, store.settings)
        const prompt =
          'Suggest a creative template from my current cut. Inspect the approved sequence, scene reasons, framing, musical timing and observed edits. Call set_direction exactly once with all nine fields, using conditional rules and fallbacks suitable for unrelated footage. Keep personal details, project notes and quotations separate. Leave choices open when the evidence is weak. This is a read-only suggestion for my review. Do not claim it was saved.'
        return this.job('Reading editorial decisions', (signal) =>
          this.notifications.run(project.name, signal, async () => {
            await assist(turn, prompt, signal, this.emit, {
              ...options,
              provider: this.catalog,
              nativeCodex: false,
            })
            if (!turn.suggestion)
              throw new Error(
                'Codex did not return a complete suggestion. Your original rules are still editable.',
              )
            return turn.suggestion
          }),
        )
      }
      case 'assist': {
        const prompt = z.string().trim().min(1).parse(a.prompt)
        const requestId = z.uuid().optional().parse(a.requestId)
        if (this.providers?.usesApi) return this.apiAssistant(a)
        if (!store.settings.linked) throw new Error('Link Codex CLI in Settings first.')
        // Validation failures must reach the composer without consuming the draft.
        const options = turnOptions(this.catalog, store.settings)
        const turn = new Tools(store, desktopSelectionSchema.optional().parse(a.selection))
        turn.confirmHost = this.approvals.request
        turn.show = (value) => this.emit({ type: 'view', value })
        const mediaIds = z.array(z.string().min(1)).max(2000).optional().parse(a.mediaIds)
        if (mediaIds?.length) {
          const allowed = new Set(turn.production.pool.map((m) => m.id))
          if (new Set(mediaIds).size !== mediaIds.length || mediaIds.some((id) => !allowed.has(id)))
            throw new Error('Review the selected media before sending.')
        }
        if (a.revision) {
          store.requireStory(z.uuid().parse(a.revision))
          turn.production.resume()
        }
        const edit = async (signal: AbortSignal) => {
          turn.libraries = await this.extensions.enabledLibraries()
          if (turn.production.selection) turn.checkRequirements()
          const extra = await this.extensions.prepare(
            turn.production.project,
            prompt,
            a.selection || a.revision ? undefined : a.references,
            signal,
          )
          try {
            const updates = new LiveExtensions(this.extensions, () => turn.production.project, signal)
            const guidance = new Guidance(store, updates)
            const nativeCodex = !phone && store.settings.hostAccess === 'full'
            this.codexEdit = { guidance, nativeCodex }
            guidance.begin()
            await assist(
              turn,
              prompt,
              signal,
              this.emit,
              { ...options, provider: this.catalog, capabilities: this.capabilities, nativeCodex },
              {
                time: a.time,
                clipId: a.clipId,
                mediaIds,
              },
              requestId,
              extra,
              guidance,
            )
          } finally {
            const current = this.codexEdit
            this.codexEdit = undefined
            await current?.guidance.updates?.close()
            await extra?.mcp.close()
          }
        }
        try {
          const target = turn.production.active
            ? 'story'
            : turn.production.selection
              ? 'empty'
              : 'project'
          await this.job('Connecting to Codex', (signal) =>
            this.notifications.run(project.name, signal, () =>
              store.withAgent(target, () => edit(signal)),
            ),
          )
        } catch (e) {
          store.log({ role: 'error', text: message(e) })
        } finally {
          void this.provider()
        }
        return
      }
      case 'export': {
        const otio = a.format === 'otio'
        const ext = otio ? 'otio' : 'mp4'
        const filename = project.name.replace(/[<>:"/\\|?*]/g, '_') + '.' + ext
        const { filePath } = phone
          ? { filePath: join(store.exports, 'cutline-' + randomUUID() + '.' + ext) }
          : await dialog.showSaveDialog(this.window, {
              defaultPath: filename,
              filters: [{ name: otio ? 'OpenTimelineIO' : 'H.264 video', extensions: [ext] }],
            })
        if (!filePath) return false
        if (extname(filePath).toLowerCase() !== '.' + ext)
          throw new Error('Choose a .' + ext + ' destination.')
        if (project.media.some((m) => resolve(m.path).toLowerCase() === resolve(filePath).toLowerCase()))
          throw new Error('Choose a path different from the original media.')
        const errors = validateTimeline(project)
        if (errors.length) throw new Error(errors.join('\n'))
        return this.job(
          'Exporting ' + (phone ? filename : basename(filePath)),
          async (signal, progress) => {
            if (otio) await writeFile(filePath, JSON.stringify(toOtio(project), null, 2))
            else await tools.output(project, 'final', signal, progress, { output: filePath })
            if (phone) return { file: filePath, name: filename }
            shell.showItemInFolder(filePath)
            return filePath
          },
          'export',
        )
      }
      default: {
        const execute = (signal: AbortSignal, progress?: (fraction: number) => void) =>
          tools.execute({ tool, args: a }, signal, progress)
        const heavy = [
          'import_url',
          'import_youtube',
          'generate_music',
          'analyze_music',
          'detect_beats',
          'detect_downbeats',
          'detect_scenes',
          'analyze_motion',
          'track_object',
          'inspect_frames',
          'discover_moments',
          'annotate_moment',
          'music_map',
          'transcribe',
          'render_preview',
          'render_frame',
          'render_final',
        ]
        try {
          return heavy.includes(tool)
            ? await this.job(tool.replaceAll('_', ' '), execute)
            : await execute(new AbortController().signal)
        } catch (e) {
          throw new Error(message(e))
        }
      }
    }
  }
}

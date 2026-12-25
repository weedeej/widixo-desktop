import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Provider } from '@widixo/core/shared/bridge'
import type { ConfirmHost } from '../workshop/approvals'
import { NativeApprovals } from './native-approvals'
import { CodexCatalog } from './options'
import { version } from '../../../package.json'

// Support a native installation and both layouts of the Windows npm distribution.
// Never launch a command shell or interpolate the user's prompt into a command line.
function executable() {
  if (process.env.CUTLINE_CODEX) return process.env.CUTLINE_CODEX
  if (process.platform !== 'win32') return 'codex'
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const vendor = join(
      dir,
      'node_modules',
      '@openai',
      'codex',
      'node_modules',
      '@openai',
      'codex-win32-' + process.arch,
      'vendor',
      arch + '-pc-windows-msvc',
    )
    for (const path of [
      join(dir, 'codex.exe'),
      join(vendor, 'bin', 'codex.exe'),
      join(vendor, 'codex', 'codex.exe'),
    ]) {
      if (existsSync(path)) return path
    }
  }
  return 'codex.exe'
}

interface Pending {
  resolve: (value: any) => void
  reject: (e: Error) => void
}
const docs = [
  'remotion.dev',
  'react.dev',
  'developer.mozilla.org',
  'nodejs.org',
  'typescriptlang.org',
  'python.org',
  'numpy.org',
  'scipy.org',
  'opencv.org',
  'librosa.org',
  'pyav.org',
  'readthedocs.io',
  'ffmpeg.org',
  'npmjs.com',
  'pypi.org',
  'github.com',
]
type Packet = {
  id?: string | number
  method?: string
  params?: any
  error?: { code?: number; message: string }
  result?: any
}
const videoConnector = 'connector_openai_video_tool'
const metadataTool = 'video_understanding.get_metadata'
const videoTool = 'video_understanding.video_view'

export class CodexClient {
  private nextId = 1
  private pending = new Map<number, Pending>()
  private readonly approvals?: NativeApprovals
  private readonly reviews = new Map<
    string | number,
    { controller: AbortController; threadId: string; turnId?: string }
  >()
  private process: ChildProcessWithoutNullStreams
  private failure?: Error
  confirmHost?: ConfirmHost
  onExit = (_error: Error) => {}
  onEvent = (_method: string, _params: any) => {}
  onTool = async (_params: any): Promise<unknown> => {
    throw new Error('No project open')
  }

  constructor(
    readonly cwd: string,
    research = false,
    private readonly mode: 'editor' | 'media' | 'native' = 'editor',
  ) {
    const args = ['app-server', '--stdio']
    if (mode === 'native') this.approvals = new NativeApprovals()
    else {
      const flags = [
        'shell_tool',
        'view_image',
        ...(mode === 'editor' ? ['apps'] : []),
        'hooks',
        'image_generation',
        'code_mode',
        'computer_use',
        'browser_use',
        'plugins',
        'skill_mcp_dependency_install',
      ].flatMap((key) => ['--disable', key])
      args.push(
        '-c',
        research ? 'web_search="live"' : 'web_search="disabled"',
        ...(research ? ['-c', 'tools.web_search.allowed_domains=' + JSON.stringify(docs)] : []),
        '-c',
        'agents.enabled=false',
        ...flags,
      )
    }
    this.process = spawn(executable(), args, { cwd, windowsHide: true })
    this.process.stderr.resume()
    this.process.stdin.on('error', (error) => this.stop(error))
    this.process.once('error', () =>
      this.stop(new Error('Codex CLI unavailable. Install @openai/codex or set CUTLINE_CODEX.')),
    )
    this.process.once('close', () =>
      this.stop(new Error('Codex CLI closed. Check your installation and retry.')),
    )
    createInterface({ input: this.process.stdout }).on('line', (line) => {
      try {
        this.receive(JSON.parse(line))
      } catch (error) {
        this.stop(error as Error)
      }
    })
  }
  private send(packet: Packet) {
    if (!this.failure) this.process.stdin.write(JSON.stringify(packet) + '\n')
  }
  private async review(id: string | number, method: string, params: any) {
    if (!this.approvals) {
      this.send({ id, error: { code: -32601, message: 'Unsupported request' } })
      return
    }
    const controller = new AbortController()
    this.reviews.get(id)?.controller.abort()
    this.reviews.set(id, { controller, threadId: params?.threadId, turnId: params?.turnId })
    try {
      const result = await this.approvals.request(method, params, this.confirmHost, controller.signal)
      if (controller.signal.aborted) return
      if (result === undefined)
        this.send({ id, error: { code: -32601, message: 'Unsupported request' } })
      else this.send({ id, result })
    } catch {
      if (!controller.signal.aborted)
        this.send({ id, error: { code: -32603, message: 'Approval unavailable' } })
    } finally {
      if (this.reviews.get(id)?.controller === controller) this.reviews.delete(id)
    }
  }
  private receive({ method, id, params, result, error }: Packet) {
    if (this.failure) return
    if (method && id !== undefined) {
      if (typeof id !== 'string' && !Number.isSafeInteger(id)) return
      if (method === 'item/tool/call') {
        void this.onTool(params).then(
          (result) => this.send({ id, result }),
          () => this.send({ id, result: { success: false, contentItems: [] } }),
        )
      } else void this.review(id, method, params)
    } else if (method) {
      this.approvals?.observe(method, params)
      if (method === 'serverRequest/resolved') {
        this.reviews.get(params?.requestId)?.controller.abort()
      } else if (method === 'thread/closed' || method === 'turn/completed') {
        for (const review of this.reviews.values()) {
          if (review.threadId !== params?.threadId) continue
          if (method === 'thread/closed' || !review.turnId || review.turnId === params?.turn?.id)
            review.controller.abort()
        }
      }
      this.onEvent(method, params)
    } else if (typeof id === 'number') {
      const handler = this.pending.get(id)
      this.pending.delete(id)
      if (error) handler?.reject(new Error(error.message))
      else handler?.resolve(result)
    }
  }
  request(method: string, params: unknown = {}, timeout = 30000): Promise<any> {
    if (this.failure) return Promise.reject(this.failure)
    // The isolated discovery/media connection must never expose apps to a model.
    if (this.mode === 'media' && method.startsWith('turn/'))
      return Promise.reject(new Error('Media discovery cannot start an assistant turn.'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('Codex timed out during ' + method))
      }, timeout)
      this.pending.set(id, {
        resolve: (r) => {
          clearTimeout(timer)
          resolve(r)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.send({ id, method, params })
    })
  }
  async connect() {
    await this.request('initialize', {
      clientInfo: { name: 'cutline', title: 'Widixo', version },
      capabilities: { experimentalApi: true },
    })
    this.send({ method: 'initialized' })
  }
  async info(catalog = new CodexCatalog()): Promise<Provider> {
    const auth = await this.request('account/read', { refreshToken: false })
    // Independently authenticated providers can use Codex without a ChatGPT account.
    // Older CLIs omit this flag, so only an explicit false opts out of sign-in.
    const independent = auth.requiresOpenaiAuth === false
    const account = independent ? null : auth.account
    if (!independent && !account) return { connected: false, label: 'Sign in to Codex', models: [] }
    const [models, limits, settings, videoPlugin] = await Promise.all([
      this.request('model/list', { limit: 100 }, 8000).catch(() => null),
      account ? this.request('account/rateLimits/read', {}, 8000).catch(() => null) : null,
      this.request('config/read', {}, 8000).catch(() => null),
      this.videoAvailable(),
    ])
    const windows = [limits?.rateLimits?.primary, limits?.rateLimits?.secondary].filter(Boolean)
    return {
      connected: true,
      label: account?.planType ? 'ChatGPT ' + account.planType : 'Codex CLI',
      ...catalog.update(account, models?.data ?? [], settings?.config, videoPlugin),
      limits: windows.map((w) => ({
        percent: w.usedPercent,
        minutes: w.windowDurationMins,
        resetsAt: w.resetsAt,
      })),
    }
  }
  async videoAvailable(threadId?: string): Promise<boolean | undefined> {
    if (this.mode !== 'media') return
    try {
      const result = await this.request('app/installed', { threadId, forceRefresh: false }, 8000)
      const app = result.apps.find((item: { id: string }) => item.id === videoConnector)
      if (!app?.enabled || !app.callable) return false
      const inventory = await this.request(
        'mcpServerStatus/list',
        {
          threadId,
          serverName: 'codex_apps',
          connectorId: videoConnector,
          detail: 'toolsAndAuthOnly',
        },
        8000,
      )
      const server = inventory.data.find((item: { name: string }) => item.name === 'codex_apps')
      if (!server || server.toolsError) return
      return [metadataTool, videoTool].every((key) => Object.hasOwn(server.tools, key))
    } catch {
      // Older app servers and unavailable catalogs leave capability unknown.
      return
    }
  }
  async videoCall(threadId: string, action: 'metadata' | 'view', args: Record<string, unknown>) {
    if (this.mode !== 'media') throw new Error('Video access is unavailable.')
    return this.request('mcpServer/tool/call', {
      threadId,
      server: 'codex_apps',
      tool: action === 'metadata' ? metadataTool : videoTool,
      arguments: args,
    })
  }
  async signIn(open: (url: string) => Promise<void>) {
    const { authUrl } = await this.request('account/login/start', { type: 'chatgpt' })
    if (new URL(authUrl).protocol !== 'https:') throw new Error('Invalid sign-in link')
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Sign-in timed out')), 180000)
      this.onExit = (e) => {
        clearTimeout(timer)
        reject(e)
      }
      this.onEvent = (method, p) => {
        if (method !== 'account/login/completed') return
        clearTimeout(timer)
        if (p.success) resolve()
        else reject(new Error(p.error || 'Sign-in cancelled'))
      }
      void open(authUrl).catch((e) => {
        clearTimeout(timer)
        reject(e)
      })
    })
  }
  stop(error = new Error('Disconnected')) {
    if (this.failure) return
    this.failure = error
    for (const review of this.reviews.values()) review.controller.abort()
    this.reviews.clear()
    for (const handler of this.pending.values()) handler.reject(error)
    this.pending.clear()
    this.onExit(error)
    this.process.stdin.end()
    if (this.process.exitCode === null) this.process.kill()
  }
}

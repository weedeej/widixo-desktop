import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Provider } from '@widixo/core/shared/bridge'
import { modelCatalog } from './options'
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
  error?: { message: string }
  result?: any
}
export class CodexClient {
  private nextId = 1
  private pending = new Map<number, Pending>()
  private process: ChildProcessWithoutNullStreams
  private failure?: Error
  onExit = (_error: Error) => {}
  onEvent = (_method: string, _params: any) => {}
  onTool = async (_params: any): Promise<unknown> => {
    throw new Error('No project open')
  }

  constructor(
    readonly cwd: string,
    research = false,
  ) {
    const flags = [
      'shell_tool',
      'view_image',
      'apps',
      'hooks',
      'image_generation',
      'code_mode',
      'computer_use',
      'browser_use',
      'plugins',
      'skill_mcp_dependency_install',
    ].flatMap((key) => ['--disable', key])
    this.process = spawn(
      executable(),
      [
        'app-server',
        '--stdio',
        '-c',
        research ? 'web_search="live"' : 'web_search="disabled"',
        ...(research ? ['-c', 'tools.web_search.allowed_domains=' + JSON.stringify(docs)] : []),
        '-c',
        'agents.enabled=false',
        ...flags,
      ],
      { cwd, windowsHide: true },
    )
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
  private receive({ method, id, params, result, error }: Packet) {
    if (method && id !== undefined) {
      if (method === 'item/tool/call') {
        void this.onTool(params).then(
          (result) => this.send({ id, result }),
          () => this.send({ id, result: { success: false, contentItems: [] } }),
        )
      } else {
        // No fallback to shell, filesystem, external apps or approval prompts.
        this.process.stdin.write(
          JSON.stringify({ id, error: { code: -32601, message: 'Unsupported request' } }) + '\n',
        )
      }
    } else if (method) this.onEvent(method, params)
    else if (typeof id === 'number') {
      const handler = this.pending.get(id)
      this.pending.delete(id)
      if (error) handler?.reject(new Error(error.message))
      else handler?.resolve(result)
    }
  }
  request(method: string, params: unknown = {}, timeout = 30000): Promise<any> {
    if (this.failure) return Promise.reject(this.failure)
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
  async info(): Promise<Provider> {
    const { account } = await this.request('account/read', { refreshToken: false })
    if (!account) return { connected: false, label: 'Sign in to Codex', models: [] }
    const [models, limits, settings] = await Promise.all([
      this.request('model/list', { limit: 100 }, 8000).catch(() => null),
      this.request('account/rateLimits/read', {}, 8000).catch(() => null),
      this.request('config/read', {}, 8000).catch(() => null),
    ])
    const windows = [limits?.rateLimits?.primary, limits?.rateLimits?.secondary].filter(Boolean)
    return {
      connected: true,
      label: account.planType ? 'ChatGPT ' + account.planType : 'Codex CLI',
      ...modelCatalog(models?.data ?? [], settings?.config),
      limits: windows.map((w) => ({
        percent: w.usedPercent,
        minutes: w.windowDurationMins,
        resetsAt: w.resetsAt,
      })),
    }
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
    for (const handler of this.pending.values()) handler.reject(error)
    this.pending.clear()
    this.onExit(error)
    this.process.stdin.end()
    if (this.process.exitCode === null) this.process.kill()
  }
}

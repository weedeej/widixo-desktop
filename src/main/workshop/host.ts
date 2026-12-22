import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { mediaTools } from '../dependencies/media'

const windows = process.platform === 'win32'
const paths = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
const system = process.env.SystemRoot ?? 'C:\\Windows'

export const npmArgs = [
  '--ignore-scripts',
  '--no-audit',
  '--no-fund',
  '--no-progress',
  '--registry=https://registry.npmjs.org',
]

function binary(name: string, search = paths) {
  return search.map((dir) => join(dir, name + (windows ? '.exe' : ''))).find(existsSync)
}

// Find executables on the host PATH, never by running a shell in a project
// directory. In particular, Windows' System32\bash.exe enters a WSL guest.
export function programs() {
  const node = binary('node') ?? process.execPath
  const npm = windows
    ? [dirname(node), ...paths]
        .map((dir) => join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'))
        .find(existsSync)
    : paths
        .map((dir) => join(dir, 'npm'))
        .filter(existsSync)
        .map((dir) => realpathSync(dir))
        .find((p) => p.endsWith('.js'))
  const bash = windows
    ? binary('bash', [
        join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin'),
        ...paths.filter((dir) => !dir.toLowerCase().startsWith(system.toLowerCase())),
      ])
    : binary('bash')
  const python = binary(
    windows ? 'python' : 'python3',
    paths.filter((dir) => !/\\WindowsApps$/i.test(dir)),
  )
  return { node, npm, bash, python, ffmpeg: mediaTools?.executable('ffmpeg') ?? binary('ffmpeg') }
}

export interface Execution {
  cwd: string
  home: string
  signal: AbortSignal
  input?: string
  inputs?: Record<string, string>
  renderer?: boolean
  timeout?: number
}

// Host scripts are NOT sandboxed. Only launch generated code after the desktop
// user authorizes the action or enables full access. Avoid leaking inherited API keys, app
// configuration, proxy settings, preload flags, and package registry tokens.
export async function runHost(command: string, args: string[], options: Execution) {
  const { cwd, home, signal, timeout = 15 * 60_000 } = options
  signal.throwIfAborted()
  const limit = AbortSignal.any([signal, AbortSignal.timeout(timeout)])
  const env: NodeJS.ProcessEnv = {
    ...(windows
      ? {
          SystemRoot: system,
          WINDIR: system,
          ComSpec: join(system, 'System32', 'cmd.exe'),
          PATHEXT: '.COM;.EXE;.BAT;.CMD',
          APPDATA: home,
          LOCALAPPDATA: home,
          USERPROFILE: home,
        }
      : {}),
    HOME: home,
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    LANG: 'C.UTF-8',
    PATH: [...paths, mediaTools?.directory].filter(Boolean).join(delimiter),
    PYTHONPATH: join(cwd, '.python'),
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUTF8: '1',
    OMP_NUM_THREADS: '1',
    OPENBLAS_NUM_THREADS: '1',
    CUTLINE_INPUTS: JSON.stringify(options.inputs ?? {}),
    ...(options.renderer && { REMOTION_LICENSE_KEY: process.env.REMOTION_LICENSE_KEY }),
    ...(process.versions.electron && command === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  }
  const proc = spawn(command, args, { cwd, env, windowsHide: true, stdio: 'pipe', detached: !windows })
  let out = '',
    err = ''
  proc.stdout.setEncoding('utf8')
  proc.stderr.setEncoding('utf8')
  proc.stdout.on('data', (chunk) => {
    out = (out + chunk).slice(-16000)
  })
  proc.stderr.on('data', (chunk) => {
    err = (err + chunk).slice(-4000)
  })
  proc.stdin.on('error', () => {})
  // Cancel children (including Chromium and FFmpeg) before removing the job's inputs.
  const stop = () => {
    if (!proc.pid || proc.exitCode !== null) return
    if (!windows) {
      try {
        process.kill(-proc.pid, 'SIGKILL')
      } catch {
        proc.kill()
      }
      return
    }
    const killer = spawn(
      join(system, 'System32', 'taskkill.exe'),
      ['/PID', String(proc.pid), '/T', '/F'],
      {
        windowsHide: true,
        stdio: 'ignore',
      },
    )
    killer.once('error', () => proc.kill())
    killer.once('close', (code) => {
      if (code !== 0) proc.kill()
    })
  }
  limit.addEventListener('abort', stop, { once: true })
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      proc.once('error', reject)
      proc.once('close', resolve)
      proc.stdin.end(options.input)
    })
    signal.throwIfAborted()
    if (limit.aborted) throw new Error('The production task timed out. Use a shorter selection.')
    if (code !== 0)
      throw new Error((err || out || 'The host production task failed.').trim().slice(-3200))
    return out.trim()
  } finally {
    limit.removeEventListener('abort', stop)
  }
}

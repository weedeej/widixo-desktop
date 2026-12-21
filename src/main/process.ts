import { spawn } from 'node:child_process'
import { delimiter, join } from 'node:path'
import { mediaTools } from './dependencies/media'

interface RunOptions {
  cwd?: string
  signal?: AbortSignal
  maxBytes?: number
  /** A Windows CLI launcher may own a downloader, JS runtime and FFmpeg. */
  stopChildren?: boolean
  /** This child also launches FFmpeg or FFprobe, e.g. yt-dlp or Python. */
  needsMediaTools?: boolean
  /** Stream stdout instead of buffering it. Chunks may split lines or samples. */
  onData?: (chunk: Buffer) => void
}

/** Run a local media tool without a shell. Only retain a bounded tail of diagnostics. */
export async function run(command: string, args: string[], options: RunOptions = {}): Promise<Buffer> {
  const { cwd, signal, maxBytes = 8 * 1024 * 1024, onData } = options
  signal?.throwIfAborted()
  const direct = command === 'ffmpeg' || command === 'ffprobe'
  if (mediaTools && (direct || options.needsMediaTools)) await mediaTools.prepare(signal)
  const executable = direct ? (mediaTools?.executable(command) ?? command) : command
  const bin = options.needsMediaTools && mediaTools?.directory
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const tree = process.platform === 'win32' && options.stopChildren
    const child = spawn(executable, args, {
      cwd,
      env: bin
        ? { ...process.env, PATH: [process.env.PATH, bin].filter(Boolean).join(delimiter) }
        : undefined,
      signal: tree ? undefined : signal,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const chunks: Buffer[] = []
    let bytes = 0
    let stderr = ''
    let failure: Error | undefined
    const stop = () => {
      if (!tree || !child.pid || child.exitCode !== null) {
        child.kill()
        return
      }
      const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
      const killer = spawn(taskkill, ['/T', '/F', '/PID', String(child.pid)], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.on('error', () => child.kill())
      killer.on('close', (code) => {
        if (code !== 0) child.kill()
      })
    }
    const cancel = () => {
      failure ??= signal!.reason
      stop()
    }
    if (tree) signal?.addEventListener('abort', cancel, { once: true })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4096)
    })
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure) return
      try {
        if (onData) return onData(chunk)
        bytes += chunk.length
        if (bytes > maxBytes) throw new Error(`${command} output exceeds ${maxBytes} bytes.`)
        chunks.push(chunk)
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error))
        stop()
      }
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      failure ??=
        error.code === 'ENOENT'
          ? new Error(`Could not start ${command}. Check that it is installed and on PATH.`)
          : error
    })
    // Wait for the child to release its files before allowing caller cleanup.
    child.on('close', (code, reason) => {
      if (tree) signal?.removeEventListener('abort', cancel)
      if (failure) return reject(failure)
      if (code !== 0) {
        return reject(new Error(`${command} failed (${reason ?? code}). ${stderr.trim()}`.trim()))
      }
      resolve(Buffer.concat(chunks, bytes))
    })
  })
}

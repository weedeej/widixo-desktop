import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdtemp, open, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { skillBytes } from '@widixo/core/shared/extensions'

export const skillLimit = skillBytes
const missing = 'Install Node.js with npm and npx on the desktop, then restart Widixo.'

async function readBytes(path: string, limit: number) {
  if (!(await lstat(path)).isFile()) throw new Error('Choose a regular Markdown file, without a link.')
  const handle = await open(path, 'r')
  try {
    const { size } = await handle.stat()
    if (size > limit)
      throw new Error(
        limit === skillLimit ? 'Keep each skill under 64 KiB.' : 'Skill package is too large.',
      )
    const data = Buffer.alloc(size)
    const { bytesRead } = await handle.read(data, 0, size, 0)
    if (bytesRead !== size) throw new Error('The skill changed while opening. Try again.')
    return data
  } finally {
    await handle.close()
  }
}

function markdown(data: Buffer) {
  return new TextDecoder('utf-8', { fatal: true }).decode(data).replaceAll('\r\n', '\n')
}

export async function readMarkdown(path: string, limit = skillLimit) {
  return markdown(await readBytes(path, limit))
}

// npx uses npm exec internally. Only accept a single source and an optional
// skill selector, even when the user pastes the whole command from skills.sh.
export function packageArgs(input: string) {
  const text = input.trim().replace(/^npx +skills +add +/, '')
  const [source, flag, name, ...extra] = text.split(/ +/)
  const safeName = /^[a-zA-Z0-9][\w.-]{0,100}$/
  const shorthand = /^[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*(?:@[\w.-]+)?$/
  const url = /^https:\/\/[a-zA-Z0-9][\w.-]+(?:\/[\w@.#/-]*)?$/
  if (
    text.length > 512 ||
    (!shorthand.test(source) && !url.test(source)) ||
    source.split('/').includes('..') ||
    extra.length ||
    (flag !== undefined && (flag !== '--skill' || !name || !safeName.test(name)))
  )
    throw new Error(
      'Enter owner/repo, owner/repo@skill or an HTTPS skill URL. Only --skill name is accepted.',
    )
  return [
    '--yes',
    'skills@1.11.0',
    'add',
    source,
    ...(name ? ['--skill', name] : []),
    '--agent',
    'codex',
    '--copy',
    '--yes',
    '--no-gitignore',
  ]
}

function npx(args: string[]) {
  if (process.platform !== 'win32') return { executable: 'npx', args }
  // Avoid cmd.exe and .cmd wrappers. npm ships the JavaScript entry point
  // next to node.exe (or in the user's npm directory).
  const dirs = (process.env.PATH ?? '')
    .split(delimiter)
    .map((path) => path.replace(/^"|"$/g, ''))
    .filter(isAbsolute)
  const locate = (...parts: string[]) => dirs.map((dir) => join(dir, ...parts)).find(existsSync)
  const executable = locate('node.exe')
  const cli = locate('node_modules', 'npm', 'bin', 'npx-cli.js')
  if (!executable || !cli) throw new Error(missing)
  return { executable, args: [cli, ...args] }
}

async function install(cwd: string, parameters: string[], signal: AbortSignal) {
  const { executable, args } = npx(parameters)
  const env: Record<string, string> = {}
  for (const key of [
    'PATH',
    'PATHEXT',
    'SystemRoot',
    'WINDIR',
    'COMSPEC',
    'TEMP',
    'TMP',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
    'NODE_EXTRA_CA_CERTS',
  ]) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: 'ignore',
      env: {
        ...env,
        CI: '1',
        DISABLE_TELEMETRY: '1',
        DO_NOT_TRACK: '1',
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'Never',
        CODEX_HOME: join(cwd, '.codex'),
        npm_config_ignore_scripts: 'true',
      },
    })
    const cancel = () => {
      if (!child.pid || child.exitCode !== null) return
      if (process.platform === 'win32') {
        execFile(
          join(process.env.SystemRoot!, 'System32', 'taskkill.exe'),
          ['/pid', String(child.pid), '/t', '/f'],
          { windowsHide: true },
          (error) => {
            if (error) child.kill()
          },
        )
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill()
        }
      }
    }
    signal.addEventListener('abort', cancel, { once: true })
    child.on('error', () => reject(new Error(missing)))
    child.once('close', (code) => {
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) reject(new Error('Skill installation stopped or timed out.'))
      else if (code !== 0)
        reject(
          new Error(
            'Could not install the package. Check the source, network, Git and npm on this desktop.',
          ),
        )
      else resolve()
    })
  })
}

export type PackageSkill = {
  folder: string
  text: string
  references: Record<string, string>
  files?: Map<string, Buffer>
}

const packageLimit = 24 * 1024 ** 2

function checkPath(path: string) {
  const parts = path.split('/')
  if (
    path.length > 260 ||
    parts.length > 7 ||
    parts.some(
      (part) =>
        !part ||
        /[\p{C}:\\<>"|?*]|[. ]$/u.test(part) ||
        /^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part),
    )
  )
    throw new Error('Unsupported skill package path.')
}

// The archive is inert and never unpacked into the profile. Validate again
// before exposing paths to the program runner.
export function unpackSkill(raw: string) {
  const entries: unknown = JSON.parse(raw)
  if (!Array.isArray(entries) || entries.length > 1500) throw new Error('Invalid skill archive.')
  const files = new Map<string, Buffer>()
  const names = new Set<string>()
  let total = 0
  for (const entry of entries) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== 'string' ||
      typeof entry[1] !== 'string'
    )
      throw new Error('Invalid skill file.')
    const [path, value] = entry
    checkPath(path)
    const bytes = Buffer.from(value, 'base64')
    total += bytes.length
    if (total > packageLimit || names.has(path.toUpperCase()) || bytes.toString('base64') !== value)
      throw new Error('Invalid skill package contents.')
    names.add(path.toUpperCase())
    files.set(path, bytes)
  }
  if (!files.has('SKILL.md')) throw new Error('Missing SKILL.md.')
  return files
}

export async function readPackage(cwd: string, signal: AbortSignal) {
  const root = join(cwd, '.agents', 'skills')
  for (const path of [join(cwd, '.agents'), root]) {
    if (!(await lstat(path).catch(() => undefined))?.isDirectory())
      throw new Error('The package did not install any skills for Codex.')
  }
  const folders = (await readdir(root, { withFileTypes: true })).filter(
    (entry) => entry.isDirectory() && !entry.name.startsWith('.'),
  )
  if (!folders.length || folders.length > 128)
    throw new Error('Select a package with 1–128 skills or specify one with owner/repo@skill.')
  const skills: PackageSkill[] = []
  let total = 0
  for (const entry of folders) {
    signal.throwIfAborted()
    const directory = join(root, entry.name)
    const guide = await readBytes(join(directory, 'SKILL.md'), skillLimit).catch(() => undefined)
    if (!guide?.length) continue
    let text: string
    try {
      text = markdown(guide)
    } catch {
      continue
    }
    total += guide.length
    if (total > packageLimit) throw new Error('Skill package is too large.')
    const files = new Map([['SKILL.md', guide]])
    const references: Record<string, string> = {}
    let count = 0
    let size = 0
    async function scan(prefix: string) {
      for (const file of await readdir(join(directory, prefix), { withFileTypes: true })) {
        signal.throwIfAborted()
        if (++count > 1500) throw new Error('Too many files in skill package.')
        if (file.isSymbolicLink()) continue
        const name = prefix + file.name
        checkPath(name)
        if (file.isDirectory()) {
          await scan(name + '/')
          continue
        }
        if (!file.isFile() || name.toLowerCase() === 'skill.md') continue
        const bytes = await readBytes(join(directory, name), packageLimit - total)
        total += bytes.length
        files.set(name, bytes)
        if (/(^|\/)\./.test(name) || !/\.(md|mdx|txt)$/i.test(name) || bytes.length > 512 * 1024)
          continue
        let content: string
        try {
          content = markdown(bytes)
        } catch {
          continue // Binary data is still available to the installed program.
        }
        if (content && !content.includes('\0')) {
          size += Buffer.byteLength(content)
          if (size > 2 * 1024 ** 2)
            throw new Error('Skill references are too large. Choose a smaller package.')
          references[name] = content
        }
      }
    }
    await scan('')
    skills.push({ folder: entry.name, text, references, files })
  }
  if (!skills.length)
    throw new Error('No readable SKILL.md files under 64 KiB were found in this package.')
  return skills
}

export async function downloadSkillPackage(input: string, signal: AbortSignal) {
  const args = packageArgs(input)
  signal.throwIfAborted()
  const folder = await mkdtemp(join(tmpdir(), 'cutline-skills-'))
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(120000)])
    await install(folder, args, deadline)
    return await readPackage(folder, deadline)
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 4 })
  }
}

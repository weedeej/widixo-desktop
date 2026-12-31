import { execFile } from 'node:child_process'
import { existsSync, lstatSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { downloadVerified } from '../dependencies/manager'

// Pin the complete upstream package, including app-server helpers and resources.
const version = '0.180.0'
const filename = 'codex-package-x86_64-pc-windows-msvc.tar.gz'
const archive = {
  version,
  filename,
  url: 'https://github.com/openai/codex/releases/download/rust-v' + version + '/' + filename,
  size: 209374184,
  sha256: 'd2a45511115ca306fe7827d55e202af3ac25a200962a6ac4cdbb35a621dcfa8b',
}

function installed(file: string) {
  try {
    const info = statSync(file, { throwIfNoEntry: false })
    return info?.isFile() && info.size > 0
  } catch {
    // An inaccessible PATH entry shouldn't hide a usable installation later on.
    return false
  }
}

function toolsFolder() {
  const local = process.env.LOCALAPPDATA
  if (local && isAbsolute(local)) return join(local, 'Widixo', 'tools')
}

// Setup and the editor use the same discovery, independent of account state.
// Only absolute locations are trusted. Never search the open project's folder.
export function codexExecutable(): string | undefined {
  const { CUTLINE_CODEX, PATH, APPDATA, LOCALAPPDATA, CODEX_INSTALL_DIR } = process.env
  if (CUTLINE_CODEX && isAbsolute(CUTLINE_CODEX) && installed(CUTLINE_CODEX)) return CUTLINE_CODEX
  const dirs = (PATH ?? '')
    .split(delimiter)
    .map((path) => path.replace(/^"|"$/g, ''))
    .filter(isAbsolute)
  if (process.platform !== 'win32') return dirs.map((dir) => join(dir, 'codex')).find(installed)

  // Also find installations made after this process inherited its PATH.
  if (CODEX_INSTALL_DIR && isAbsolute(CODEX_INSTALL_DIR)) dirs.push(CODEX_INSTALL_DIR)
  if (LOCALAPPDATA && isAbsolute(LOCALAPPDATA))
    dirs.push(join(LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'))
  if (APPDATA && isAbsolute(APPDATA)) dirs.push(join(APPDATA, 'npm'))
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
  const vendor = ['codex-win32-' + process.arch, 'vendor', arch + '-pc-windows-msvc']
  for (const dir of new Set(dirs)) {
    const native = join(dir, 'codex.exe')
    if (installed(native)) return native
    const scope = join(dir, 'node_modules', '@openai')
    if (!existsSync(scope)) continue
    for (const root of [join(scope, 'codex', 'node_modules', '@openai'), scope]) {
      for (const layout of ['bin', 'codex']) {
        const file = join(root, ...vendor, layout, 'codex.exe')
        if (installed(file)) return file
      }
    }
  }
  const tools = toolsFolder()
  if (tools) {
    const managed = join(tools, 'codex', 'bin', 'codex.exe')
    if (installed(managed)) return managed
  }
}

// Only called after explicit consent. Both editions share one per-user copy
// without changing PATH, OpenAI's installer state or an existing CLI login.
export async function installCodex(): Promise<void> {
  if (codexExecutable()) return
  const tools = toolsFolder()
  if (process.platform !== 'win32' || process.arch !== 'x64' || !tools)
    throw new Error('Codex installation requires 64-bit Windows.')
  await mkdir(tools, { recursive: true })
  const stage = await mkdtemp(join(tools, '.codex-'))
  try {
    const signal = AbortSignal.timeout(180000)
    const file = join(stage, filename)
    const unpacked = join(stage, 'codex')
    await downloadVerified(archive, file, signal)
    await mkdir(unpacked)
    const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    await promisify(execFile)(tar, ['-xzf', file, '-C', unpacked], { windowsHide: true, signal })
    if (!installed(join(unpacked, 'bin', 'codex.exe'))) throw new Error('Missing Codex executable')
    const target = join(tools, 'codex')
    const partial = lstatSync(target, { throwIfNoEntry: false })?.isDirectory()
    if (codexExecutable()) return
    // A manually removed executable can leave a package behind. Preserve
    // that folder separately instead of merging or deleting unknown files.
    if (partial) await rename(target, stage + '-incomplete')
    await rename(unpacked, target).catch((error) => {
      // A second Setup or editor may have published its complete copy first.
      if (!codexExecutable()) throw error
    })
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 })
  }
}

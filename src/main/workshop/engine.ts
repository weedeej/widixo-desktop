import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  statfs,
  stat,
  writeFile,
} from 'node:fs/promises'
import { availableParallelism, freemem, totalmem } from 'node:os'
import { basename, dirname, join, resolve, relative, isAbsolute, sep } from 'node:path'
import type { WorkshopStatus } from '@widixo/core/shared/bridge'
import type { LibraryRequirement } from '@widixo/core/shared/extensions'
import type { Store } from '../store'
import type { Media } from '@widixo/core/shared/model'
import { npmArgs, programs, runHost } from './host'
import { LibraryRegistry } from '../extensions/libraries'
import { mediaTools } from '../dependencies/media'
import type { ConfirmHost } from './approvals'

const version = '4.0.549'
const app = process.versions.electron ? resolve(__dirname, '..') : resolve(__dirname, '../../..')
const base = process.versions.electron
  ? join(__dirname, 'assets', 'workshop')
  : join(app, 'assets', 'workshop')
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24)

function contains(directory: string, file: string) {
  const part = relative(directory, file)
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep)
}

async function directory(parent: string, name: string) {
  const dest = join(parent, name)
  await mkdir(dest, { recursive: true })
  if ((await realpath(dest)) !== dest) throw new Error('Use a workspace without linked directories.')
  return dest
}

async function workspaceBase(store: Store) {
  return directory(await realpath(store.root), 'workspaces')
}

export async function workspaceRoot(store: Store) {
  return directory(await workspaceBase(store), digest(store.project.id))
}

export async function checkOriginal(store: Store, path: string) {
  if (
    contains(join(store.root, 'workspaces'), resolve(path)) ||
    contains(join(await realpath(store.root), 'workspaces'), await realpath(path))
  )
    throw new Error(
      'Publish the workspace result through Assistant or copy it outside the workspace before importing.',
    )
}

// Never hand a model-provided file path to a process until every ancestor
// and the file itself have been checked. Reject NT device aliases as well.
async function checkedFile(folder: string, path: string, write = false) {
  const parts = path.split('/')
  if (
    parts.some(
      (p) =>
        !/^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(p) ||
        /[.]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p),
    )
  )
    throw new Error('Use a regular relative path inside the workspace.')
  const name = parts.pop()!
  let parent = folder
  for (const part of parts) parent = await directory(parent, part)
  const file = join(parent, name)
  const info = await lstat(file).catch((e) => {
    if (write && e.code === 'ENOENT') return
    throw e
  })
  if (info && (!info.isFile() || info.nlink !== 1 || (await realpath(file)) !== file))
    throw new Error('Choose a regular workspace file without links.')
  return file
}

async function temporary<T>(store: Store, action: (home: string) => Promise<T>) {
  const home = await mkdtemp(join(store.cache, 'job-'))
  try {
    return await action(home)
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 4 })
  }
}

const missingNpm = 'Install Node.js 22 or later with npm to prepare custom compositions.'
const readyFile = '.workshop-runtime'
async function revision() {
  return digest(await readFile(join(base, 'package-lock.json'), 'utf8'))
}
async function ready(folder: string) {
  return (
    existsSync(join(folder, 'node_modules', '@remotion', 'bundler', 'package.json')) &&
    (await readFile(join(folder, 'node_modules', readyFile), 'utf8').catch(() => '')) ===
      (await revision())
  )
}

// Install from the application's lockfile in a clean directory. The common
// dependency directory is an ancestor of every project's script folder.
// Node and Webpack resolve it without symlinks or editing a user's manifest.
const installs = new Map<string, Promise<void>>()
async function prepare(store: Store, signal: AbortSignal) {
  const folder = await workspaceBase(store)
  if (await ready(folder)) return
  const { node, npm } = programs()
  if (!npm) throw new Error(missingNpm)
  let install = installs.get(folder)
  if (!install) {
    install = temporary(store, async (home) => {
      const cwd = await directory(home, 'runtime')
      for (const file of ['package.json', 'package-lock.json'])
        await copyFile(join(base, file), join(cwd, file))
      await runHost(node, [npm, 'ci', ...npmArgs], { cwd, home, signal })
      signal.throwIfAborted()
      const modules = join(cwd, 'node_modules')
      await writeFile(join(modules, readyFile), await revision())
      const dest = join(folder, 'node_modules')
      if (existsSync(dest)) {
        if (!existsSync(join(dest, readyFile)) || (await realpath(dest)) !== dest)
          throw new Error('Move the unmanaged node_modules folder outside the workspaces folder.')
        await rename(dest, join(home, 'previous'))
      }
      await rename(modules, dest)
    }).finally(() => installs.delete(folder))
    installs.set(folder, install)
  }
  await install
  signal.throwIfAborted()
}

export async function workshopStatus(
  store: Store,
  signal: AbortSignal,
  setup = false,
): Promise<WorkshopStatus> {
  signal.throwIfAborted()
  if (setup) await prepare(store, signal)
  const disk = await statfs(store.root)
  const tools = programs()
  const installed = await ready(await workspaceBase(store))
  signal.throwIfAborted()
  return {
    runtime: 'host',
    ready: installed,
    node: !!tools.npm,
    python: !!tools.python,
    bash: !!tools.bash,
    detail: installed
      ? 'Custom Remotion tools are ready on this host.'
      : tools.npm
        ? 'Prepare custom Remotion tools here or on first use.'
        : missingNpm,
    version,
    cpus: availableParallelism(),
    freeGB: Math.floor((disk.bavail * disk.bsize) / 1024 ** 3),
    memoryGB: Math.round(totalmem() / 1024 ** 3),
    freeMemoryGB: Math.floor(freemem() / 1024 ** 3),
  }
}

export interface Input {
  media: Media
  path: string
}

export class Engine {
  private readonly id: string
  constructor(
    private store: Store,
    private scope: string,
    private confirm: ConfirmHost | undefined,
  ) {
    this.id = store.project.id
  }
  private async folder(signal: AbortSignal, title: string, detail: string) {
    signal.throwIfAborted()
    if (this.store.settings.hostAccess !== 'full' && !(await this.confirm?.({ title, detail }, signal)))
      throw new Error('Host code was not approved. Continue with standard editor tools.')
    signal.throwIfAborted()
    if (this.store.project.id !== this.id) throw new Error('The active project changed.')
    const folder = await directory(await workspaceRoot(this.store), digest(this.scope))
    await directory(folder, 'public')
    return folder
  }
  async write(path: string, text: string, replace: boolean, signal: AbortSignal) {
    const folder = await this.folder(signal, (replace ? 'Replace ' : 'Save ') + path + '?', text)
    const dest = await checkedFile(folder, path, true)
    if (!replace) return writeFile(dest, text, { flag: 'wx', signal })
    // Atomic replacement cannot follow an existing link into a user file.
    const tmp = dest + '.' + randomUUID()
    try {
      await writeFile(tmp, text, { flag: 'wx', signal })
      await rename(tmp, dest)
    } finally {
      await rm(tmp, { force: true })
    }
  }
  async packages(ecosystem: 'npm' | 'pypi', packages: string[], signal: AbortSignal) {
    const syntax =
      ecosystem === 'npm'
        ? /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*@\d+\.\d+\.\d+(?:-[\w.-]+)?$/
        : /^[a-z0-9][\w.-]*==\d+(?:\.\d+){1,3}$/i
    if (!packages.length || packages.some((p) => !syntax.test(p) || /[\r\n]/.test(p)))
      throw new Error('Use exact public package versions, e.g. npm name@1.2.3 or PyPI name==1.2.3.')
    const cwd = await this.folder(
      signal,
      'Install ' + (ecosystem === 'npm' ? 'npm' : 'Python') + ' packages?',
      packages.join('\n'),
    )
    const { node, npm, python } = programs()
    await temporary(this.store, async (home) => {
      if (ecosystem === 'npm') {
        if (!npm) throw new Error(missingNpm)
        const install = await directory(home, 'packages')
        const target = join(cwd, 'node_modules')
        const manifest = join(target, '.workshop-packages')
        const known: string[] = existsSync(target) ? JSON.parse(await readFile(manifest, 'utf8')) : []
        if (
          !Array.isArray(known) ||
          known.some((p) => typeof p !== 'string' || !syntax.test(p)) ||
          (existsSync(target) && (await realpath(target)) !== target)
        )
          throw new Error('Use an app-managed project dependency directory.')
        const versions = new Map([...known, ...packages].map((p) => [p.slice(0, p.lastIndexOf('@')), p]))
        const all = [...versions.values()]
        await writeFile(join(install, 'package.json'), '{"private":true}')
        await runHost(node, [npm, 'install', ...npmArgs, '--no-save', ...all], {
          cwd: install,
          home,
          signal,
        })
        const result = join(install, 'node_modules')
        await writeFile(join(result, '.workshop-packages'), JSON.stringify(all))
        if (existsSync(target)) await rename(target, join(home, 'prior'))
        await rename(result, target)
      } else {
        if (!python) throw new Error('Install Python 3 on the host for Python packages.')
        const target = await directory(cwd, '.python')
        await runHost(
          python,
          [
            '-I',
            '-m',
            'pip',
            'install',
            '--isolated',
            '--no-input',
            '--only-binary=:all:',
            '--no-cache-dir',
            '--upgrade',
            '--target',
            target,
            ...packages,
          ],
          { cwd: home, home, signal },
        )
      }
    })
  }
  async run(language: 'node' | 'python' | 'bash', inputs: Input[], code: string, signal: AbortSignal) {
    const runtime = { node: 'Node.js', python: 'Python', bash: 'Bash' }[language]
    const cwd = await this.folder(signal, 'Run this ' + runtime + ' script on your computer?', code)
    const { node, python, bash } = programs()
    const exe = { node, python, bash }[language]
    if (!exe)
      throw new Error(
        'Install ' +
          (language === 'bash' ? 'Bash (Git Bash on Windows)' : 'Python 3') +
          ' on the host or use Node.',
      )
    if (
      language === 'node' &&
      /(?:from|import|require)\s*\(?\s*['"][^./]/.test(code.replaceAll('node:', './'))
    )
      await prepare(this.store, signal)
    const args = {
      node: ['--input-type=module', '-'],
      python: ['-B', '-'],
      bash: ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-s'],
    }
    return temporary(this.store, async (home) => {
      const copies: Record<string, string> = {}
      for (const input of inputs) {
        signal.throwIfAborted()
        const source = await realpath(input.media.path)
        if (!(await stat(source)).isFile()) throw new Error('Choose a local file as input.')
        const file = join(home, basename(input.path))
        await copyFile(source, file)
        await chmod(file, 0o444)
        copies[input.media.id] = file
      }
      return runHost(exe, args[language], { cwd, home, signal, input: code, inputs: copies })
    })
  }
  async render(
    entry: string,
    composition: string,
    output: string,
    preview: boolean,
    signal: AbortSignal,
  ): Promise<LibraryRequirement[]> {
    const folder = await this.folder(signal, 'Run this custom composition?', entry + '\n' + composition)
    await checkedFile(folder, entry)
    await checkedFile(folder, output, true)
    await prepare(this.store, signal)
    const runtime = await workspaceBase(this.store)
    return temporary(this.store, async (home) => {
      const libraries = await new LibraryRegistry(dirname(this.store.root)).imports()
      await writeFile(join(home, 'imports.json'), JSON.stringify(libraries), { signal })
      await runHost(
        programs().node,
        [
          join(base, 'render.cjs'),
          JSON.stringify({
            runtime,
            folder,
            entry,
            composition,
            output,
            preview,
            home,
            test: !!process.env.NODE_TEST_CONTEXT,
          }),
        ],
        { cwd: app, home, renderer: true, signal, timeout: 60 * 60_000 },
      )
      const used = new Set(JSON.parse(await readFile(join(home, 'used.json'), 'utf8')))
      return libraries.flatMap(({ name, version }) => (used.has(name) ? [{ name, version }] : []))
    })
  }
  async encode(input: string, options: string[], output: string, signal: AbortSignal) {
    const cwd = await this.folder(signal, 'Import this workspace file?', input)
    const src = await checkedFile(cwd, input)
    await mediaTools?.prepare(signal)
    const { ffmpeg } = programs()
    if (!ffmpeg) throw new Error('Install FFmpeg on the host.')
    await temporary(this.store, (home) =>
      runHost(
        ffmpeg,
        [
          '-nostdin',
          '-v',
          'error',
          '-n',
          '-protocol_whitelist',
          'file',
          '-format_whitelist',
          'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,flv,ogg,wav,flac,mp3,aac,image2,png_pipe,jpeg_pipe,webp_pipe,gif,apng,bmp_pipe',
          '-i',
          src,
          '-map_metadata',
          '-1',
          ...options,
          '-fs',
          String(4 * 1024 ** 3),
          output,
        ],
        { cwd: home, home, signal },
      ),
    )
    if ((await stat(output)).size >= 4 * 1024 ** 3) throw new Error('Split results larger than 4 GiB.')
  }
}

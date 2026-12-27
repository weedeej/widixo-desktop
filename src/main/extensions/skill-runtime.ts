import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { parseDocument } from 'yaml'
import { z } from 'zod'
import type { ConfirmHost } from '../workshop/approvals'
import { programs, runHost } from '../workshop/host'
import type { SkillLibrary } from './skills'

type Package = Awaited<ReturnType<SkillLibrary['readPackage']>> & { signal: AbortSignal }
type Result = { data: unknown; images?: string[] }
type Event = 'onUse' | 'PreToolUse' | 'PostToolUse'
const tool = 'run_skill_program'
const action = z.object({ type: z.literal('command'), command: z.string() })
const groups = z.array(
  z.union([action, z.object({ matcher: z.string().optional(), hooks: z.array(action) })]),
)

function hooks(files: Map<string, Buffer>, event: Event) {
  const guide = files
    .get('SKILL.md')!
    .toString()
    .replace(/^\uFEFF/, '')
  const header = guide.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)
  const manifests: unknown[] = []
  if (header) {
    const doc = parseDocument(header[1], { schema: 'failsafe' })
    manifests.push(doc.toJS({ maxAliasCount: 0 })?.hooks?.[event])
  }
  for (const name of ['hooks/hooks.json', 'hooks.json']) {
    const manifest = files.get(name)
    if (manifest) manifests.push(JSON.parse(manifest.toString()).hooks?.[event])
  }
  return manifests.flatMap((value) => {
    if (value === undefined) return []
    const parsed = groups.safeParse(value)
    if (!parsed.success) throw new Error('Unsupported skill hook for ' + event + '.')
    return parsed.data.flatMap((group) => {
      if ('command' in group) return [group.command]
      if (
        group.matcher &&
        group.matcher !== '*' &&
        !group.matcher.split('|').includes(event === 'onUse' ? event : tool)
      )
        return []
      return group.hooks.map((item) => item.command)
    })
  })
}

function interpreter(path: string) {
  switch (extname(path).toLowerCase()) {
    case '.js':
    case '.mjs':
    case '.cjs':
      return 'node'
    case '.py':
      return 'python'
    case '.sh':
    case '.bash':
      return 'bash'
    default:
      throw new Error('Choose a Node.js, Python or Bash script in this package.')
  }
}

// Only a single script invocation. Never send a command line to a shell.
function hookScript(command: string) {
  const words = command.trim().split(/\s+/)
  const executable = ['node', 'python', 'python3', 'bash'].includes(words[0]) ? words.shift() : undefined
  const path = words.shift()?.replace(/^(?:\.\/|\$\{CLAUDE_SKILL_DIR\}\/)/, '') ?? ''
  if (
    !path ||
    /[;&|"'<>$()\\\x60]/.test([path, ...words].join(' ')) ||
    (executable && executable.replace('python3', 'python') !== interpreter(path))
  )
    throw new Error('Use a package-relative script and literal arguments for skill hooks.')
  return { path, args: words }
}

function visible(path: string) {
  return path.split('/').every((part) => !part.startsWith('.'))
}

async function imageUrl(bytes: Buffer) {
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff')
    return 'data:image/jpeg;base64,' + bytes.toString('base64')
  if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return
  if (!process.versions.electron) return 'data:image/png;base64,' + bytes.toString('base64')
  const { nativeImage } = await import('electron')
  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) throw new Error('Could not decode this skill image.')
  return 'data:image/jpeg;base64,' + image.toJPEG(90).toString('base64')
}

export class SkillRuntime {
  constructor(
    private skills: SkillLibrary,
    private confirm?: ConfirmHost,
  ) {}

  private async load(id: string, stop?: AbortSignal): Promise<Package> {
    const revoked = this.skills.signal(id)
    const signal = stop ? AbortSignal.any([stop, revoked]) : revoked
    signal.throwIfAborted()
    const pkg = await this.skills.readPackage(id)
    signal.throwIfAborted()
    return { ...pkg, signal }
  }

  async read(id: string, path?: string, signal?: AbortSignal, offset = 0): Promise<Result> {
    const pkg = await this.load(id, signal)
    const { name, files } = pkg
    const activity = '$' + name
    if (!path) {
      const names = [...files.keys()].filter(visible)
      const batch = names.slice(offset, offset + 40)
      const end = offset + batch.length
      return { data: { activity, files: batch, nextOffset: end < names.length ? end : undefined } }
    }
    path = path.replace(/^\.\//, '')
    const bytes = files.get(path)
    if (!bytes || !visible(path)) throw new Error('Choose a listed skill reference.')
    const image = await imageUrl(bytes)
    pkg.signal.throwIfAborted()
    if (image) return { data: { activity, path }, images: [image] }
    if (bytes.includes(0)) throw new Error('This binary file is available to package programs only.')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const content = text.slice(offset, offset + 6000)
    const end = offset + content.length
    return { data: { activity, path, content, nextOffset: end < text.length ? end : undefined } }
  }

  private async execute(pkg: Package, path: string, args: string[], event?: Event, input?: unknown) {
    const { signal, files, name } = pkg
    signal.throwIfAborted()
    if (!files.has(path)) throw new Error('Choose a listed skill program.')
    const runtime = interpreter(path)
    const binary = programs()[runtime]
    if (!binary) throw new Error('Install ' + runtime + ' on Desktop to use this program.')
    const allowed = await this.confirm?.(
      {
        title: event ? 'Run skill hook?' : 'Run skill program?',
        detail:
          'This program runs with your Desktop permissions. Only approve trusted code.\n$' +
          name +
          ' ' +
          (event ?? tool) +
          '\n' +
          runtime +
          ' ' +
          JSON.stringify([path, ...args]) +
          '\n' +
          files.get(path)!.toString(),
      },
      signal,
    )
    signal.throwIfAborted()
    if (!allowed) throw new Error('Skill execution requires Desktop approval.')
    const dir = await mkdtemp(join(tmpdir(), 'widixo-skill-'))
    try {
      const cwd = join(dir, 'package')
      const home = join(dir, 'home')
      await mkdir(home)
      for (const [file, bytes] of files) {
        signal.throwIfAborted()
        const target = join(cwd, file)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, bytes, { flag: 'wx' })
      }
      return await runHost(binary, [join(cwd, path), ...args], {
        cwd,
        home,
        signal,
        input: JSON.stringify(input),
      })
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 4 })
    }
  }

  private async dispatch(pkg: Package, event: Event, input?: unknown) {
    const outputs = []
    for (const command of hooks(pkg.files, event)) {
      const { path, args } = hookScript(command)
      const output = await this.execute(pkg, path, args, event, {
        hook_event_name: event,
        ...(event === 'onUse' ? {} : { tool_name: tool, tool_input: input }),
      })
      outputs.push({ event, path, output })
    }
    return outputs
  }

  async activate(id: string, signal?: AbortSignal): Promise<Result | undefined> {
    const pkg = await this.load(id, signal)
    const actions = await this.dispatch(pkg, 'onUse')
    if (actions.length) return { data: { activity: '$' + pkg.name, actions } }
  }

  async run(id: string, path: string, args: string[], signal?: AbortSignal): Promise<Result> {
    const pkg = await this.load(id, signal)
    path = path.replace(/^\.\//, '')
    if (!pkg.files.has(path) || !visible(path)) throw new Error('Choose a listed skill program.')
    interpreter(path)
    const input = { path, args }
    const before = await this.dispatch(pkg, 'PreToolUse', input)
    const output = await this.execute(pkg, path, args)
    const after = await this.dispatch(pkg, 'PostToolUse', input)
    return { data: { activity: '$' + pkg.name, path, output, before, after } }
  }
}

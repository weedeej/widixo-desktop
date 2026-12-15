import { randomUUID } from 'node:crypto'
import { mkdir, rename, unlink } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { z } from 'zod'
import { inspectFrames, probeMedia } from '../perception'
import { inspectTimes } from '../perception/frames'
import type { Tools, Result } from '../tools'
import { Engine, workshopStatus, type Input } from './engine'

const relative = z
  .string()
  .max(180)
  .regex(/^[a-zA-Z0-9_][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9._-]*)*$/)
const text = z.string().min(1).max(128000)
const mediaIds = z.array(z.string().min(1)).max(32).optional()
const background = z.boolean().optional()
const name = z.string().trim().min(1).max(80).optional()
const preview = z.boolean().optional()
export const workshopTools = {
  workshop_status: {
    description:
      'Check host CPU, disk space, Python, Bash and readiness for custom Remotion production.',
    schema: z.strictObject({}),
  },
  run_script: {
    description:
      'Run Node (ES module), Python or Bash in the host project workspace after desktop approval. CUTLINE_INPUTS maps supplied mediaIds to temporary read-only copies. Use relative output paths inside this workspace only. Limit output to essential findings. Set background to continue other work, then collect_job.',
    schema: z.strictObject({
      language: z.enum(['bash', 'python', 'node']),
      code: text,
      mediaIds,
      background,
    }),
  },
  write_script: {
    description:
      'Save editable UTF-8 code or project data at a relative path. Inspect existing files first. Set replace only for intentional revisions.',
    schema: z.strictObject({ path: relative, content: text, replace: z.boolean().optional() }),
  },
  install_packages: {
    description:
      'Install exact public npm name@version or PyPI name==version dependencies for this project. Requires desktop host approval. No npm lifecycle scripts or Python source builds.',
    schema: z.strictObject({
      ecosystem: z.enum(['npm', 'pypi']),
      packages: z.array(z.string().min(1).max(120)).min(1).max(12),
    }),
  },
  render_composition: {
    description:
      'Render a custom Remotion entry with registerRoot and a composition ID. Use local public/ derivatives. Returns a playable Widixo preview by default. Set preview=false for a full-size editable source in Media. No external player.',
    schema: z.strictObject({
      entry: relative,
      composition: z.string().regex(/^[a-zA-Z0-9-]{1,100}$/),
      name,
      preview,
      background,
    }),
  },
  publish_media: {
    description:
      'Bring a project file into Widixo as video (MP4), image (PNG) or audio (WAV). Set preview=true for a playable video proof or to inspect a still/contact sheet without adding it to Media. A proof does not establish source context.',
    schema: z.strictObject({ path: relative, kind: z.enum(['video', 'image', 'audio']), name, preview }),
  },
  collect_job: {
    description:
      'Wait for or cancel a background production job in this turn. Consume every result before finishing.',
    schema: z.strictObject({ jobId: z.string().min(1), cancel: z.boolean().optional() }),
  },
}

type Complete = () => Promise<Result>
interface Task {
  stop: AbortController
  engine: Engine
  result: Promise<{ finish: Complete } | { error: unknown }>
}

async function confirmHostExecution() {
  if (!process.versions.electron) return false
  const { dialog }: typeof import('electron') = require('electron')
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    buttons: ['Cancel', 'Allow for this request'],
    defaultId: 0,
    cancelId: 0,
    message: 'Allow the assistant to run code on this computer?',
    detail:
      'For this editing request, custom scripts, package installs and compositions can run with your user permissions. They can access your files and the network. Only allow requests and project code you trust. Standard timeline editing and export work without this permission.',
  })
  return response === 1
}

// Launching a job never updates the editor. Only a successful foreground
// result or an explicit collection may add a source, serialized with edits.
export class Workshop {
  private jobs = new Map<string, Task>()
  private engines = new Map<string, Engine>()
  private approval?: Promise<boolean>
  constructor(
    private tools: Tools,
    private confirm = confirmHostExecution,
  ) {}
  private async approve() {
    this.approval ??= this.confirm()
    if (!(await this.approval))
      throw new Error('Host code was not approved. Continue with standard editor tools.')
  }
  private engine() {
    const { production, store } = this.tools
    const scope = production.workspace
    let engine = this.engines.get(scope)
    if (!engine) {
      engine = new Engine(store, scope, () => this.approve())
      this.engines.set(scope, engine)
    }
    return engine
  }
  private inputs(ids: string[] = []): Input[] {
    return [...new Set(ids)].map((id) => {
      const media = this.tools.media(id)
      const suffix = extname(media.path).toLowerCase()
      if (!/^[\w-]+$/.test(id) || !/^\.[a-z0-9]{1,8}$/.test(suffix))
        throw new Error('Select a source with a supported media extension.')
      return { media, path: id + suffix }
    })
  }
  private async launch(
    parallel: boolean | undefined,
    signal: AbortSignal,
    task: (signal: AbortSignal) => Promise<Complete>,
  ): Promise<Result> {
    if (!parallel) return (await task(signal))()
    if (this.jobs.size >= 2)
      throw new Error('Collect a running job first. Two background jobs can run together.')
    const jobId = randomUUID()
    const stop = new AbortController()
    const result = task(AbortSignal.any([signal, stop.signal])).then(
      (finish) => ({ finish }),
      (error) => ({ error }),
    )
    this.jobs.set(jobId, { stop, result, engine: this.engine() })
    return { data: { jobId, activity: 'Started in the background' } }
  }
  async close() {
    for (const job of this.jobs.values()) job.stop.abort()
    await Promise.all([...this.jobs.values()].map((job) => job.result))
    this.jobs.clear()
  }
  get pending() {
    return this.jobs.size
  }

  async execute(tool: string, args: unknown, signal: AbortSignal): Promise<Result> {
    const { store } = this.tools
    const engine = this.engine()
    switch (tool) {
      case 'workshop_status': {
        const data = await workshopStatus(store, signal)
        return { data: { ...data, activity: data.detail } }
      }
      case 'write_script': {
        const a = workshopTools.write_script.schema.parse(args)
        await engine.write(a.path, a.content, !!a.replace, signal)
        return { data: { path: a.path, activity: 'Saved project file' } }
      }
      case 'install_packages': {
        const a = workshopTools.install_packages.schema.parse(args)
        if (this.pending) throw new Error('Collect background jobs before changing dependencies.')
        await engine.packages(a.ecosystem, a.packages, signal)
        return { data: { installed: a.packages, activity: 'Installed project dependencies' } }
      }
      case 'run_script': {
        const a = workshopTools.run_script.schema.parse(args)
        const inputs = this.inputs(a.mediaIds)
        return this.launch(a.background, signal, async (cancel) => {
          const output = await engine.run(a.language, inputs, a.code, cancel)
          return async () => ({
            data: {
              output,
              activity:
                'Completed a local ' +
                { node: 'Node.js', bash: 'shell', python: 'Python' }[a.language] +
                ' task',
            },
          })
        })
      }
      case 'collect_job': {
        const { jobId, cancel } = workshopTools.collect_job.schema.parse(args)
        const task = this.jobs.get(jobId)
        if (!task) throw new Error('Choose a pending job from this turn.')
        if (cancel) task.stop.abort()
        const result = await task.result
        this.jobs.delete(jobId)
        signal.throwIfAborted()
        if (cancel) return { data: { activity: 'Cancelled the background job' } }
        if (task.engine !== engine)
          throw new Error('The production workspace changed. Run the task again in this selection.')
        if ('error' in result) throw result.error
        return result.finish()
      }
      case 'render_composition': {
        const a = workshopTools.render_composition.schema.parse(args)
        const preview = a.preview !== false
        const path = 'renders/' + randomUUID() + '.mp4'
        return this.launch(a.background, signal, async (cancel) => {
          await engine.render(a.entry, a.composition, path, preview, cancel)
          return () =>
            this.publish(engine, { kind: 'video', path, name: a.name ?? a.composition, preview }, signal)
        })
      }
      case 'publish_media':
        return this.publish(engine, workshopTools.publish_media.schema.parse(args), signal)
      default:
        throw new Error('Unknown production operation.')
    }
  }

  private async publish(
    engine: Engine,
    a: z.infer<typeof workshopTools.publish_media.schema>,
    signal: AbortSignal,
  ): Promise<Result> {
    if (engine !== this.engine())
      throw new Error('The selected pool changed. Publish from the original project workspace.')
    if (a.preview && a.kind === 'audio') throw new Error('Preview an image or a video with sound.')
    const { store, production } = this.tools
    const dir = a.preview ? store.cache : join(store.root, 'produced')
    await mkdir(dir, { recursive: true })
    const still = a.preview && a.kind === 'image'
    const suffix = still ? '.jpg' : { image: '.png', audio: '.wav', video: '.mp4' }[a.kind]
    const file = join(dir, randomUUID() + suffix)
    const tmp = file + '.part'
    // Only publish re-encoded media from a verified workspace file.
    const convert = {
      video: [
        '-map',
        '0:V:0',
        '-map',
        '0:a:0?',
        '-c:v',
        'libx264',
        '-threads',
        '2',
        '-preset',
        'veryfast',
        '-crf',
        '15',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        '-f',
        'mp4',
      ],
      image: [
        '-map',
        '0:V:0',
        '-frames:v',
        '1',
        ...(still
          ? [
              '-vf',
              "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease",
              '-c:v',
              'mjpeg',
              '-q:v',
              '3',
            ]
          : ['-c:v', 'png']),
        '-f',
        'image2pipe',
      ],
      audio: ['-map', '0:a:0', '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', '-f', 'wav'],
    }[a.kind]
    try {
      // Finalize the MP4 index and audio timestamps on a seekable file
      // before streaming. Android can seek immediately after publication.
      await engine.encode(a.path, convert, tmp, signal)
      await rename(tmp, file)
      const media = await probeMedia(file, store.cache, signal)
      if (media.kind !== a.kind)
        throw new Error('The produced file does not match the requested format.')
      const { width, height, duration, fps } = media
      const data = { width, height, duration, fps, path: a.path }
      signal.throwIfAborted()
      if (still) return { images: [file], data: { ...data, activity: 'Inspected a project image' } }
      if (a.preview) return { file, data: { ...data, activity: 'Ready to review in Widixo' } }
      const images =
        media.kind !== 'audio' ? await inspectFrames(media, store.cache, undefined, signal) : undefined
      const times = images ? inspectTimes(media) : undefined
      media.name = (a.name || 'Custom ' + media.kind) + suffix
      signal.throwIfAborted()
      const receipt = times ? await this.tools.context?.generated(media, times) : undefined
      signal.throwIfAborted()
      production.addGenerated(media)
      return {
        data: { ...data, name: media.name, mediaId: media.id, times, activity: 'Added to Media' },
        images,
        file: media.kind === 'video' ? file : undefined,
        ...receipt,
      }
    } catch (e) {
      await unlink(tmp).catch(() => {})
      await unlink(file).catch(() => {})
      throw e
    }
  }
}

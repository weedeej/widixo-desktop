import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { Dependencies, downloadVerified } from './manager'
import { verified } from './verification'

// Windows builds linked from ffmpeg.org. Pin both the published release
// archive and its individual binaries so offline cache checks need no ZIP.
const archive = {
  version: '9.1',
  filename: 'ffmpeg-9.1-essentials_build.zip',
  url: 'https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip',
  size: 119467219,
  sha256: 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd',
}
const binaries = {
  ffmpeg: {
    size: 110590976,
    sha256: 'ed8f66cb877087a96f5bbb40a2944f0e764f2ad8870d5cb647360d912e62bc07',
  },
  ffprobe: {
    size: 110374912,
    sha256: 'df0199f606faa88e9ad192732a7c3987acfb647663534c297772e17730611a08',
  },
}
type Binary = keyof typeof binaries
const names = Object.keys(binaries) as Binary[]

async function install(folder: string, signal: AbortSignal) {
  const current = (name: Binary, dir = folder) =>
    verified(join(dir, name + '.exe'), binaries[name], signal)
  if ((await Promise.all(names.map((name) => current(name)))).every(Boolean)) return
  await mkdir(folder, { recursive: true })
  const stage = await mkdtemp(join(folder, '.download-'))
  try {
    const zip = join(stage, archive.filename)
    await downloadVerified(archive, zip, signal)
    // Use the Windows inbox archiver, never a command from a project folder.
    const tar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    const bin = 'ffmpeg-' + archive.version + '-essentials_build/bin'
    await promisify(execFile)(
      tar,
      ['-xf', zip, '-C', stage, ...names.map((name) => bin + '/' + name + '.exe')],
      { windowsHide: true, signal },
    )
    for (const name of names) {
      if (!(await current(name, join(stage, bin)))) throw new Error('Invalid ' + name + ' release')
    }
    for (const name of names) {
      if (await current(name)) continue
      const file = name + '.exe'
      await rename(join(stage, bin, file), join(folder, file)).catch(async (error) => {
        // A second setup or portable instance may have finished first.
        if (!(await current(name))) throw error
      })
    }
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 })
  }
}

export class WindowsMedia {
  private readonly local: Record<Binary, string | undefined>
  private readonly folder: string
  private preparing?: Promise<void>
  private ready = false

  constructor(
    readonly profile: string,
    path = process.env.PATH ?? '',
  ) {
    const dirs = path.split(delimiter).filter(isAbsolute)
    const find = (name: Binary) => dirs.map((dir) => join(dir, name + '.exe')).find(existsSync)
    this.local = { ffmpeg: find('ffmpeg'), ffprobe: find('ffprobe') }
    this.folder = join(profile, 'tools', 'ffmpeg', archive.version)
  }

  get needsSetup() {
    return !this.ready && (!this.local.ffmpeg || !this.local.ffprobe)
  }

  get directory() {
    return this.ready ? this.folder : undefined
  }

  executable(name: Binary) {
    return this.local[name] ?? (this.ready ? join(this.folder, name + '.exe') : undefined)
  }

  async prepare(signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (!this.needsSetup) return
    // The starter project, import, and preview may need the same download.
    // A cancelled edit stops waiting without cancelling another user's job.
    this.preparing ??= install(this.folder, AbortSignal.timeout(180000))
      .then(() => {
        this.ready = true
      })
      .catch((cause) => {
        this.preparing = undefined
        throw new Error(
          'Could not prepare FFmpeg and FFprobe. Check your connection and retry, or install both on PATH and restart Widixo.',
          { cause },
        )
      })
    if (!signal) return this.preparing
    const pending = this.preparing
    await new Promise<void>((resolve, reject) => {
      const cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
    })
  }
}

// Configure once at the Electron boundary. The OS user owns these downloads,
// regardless of which project, guest session or signed-in account is active.
export let mediaTools: WindowsMedia | undefined
export function configureMediaTools(profile: string) {
  if (process.platform === 'win32' && process.arch === 'x64') mediaTools = new WindowsMedia(profile)
  return mediaTools
}

export function downloader(profile: string, signal: AbortSignal) {
  return new Dependencies(profile, undefined, mediaTools?.profile).ensure('yt-dlp', signal)
}

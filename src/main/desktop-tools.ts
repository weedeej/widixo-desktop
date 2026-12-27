import { unlink } from 'node:fs/promises'
import { dirname, extname } from 'node:path'
import { z } from 'zod'
import { desktopHttpRequestTool } from '@widixo/core/shared/http-request'
import type { Result, Tools } from './tools'
import { agentTools } from './codex/subagents'
import { runSpecialists, specialistsTools } from './codex/specialists'
import { reference, referenceTools } from './workshop/references'
import { workshopTools } from './workshop/tools'
import { importYoutube, searchYoutube, youtubeInput, youtubeSearchInput } from './youtube'
import { downloadMedia, mediaTimeout, type MediaSource } from './url-media'
import { requestFromDesktop } from './http-request'

export { Subagents } from './codex/subagents'
export { Workshop } from './workshop/tools'

// Desktop hosts the CLI, local code execution and native network requests.
export const assistantTools = {
  http_request: desktopHttpRequestTool,
  ...workshopTools,
  ...referenceTools,
  ...specialistsTools,
  ...agentTools,
}
export const onlineTools = {
  import_url: {
    description:
      'Download a direct HTTPS audio, video or image into Media. Supply exactly one of handle (from an MCP result’s mediaLinks) or url (the user’s complete link). Optional name without extension. Returns a local mediaId.',
    schema: z.strictObject({
      url: z.string().trim().min(1).optional(),
      handle: z.uuid().optional(),
      name: z
        .string()
        .trim()
        .min(1)
        .max(80)
        .regex(/^[^<>:"/\\|?*\p{C}]+$/u)
        .optional(),
    }),
  },
  search_youtube: {
    description:
      'Search public YouTube videos with yt-dlp. Returns titles, URLs, channels and durations in seconds. Use import_youtube to download a result.',
    schema: youtubeSearchInput,
  },
  import_youtube: {
    description:
      'Download one public YouTube link into Media via yt-dlp. MP4 (default), MP3, WAV or M4A. Optional start/end in absolute source seconds. Inspect the returned mediaId before editing.',
    schema: youtubeInput,
  },
}

type ImportTarget = Pick<Tools, 'store'> & { production: Pick<Tools['production'], 'addGenerated'> }

async function importMedia(
  tools: ImportTarget,
  source: MediaSource,
  signal: AbortSignal,
  progress: (fraction: number) => void,
  name?: string,
) {
  const media = await downloadMedia(source, tools.store, signal, progress)
  try {
    signal.throwIfAborted()
    if (name) media.name = name + extname(media.path)
    tools.production.addGenerated(media)
    return media
  } catch (error) {
    if (media.poster) await unlink(media.poster).catch(() => {})
    await unlink(media.path).catch(() => {})
    throw error
  }
}

export async function importLink(
  tools: ImportTarget,
  url: string,
  signal: AbortSignal,
  progress: (fraction: number) => void,
  label?: string,
) {
  const media = await importMedia(tools, url, signal, progress, label)
  const { id: mediaId, name, kind, duration, width, height, hasAudio } = media
  return {
    data: { mediaId, name, kind, duration, width, height, hasAudio, activity: 'Imported ' + name },
  }
}

export async function execute(
  tools: Tools,
  key: string,
  args: Record<string, any>,
  signal: AbortSignal,
  progress: (fraction: number) => void,
): Promise<Result> {
  const { store, workshop, specialists } = tools
  if (key === 'http_request') {
    const { confirmHost } = tools
    if (!tools.context || !confirmHost)
      throw new Error('An active desktop editing assistant is required.')
    const projectId = store.project.id
    return requestFromDesktop(
      args,
      signal,
      async (action, pending) => store.settings.hostAccess === 'full' || confirmHost(action, pending),
      {
        mediaTimeout,
        async importWav(wav, pending) {
          if (store.project.id !== projectId) throw new Error('The project changed.')
          const {
            id: mediaId,
            duration,
            name,
            hasAudio,
          } = await importMedia(tools, { wav }, pending, progress)
          return { mediaId, duration, kind: 'audio', name, hasAudio }
        },
      },
    )
  }
  if (key === 'import_url') {
    if (!args.url || args.handle) throw new Error('Choose one direct media link.')
    return importLink(tools, args.url, signal, progress, args.name)
  }
  if (key === 'search_youtube') {
    if (!tools.context || !store.settings.linked)
      throw new Error('YouTube search requires an active editing assistant.')
    return searchYoutube(args, signal, dirname(store.root))
  }
  if (key === 'import_youtube')
    return importYoutube(tools.production, youtubeInput.parse(args), signal, progress)
  if (Object.hasOwn(agentTools, key)) {
    if (!specialists || !workshop || !store.settings.linked)
      throw new Error('Subagents require an active editing assistant.')
    return tools.subagents.execute(key, args, signal, tools, specialists)
  }
  if (!workshop) throw new Error('Start an editing assistant turn first.')
  if (Object.hasOwn(referenceTools, key)) return reference(key, args, signal)
  if (key === 'consult_specialists') {
    if (!specialists) throw new Error('No active review session.')
    return runSpecialists(tools, args, signal, specialists, progress)
  }
  return workshop.execute(key, args, signal)
}

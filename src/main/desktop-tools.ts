import { dirname } from 'node:path'
import type { Result, Tools } from './tools'
import { agentTools } from './codex/subagents'
import { runSpecialists, specialistsTools } from './codex/specialists'
import { reference, referenceTools } from './workshop/references'
import { workshopTools } from './workshop/tools'
import { importYoutube, searchYoutube, youtubeInput, youtubeSearchInput } from './youtube'

export { Subagents } from './codex/subagents'
export { Workshop } from './workshop/tools'

// Only the desktop has local code execution, live network tools and its CLI.
export const assistantTools = {
  ...workshopTools,
  ...referenceTools,
  ...specialistsTools,
  ...agentTools,
}
export const youtubeTools = {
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

export async function execute(
  tools: Tools,
  key: string,
  args: Record<string, any>,
  signal: AbortSignal,
  progress: (fraction: number) => void,
): Promise<Result> {
  const { store, workshop, specialists } = tools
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

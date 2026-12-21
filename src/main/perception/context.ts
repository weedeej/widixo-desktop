import type { Media } from '@widixo/core/shared/model'
import { SourceContext as ReviewContext } from '@widixo/core/shared/perception/context'
import type { Store } from '../store'
import { inspectFrames, surveySheets } from './frames'
import { sourceKey } from './coverage'

export { contextTools } from '@widixo/core/shared/perception/context'

export class SourceContext extends ReviewContext {
  constructor(store: Store, pool: () => Media[], api = false) {
    super(store, pool, {
      sourceKey: (media) => sourceKey(media, store.documents?.sources),
      inspectFrames,
      surveySheets,
      batchSize: api ? 5 : 30,
      audioTools: api ? 'analyze_music' : 'music_map or transcribe speech',
    })
  }
}

import type { Media } from '@widixo/core/shared/model'
import { SourceContext as ReviewContext } from '@widixo/core/shared/perception/context'
import type { Store } from '../store'
import { inspectFrames, surveySheets } from './frames'
import { sourceKey } from './coverage'

export { contextTools } from '@widixo/core/shared/perception/context'

export class SourceContext extends ReviewContext {
  constructor(store: Store, pool: () => Media[]) {
    super(store, pool, {
      sourceKey: (media) => sourceKey(media, store.documents?.sources),
      inspectFrames,
      surveySheets,
      batchSize: 30,
      audioTools: 'music_map or transcribe speech',
    })
  }
}

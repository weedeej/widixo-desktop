import { createHash } from 'node:crypto'
import type { Media, Project } from '@widixo/core/shared/model'
import type { StoryContext } from '@widixo/core/shared/production'
import { fingerprint } from './moments'
import type { SourceDigests } from './source-digest'
import { validateContext as validate } from '@widixo/core/shared/perception/coverage'
export * from '@widixo/core/shared/perception/coverage'
export async function sourceKey(media: Media, sources?: SourceDigests) {
  const key = sources ? await sources.original(media.path) : await fingerprint(media)
  return createHash('sha256')
    .update(JSON.stringify([media.id, key, media.context]))
    .digest('hex')
}

export async function validateContext(
  project: Project,
  context?: StoryContext,
  sources?: SourceDigests,
) {
  return validate(project, context, (media) => sourceKey(media, sources))
}

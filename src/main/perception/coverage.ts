import { createHash } from 'node:crypto'
import type { Media, Project } from '@widixo/core/shared/model'
import type { StoryContext } from '@widixo/core/shared/production'
import { fingerprint } from './moments'
import { validateContext as validate } from '@widixo/core/shared/perception/coverage'
export * from '@widixo/core/shared/perception/coverage'
export async function sourceKey(media: Media) {
  const key = await fingerprint(media)
  return createHash('sha256')
    .update(JSON.stringify([media.id, key, media.context]))
    .digest('hex')
}

export async function validateContext(project: Project, context?: StoryContext) {
  return validate(project, context, sourceKey)
}

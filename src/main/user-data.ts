import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

// Persisted profiles and already installed launchers use this identity.
export const legacyProduct = 'Cutline' // legacy-identity

export function desktopHome(appData: string, env: NodeJS.ProcessEnv = process.env, local = false) {
  const override = env.WIDIXO_HOME || env.CUTLINE_HOME
  if (override) return resolve(override)
  if (local) return join(appData, 'Widixo Local')
  const current = join(appData, 'Widixo')
  const legacy = join(appData, legacyProduct)
  const hasLibrary = (dir: string) => existsSync(join(dir, 'projects', 'library.json'))
  // Opening an existing library in place preserves absolute project paths,
  // saved credentials and paired devices. An empty cache is not a profile.
  return !hasLibrary(current) && hasLibrary(legacy) ? legacy : current
}

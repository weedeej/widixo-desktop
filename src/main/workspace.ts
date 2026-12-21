import { join } from 'node:path'
import type { AccountClient } from './accounts/client'
import type { Controller } from './controller'
import { Store } from './store'

// Keep the require inside the build-time branch so Local contains no account
// client, credentials, sync or Web provider implementation.
export const accountTools: typeof import('./accounts') | undefined =
  typeof __WIDIXO_LOCAL__ !== 'undefined' && __WIDIXO_LOCAL__ ? undefined : require('./accounts')

type Activate = (store: Store, client?: AccountClient) => Controller

export function localWorkspace(profile: string, activate: Activate) {
  const controller = activate(new Store(join(profile, 'projects')))
  return {
    controller,
    async command(tool: string, args: Record<string, unknown>) {
      if (tool.startsWith('desktop_') || tool.startsWith('cloud_') || tool === 'use_codex')
        throw new Error('Widixo accounts are unavailable in Local.')
      return controller.command(tool, args)
    },
    close: () => controller.dispose(),
  }
}

export async function openWorkspace(profile: string, activate: Activate) {
  if (!accountTools) return localWorkspace(profile, activate)
  const workspace = new accountTools.Accounts(profile, activate)
  await workspace.start()
  return workspace
}

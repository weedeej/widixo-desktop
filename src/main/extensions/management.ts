import { z } from 'zod'
import type { ServerConfig, ServerDetails } from '@widixo/core/shared/extensions'
import type { Extensions } from './index'
import type { ConfirmHost } from '../workshop/approvals'
import { serverInput } from './servers'
import { libraryName, libraryVersion } from './libraries'

// The companion can edit the active desktop's library. It never supplies
// a desktop file path for import, reads saved arguments or answers prompts.
export const extensionActions = {
  library_install: 'Installing library',
  library_toggle: 'Updating library',
  library_remove: 'Uninstalling library',
  skill_install: 'Installing skills',
  skill_save: 'Saving skill',
  skill_category: 'Updating skill',
  skill_enable: 'Updating skill',
  skill_remove: 'Removing skill',
  server_connect: 'Checking MCP server',
  server_refresh: 'Checking MCP tools',
  server_allow: 'Saving MCP tools',
  server_enable: 'Updating MCP server',
  server_sign_out: 'Signing out of MCP',
  server_remove: 'Removing MCP server',
}
type Action = keyof typeof extensionActions

export function isExtensionAction(tool: string): tool is Action {
  return Object.hasOwn(extensionActions, tool)
}

// Use an allowlist here so future host-only connection fields stay private.
export function companionDetails(
  server: ServerDetails,
): Omit<ServerDetails, 'command' | 'args' | 'env'> {
  const {
    id,
    name,
    description,
    enabled,
    transport,
    tools,
    allowed,
    hasToken,
    hasOAuth,
    signedOut,
    headerCount,
    reviewId,
  } = server
  return {
    id,
    name,
    description,
    enabled,
    transport,
    tools,
    allowed,
    hasToken,
    hasOAuth,
    signedOut,
    headerCount,
    reviewId,
    url: transport === 'http' ? new URL(server.url).origin : '',
  }
}

function connection(config: ServerConfig) {
  if (config.transport === 'stdio')
    return JSON.stringify({ command: config.command, args: config.args, env: config.env }, null, 2)
  const url = URL.parse(config.url)
  if (!url || url.username || url.password || url.search || url.hash)
    throw new Error('Check the server URL.')
  return url.href
}

export async function manageExtension(
  { servers, skills, libraries }: Extensions,
  tool: Action,
  a: Record<string, unknown>,
  signal: AbortSignal,
  confirm?: ConfirmHost,
) {
  async function approval(title: string, detail: string) {
    if (!confirm) return
    if (!(await confirm({ title, detail }, signal))) throw new Error('Desktop approval declined.')
    signal.throwIfAborted()
  }
  signal.throwIfAborted()
  const id = () => z.string().parse(a.id)
  const category = () => z.string().optional().parse(a.category)
  switch (tool) {
    case 'library_install': {
      const name = libraryName.parse(a.name)
      const version = libraryVersion.parse(a.version)
      await approval('Install this library for all projects?', name + '@' + version)
      return libraries.install(name, version, signal)
    }
    case 'library_toggle': {
      const name = libraryName.parse(a.name)
      const enabled = z.boolean().parse(a.enabled)
      await approval((enabled ? 'Enable' : 'Disable') + ' this library for all projects?', name)
      return libraries.toggle(name, enabled, signal)
    }
    case 'library_remove': {
      const name = libraryName.parse(a.name)
      await approval('Uninstall this library from all projects?', name)
      return libraries.remove(name, signal)
    }
    case 'skill_install': {
      const source = z.string().parse(a.package)
      await approval(
        'Install skills from the companion?',
        'Run npx on this desktop for ' + JSON.stringify(source),
      )
      return skills.installPackage(source, signal, category())
    }
    case 'skill_save':
      return skills.save(
        z.string().parse(a.name),
        z.string().parse(a.description),
        z.string().parse(a.content),
        z.string().optional().parse(a.id),
        category(),
      )
    case 'skill_category':
      return skills.setCategory(id(), z.string().parse(a.category))
    case 'skill_enable':
      return skills.setEnabled(id(), z.boolean().parse(a.enabled))
    case 'skill_remove':
      return skills.remove(id())
    case 'server_connect': {
      if (confirm) {
        const config = serverInput.parse(a)
        await approval('Connect @' + config.name + ' from the companion?', connection(config))
      }
      const server = await servers.connect(a, signal)
      return confirm ? companionDetails(server) : server
    }
  }
  const serverId = z.uuid().parse(a.id)
  if (confirm) {
    const server = (await servers.details()).find((item) => item.id === serverId)
    if (!server) throw new Error('The server is no longer available.')
    const name = '@' + server.name
    if (tool === 'server_refresh') {
      await approval(
        'Reconnect ' + name + ' from the companion?',
        connection(server) +
          (a.headers !== undefined ? '\nReplace saved custom headers and clear the OAuth grant.' : ''),
      )
    } else if (tool === 'server_allow' || (tool === 'server_enable' && a.enabled === true)) {
      if (tool === 'server_allow' && server.reviewId !== a.reviewId)
        throw new Error('This server changed. Review its tools again.')
      const selected =
        tool === 'server_allow' ? z.array(z.string()).max(48).parse(a.allowed) : server.allowed
      if (selected.some((item) => !server.tools.some((t) => t.name === item)))
        throw new Error('Review the available tools again.')
      if (selected.length)
        await approval(
          'Allow tools on ' + name + ' from the companion?',
          connection(server) +
            '\n\n' +
            selected
              .map((item) => {
                const tool = server.tools.find((t) => t.name === item)!
                return tool.name + ' · ' + tool.description
              })
              .join('\n'),
        )
    }
    signal.throwIfAborted()
  }
  switch (tool) {
    case 'server_refresh': {
      const result = await servers.refresh(serverId, signal, a.headers)
      return confirm ? companionDetails(result) : result
    }
    case 'server_allow':
      return servers.allow(
        serverId,
        a.allowed,
        confirm ? z.string().parse(a.reviewId) : z.string().optional().parse(a.reviewId),
      )
    case 'server_enable':
      return servers.enable(serverId, z.boolean().parse(a.enabled))
    case 'server_sign_out': {
      const result = await servers.signOut(serverId)
      return confirm ? companionDetails(result) : result
    }
    case 'server_remove':
      return servers.remove(serverId)
  }
}

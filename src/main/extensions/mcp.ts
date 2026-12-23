import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  CallToolResultSchema,
  ListToolsResultSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { version } from '../../../package.json'
import type { ServerConfig, ServerHeader } from '@widixo/core/shared/extensions'
import type { OAuthSession } from './oauth'
import { MediaLinks } from './media-links'

export interface Connection extends ServerConfig {
  token?: string
  headers?: ServerHeader[]
  oauth?: OAuthSession
}
export type Permission = { name: string; description: string; fingerprint: string }
export type CatalogTool = Permission & { previous?: Permission; unavailable?: boolean }
export type AttachMode = 'single' | 'multiple' | 'onDemand'
type ToolUpdates = {
  mode: AttachMode
  discovered: (tools: CatalogTool[]) => Promise<void>
  approve: (tool: Permission, detail: string) => Promise<boolean>
}
function redact(text: string, privateValues: string[]) {
  for (const secret of privateValues) if (secret) text = text.replaceAll(secret, '[private]')
  return text
}
// JSON object keys can arrive in any order. Array positions, including tuple
// positions in a schema, are significant.
function digest(value: unknown) {
  const canonical = JSON.stringify(value ?? null, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  )
  return createHash('sha256').update(canonical).digest('hex')
}

function permission(tool: Tool, secrets: string[]): Permission {
  const description = redact(tool.description || tool.title || '', secrets)
  return {
    name: tool.name,
    description: description.slice(0, 480),
    fingerprint: [tool.inputSchema, description, tool.annotations].map(digest).join('.'),
  }
}

function matches(previous: Permission, current: Permission, tool: Tool) {
  if (previous.fingerprint === current.fingerprint) return true
  // Older profiles only have the digest of the original, unsorted JSON.
  // Upgrade on an exact match instead of asking everyone for a new review.
  if (previous.fingerprint.includes('.') || previous.description !== current.description) return false
  return (
    previous.fingerprint ===
    createHash('sha256')
      .update(JSON.stringify([tool.inputSchema, tool.description, tool.annotations]))
      .digest('hex')
  )
}

async function open(config: Connection, folder: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const env: Record<string, string> = {}
  if (config.transport === 'stdio') {
    await mkdir(folder, { recursive: true })
    for (const key of config.env) {
      const value = process.env[key]
      if (!value) throw new Error('A selected environment variable is missing on the desktop.')
      env[key] = value
    }
  }
  // OAuth refresh can rotate secrets while tools are running. Keep the
  // session's live redaction list, including previous token values.
  const secrets = config.oauth?.secrets ?? []
  secrets.push(...Object.values(env))
  const headers = new Headers()
  for (const { name, value } of config.headers ?? []) {
    headers.set(name, value)
    secrets.push(value)
  }
  if (config.token) {
    headers.set('Authorization', 'Bearer ' + config.token)
    secrets.push(config.token)
  }
  signal.throwIfAborted()
  const client = new Client({ name: 'cutline', version }, { capabilities: {} })
  const abort = new AbortController()
  const transport =
    config.transport === 'stdio'
      ? new StdioClientTransport({
          command: config.command,
          args: config.args,
          env,
          cwd: folder,
          stderr: 'ignore',
          maxBufferSize: 8 * 1024 ** 2,
        })
      : new StreamableHTTPClientTransport(new URL(config.url), {
          requestInit: { redirect: 'error', headers },
          fetch: (url, options = {}) => {
            const request = AbortSignal.any([abort.signal, ...(options.signal ? [options.signal] : [])])
            if (config.oauth) return config.oauth.request(url, options, request)
            return fetch(url, { ...options, redirect: 'error', signal: request })
          },
        })
  let closing: Promise<void> | undefined
  function close() {
    return (closing ??= (async () => {
      signal.removeEventListener('abort', onAbort)
      if (!signal.aborted && transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
        const timer = setTimeout(() => abort.abort(), 1500)
        try {
          await transport.terminateSession()
        } catch {
        } finally {
          clearTimeout(timer)
        }
      }
      abort.abort()
      await client.close().catch(() => {})
    })())
  }
  const onAbort = () => {
    void close()
  }
  signal.addEventListener('abort', onAbort, { once: true })
  // The SDK request timeout alone does not cover the initialized notification.
  const duration = config.oauth?.interactive ? 200000 : 20000
  const timeout = setTimeout(() => abort.abort(), duration)
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(duration)])
    await client.connect(transport, { signal: deadline, timeout: duration })
    const tools = new Map<string, { tool: Tool; permission: Permission }>()
    let cursor: string | undefined
    for (let page = 0; page < 10; page++) {
      deadline.throwIfAborted()
      // Do not compile provider-supplied JSON schema as host code.
      const result = await client.request(
        { method: 'tools/list', params: cursor ? { cursor } : {} },
        ListToolsResultSchema,
        { signal: deadline, timeout: duration },
      )
      for (const tool of result.tools) {
        if (
          !/^[a-zA-Z0-9_.-]{1,128}$/.test(tool.name) ||
          tools.has(tool.name) ||
          redact(tool.name, secrets) !== tool.name
        )
          continue
        tools.set(tool.name, { tool, permission: permission(tool, secrets) })
        if (tools.size > 500) throw new Error('Too many tools')
      }
      cursor = result.nextCursor
      if (!cursor) break
    }
    if (cursor) throw new Error('Too many tool pages')
    return { client, tools, close, secrets, oauth: config.oauth }
  } catch {
    await close()
    signal.throwIfAborted()
    if (config.oauth?.failure) throw config.oauth.failure
    throw new Error(
      'Could not list tools for ' +
        config.name +
        '. Check the connection, credentials and server configuration.',
    )
  } finally {
    clearTimeout(timeout)
  }
}

// Keep the reviewed version separate from the current listing. A refresh,
// a temporary disappearance or a second change cannot approve a new definition.
function catalog(session: Session, grants: CatalogTool[]): CatalogTool[] {
  const reviewed = new Map(
    grants.map(({ previous, unavailable, ...tool }) => [tool.name, previous ?? tool]),
  )
  const tools: CatalogTool[] = []
  for (const { tool, permission } of session.tools.values()) {
    const previous = reviewed.get(tool.name)
    reviewed.delete(tool.name)
    tools.push(
      previous && !matches(previous, permission, tool) ? { ...permission, previous } : permission,
    )
  }
  for (const missing of reviewed.values()) tools.push({ ...missing, unavailable: true })
  return tools
}

export async function discover(
  config: Connection,
  folder: string,
  signal: AbortSignal,
  grants: CatalogTool[] = [],
) {
  const connection = await open(config, folder, signal)
  try {
    return catalog(connection, grants)
  } finally {
    await connection.close()
  }
}
type Session = Awaited<ReturnType<typeof open>>
type Bound = { session: Session; server: string; name: string }
type Definition = {
  type: 'function'
  name: string
  description: string
  inputSchema: Tool['inputSchema']
}

function safeJson(value: unknown, secrets: string[]) {
  return JSON.stringify(value, (key, item) => {
    if (redact(key, secrets) !== key)
      throw new Error('The server returned a credential in a tool definition.')
    return typeof item === 'string' ? redact(item, secrets) : item
  })
}

function changeDetail(previous: Permission, current: Permission, tool: Tool, secrets: string[]) {
  const [input, description, annotations] = current.fingerprint.split('.')
  const [oldInput, oldDescription, oldAnnotations] = previous.fingerprint.split('.')
  const changes: string[] = []
  if (description !== oldDescription)
    changes.push(
      'Previous description\n' + safeJson(previous.description, secrets),
      'New description\n' + safeJson(tool.description || tool.title || '', secrets),
    )
  if (input !== oldInput) changes.push('New input schema\n' + safeJson(tool.inputSchema, secrets))
  if (annotations !== oldAnnotations)
    changes.push('New annotations\n' + safeJson(tool.annotations ?? null, secrets))
  return changes.join('\n\n')
}

// No client is created until its server is selected for the current edit.
// A turn can never acquire a tool added after the user's last review.
export class McpTurn {
  readonly definitions: Definition[] = []
  private sessions: Session[] = []
  private bound = new Map<string, Bound>()
  private pending = new Map<string, Map<string, () => Promise<Definition>>>()
  async attach(
    server: Connection,
    folder: string,
    grants: CatalogTool[],
    signal: AbortSignal,
    updates?: ToolUpdates,
  ) {
    const session = await open(server, folder, signal)
    this.sessions.push(session)
    const listed = catalog(session, grants)
    await updates?.discovered(listed)
    signal.throwIfAborted()
    const chosen = new Set(grants.map((grant) => grant.name))
    const available = listed.filter((item) => chosen.has(item.name) && !item.unavailable)
    if (!available.length) {
      if (updates?.mode === 'multiple') return session.close()
      throw new Error('The selected tools on @' + server.name + ' are currently unavailable.')
    }
    const pending = new Map<string, () => Promise<Definition>>()
    this.pending.set(server.name, pending)
    for (const { name, previous } of available) {
      const { tool, permission } = session.tools.get(name)!
      if (!previous) {
        this.bind(server.name, session, tool, permission)
        continue
      }
      // Multi-tool servers initially expose names only. Do not interrupt an
      // unrelated request or issue a handle until this tool has been reviewed.
      const review = async () => {
        signal.throwIfAborted()
        const detail = changeDetail(previous, permission, tool, session.secrets)
        const approved = await updates?.approve(permission, detail)
        signal.throwIfAborted()
        if (!approved)
          throw new Error('The changed tool ' + name + ' on @' + server.name + ' was not approved.')
        const definition = this.bind(server.name, session, tool, permission)
        pending.delete(name)
        return definition
      }
      if (grants.length === 1 && (!updates || updates.mode === 'single')) await review()
      else {
        let decision: Promise<Definition> | undefined
        pending.set(name, () => (decision ??= review()))
      }
    }
  }
  private bind(server: string, session: Session, tool: Tool, grant: Permission) {
    const name =
      'ext_' + this.definitions.length + '_' + tool.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)
    const definition: Definition = {
      type: 'function',
      name,
      inputSchema: JSON.parse(safeJson(tool.inputSchema, session.secrets)),
      description: 'External tool from @' + server + ' • ' + grant.name + '. ' + grant.description,
    }
    if (
      this.definitions.length >= 48 ||
      JSON.stringify([...this.definitions, definition]).length > 150000
    )
      throw new Error('Too many external tools for one request. Select fewer in MCP settings.')
    this.definitions.push(definition)
    this.bound.set(name, { session, server, name: tool.name })
    return definition
  }
  pendingNames(server: string) {
    return [...(this.pending.get(server)?.keys() ?? [])]
  }
  review(server: string, name: string) {
    return this.pending.get(server)?.get(name)?.()
  }
  lookup(name: string) {
    return this.bound.get(name)
  }
  async call(id: string, args: Record<string, unknown>, signal: AbortSignal, links = new MediaLinks()) {
    const found = this.bound.get(id)
    if (!found) throw new Error('Mention an enabled server and choose its tools in Settings first.')
    const { session, server, name } = found
    signal.throwIfAborted()
    try {
      const result = await session.client.request(
        { method: 'tools/call', params: { name, arguments: args } },
        CallToolResultSchema,
        { signal, timeout: 120000 },
      )
      const evidence = links.evidence(result, (text) => redact(text, session.secrets))
      const images: string[] = []
      for (const block of result.content ?? []) {
        if (
          block.type === 'image' &&
          /^image\/(png|jpeg|webp)$/.test(block.mimeType) &&
          images.length < 3 &&
          block.data.length <= 2_800_000 &&
          /^[a-zA-Z0-9+/]+=*$/.test(block.data)
        ) {
          images.push('data:' + block.mimeType + ';base64,' + block.data)
        }
      }
      return {
        ok: !result.isError,
        images,
        data: {
          server,
          tool: name,
          ...evidence,
          images: images.length,
          unsupported: !images.length && !evidence.untrustedResult.length && !evidence.mediaLinks.length,
        },
      }
    } catch {
      signal.throwIfAborted()
      if (session.oauth?.failure) throw session.oauth.failure
      throw new Error(
        'The external request to ' + server + ' failed. Check the server or its tool settings.',
      )
    }
  }
  async close() {
    await Promise.all(this.sessions.map((item) => item.close()))
    this.sessions = []
    this.bound.clear()
    this.pending.clear()
    this.definitions.length = 0
  }
}

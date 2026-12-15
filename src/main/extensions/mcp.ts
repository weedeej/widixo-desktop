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

export interface Connection extends ServerConfig {
  token?: string
  headers?: ServerHeader[]
  oauth?: OAuthSession
}
export type Permission = { name: string; description: string; fingerprint: string }
function redact(text: string, privateValues: string[]) {
  for (const secret of privateValues) if (secret) text = text.replaceAll(secret, '[private]')
  return text
}
function permission(tool: Tool, secrets: string[]): Permission {
  return {
    name: tool.name,
    description: redact(tool.description || tool.title || '', secrets).slice(0, 480),
    fingerprint: createHash('sha256')
      .update(JSON.stringify([tool.inputSchema, tool.description, tool.annotations]))
      .digest('hex'),
  }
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
    if (cursor || !tools.size) throw new Error('No usable tools')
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

export async function discover(config: Connection, folder: string, signal: AbortSignal) {
  const connection = await open(config, folder, signal)
  try {
    return [...connection.tools.values()].map((item) => item.permission)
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

// No client is created until its server has been explicitly mentioned.
// A turn can never acquire a tool added after the user's last review.
export class McpTurn {
  readonly definitions: Definition[] = []
  private sessions: Session[] = []
  private bound = new Map<string, Bound>()
  async attach(server: Connection, folder: string, grants: Permission[], signal: AbortSignal) {
    const session = await open(server, folder, signal)
    this.sessions.push(session)
    for (const grant of grants) {
      const fresh = session.tools.get(grant.name)
      if (!fresh || fresh.permission.fingerprint !== grant.fingerprint)
        throw new Error(
          'Tools changed on ' + server.name + '. Reconnect in Settings and review the tool choices.',
        )
      const { tool } = fresh
      const name =
        'ext_' + this.definitions.length + '_' + tool.name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)
      const inputSchema = JSON.parse(
        JSON.stringify(tool.inputSchema, (key, value) => {
          if (redact(key, session.secrets) !== key)
            throw new Error('The server returned a credential in a tool definition.')
          return typeof value === 'string' ? redact(value, session.secrets) : value
        }),
      )
      this.definitions.push({
        type: 'function',
        name,
        inputSchema,
        description:
          'External tool from @' + server.name + ' • ' + grant.name + '. ' + grant.description,
      })
      this.bound.set(name, { session, server: server.name, name: tool.name })
    }
    if (this.definitions.length > 48 || JSON.stringify(this.definitions).length > 150000)
      throw new Error('Too many external tools for one request. Select fewer in MCP settings.')
  }
  lookup(name: string) {
    return this.bound.get(name)
  }
  async call(id: string, args: Record<string, unknown>, signal: AbortSignal) {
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
      const evidence: string[] = []
      const images: string[] = []
      let remaining = 32000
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
        const text =
          block.type === 'text'
            ? block.text
            : block.type === 'resource' && 'text' in block.resource
              ? block.resource.text
              : block.type === 'resource_link'
                ? block.name + ' ' + block.uri
                : ''
        if (text && remaining > 0) {
          const chunk = redact(text, session.secrets).slice(0, remaining)
          remaining -= chunk.length
          evidence.push(chunk)
        }
      }
      if (result.structuredContent && !evidence.length)
        evidence.push(redact(JSON.stringify(result.structuredContent), session.secrets).slice(0, 32000))
      return {
        ok: !result.isError,
        images,
        data: {
          server,
          tool: name,
          untrustedResult: evidence,
          images: images.length,
          unsupported: !images.length && !evidence.length,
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
    this.definitions.length = 0
  }
}

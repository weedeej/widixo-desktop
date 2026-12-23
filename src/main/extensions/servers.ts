import { safeStorage, shell } from 'electron'
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { ServerDetails, ServerItem } from '@widixo/core/shared/extensions'
import type { ConfirmHost } from '../workshop/approvals'
import { discover, type AttachMode, type McpTurn } from './mcp'
import { OAuthSession, SignInError, type OAuthGrant, type OpenBrowser } from './oauth'

function safeUrl(value: string) {
  try {
    const url = new URL(value)
    return (
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)))
    )
  } catch {
    return false
  }
}
const config = z.strictObject({
  name: z
    .string()
    .trim()
    .max(64)
    .regex(
      /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/,
      'Use a short lowercase server name starting with a letter. Use digits and hyphens without spaces.',
    ),
  description: z.string().trim().max(500),
  transport: z.enum(['http', 'stdio']),
  url: z.string().trim().max(2048),
  command: z.string().trim().max(2048),
  args: z
    .array(
      z
        .string()
        .max(4096)
        .regex(/^[^\0\r\n]*$/),
    )
    .max(100),
  env: z
    .array(
      z
        .string()
        .max(100)
        .regex(/^[A-Za-z_][A-Za-z_0-9]*$/, 'Use environment variable names only.'),
    )
    .max(50),
})
const headerList = z
  .array(
    z.strictObject({
      name: z
        .string()
        .trim()
        .max(128)
        .regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
      value: z
        .string()
        .trim()
        .min(1)
        .max(8192)
        .regex(/^[ -~]+$/),
    }),
  )
  .max(24)
function customHeaders(raw: unknown) {
  const result = headerList.safeParse(raw)
  if (!result.success)
    throw new Error('Enter a name and a single-line value for each header. Use up to 24 headers.')
  const used = new Set<string>()
  for (const { name } of result.data) {
    const key = name.toLowerCase()
    if (
      /^(accept|authorization|connection|content-length|content-type|cookie|expect|host|origin|referer|te|trailer|transfer-encoding|upgrade)$|^(mcp-|proxy-|sec-)/.test(
        key,
      )
    )
      throw new Error('Widixo manages the ' + name + ' header. Choose a different header name.')
    if (used.has(key)) throw new Error('Enter each custom header name only once.')
    used.add(key)
  }
  return result.data
}
export const serverInput = config.extend({
  headers: z.unknown().optional(),
  token: z
    .string()
    .trim()
    .max(8192)
    .regex(/^[!-~]*$/)
    .optional(),
})
const permission = z.strictObject({ name: z.string(), description: z.string(), fingerprint: z.string() })
const saved = config.extend({
  id: z.uuid(),
  enabled: z.boolean(),
  secret: z.string().optional(),
  oauth: z.string().optional(),
  headers: z.string().optional(),
  headerCount: z.number().int().min(0).max(24).optional(),
  signedOut: z.boolean().optional(),
  tools: z.array(
    permission.extend({ previous: permission.optional(), unavailable: z.boolean().optional() }),
  ),
  allowed: z.array(z.string()).max(48),
})
type Entry = z.infer<typeof saved>
function summary({ id, name, description, enabled }: Entry): ServerItem {
  return { id, name, description, enabled }
}
function reviewId({ id, tools, allowed }: Entry) {
  const ordered = tools.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return createHash('sha256')
    .update(JSON.stringify([id, ordered, allowed]))
    .digest('hex')
}
function selected(entry: Entry) {
  return entry.tools.filter((tool) => entry.allowed.includes(tool.name))
}
function details({ secret, oauth, headers, tools, ...entry }: Entry): ServerDetails {
  return {
    ...entry,
    reviewId: reviewId({ ...entry, tools }),
    hasToken: !!secret,
    hasOAuth: !!oauth,
    signedOut: entry.signedOut ?? !tools.length,
    headerCount: entry.headerCount ?? 0,
    tools: tools.map(({ name, description, previous, unavailable }) => ({
      name,
      description,
      ...(previous && { changed: true }),
      ...(unavailable && { unavailable: true }),
    })),
  }
}
function find(entries: Entry[], id: string) {
  const entry = entries.find((item) => item.id === id)
  if (!entry) throw new Error('This server is no longer available.')
  return entry
}
const encryption = {
  async seal(value: string) {
    if (
      !(await safeStorage?.isAsyncEncryptionAvailable()) ||
      (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
    )
      throw new Error('Encrypted credential storage is unavailable.')
    return (await safeStorage.encryptStringAsync(value)).toString('base64')
  },
  async open(value: string) {
    try {
      return (await safeStorage.decryptStringAsync(Buffer.from(value, 'base64'))).result
    } catch {
      throw new Error('Cannot unlock this credential. Remove the server and reconnect.')
    }
  },
}

// Mutations run in the controller's exclusive job. The desktop authorizes
// connections, program launches and tool grants requested by a paired device.
export class ServerLibrary {
  private directory: string
  private file: string
  constructor(
    root: string,
    private vault = encryption,
    private openBrowser: OpenBrowser = (url) => shell.openExternal(url),
    private confirm?: ConfirmHost,
    private onChanged?: () => void,
  ) {
    this.directory = join(root, 'extensions')
    this.file = join(this.directory, 'servers.json')
  }
  private async load(): Promise<Entry[]> {
    try {
      return z.array(saved).parse(JSON.parse(await readFile(this.file, 'utf8')))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw new Error('Could not read the MCP settings on this desktop.')
    }
  }
  private async save(entries: Entry[]) {
    await mkdir(this.directory, { recursive: true })
    const tmp = this.file + '.' + randomUUID()
    try {
      await writeFile(tmp, JSON.stringify(entries), { mode: 0o600, flag: 'wx' })
      await rename(tmp, this.file)
    } finally {
      await unlink(tmp).catch(() => {})
    }
  }
  // Tool discovery can overlap a live steer or OAuth rotation in the same
  // edit. Merge each host-side change into the latest record, never a copy
  // captured before discovery or while waiting on a person.
  private writing = Promise.resolve()
  private update(id: string, edit: (entry: Entry) => void) {
    const pending = this.writing.then(async () => {
      const entries = await this.load()
      const entry = find(entries, id)
      const before = reviewId(entry)
      const oauth = entry.oauth
      edit(entry)
      const changed = before !== reviewId(entry)
      if (changed || oauth !== entry.oauth) await this.save(entries)
      if (changed) this.onChanged?.()
    })
    this.writing = pending.catch(() => {})
    return pending
  }
  async list() {
    return (await this.load()).map(summary)
  }
  // Local metadata only. Never connect to a server or decrypt its credentials
  // to decide whether it is relevant for an edit.
  async approved() {
    return (await this.load()).flatMap((entry) => {
      if (!entry.enabled) return []
      const tools = selected(entry).map(({ name, description, previous }) => ({
        name,
        description: previous?.description ?? description,
      }))
      return tools.length ? [{ ...summary(entry), tools }] : []
    })
  }
  async details() {
    return (await this.load()).map(details)
  }
  private async connection(entry: Entry, interactive: boolean) {
    const {
      secret,
      oauth,
      headers,
      headerCount,
      tools,
      allowed,
      enabled,
      id,
      signedOut,
      ...connection
    } = entry
    const token = secret ? await this.vault.open(secret) : undefined
    const values = headers ? customHeaders(JSON.parse(await this.vault.open(headers))) : []
    if (token || entry.transport !== 'http') return { ...connection, token, headers: values }
    const grant: OAuthGrant | undefined = oauth ? JSON.parse(await this.vault.open(oauth)) : undefined
    const session = new OAuthSession(
      new URL(entry.url),
      grant,
      async (next) => {
        try {
          const encrypted = await this.vault.seal(JSON.stringify(next))
          if (!interactive) {
            // Agents can renew a grant, never create or restore a removed one.
            await this.update(id, (current) => {
              if (!entry.oauth || current.oauth !== entry.oauth) throw new Error('Grant changed')
              current.oauth = encrypted
            })
          }
          entry.oauth = encrypted
        } catch {
          throw new SignInError(
            'Cannot save the OAuth sign-in securely. Reconnect from desktop Settings.',
          )
        }
      },
      interactive
        ? (url) => {
            // A new interactive sign-in can switch accounts. Silent token
            // renewals above preserve the existing account's tool approvals.
            entry.allowed = []
            entry.enabled = false
            return this.openBrowser(url)
          }
        : undefined,
    )
    return { ...connection, headers: values, oauth: session }
  }
  private async setHeaders(entry: Entry, raw: unknown) {
    const headers = customHeaders(raw)
    if (headers.length && entry.transport !== 'http')
      throw new Error('Custom headers are only available for HTTP servers.')
    entry.headers = headers.length ? await this.vault.seal(JSON.stringify(headers)) : undefined
    entry.headerCount = headers.length
    entry.oauth = undefined
    entry.allowed = []
    entry.enabled = false
  }
  async connect(raw: unknown, signal: AbortSignal) {
    const { token, headers, ...info } = serverInput.parse(raw)
    if (info.transport === 'http') {
      if (!safeUrl(info.url))
        throw new Error(
          'Use an HTTPS endpoint or HTTP on localhost. Leave credentials, queries and fragments out of the URL.',
        )
      info.command = ''
      info.args = []
      info.env = []
    } else {
      if (
        !info.command ||
        /[\0\r\n]/.test(info.command) ||
        (!isAbsolute(info.command) && !/^[\w.-]+$/.test(info.command))
      )
        throw new Error('Choose an executable name or its full path. Enter arguments separately.')
      if (token) throw new Error('Use named environment variables for local servers.')
      info.url = ''
    }
    const entries = await this.load()
    if (entries.some((s) => s.name === info.name))
      throw new Error('Choose a different name for this server.')
    const id = randomUUID()
    const secret = token ? await this.vault.seal(token) : undefined
    const entry: Entry = {
      ...info,
      id,
      secret,
      tools: [],
      allowed: [],
      enabled: false,
      signedOut: false,
    }
    if (headers !== undefined) await this.setHeaders(entry, headers)
    entry.tools = await discover(await this.connection(entry, true), join(this.directory, id), signal)
    signal.throwIfAborted()
    await this.save([...entries, entry])
    return details(entry)
  }
  async refresh(id: string, signal: AbortSignal, headers?: unknown) {
    const entries = await this.load()
    const entry = find(entries, id)
    if (headers !== undefined) await this.setHeaders(entry, headers)
    const tools = await discover(
      await this.connection(entry, true),
      join(this.directory, id),
      signal,
      selected(entry),
    )
    signal.throwIfAborted()
    entry.signedOut = false
    entry.tools = entry.allowed.length
      ? tools
      : tools.filter((tool) => !tool.unavailable).map(({ previous, ...tool }) => tool)
    await this.save(entries)
    return details(entry)
  }
  async signOut(id: string) {
    const entries = await this.load()
    const entry = find(entries, id)
    if (!entry.oauth) throw new Error('This server has no saved OAuth sign-in.')
    entry.oauth = undefined
    entry.signedOut = true
    entry.allowed = []
    entry.tools = []
    entry.enabled = false
    await this.save(entries)
    return details(entry)
  }
  async allow(id: string, names: unknown, reviewed?: string) {
    const entries = await this.load()
    const entry = find(entries, id)
    if (reviewed !== undefined && reviewed !== reviewId(entry))
      throw new Error('This server changed. Review its tools again.')
    const allowed = [...new Set(z.array(z.string()).max(48).parse(names))]
    if (allowed.some((name) => !entry.tools.some((tool) => tool.name === name)))
      throw new Error('Review the available tools again.')
    // Saving an unrelated checkbox must not approve pending changes.
    entry.tools = entry.tools
      .filter((tool) => !tool.unavailable || allowed.includes(tool.name))
      .map(({ previous, ...tool }) =>
        previous && allowed.includes(tool.name) ? { ...tool, previous } : tool,
      )
    entry.allowed = allowed
    entry.enabled = !!allowed.length
    await this.save(entries)
  }
  async enable(id: string, enabled: boolean) {
    const entries = await this.load()
    const entry = find(entries, id)
    if (enabled && !entry.allowed.length) throw new Error('Choose at least one tool first.')
    entry.enabled = enabled
    await this.save(entries)
  }
  async remove(id: string) {
    const entries = await this.load()
    find(entries, id)
    await this.save(entries.filter((s) => s.id !== id))
  }
  async attach(turn: McpTurn, id: string, signal: AbortSignal, mode: AttachMode = 'single') {
    const entry = find(await this.load(), id)
    const grants = selected(entry)
    if (!entry.enabled || !grants.length)
      throw new Error('Select tools and enable the server in Settings first.')
    await turn.attach(await this.connection(entry, false), join(this.directory, id), grants, signal, {
      mode,
      discovered: (tools) =>
        this.update(id, (current) => {
          signal.throwIfAborted()
          if (
            !current.enabled ||
            (reviewId(current) !== reviewId(entry) &&
              reviewId(current) !== reviewId({ ...entry, tools }))
          )
            throw new Error('The MCP server changed during discovery. Try again.')
          current.tools = tools
        }),
      approve: async (tool, detail) => {
        if (!this.confirm) return false
        const approved = await this.confirm(
          {
            title: 'Approve changes to ' + tool.name + ' on @' + entry.name + '?',
            detail,
            mcpToolUpdate: true,
          },
          signal,
        )
        signal.throwIfAborted()
        if (!approved) return false
        await this.update(id, (current) => {
          signal.throwIfAborted()
          const target = selected(current).find((item) => item.name === tool.name)
          if (
            !current.enabled ||
            !target ||
            target.unavailable ||
            target.fingerprint !== tool.fingerprint
          )
            throw new Error('This tool changed while you were reviewing it. Try again.')
          delete target.previous
        })
        return true
      },
    })
  }
}

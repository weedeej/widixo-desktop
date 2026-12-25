import { z } from 'zod'
import type { ConfirmHost } from '../workshop/approvals'

const text = z.string().regex(/\S/)
const item = z.object({ threadId: text, turnId: text, itemId: text })
const request = item.extend({ reason: z.string().nullish(), environmentId: text.nullish() })
const profile = z.strictObject({
  network: z.strictObject({ enabled: z.boolean().nullable() }).nullish(),
  fileSystem: z
    .strictObject({
      read: z.array(text).nullish(),
      write: z.array(text).nullish(),
      globScanMaxDepth: z.int().nonnegative().optional(),
      entries: z
        .array(
          z.strictObject({
            access: z.enum(['read', 'write', 'deny']),
            path: z.union([
              z.strictObject({ type: z.literal('path'), path: text }),
              z.strictObject({ type: z.literal('glob_pattern'), pattern: text }),
              z.strictObject({
                type: z.literal('special'),
                value: z.strictObject({
                  kind: z.enum(['root', 'minimal', 'project_roots', 'tmpdir', 'slash_tmp']),
                  subpath: text.nullish(),
                }),
              }),
            ]),
          }),
        )
        .optional(),
    })
    .nullish(),
})
const permissions = request.extend({ cwd: text, permissions: profile })
const command = request.extend({
  kind: z.enum(['command', 'humanCommand', 'writeStdin']).optional(),
  command: text.nullish(),
  cwd: text.nullish(),
  availableDecisions: z.array(z.unknown()).nullish(),
  additionalPermissions: profile.nullish(),
  networkApprovalContext: z
    .strictObject({ host: text, protocol: z.enum(['http', 'https', 'socks5Tcp', 'socks5Udp']) })
    .nullish(),
})
const confirmation = z.object({
  threadId: text,
  serverName: text,
  message: text,
  mode: z.literal('form'),
  requestedSchema: z.strictObject({
    $schema: z.string().optional(),
    type: z.literal('object'),
    properties: z.strictObject({}),
    required: z.array(z.never()).optional(),
  }),
})
const changes = z
  .array(
    z.object({
      path: text,
      kind: z.strictObject({ type: z.enum(['add', 'delete', 'update']), move_path: text.nullish() }),
      diff: z.string(),
    }),
  )
  .nonempty()
// grantRoot asks for session-wide write access. Allow once cannot authorize that.
const file = request.extend({ grantRoot: z.null().optional() })

const key = ({ threadId, turnId, itemId }: z.infer<typeof item>) =>
  JSON.stringify([threadId, turnId, itemId])

// Codex sends the patch separately from the approval request. A newer patch
// must not inherit an answer to a dialog showing older content.
export class NativeApprovals {
  private patches = new Map<string, z.infer<typeof item> & { detail: string; stop: AbortController }>()

  observe(method: string, params: any) {
    if (method === 'thread/closed' || method === 'turn/completed') {
      for (const [id, patch] of this.patches) {
        if (patch.threadId !== params?.threadId) continue
        if (method === 'turn/completed' && patch.turnId !== params.turn?.id) continue
        patch.stop.abort()
        this.patches.delete(id)
      }
      return
    }
    const update = method === 'item/fileChange/patchUpdated'
    if (!update && method !== 'item/started' && method !== 'item/completed') return
    if (!update && params?.item?.type !== 'fileChange') return
    const ref = item.safeParse(update ? params : { ...params, itemId: params.item.id })
    if (!ref.success) return
    const id = key(ref.data)
    this.patches.get(id)?.stop.abort()
    this.patches.delete(id)
    if (method === 'item/completed') return
    const patch = changes.safeParse(update ? params.changes : params.item.changes)
    if (patch.success) {
      const detail = patch.data
        .map(({ kind, path, diff }) =>
          [kind.type + ' ' + path + (kind.move_path ? ' → ' + kind.move_path : ''), diff].join('\n'),
        )
        .join('\n\n')
      this.patches.set(id, { ...ref.data, detail, stop: new AbortController() })
    }
  }

  async request(method: string, params: unknown, confirm: ConfirmHost | undefined, signal: AbortSignal) {
    const ask = async (title: string, lines: unknown[], pending = signal) => {
      if (!confirm || pending.aborted) return false
      const detail = lines
        .filter(Boolean)
        .map((value) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2)))
        .join('\n\n')
      try {
        return (await confirm({ title, detail }, pending)) && !pending.aborted
      } catch {
        return false
      }
    }
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const { data } = command.safeParse(params)
        const choices = data?.availableDecisions
        const decline = choices && !choices.includes('decline') ? 'cancel' : 'decline'
        if (
          !data ||
          (choices && !choices.includes('accept')) ||
          !(data.command || data.networkApprovalContext)
        )
          return { decision: decline }
        const title =
          data.kind === 'writeStdin'
            ? 'Allow Codex to send input?'
            : data.command
              ? 'Run Codex command?'
              : 'Allow Codex network access?'
        const accepted = await ask(title, [
          data.environmentId,
          data.cwd,
          data.command,
          data.networkApprovalContext,
          data.additionalPermissions,
          data.reason,
        ])
        return { decision: accepted ? 'accept' : decline }
      }
      case 'item/fileChange/requestApproval': {
        const { data } = file.safeParse(params)
        const patch = data && this.patches.get(key(data))
        const accepted =
          patch &&
          (await ask(
            'Apply Codex changes?',
            [patch.detail, data.reason],
            AbortSignal.any([signal, patch.stop.signal]),
          ))
        return { decision: accepted ? 'accept' : 'decline' }
      }
      case 'item/permissions/requestApproval': {
        const { data } = permissions.safeParse(params)
        const grant = Object.fromEntries(
          Object.entries(data?.permissions ?? {}).filter(([, value]) => value != null),
        )
        const accepted =
          data &&
          Object.keys(grant).length &&
          (await ask('Allow Codex access for this turn?', [
            data.environmentId,
            data.cwd,
            grant,
            data.reason,
          ]))
        return { permissions: accepted ? grant : {}, scope: 'turn' }
      }
      case 'mcpServer/elicitation/request': {
        const { data } = confirmation.safeParse(params)
        const accepted = data && (await ask('Allow MCP request?', [data.serverName, data.message]))
        return { action: accepted ? 'accept' : 'decline', content: accepted ? {} : null, _meta: null }
      }
    }
  }
}

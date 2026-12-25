import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HostApprovals } from '../workshop/approvals'
import { NativeApprovals } from './native-approvals'

const item = { threadId: 'thread', turnId: 'turn', itemId: 'item' }
const command = 'item/commandExecution/requestApproval'
const file = 'item/fileChange/requestApproval'
const permissions = 'item/permissions/requestApproval'
const mcp = 'mcpServer/elicitation/request'

test('the desktop can approve just one command without amending the CLI policy', async (t) => {
  const cli = new NativeApprovals()
  const host = new HostApprovals(() => {})
  const params = {
    ...item,
    command: 'echo hello',
    cwd: '/work',
    additionalPermissions: { network: { enabled: true } },
    proposedExecpolicyAmendment: ['echo'],
    availableDecisions: ['accept', 'acceptForSession', 'decline'],
  }
  const result = cli.request(command, params, host.request, t.signal)
  const prompt = host.pending!
  assert.match(prompt.detail, /echo hello/)
  assert.match(prompt.detail, /\/work/)
  assert.match(prompt.detail, /network/)
  assert.throws(() => host.answer(prompt.id, true, true))
  host.answer(prompt.id, true)
  assert.deepEqual(await result, { decision: 'accept' })

  const cancel = new AbortController()
  const again = cli.request(command, params, host.request, cancel.signal)
  assert.ok(host.pending)
  cancel.abort()
  assert.deepEqual(await again, { decision: 'decline' })
  assert.equal(host.pending, null)
  const sessionOnly = { ...params, availableDecisions: ['acceptForSession', 'cancel'] }
  assert.deepEqual(await cli.request(command, sessionOnly, host.request, t.signal), {
    decision: 'cancel',
  })
})

test('only the current patch on the matching thread is presented and approvable', async (t) => {
  const cli = new NativeApprovals()
  const host = new HostApprovals(() => {})
  const changes = [{ path: 'one.txt', kind: { type: 'add' }, diff: 'first' }]
  cli.observe('item/started', { ...item, item: { type: 'fileChange', id: item.itemId, changes } })
  const ask = (args = item) => cli.request(file, args, host.request, t.signal)
  assert.deepEqual(await ask({ ...item, threadId: 'other' }), { decision: 'decline' })
  assert.deepEqual(
    await cli.request(file, { ...item, grantRoot: '/work' }, async () => true, t.signal),
    {
      decision: 'decline',
    },
  )
  const stale = ask()
  assert.match(host.pending!.detail, /one.txt/)
  assert.match(host.pending!.detail, /first/)
  cli.observe('item/fileChange/patchUpdated', { ...item, changes: [{ ...changes[0], diff: 'second' }] })
  assert.deepEqual(await stale, { decision: 'decline' })
  assert.equal(host.pending, null)
  const current = ask()
  const prompt = host.pending!
  assert.match(prompt.detail, /second/)
  host.answer(prompt.id, true)
  assert.deepEqual(await current, { decision: 'accept' })
  cli.observe('item/completed', { ...item, item: { type: 'fileChange', id: item.itemId } })
  assert.deepEqual(await ask(), { decision: 'decline' })
  cli.observe('item/fileChange/patchUpdated', { ...item, changes })
  cli.observe('turn/completed', { threadId: item.threadId, turn: { id: item.turnId } })
  assert.deepEqual(await ask(), { decision: 'decline' })
})

test('permission grants contain only the requested access for this turn', async (t) => {
  const cli = new NativeApprovals()
  const requested = { fileSystem: { read: ['/source'], write: null }, network: null }
  const params = { ...item, cwd: '/work', permissions: requested }
  const result = await cli.request(
    permissions,
    params,
    async ({ detail }) => detail.includes('/source'),
    t.signal,
  )
  assert.deepEqual(result, { permissions: { fileSystem: requested.fileSystem }, scope: 'turn' })
  const denied = { permissions: {}, scope: 'turn' }
  assert.deepEqual(await cli.request(permissions, params, async () => false, t.signal), denied)
  const invalid = { ...params, permissions: { ...requested, unknown: true } }
  assert.deepEqual(await cli.request(permissions, invalid, async () => true, t.signal), denied)
})

test('MCP confirmation sends no data and cannot approve forms requiring input or verification', async (t) => {
  const cli = new NativeApprovals()
  const params = {
    ...item,
    serverName: 'test',
    mode: 'form',
    message: 'Continue?',
    requestedSchema: { type: 'object', properties: {} },
  }
  const accept = async () => true
  assert.deepEqual(await cli.request(mcp, params, accept, t.signal), {
    action: 'accept',
    content: {},
    _meta: null,
  })
  for (const override of [
    { mode: 'url' },
    { mode: 'openai/userVerification' },
    { requestedSchema: { type: 'object', properties: { password: { type: 'string' } } } },
  ]) {
    assert.deepEqual(await cli.request(mcp, { ...params, ...override }, accept, t.signal), {
      action: 'decline',
      content: null,
      _meta: null,
    })
  }
})

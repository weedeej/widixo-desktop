import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HostApprovals } from '../workshop/approvals'
import { CodexClient } from './client'
import { turnOptions } from './options'

test('Codex only requires sign-in and shows account limits for providers using OpenAI auth', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'widixo-codex-provider-'))
  await writeFile(
    join(cwd, 'app-server'),
    `
    const fs = require('node:fs')
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line)
      if (id === undefined) return
      const results = {
        'account/read': JSON.parse(fs.readFileSync('auth.json', 'utf8')),
        'account/rateLimits/read': { rateLimits: { primary: { usedPercent: 100 } } },
        'config/read': { config: { model: 'custom', model_provider: 'private-route' } },
        'model/list': { data: [{ model: 'custom', inputModalities: ['text'],
          supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] },
        'app/installed': { apps: [] },
      }
      console.log(JSON.stringify({ id, result: results[method] ?? {} }))
    })
    `,
  )
  const previous = process.env.CUTLINE_CODEX
  process.env.CUTLINE_CODEX = process.execPath
  const client = new CodexClient(cwd, false, 'media')
  if (previous === undefined) delete process.env.CUTLINE_CODEX
  else process.env.CUTLINE_CODEX = previous
  t.after(async () => {
    client.stop()
    await rm(cwd, { recursive: true, force: true, maxRetries: 4 })
  })
  const auth = join(cwd, 'auth.json')
  await writeFile(auth, JSON.stringify({ account: null, requiresOpenaiAuth: false }))
  await client.connect()
  const custom = await client.info()
  assert.equal(custom.connected, true)
  assert.equal(custom.codexChatGPT, false)
  assert.equal(custom.label, 'Codex CLI')
  assert.deepEqual(custom.models, ['custom'])
  assert.equal(custom.defaultModel, 'custom')
  assert.deepEqual(turnOptions(custom, { model: 'custom', effort: 'high' }), { effort: 'high' })
  assert.deepEqual(custom.limits, [])
  assert.doesNotMatch(JSON.stringify(custom), /private-route/)

  for (const requiresOpenaiAuth of [true, undefined]) {
    await writeFile(auth, JSON.stringify({ account: null, requiresOpenaiAuth }))
    const signedOut = await client.info()
    assert.equal(signedOut.connected, false)
    assert.equal(signedOut.codexStatus, 'signedOut')
    assert.equal(signedOut.label, 'Sign in to Codex')
    assert.deepEqual(signedOut.models, [])
  }
  await writeFile(auth, JSON.stringify({ account: { planType: 'plus' }, requiresOpenaiAuth: true }))
  const signedIn = await client.info()
  assert.equal(signedIn.connected, true)
  assert.equal(signedIn.codexChatGPT, true)
  assert.equal(signedIn.label, 'ChatGPT plus')
  assert.equal(signedIn.limits?.[0].percent, 100)
})

test('native Codex approvals follow desktop decisions and close when withdrawn or stopped', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'widixo-codex-approvals-'))
  await writeFile(
    join(cwd, 'app-server'),
    `
    const send = packet => console.log(JSON.stringify(packet))
    const threadId = 'editor'
    const pending = new Map()
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params, result, error } = JSON.parse(line)
      if (id === undefined) return
      if (!method) {
        send({ id: pending.get(id), result: result ?? error })
        return
      }
      if (method === 'review') {
        pending.set(params.requestId, id)
        send({ id: params.requestId, method: params.method ?? 'item/commandExecution/requestApproval',
          params: { threadId, turnId: 'edit', itemId: 'command', command: params.command } })
        if (!params.leaveOpen) return
      }
      if (method === 'withdraw') {
        send({ method: 'serverRequest/resolved', params: { threadId, requestId: params.requestId } })
      }
      if (method === 'interrupt') {
        send({ method: 'turn/completed', params: { threadId, turn: { id: 'edit', status: 'interrupted' } } })
      }
      send({ id, result: {} })
    })
    `,
  )
  const previous = process.env.CUTLINE_CODEX
  process.env.CUTLINE_CODEX = process.execPath
  const client = new CodexClient(cwd, false, 'native')
  if (previous === undefined) delete process.env.CUTLINE_CODEX
  else process.env.CUTLINE_CODEX = previous
  t.after(async () => {
    client.stop()
    await rm(cwd, { recursive: true, force: true, maxRetries: 4 })
  })
  const host = new HostApprovals((action) => {
    if (action && !action.detail.includes('pending'))
      queueMicrotask(() => host.answer(action.id, action.detail.includes('echo allow')))
  })
  client.confirmHost = host.request
  await client.connect()
  const review = (requestId: string | number, command: string, leaveOpen = false) =>
    client.request('review', { requestId, command, leaveOpen })
  assert.deepEqual(await review('first', 'echo allow'), { decision: 'accept' })
  assert.deepEqual(await review(2, 'echo deny'), { decision: 'decline' })
  const unknown = await client.request('review', { requestId: 'other', method: 'unknown/request' })
  assert.equal(unknown.code, -32601)
  await review(3, 'echo pending', true)
  assert.ok(host.pending)
  await client.request('withdraw', { requestId: 3 })
  assert.equal(host.pending, null)
  await review('aborted', 'echo pending', true)
  assert.ok(host.pending)
  await client.request('interrupt')
  assert.equal(host.pending, null)
  await review('last', 'echo pending', true)
  assert.ok(host.pending)
  client.stop()
  assert.equal(host.pending, null)
})

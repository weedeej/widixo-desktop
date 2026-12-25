import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { BrowserWindow } from 'electron'
import type { Event, Progress } from '@widixo/core/shared/bridge'
import { Controller } from './controller'
import { Store } from './store'

// The peer accepts an update, asks a creative brief, then requests approval
// for a native command. No shell command or model request actually runs.
const peer = `
  const send = packet => console.log(JSON.stringify(packet))
  const call = (id, tool, args) => send({ id, method: 'item/tool/call', params: { tool, arguments: args } })
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, result } = JSON.parse(line)
    if (id === undefined) return
    const reply = result => send({ id, result })
    if (method === 'config/read') return reply({ config: {} })
    if (method === 'thread/start') return reply({ thread: { id: 'thread' } })
    if (method === 'turn/start') return reply({ turn: { id: 'edit' } })
    if (method === 'turn/steer') {
      reply({ turnId: 'edit' })
      return call('find', 'find_tools', { query: 'ask_creative_brief' })
    }
    if (id === 'find') {
      const questions = ['Audience?', 'Mood?', 'Opening?', 'Duration?', 'Ending?']
        .map(question => ({ question, choices: [] }))
      return call('brief', 'run_tool', { name: 'ask_creative_brief', arguments: { questions } })
    }
    if (id === 'brief') return send({
      id: 'approval', method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thread', turnId: 'edit', itemId: 'action', command: 'echo hello' }
    })
    if (id === 'approval') {
      const text = result?.decision === 'accept' ? 'Approved' : 'Unavailable'
      send({ method: 'item/completed', params: { item: { type: 'agentMessage', text } } })
      return send({ method: 'turn/completed', params: { turn: { status: 'completed' } } })
    }
    reply({})
  })
`

for (const { mode, phone, native } of [
  { mode: 'full', phone: false, native: true },
  { mode: 'full', phone: true, native: false },
  { mode: 'ask', phone: false, native: false },
]) {
  test(`Codex controls for a ${phone ? 'paired' : 'desktop'} request with ${mode} access`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'widixo-codex-controls-'))
    const store = new Store(join(root, 'projects'))
    const previous = process.env.CUTLINE_CODEX
    const controls = new EventEmitter()
    const controller = new Controller(store, {
      isDestroyed: () => false,
      webContents: {
        send(_channel: string, event: Event) {
          if (event.type === 'progress' && event.value?.steerId)
            controls.emit('steer', event.value.steerId)
          if (event.type === 'progress' && event.value?.brief)
            controls.emit('brief', event.value.brief.id)
          if (event.type === 'host_approval' && event.value) controls.emit('approval', event.value.id)
        },
      },
    } as BrowserWindow)
    const paired: Progress[] = []
    t.mock.method(controller.companion, 'publish', (event: Event) => {
      if (event.type === 'progress' && event.value) paired.push(event.value)
    })
    t.after(async () => {
      controller.dispose()
      if (previous === undefined) delete process.env.CUTLINE_CODEX
      else process.env.CUTLINE_CODEX = previous
      await rm(root, { recursive: true, force: true, maxRetries: 4 })
    })
    const dir = join(store.root, 'assistant')
    await mkdir(dir)
    await writeFile(join(dir, 'app-server'), peer)
    await writeFile(join(store.root, 'app-server'), peer)
    process.env.CUTLINE_CODEX = process.execPath
    await controller.command('host_access', { mode })
    const steer = once(controls, 'steer')
    const brief = once(controls, 'brief')
    const approval = once(controls, 'approval')
    // Even a caller requesting the opposite setting cannot choose its privileges.
    const turn = controller.command('assist', { prompt: 'Make a trailer', nativeCodex: !native }, phone)
    const finished = turn.then(() => assert.fail(store.messages.at(-1)?.text ?? 'Turn ended early'))
    const [id] = await Promise.race([steer, finished])
    assert.ok(paired.length)
    assert.equal(paired.at(-1)?.steerId, native ? undefined : id)
    const update = { id, requestId: randomUUID(), prompt: 'Keep it short' }
    if (native) await assert.rejects(controller.command('steer', update, true), /desktop/)
    await controller.command('steer', update, !native)
    const [briefId] = await Promise.race([brief, finished])
    assert.equal(paired.at(-1)?.brief?.id, native ? undefined : briefId)
    const answer = { id: briefId, answers: ['Family', '', '', '', ''] }
    if (native) await assert.rejects(controller.command('answer_brief', answer, true), /desktop/)
    await controller.command('answer_brief', answer, !native)
    const decision = await Promise.race([approval, turn.then(() => undefined)])
    assert.equal(!!decision, native)
    if (decision) await controller.command('answer_host_approval', { id: decision[0], accept: true })
    await turn
    assert.equal(store.messages.at(-1)?.text, native ? 'Approved' : 'Unavailable')
  })
}

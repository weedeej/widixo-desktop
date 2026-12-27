import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { Event, Message } from '@widixo/core/shared/bridge'
import type { Store } from '../store'
import type { CodexClient } from './client'
import { Guidance, readOnlyTurn } from './guidance'

const questions = [
  {
    question: 'Who will watch the trailer?',
    choices: ['Friends', 'Visitors', 'Family', 'Locals', 'Fans'],
  },
  { question: 'How should the ferry arrival feel?', choices: ['Quiet', 'Energetic'] },
  { question: 'Which memory matters most?', choices: [] },
  { question: 'Which sound should lead?', choices: ['Waves', 'Music'] },
  { question: 'Where should we end?', choices: ['Beach', 'Ferry'] },
]

function simulateSummary(status = 'completed') {
  const text = 'Use the ferry arrival.'
  const calls = new Map<string, Record<string, unknown>>()
  const usage = { input: 10, cached: 3, output: 2 }
  const client = {
    cwd: 'assistant',
    async request(method: string, params: Record<string, unknown>) {
      calls.set(method, params)
      if (method === 'thread/start') return { thread: { id: 'summary' } }
      assert.equal(method, 'turn/start')
      // The provider reports cumulative totals and can interleave threads.
      for (const [threadId, inputTokens] of [
        ['summary', 5],
        ['summary', 80],
        ['other', 300],
      ]) {
        client.onEvent('thread/tokenUsage/updated', {
          threadId,
          tokenUsage: { total: { inputTokens, cachedInputTokens: 4, outputTokens: 7 } },
        })
      }
      client.onEvent('item/completed', { threadId: 'summary', item: { type: 'agentMessage', text } })
      client.onEvent('item/completed', {
        threadId: 'other',
        item: { type: 'agentMessage', text: 'Unrelated reply' },
      })
      client.onEvent('turn/completed', { threadId: 'summary', turn: { status } })
    },
  } as CodexClient
  const result = readOnlyTurn(
    client,
    { 'plugins.example.enabled': false },
    'test-model',
    { effort: 'low', serviceTierForTurn: 'priority' },
    new AbortController().signal,
    usage,
    {
      baseInstructions: 'Summarize only.',
      input: [{ type: 'text', text: 'Retain the ferry arrival.' }],
    },
  )
  return { calls, result, usage }
}

test('a read-only summary isolates threads and counts the last provider total once', async () => {
  const { calls, result, usage } = simulateSummary()
  assert.equal(await result, 'Use the ferry arrival.')
  assert.deepEqual(usage, { input: 90, cached: 7, output: 9 })
  assert.deepEqual([...calls.keys()], ['thread/start', 'turn/start'])
  const thread = calls.get('thread/start')!
  assert.equal(thread.ephemeral, true)
  assert.equal(thread.sandbox, 'read-only')
  assert.equal(thread.model, 'test-model')
  assert.deepEqual(thread.dynamicTools, [])
  assert.deepEqual(thread.config, { 'plugins.example.enabled': false, web_search: 'disabled' })
  const turn = calls.get('turn/start')!
  assert.equal(turn.threadId, 'summary')
  assert.equal(turn.effort, 'low')
  assert.equal(turn.serviceTierForTurn, 'priority')
  assert.equal(turn.outputSchema, undefined)
  assert.deepEqual(turn.input, [{ type: 'text', text: 'Retain the ferry arrival.' }])
  const failed = simulateSummary('failed')
  await assert.rejects(failed.result, /Could not summarize the conversation/)
  assert.deepEqual(failed.usage, { input: 90, cached: 7, output: 9 })
})

test('the in-turn brief rejects incomplete and duplicate questions and accepts only one valid questionnaire', async (t) => {
  const { guidance, messages } = session()
  guidance.begin()
  const events: Event[] = []
  const request = (raw: unknown) => guidance.requestBrief(raw, t.signal, (event) => events.push(event))
  for (const raw of [
    'Could you clarify?',
    { questions: [] },
    { questions: questions.slice(1) },
    { questions: [...questions.slice(0, 4), questions[0]] },
  ])
    await assert.rejects(request(raw), /five distinct/i)
  assert.equal(events.length, 0)
  assert.equal(messages.length, 0)
  const result = request({ questions })
  assert.equal(guidance.steerId, undefined)
  const first: Event = events[0]
  assert.ok(first.type === 'progress' && first.value?.brief)
  assert.deepEqual(first.value.brief.questions, questions)
  const memory = 'The sunset swim. '.repeat(50).trim()
  guidance.answer({ id: first.value.brief.id, answers: ['Fans', '', memory, '', ''] })
  assert.equal(
    await result,
    `Who will watch the trailer?\nFans\n\nWhich memory matters most?\n${memory}`,
  )
  assert.ok(guidance.steerId)
  await assert.rejects(request({ questions }), /already provided/)
})

function session() {
  const messages: Message[] = []
  const guidance = new Guidance({
    log(message: Message) {
      messages.push(message)
    },
  } as Store)
  return { guidance, messages }
}

function ask(guidance: Guidance) {
  const cancel = new AbortController()
  const events: Event[] = []
  const summary = guidance.ask(questions, cancel.signal, (event) => events.push(event))
  const first = events[0]
  assert.ok(first.type === 'progress' && first.value?.brief)
  assert.deepEqual(first.value.brief.questions, questions)
  return { cancel, summary, events, id: first.value.brief.id }
}

test('brief accepts one answer set, preserving open text and omitting skipped questions in chat', async () => {
  const { guidance, messages } = session()
  const { id, events, summary } = ask(guidance)
  const answers = ['Friends', '', '  The sunset swim  ', '', 'Ferry']
  assert.throws(() => guidance.answer({ id: randomUUID(), answers }), /already closed/)
  assert.throws(() => guidance.answer({ id, answers: ['Friends'] }))
  assert.equal(messages.length, 0)
  assert.equal(guidance.answer({ id, answers }), true)
  assert.throws(() => guidance.answer({ id, answers }), /already closed/)
  const expected =
    'Who will watch the trailer?\nFriends\n\nWhich memory matters most?\nThe sunset swim\n\nWhere should we end?\nFerry'
  assert.equal(await summary, expected)
  assert.deepEqual(messages, [{ role: 'user', text: expected }])
  assert.equal(events.length, 2)
  assert.ok(events[1].type === 'progress' && !events[1].value?.brief)
})

test('cancel closes a brief and its ID cannot be reused when a later brief is skipped', async () => {
  const { guidance, messages } = session()
  const old = ask(guidance)
  old.cancel.abort(new Error('Stopped'))
  await assert.rejects(old.summary, /Stopped/)
  assert.equal(messages.length, 0)
  const next = ask(guidance)
  const answers = ['', '', '', '', '']
  assert.throws(() => guidance.answer({ id: old.id, answers }), /already closed/)
  guidance.answer({ id: next.id, answers })
  assert.match(await next.summary, /Use your judgment/)
  assert.deepEqual(messages, [{ role: 'user', text: await next.summary }])
})

test('messages during preparation join the first edit once and expire at handover', async () => {
  const { guidance, messages } = session()
  guidance.begin()
  const early = { id: guidance.steerId, requestId: randomUUID(), prompt: 'Keep the waves.' }
  await guidance.steer(early)
  await guidance.steer({ ...early, requestId: randomUUID(), prompt: 'No text.' })
  const input = guidance.takeUpdates()
  assert.equal(input.length, 2)
  assert.match(input[0].text, /Keep the waves/)
  assert.match(input[1].text, /No text/)
  assert.equal(messages.length, 2)
  assert.deepEqual(guidance.takeUpdates(), [])
  await assert.rejects(guidance.steer(early), /finished/)
})

test('live steering delivers long updates in order and ignores replays of accepted IDs', async () => {
  const { guidance, messages } = session()
  const delivered: unknown[] = []
  guidance.start(
    {
      async request(_method, params) {
        delivered.push(params)
        return { turnId: 'first' }
      },
    },
    'editing',
    'first',
  )
  const updates = Array.from({ length: 21 }, (_, i) => ({
    id: guidance.steerId,
    requestId: randomUUID(),
    prompt: i === 20 ? 'Keep the waves. '.repeat(1001).trim() : `Keep shot ${i}.`,
  }))
  for (const update of updates) await guidance.steer(update)
  assert.equal(await guidance.steer(updates[0]), true)
  assert.deepEqual(
    delivered,
    updates.map(({ prompt }) => ({
      threadId: 'editing',
      expectedTurnId: 'first',
      input: [{ type: 'text', text: prompt }],
    })),
  )
  assert.deepEqual(
    messages,
    updates.map(({ prompt, requestId }) => ({ role: 'user', text: prompt, requestId })),
  )
})

test('steering targets the live turn and logs a matching acknowledgement exactly once', async () => {
  const { guidance, messages } = session()
  let acknowledge!: (reply: { turnId: string }) => void
  const reply = new Promise<{ turnId: string }>((resolve) => {
    acknowledge = resolve
  })
  const calls: unknown[] = []
  guidance.start(
    {
      async request(method, params) {
        calls.push({ method, params })
        return reply
      },
    },
    'editing',
    'first',
  )
  const update = { id: guidance.steerId, requestId: randomUUID(), prompt: '  Keep the waves.  ' }
  const accepted = guidance.steer(update)
  await assert.rejects(guidance.steer(update), /Wait for the previous update/)
  assert.deepEqual(calls, [
    {
      method: 'turn/steer',
      params: {
        threadId: 'editing',
        expectedTurnId: 'first',
        input: [{ type: 'text', text: 'Keep the waves.' }],
      },
    },
  ])
  assert.equal(messages.length, 0)
  acknowledge({ turnId: 'first' })
  assert.equal(await accepted, true)
  assert.deepEqual(messages, [{ role: 'user', text: 'Keep the waves.', requestId: update.requestId }])
  guidance.end()
  assert.equal(guidance.steerId, undefined)
  await assert.rejects(guidance.steer(update), /edit has finished/)
  assert.equal(calls.length, 1)
})

test('failed, mismatched, or late steering replies never acknowledge text in chat', async () => {
  const { guidance, messages } = session()
  let attempts = 0
  const client = {
    async request() {
      attempts++
      if (attempts === 1) throw new Error('{"provider":"private error"}')
      return { turnId: attempts === 2 ? 'other' : 'first' }
    },
  }
  guidance.start(client, 'editing', 'first')
  const update = { id: guidance.steerId, requestId: randomUUID(), prompt: 'Try a slower opening.' }
  const rejected = /^Error: The assistant could not accept this update\. Your text is still here\.$/
  await assert.rejects(guidance.steer(update), rejected)
  await assert.rejects(guidance.steer(update), rejected)
  const late = guidance.steer(update)
  guidance.end()
  guidance.start(client, 'next', 'second')
  await assert.rejects(late, rejected)
  await assert.rejects(guidance.steer(update), /edit has finished/)
  assert.equal(attempts, 3)
  assert.equal(messages.length, 0)
})

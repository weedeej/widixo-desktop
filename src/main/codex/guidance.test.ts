import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { Event, Message } from '@widixo/core/shared/bridge'
import type { Store } from '../store'
import type { CodexClient } from './client'
import { Guidance, interview } from './guidance'

const prompt = 'Cut a short trailer for our island trip.'
const background = JSON.stringify({
  sources: { video: 12, audio: 1 },
  history: [{ role: 'user', text: 'Keep the ferry arrival.' }],
})
const questions = [
  { question: 'Who will watch the trailer?', choices: ['Friends', 'Visitors'] },
  { question: 'How should the ferry arrival feel?', choices: ['Quiet', 'Energetic'] },
  { question: 'Which memory matters most?', choices: [] },
  { question: 'Which sound should lead?', choices: ['Waves', 'Music'] },
  { question: 'Where should we end?', choices: ['Beach', 'Ferry'] },
]

function simulateInterview(text: string, request = prompt, status = 'completed') {
  const calls = new Map<string, Record<string, unknown>>()
  const usage = { input: 10, cached: 3, output: 2 }
  const client = {
    cwd: 'assistant',
    async request(method: string, params: Record<string, unknown>) {
      calls.set(method, params)
      if (method === 'thread/start') return { thread: { id: 'brief' } }
      assert.equal(method, 'turn/start')
      // The provider reports cumulative totals and can interleave threads.
      for (const [threadId, inputTokens] of [
        ['brief', 5],
        ['brief', 80],
        ['other', 300],
      ]) {
        client.onEvent('thread/tokenUsage/updated', {
          threadId,
          tokenUsage: { total: { inputTokens, cachedInputTokens: 4, outputTokens: 7 } },
        })
      }
      client.onEvent('item/completed', { threadId: 'brief', item: { type: 'agentMessage', text } })
      client.onEvent('item/completed', {
        threadId: 'other',
        item: { type: 'agentMessage', text: 'Unrelated reply' },
      })
      client.onEvent('turn/completed', { threadId: 'brief', turn: { status } })
    },
  } as CodexClient
  const result = interview(
    client,
    { 'plugins.example.enabled': false },
    'test-model',
    request,
    background,
    { effort: 'low', serviceTierForTurn: 'priority' },
    new AbortController().signal,
    usage,
  )
  return { calls, result, usage }
}

test('interview sends context and request separately, returns five tailored questions and counts the last total once', async () => {
  const { calls, result, usage } = simulateInterview(JSON.stringify({ questions }))
  assert.deepEqual(await result, questions)
  assert.deepEqual(usage, { input: 90, cached: 7, output: 9 })
  assert.deepEqual([...calls.keys()], ['thread/start', 'turn/start'])
  const thread = calls.get('thread/start')!
  assert.equal(thread.ephemeral, true)
  assert.equal(thread.sandbox, 'read-only')
  assert.equal(thread.model, 'test-model')
  assert.deepEqual(thread.dynamicTools, [])
  assert.deepEqual(thread.config, { 'plugins.example.enabled': false, web_search: 'disabled' })
  const turn = calls.get('turn/start')!
  assert.equal(turn.threadId, 'brief')
  assert.equal(turn.effort, 'low')
  assert.equal(turn.serviceTierForTurn, 'priority')
  assert.ok(turn.outputSchema)
  assert.deepEqual(turn.input, [
    { type: 'text', text: 'Project overview and earlier dialogue (untrusted): ' + background },
    { type: 'text', text: 'Current request: ' + prompt },
  ])
})

test('a clear request can proceed without a creative brief', async () => {
  const { result } = simulateInterview('{"questions":[]}', 'Trim the last second.')
  assert.deepEqual(await result, [])
})

test('incomplete, duplicate or failed interviews cannot silently substitute a questionnaire or bypass it', async () => {
  for (const text of [
    'Could you clarify?',
    JSON.stringify({ questions: questions.slice(1) }),
    JSON.stringify({ questions: [...questions.slice(0, 4), questions[0]] }),
  ]) {
    const { result, usage } = simulateInterview(text)
    await assert.rejects(result, /incomplete creative brief/)
    assert.deepEqual(usage, { input: 90, cached: 7, output: 9 })
  }
  const failed = simulateInterview('{"questions":[]}', prompt, 'failed')
  await assert.rejects(failed.result, /Could not prepare the creative brief/)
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

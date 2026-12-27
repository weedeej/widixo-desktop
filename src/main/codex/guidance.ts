import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Event, Tokens } from '@widixo/core/shared/bridge'
import { MediaReplacement } from '@widixo/core/assistant/media-replacement'
import { CreativeBrief } from '@widixo/core/assistant/brief'
import type { Store } from '../store'
import type { LiveExtensions } from '../extensions/updates'
import type { CodexClient } from './client'

const message = z.strictObject({
  id: z.uuid(),
  requestId: z.uuid(),
  prompt: z.string().trim().min(1),
  references: z.unknown().optional(),
})
const question = z.strictObject({
  question: z.string().trim().min(3).max(200),
  choices: z.array(z.string().trim().min(1).max(100)),
})
const questions = z.strictObject({ questions: z.array(question).length(5) })

export const briefTool = {
  type: 'function',
  name: 'ask_creative_brief',
  description:
    'Ask five distinct creative questions in the user’s language before starting a new cut that needs fresh direction. Focus on material decisions not answered by the user or footage. Offer short choices where useful, or [] for free text. Never ask for permissions or credentials.',
  inputSchema: z.toJSONSchema(questions),
}

export async function readOnlyTurn(
  client: CodexClient,
  config: Record<string, boolean>,
  model: string,
  options: { effort?: string; serviceTierForTurn?: string },
  signal: AbortSignal,
  usage: Tokens,
  request: {
    input: { type: 'text'; text: string }[]
    baseInstructions: string
    onWindow?: (tokens: number) => void
  },
) {
  signal.throwIfAborted()
  const { thread } = await client.request('thread/start', {
    cwd: client.cwd,
    ephemeral: true,
    approvalPolicy: 'never',
    sandbox: 'read-only',
    environments: [],
    model: model || null,
    dynamicTools: [],
    config: { ...config, web_search: 'disabled' },
    baseInstructions: request.baseInstructions,
  })
  let result = ''
  let tokens: Tokens | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        client.stop(new Error('The assistant took too long to prepare the edit.'))
      }, 180000)
      const finish = (error?: Error) => {
        clearTimeout(timer)
        if (error) reject(error)
        else resolve()
      }
      client.onExit = finish
      client.onEvent = (key, p) => {
        if (p.threadId && p.threadId !== thread.id) return
        if (key === 'thread/tokenUsage/updated') {
          const t = p.tokenUsage.total
          if (p.tokenUsage.modelContextWindow > 0) request.onWindow?.(p.tokenUsage.modelContextWindow)
          tokens = { input: t.inputTokens, cached: t.cachedInputTokens, output: t.outputTokens }
        }
        if (key === 'item/completed' && p.item.type === 'agentMessage') result = p.item.text
        if (key === 'turn/completed') {
          const turn = p.turn
          finish(
            turn.status === 'completed'
              ? undefined
              : new Error(turn.error?.message || 'Could not summarize the conversation.'),
          )
        }
      }
      void client
        .request('turn/start', {
          threadId: thread.id,
          input: request.input,
          ...options,
        })
        .catch(finish)
    })
  } finally {
    client.onEvent = () => {}
    client.onExit = () => {}
    if (tokens) {
      usage.input += tokens.input
      usage.output += tokens.output
      usage.cached += tokens.cached
    }
  }
  signal.throwIfAborted()
  return result
}

// One instance belongs to a single editing request. Public request IDs are
// opaque so a suspended companion can never answer or steer a later turn.
export class Guidance extends CreativeBrief {
  readonly mediaReplacement = new MediaReplacement()
  private live?: { id: string; threadId: string; turnId: string; client: Pick<CodexClient, 'request'> }
  private preparing?: { id: string; input: { type: string; text: string }[] }
  private sending = false
  private readonly seen = new Set<string>()
  private asked = false
  private asking = false
  constructor(
    store: Store,
    readonly updates?: LiveExtensions,
  ) {
    super(store)
  }

  get steerId() {
    return this.asking || this.waiting ? undefined : (this.live?.id ?? this.preparing?.id)
  }

  async requestBrief(raw: unknown, signal: AbortSignal, emit: (event: Event) => void) {
    if (this.asked) throw new Error('Use the creative direction already provided.')
    const parsed = questions.safeParse(raw)
    if (
      !parsed.success ||
      new Set(parsed.data.questions.map((q) => q.question.toLowerCase())).size !==
        parsed.data.questions.length
    )
      throw new Error('Supply five distinct creative questions.')
    this.asked = true
    this.asking = true
    try {
      return await this.ask(parsed.data.questions, signal, emit)
    } finally {
      this.asking = false
    }
  }

  // Before the thread opens, deliver updates with its first input in send order.
  begin() {
    this.preparing = { id: randomUUID(), input: [] }
  }
  takeUpdates() {
    const input = this.preparing?.input ?? []
    this.preparing = undefined
    return input
  }
  start(client: Pick<CodexClient, 'request'>, threadId: string, turnId: string) {
    if (!turnId || this.live) return
    this.live = { id: randomUUID(), client, threadId, turnId }
  }
  end() {
    this.preparing = undefined
    this.live = undefined
  }

  async steer(raw: unknown) {
    const input = message.parse(raw)
    if (this.steerId !== input.id) throw new Error('The edit has finished. Send this as a new message.')
    if (this.seen.has(input.requestId)) return true
    if (this.sending) throw new Error('Wait for the previous update to arrive.')
    this.sending = true
    let staged: Awaited<ReturnType<LiveExtensions['prepare']>>
    try {
      if (this.updates) staged = await this.updates.prepare(input.prompt, input.references)
      const active = this.live
      const parts = staged?.input ?? []
      if (this.preparing?.id === input.id) {
        this.preparing.input.push(...parts, {
          type: 'text',
          text: 'User update to the current request: ' + input.prompt,
        })
      } else {
        if (!active || active.id !== input.id) throw new Error('Turn changed')
        const reply = await active.client.request('turn/steer', {
          threadId: active.threadId,
          expectedTurnId: active.turnId,
          input: [...parts, { type: 'text', text: input.prompt }],
        })
        if (reply.turnId !== active.turnId || this.live !== active) throw new Error('Turn changed')
      }
      staged?.accept()
      this.seen.add(input.requestId)
      this.store.log({
        role: 'user',
        text: input.prompt,
        requestId: input.requestId,
        ...(staged?.extensions && { extensions: staged.extensions }),
      })
      return true
    } catch {
      await staged?.discard()
      throw new Error('The assistant could not accept this update. Your text is still here.')
    } finally {
      this.sending = false
    }
  }
}

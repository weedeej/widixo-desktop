import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { AccountClient } from './client'

const idle = 180000

async function fixture(t: TestContext) {
  const origin = 'https://editor.example.org'
  const id = 'a'.repeat(64)
  const account = { accountId: id, email: 'editor@example.org', view: 'b'.repeat(32), providers: true }
  let stream!: ReadableStreamDefaultController<Uint8Array>
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === origin + '/auth/status') return Response.json({ ok: true, value: account })
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller
          init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason), {
            once: true,
          })
        },
      }),
    )
  })
  const client = await AccountClient.resume(origin, {
    origin,
    id,
    cookie: 'cutline_account_1=' + 'c'.repeat(64),
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  return {
    client,
    async progress() {
      stream.enqueue(Buffer.from('\n'))
      await flush()
    },
    finish(json: string) {
      const bytes = Buffer.from(json)
      for (const byte of bytes) stream.enqueue(Uint8Array.of(byte))
      stream.close()
    },
  }
}

test('progress keeps a long model call alive until the final JSON reply', async (t) => {
  const { client, progress, finish } = await fixture(t)
  const result = client.request('/completion', {}, t.signal)
  t.mock.timers.tick(idle - 1)
  await progress()
  t.mock.timers.tick(idle - 1)
  await progress()
  t.mock.timers.tick(idle - 1)
  finish(JSON.stringify({ ok: true, value: { text: 'Edited 🎞' } }))
  assert.deepEqual(await result, { text: 'Edited 🎞' })
})

test('a stalled analysis still times out after the last progress', async (t) => {
  const { client, progress } = await fixture(t)
  const result = client.request('/analysis', {}, t.signal)
  t.mock.timers.tick(idle - 1)
  await progress()
  t.mock.timers.tick(idle)
  await assert.rejects(result, /timed out/i)
})

test('a user can cancel while waiting for a model after progress', async (t) => {
  const { client, progress } = await fixture(t)
  const cancel = new AbortController()
  const result = client.request('/completion', {}, cancel.signal)
  await progress()
  cancel.abort()
  await assert.rejects(result, { name: 'AbortError' })
})

test('a broker error after progress remains visible even with HTTP 200', async (t) => {
  const { client, progress, finish } = await fixture(t)
  const result = client.request('/provider', { tool: 'cloud_capabilities' })
  await progress()
  finish(JSON.stringify({ ok: false, error: 'The provider timed out.' }))
  await assert.rejects(result, /The provider timed out\./)
})

test('a truncated model reply does not expose partial content', async (t) => {
  const { client, finish } = await fixture(t)
  const result = client.request('/completion', {})
  finish('{"ok":true,"value":"private data')
  await assert.rejects(result, { message: 'Unexpected response from Widixo Web.' })
})

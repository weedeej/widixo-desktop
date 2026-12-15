import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reference } from './references'

test('Remotion techniques and API notes work offline with resumable topic and content pages', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('offline')
  })
  const find = async (args: Record<string, unknown>) =>
    (await reference('search_remotion', args, t.signal)).data as {
      topics: { topic: string }[]
      nextOffset?: number
    }
  const read = async (topic: string, offset = 0) =>
    (await reference('read_remotion', { topic, offset }, t.signal)).data as {
      content: string
      nextOffset?: number
    }
  const first = await find({})
  assert.ok(first.nextOffset)
  assert.ok(first.topics.some(({ topic }) => topic === 'remotion-best-practices'))
  const second = await find({ offset: first.nextOffset })
  assert.ok(second.topics.length)
  assert.ok(second.topics.every(({ topic }) => !first.topics.some((item) => item.topic === topic)))
  assert.equal((await find({ query: 'AUDIO trim' })).topics[0].topic, 'audio')
  assert.match((await read('remotion-docs')).content, /docs\/sequence/)
  assert.match((await read('remotion-markup.md')).content, /useCurrentFrame/)
  const start = await read('timeline-structure')
  assert.ok(start.nextOffset)
  const tail = await read('timeline-structure', start.nextOffset)
  assert.ok(tail.content.length)
  assert.equal(tail.nextOffset, undefined)
  assert.equal(network.mock.callCount(), 0)
})

test('online documentation only reads public Remotion Markdown paths, rejects redirects and caps content', async (t) => {
  const read = (topic: string, signal = t.signal) => reference('read_remotion', { topic }, signal)
  let result = new Response('Sequence reference', {
    headers: { 'content-type': 'text/markdown; charset=utf-8' },
  })
  const network = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://www.remotion.dev/docs/media/video.md')
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    return result
  })
  for (const name of [
    '../file',
    'docs/../secrets',
    'docs/%2e%2e/secret',
    'https://example.com',
    'docs//other',
    'docs/page?key=x',
    'docs/page#item',
    'docs/\\file',
  ]) {
    await assert.rejects(read(name))
  }
  await assert.rejects(read('docs/media/video', AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(network.mock.callCount(), 0)
  assert.equal(
    ((await read('docs/media/video.md')).data as { content: string }).content,
    'Sequence reference',
  )
  result = Response.redirect('https://example.com')
  await assert.rejects(read('docs/media/video'), /Markdown unavailable/)
  result = new Response('<html>wrong page</html>', { headers: { 'content-type': 'text/html' } })
  await assert.rejects(read('docs/media/video'), /Markdown unavailable/)
  result = new Response('x'.repeat(256 * 1024 + 1), { headers: { 'content-type': 'text/markdown' } })
  await assert.rejects(read('docs/media/video'), /Markdown unavailable/)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openFeedback } from './feedback'

test('feedback opens only the public Desktop issue form with the supplied draft', async () => {
  const title = 'Zoom + pan & trim #1'
  const body = 'Café 🎬\n\n?labels=bug&title=changed#https://example.org/'
  const opened: URL[] = []
  await openFeedback({ title: ' ' + title, body: body + '\n' }, async (target) => {
    opened.push(new URL(target))
  })
  assert.equal(opened.length, 1)
  const [url] = opened
  assert.equal(url.origin + url.pathname, 'https://github.com/weedeej/widixo-desktop/issues/new')
  assert.equal(url.hash, '')
  assert.deepEqual(
    [...url.searchParams],
    [
      ['title', title],
      ['body', body],
    ],
  )
})

test('invalid drafts and extra URL or diagnostic inputs cannot launch a browser', async () => {
  const draft = { title: 'Title', body: 'Feedback' }
  for (const input of [
    { ...draft, title: '  ' },
    { ...draft, body: '\t' },
    { ...draft, title: 'Split\ntitle' },
    { ...draft, body: 123 },
    { ...draft, url: 'https://example.org/' },
    { ...draft, project: 'private' },
  ]) {
    await assert.rejects(
      openFeedback(input, async () => assert.fail()),
      /Enter an issue title/,
    )
  }
})

test('Windows feedback URL limits apply after encoding and never shorten the draft', async () => {
  const prefix = 'https://github.com/weedeej/widixo-desktop/issues/new?title=x&body='
  const body = 'a'.repeat(2081 - prefix.length)
  let opened = ''
  await openFeedback({ title: 'x', body }, async (target) => {
    opened = target
  })
  assert.equal(opened, prefix + body)
  for (const tooLong of [body + 'a', body.slice(1) + '🎬']) {
    await assert.rejects(
      openFeedback({ title: 'x', body: tooLong }, async () => assert.fail()),
      /Feedback is too long/,
    )
  }
})

test('browser failures do not echo the feedback URL', async () => {
  await assert.rejects(
    openFeedback({ title: 'Title', body: 'My draft' }, async (target) => {
      throw new Error(target)
    }),
    { message: 'Could not open GitHub. Check your default browser and try again.' },
  )
})

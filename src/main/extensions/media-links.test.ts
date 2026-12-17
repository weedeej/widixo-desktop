import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MediaLinks } from './media-links'

const redact = (text: string) => text.replaceAll('test-credential', '[private]')
const signed = 'https://cdn.example/media?Signature=A%2FB+%3D&Expires=1234'

test('MCP text, Markdown and resource blocks preserve exact signed URLs behind turn-local handles', () => {
  const links = new MediaLinks()
  const nested = 'https://media.example/clip(voice).mp3?token=abc'
  const result = links.evidence(
    {
      content: [
        { type: 'text', text: 'Listen to [the intro](' + nested + ').' },
        { type: 'text', text: 'Download <' + signed + '>' },
        { type: 'resource_link', name: 'Narration', uri: signed },
        { type: 'resource', resource: { uri: signed, text: 'Alternate ' + nested } },
        { type: 'resource', resource: { uri: 'https://img.example/out?sig=xyz', blob: 'YQ==' } },
      ],
    },
    redact,
  )
  assert.deepEqual(
    result.mediaLinks.map(({ host }) => host),
    ['media.example', 'cdn.example', 'img.example'],
  )
  assert.deepEqual(
    result.mediaLinks.map(({ handle }) => links.resolve(handle)),
    [nested, signed, 'https://img.example/out?sig=xyz'],
  )
  assert.equal(new MediaLinks().resolve(result.mediaLinks[0].handle), undefined)
  assert.ok(result.untrustedResult[0].includes(result.mediaLinks[0].handle))
  assert.ok(result.untrustedResult[2].includes(result.mediaLinks[1].handle))
  assert.doesNotMatch(JSON.stringify(result), /token|Signature|Expires|sig=|xyz/)
})

test('MCP JSON and structured results expose link handles even alongside other text', () => {
  const links = new MediaLinks()
  const result = links.evidence(
    {
      content: [
        { type: 'text', text: 'Generated narration' },
        {
          type: 'text',
          text: String.raw`{"audio":"https:\/\/cdn.example\/media?Signature=A%2FB+%3D\u0026Expires=1234"}`,
        },
      ],
      structuredContent: {
        outputs: [{ audio: signed }, { waveform: 'https://cdn.example/preview?access=secret' }],
      },
    },
    redact,
  )
  assert.deepEqual(
    result.mediaLinks.map(({ handle }) => links.resolve(handle)),
    [signed, 'https://cdn.example/preview?access=secret'],
  )
  assert.equal(result.untrustedResult[0], 'Generated narration')
  assert.ok(result.untrustedResult.at(-1)?.includes(result.mediaLinks[1].handle))
  assert.doesNotMatch(JSON.stringify(result), /Signature|Expires|secret/)
})

test('MCP credentials and error links are never reusable and ordinary references stay readable', () => {
  const links = new MediaLinks()
  const ordinary = 'https://docs.example/guide'
  const result = links.evidence(
    {
      content: [
        { type: 'text', text: 'Reference ' + ordinary },
        { type: 'text', text: 'https://cdn.example/file?secret=test-credential' },
        { type: 'text', text: 'https://user:pass@cdn.example/result' },
        { type: 'resource', resource: { uri: 'file:///private/path', text: 'test-credential' } },
      ],
    },
    redact,
  )
  assert.deepEqual(
    result.mediaLinks.map(({ handle }) => links.resolve(handle)),
    [ordinary],
  )
  assert.equal(result.untrustedResult[0], 'Reference ' + ordinary)
  assert.doesNotMatch(JSON.stringify(result), /test-credential|pass@|private\/path|secret=/)
  const failure = links.evidence({ isError: true, content: [{ type: 'text', text: signed }] }, redact)
  assert.deepEqual(failure.mediaLinks, [])
  assert.doesNotMatch(JSON.stringify(failure), /Signature|Expires/)
})

test('large text cannot crowd a signed structured link out of the MCP evidence', () => {
  const links = new MediaLinks()
  const result = links.evidence(
    {
      content: [{ type: 'text', text: 'x'.repeat(32001) }],
      structuredContent: { audio: signed },
    },
    redact,
  )
  assert.equal(result.untrustedResult.join('').length, 32000)
  assert.equal(links.resolve(result.mediaLinks[0].handle), signed)
})

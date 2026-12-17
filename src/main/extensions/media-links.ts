import { randomUUID } from 'node:crypto'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'

const evidenceLimit = 32000
type Link = { handle: string; host: string }

// Some servers put JSON in a text block, escaping slashes and query separators.
function decodeText(text: string) {
  if (/\\(?:\/|u[\da-f]{4})/i.test(text)) {
    try {
      const json = text.trim().replace(/^```(?:json)?|```$/gi, '')
      return JSON.stringify(JSON.parse(json))
    } catch {
      // Ordinary text or Markdown.
    }
  }
  return text
}

// A sentence or a Markdown link can end immediately after a URL. Keep matched
// parentheses in filenames and leave quoted JSON string values intact.
function trimLink(raw: string, start: number, source: string) {
  const before = source[start - 1]
  if (before === '"' || before === "'" || before === '<' || before === '`') return raw
  let end = raw.length
  while (end && '.,;!'.includes(raw[end - 1])) end--
  let link = raw.slice(0, end)
  const unmatched = (link.match(/\)/g)?.length ?? 0) - (link.match(/\(/g)?.length ?? 0)
  if (unmatched > 0 && link.endsWith(')'.repeat(unmatched))) link = link.slice(0, -unmatched)
  return link
}

// One instance belongs to a single editing turn, including late MCP mentions.
// The exact request URLs never need to be reconstructed from model output.
export class MediaLinks {
  private readonly urls = new Map<string, string>()

  resolve(handle: string) {
    return this.urls.get(handle)
  }

  evidence(result: CallToolResult, redact: (text: string) => string) {
    const found = new Map<string, Link>()
    const untrustedResult: string[] = []
    let remaining = evidenceLimit
    let linkBudget = evidenceLimit
    const sanitize = (text: string, uri = false) =>
      redact(text).replace(
        /https?:\/\/[^\s<>"'`\\]+/gi,
        (raw: string, start: number, source: string) => {
          const url = uri ? raw : trimLink(raw, start, source)
          const suffix = raw.slice(url.length)
          const parsed = URL.parse(url)
          if (!parsed || parsed.username || parsed.password || url.includes('[private]'))
            return '[private]' + suffix
          let link = found.get(url)
          if (!link && !result.isError && parsed.protocol === 'https:' && url.length <= linkBudget) {
            const entry = { handle: randomUUID(), host: parsed.host }
            const cost = Math.max(url.length, JSON.stringify(entry).length + 1)
            if (cost <= linkBudget) {
              link = entry
              this.urls.set(link.handle, url)
              found.set(url, link)
              linkBudget -= cost
            }
          }
          // Providers use different query keys for signatures. Keep the whole
          // signed link on the host, even when it appears inside an error.
          if (!parsed.search && !parsed.hash) return raw
          return (link ? '[media ' + link.handle + ']' : '[private]') + suffix
        },
      )
    const append = (text: string) => {
      if (!text || !remaining) return
      const chunk = text.slice(0, remaining)
      remaining -= chunk.length
      untrustedResult.push(chunk)
    }
    for (const block of result.content ?? []) {
      if (block.type === 'text') append(sanitize(decodeText(block.text)))
      if (block.type === 'resource_link') append(sanitize(block.name) + ' ' + sanitize(block.uri, true))
      if (block.type === 'resource') {
        if (/^https:\/\//i.test(block.resource.uri)) append(sanitize(block.resource.uri, true))
        if ('text' in block.resource) append(sanitize(decodeText(block.resource.text)))
      }
    }
    if (result.structuredContent) {
      const previous = found.size
      const structured = sanitize(JSON.stringify(result.structuredContent))
      if (!untrustedResult.length || found.size > previous) append(structured)
    }
    return { untrustedResult, mediaLinks: [...found.values()] }
  }
}

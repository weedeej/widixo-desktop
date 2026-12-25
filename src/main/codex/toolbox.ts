import { z } from 'zod'
import { findTools, findToolsTool, suggestTools, toolIndex } from '@widixo/core/assistant/tool-discovery'
import { editingGuidance } from './instructions'
import { agentTools } from './subagents'

const invocation = z.strictObject({
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()),
})
const query = z.strictObject({ query: z.string().trim().min(1) })
const runTool = {
  type: 'function',
  name: 'run_tool',
  description:
    'Execute a Widixo action returned by find_tools using its exact name and arguments matching its inputSchema.',
  inputSchema: z.toJSONSchema(invocation, { io: 'input' }),
}

type Tool = { name: string; description: string; inputSchema: unknown; type: string }

// Codex fixes the function list when the thread opens. Only host-filtered
// definitions may become callable, and only for the lifetime of this turn.
// Extensions use separate opaque handles and never enter this dispatch map.
export function toolbox(
  catalog: Tool[],
  prompt: string,
  extract: boolean,
  media: string,
  nativeCodex = false,
) {
  const guidance = editingGuidance(media, nativeCodex)
  // Keep the native agent tool names free. Widixo's read-only helpers remain
  // available through find_tools and run_tool.
  const initial = extract
    ? catalog
    : suggestTools(catalog, prompt).filter(
        ({ name }) => !nativeCodex || !Object.hasOwn(agentTools, name),
      )
  if (initial.some((tool) => tool.name === 'inspect_ranges')) {
    const audio = catalog.find((tool) => tool.name === 'inspect_audio')
    if (audio && !initial.includes(audio)) initial.push(audio)
  }
  const loaded = new Set(initial.map((tool) => tool.name))
  return {
    initial,
    definitions: extract ? initial : [...initial, findToolsTool, runTool],
    instructions: extract ? '' : guidance(initial),
    find(raw: unknown) {
      const text = query.parse(raw).query
      const keyword = text.toLowerCase()
      const extensions =
        ['extensions', 'skills', 'servers', 'previous'].includes(keyword) || /^[$@][^,;\s]+$/.test(text)
      const project = keyword === 'project'
      const matches = extensions || project ? [] : findTools(catalog, text)
      for (const item of matches) loaded.add(item.name)
      return {
        text,
        project,
        tools: matches,
        index: !matches.length && !extensions && !project ? toolIndex(catalog) : undefined,
        guidance: guidance(matches) || undefined,
      }
    },
    resolve(raw: unknown) {
      const result = invocation.safeParse(raw)
      if (result.success && loaded.has(result.data.name))
        return { tool: result.data.name, args: result.data.arguments }
    },
  }
}

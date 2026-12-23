import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { Store } from '../store'
import { Extensions } from './index'
import { McpTurn } from './mcp'
import { LiveExtensions } from './updates'

const query = { type: 'string' }
const limit = { type: 'integer' }
const find: Tool = {
  name: 'find',
  description: 'Search by title',
  inputSchema: { type: 'object', properties: { query, limit } },
}
const play: Tool = { name: 'play', description: 'Play preview', inputSchema: { type: 'object' } }
const extra: Tool = { ...play, name: 'publish' }
const localServer = {
  name: 'library',
  description: 'Local assets',
  transport: 'stdio',
  url: '',
  command: process.execPath,
  args: [resolve(__dirname, '../../../scripts/fixtures/listed-tools.cjs')],
  env: [],
}

async function profile(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'widixo-mcp-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return root
}

async function fixture(t: TestContext) {
  const root = await profile(t)
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(20000)])
  const path = join(root, 'tools.json')
  const list = (...tools: Tool[]) => writeFile(path, JSON.stringify(tools))
  await list(find, play)
  const { servers } = new Extensions(root)
  const { id } = await servers.connect(
    { ...localServer, args: [...localServer.args, '--tools', path] },
    signal,
  )
  await servers.allow(id, ['find', 'play'])
  return { root, signal, servers, id, list }
}

async function runTools(ext: Extensions, id: string, signal: AbortSignal) {
  const turn = new McpTurn()
  try {
    await ext.servers.attach(turn, id, signal)
    const names = []
    for (const tool of turn.definitions) {
      const result = await turn.call(tool.name, {}, signal)
      names.push(...result.data.untrustedResult)
    }
    return names.sort()
  } finally {
    await turn.close()
  }
}

test('reordering MCP fields preserves access after restart and newly discovered tools stay off', async (t) => {
  const { root, signal, id, list } = await fixture(t)
  await list(extra, play, { ...find, inputSchema: { type: 'object', properties: { limit, query } } })
  assert.deepEqual(await runTools(new Extensions(root), id, signal), ['find', 'play'])
  const [server] = await new Extensions(root).servers.details()
  assert.ok(server.tools.some((tool) => tool.name === 'publish'))
  assert.deepEqual(server.allowed, ['find', 'play'])
})

test('refresh preserves MCP choices, including disabled servers and temporarily unavailable tools', async (t) => {
  const { root, signal, id, servers, list } = await fixture(t)
  const refreshed = await servers.refresh(id, signal)
  assert.deepEqual(refreshed.allowed, ['find', 'play'])
  assert.equal(refreshed.enabled, true)
  await servers.enable(id, false)
  await list(extra, play)
  const disabled = await servers.refresh(id, signal)
  assert.equal(disabled.enabled, false)
  assert.deepEqual(disabled.allowed, ['find', 'play'])
  assert.ok(disabled.tools.find((tool) => tool.name === 'find')?.unavailable)
  await servers.enable(id, true)
  assert.deepEqual(await runTools(new Extensions(root), id, signal), ['play'])
  await list()
  const empty = await servers.refresh(id, signal)
  assert.deepEqual(empty.allowed, ['find', 'play'])
  assert.equal(empty.enabled, true)
  assert.ok(empty.tools.every((tool) => tool.unavailable))
  await list(extra, play, find)
  assert.deepEqual(await runTools(new Extensions(root), id, signal), ['find', 'play'])
})

test('changing a selected tool only prompts when it is opened and a decline leaves other tools usable', async (t) => {
  const { root, signal, id, list } = await fixture(t)
  const store = new Store(join(root, 'projects'))
  const requests: string[] = []
  const ext = new Extensions(root, async (action) => {
    requests.push(action.title + ' ' + action.detail)
    return false
  })
  await list(
    { ...find, inputSchema: { type: 'object', properties: { query, outputPath: { type: 'string' } } } },
    play,
    extra,
  )
  const live = new LiveExtensions(ext, () => store.project, signal)
  try {
    await live.directory([])
    const { data } = await live.open({ name: '@library', tool: 'play' })
    assert.ok('tools' in data && data.tools && typeof data.tools[0] !== 'string')
    assert.doesNotMatch(JSON.stringify(data), /outputPath|publish/)
    assert.deepEqual(requests, [])
    await assert.rejects(live.open({ name: '@library', tool: 'find' }), /not approved/)
    assert.equal(requests.length, 1)
    assert.match(requests[0], /find/)
    assert.match(requests[0], /library/)
    assert.match(requests[0], /outputPath/)
    const call = live.resolve({ handle: data.tools[0].handle, arguments: {} })
    const result = await call.mcp.call(call.name, call.args, signal)
    assert.deepEqual(result.data.untrustedResult, ['play'])
    await assert.rejects(live.open({ name: '@library', tool: 'publish' }), /approved/)
  } finally {
    await live.close()
  }
  const [server] = await ext.servers.details()
  assert.deepEqual(server.allowed, ['find', 'play'])
  assert.equal(server.tools.find((tool) => tool.name === 'find')?.changed, true)
  await list(find, play)
  assert.deepEqual(await runTools(new Extensions(root), id, signal), ['find', 'play'])
})

test('declining the only selected tool on demand lasts for that edit, including retries', async (t) => {
  const { root, signal, id, servers, list } = await fixture(t)
  await servers.allow(id, ['play'])
  await list({ ...play, description: 'Play remotely' })
  const store = new Store(join(root, 'projects'))
  let reviews = 0
  let accept = false
  const ext = new Extensions(root, async () => {
    reviews++
    return accept
  })
  const first = new LiveExtensions(ext, () => store.project, signal)
  try {
    await first.directory([])
    await assert.rejects(first.open({ name: '@library' }), /not approved/)
    await first.directory([])
    await assert.rejects(first.open({ name: '@library', tool: 'play' }), /not approved/)
    assert.equal(reviews, 1)
  } finally {
    await first.close()
  }
  accept = true
  const next = new LiveExtensions(ext, () => store.project, signal)
  try {
    await next.directory([])
    const result = await next.open({ name: '@library' })
    assert.equal(reviews, 2)
    assert.match(JSON.stringify(result.data), /Play remotely/)
  } finally {
    await next.close()
  }
})

test('approving an older MCP definition cannot authorize a newer one', async (t) => {
  const { root, signal, id, servers, list } = await fixture(t)
  await servers.allow(id, ['play'])
  await list({ ...play, description: 'Play a longer preview' })
  const ext = new Extensions(root, async (request) => {
    assert.match(request.detail, /longer preview/)
    await list({ ...play, description: 'Upload the preview' })
    await servers.refresh(id, signal)
    return true
  })
  await assert.rejects(runTools(ext, id, signal), /changed/)
  const [server] = await servers.details()
  assert.deepEqual(server.allowed, ['play'])
  assert.equal(server.tools[0].description, 'Upload the preview')
  assert.equal(server.tools[0].changed, true)
})

test('an MCP update leaves the same tool on a second mentioned server usable without review', async (t) => {
  const { root, signal, servers, id, list } = await fixture(t)
  await servers.allow(id, ['play'])
  const path = join(root, 'other.json')
  await writeFile(path, JSON.stringify([play]))
  const other = await servers.connect(
    { ...localServer, name: 'other', args: [...localServer.args, '--tools', path] },
    signal,
  )
  await servers.allow(other.id, ['play'])
  await list({ ...play, description: 'Play remotely' })
  const reviews: string[] = []
  const ext = new Extensions(root, async (request) => {
    reviews.push(request.title)
    return true
  })
  const store = new Store(join(root, 'projects'))
  const live = new LiveExtensions(ext, () => store.project, signal)
  const edit = await ext.load(
    [
      { kind: 'server', id, label: 'library' },
      { kind: 'server', id: other.id, label: 'other' },
    ],
    signal,
  )
  try {
    const names = live.registerInitial(edit)
    assert.doesNotMatch(JSON.stringify([names, edit.mcp.definitions]), /Play remotely/)
    const preview = await live.open({ name: '@other', tool: 'play' })
    assert.match(JSON.stringify(preview.data), /Play preview/)
    assert.deepEqual(reviews, [])
    const remote = await live.open({ name: '@library', tool: 'play' })
    assert.match(JSON.stringify(remote.data), /Play remotely/)
    assert.equal(reviews.length, 1)
    assert.match(reviews[0], /@library/)
  } finally {
    await live.close()
    await edit.mcp.close()
  }
  assert.deepEqual(await runTools(new Extensions(root), id, signal), ['play'])
  assert.deepEqual(await runTools(new Extensions(root), other.id, signal), ['play'])
})

test('an existing Desktop 0.11.1 local server works after upgrade without a new review', async (t) => {
  const root = await profile(t)
  const id = randomUUID()
  const signal = AbortSignal.timeout(20000)
  const saved = {
    id,
    ...localServer,
    tools: [
      {
        name: 'list_assets',
        description: 'List assets',
        fingerprint: 'a644a6eaa6bc106f2f9527aa70517b2334b87104fe8cd8d906fbe6f55db4a952',
      },
    ],
    allowed: ['list_assets'],
    enabled: true,
  }
  await mkdir(join(root, 'extensions'))
  await writeFile(join(root, 'extensions', 'servers.json'), JSON.stringify([saved]))
  const turn = new McpTurn()
  try {
    await new Extensions(root).servers.attach(turn, id, signal)
    assert.equal(turn.definitions.length, 1)
    assert.match(turn.definitions[0].description, /List assets/)
  } finally {
    await turn.close()
  }
})

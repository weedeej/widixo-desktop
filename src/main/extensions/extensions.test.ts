import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Extensions } from './index'
import { ServerLibrary } from './servers'
import { McpTurn } from './mcp'
import { Store } from '../store'
import { Tools } from '../tools'
import { assist } from '../codex/agent'
import { referenceOptions, parseReferences } from '@widixo/core/shared/composer'

async function profile(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'cutline extensions '))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  return root
}
const base = { name: 'library', description: 'Look up a sound', command: '', args: [], env: [], url: '' }
const tool = {
  name: 'find_sound',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  description: 'Search by name',
}
const protocol = String.raw`
function respond({method,id,params}){
 if(method==='initialize')return {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'mock',version:'1'}}
 if(method==='tools/list')return {tools:[tool,{...tool,name:'other'}]}
 if(method==='tools/call')return {content:[{type:'text',text:params.name+' '+params.arguments.query+' '+credential}]}
}
`
test('only a reviewed MCP tool runs in a mentioned turn, with selected editing guidance and a private activity log', async (t) => {
  const root = await profile(t)
  const store = new Store(join(root, 'projects'))
  const ext = new Extensions(root)
  const signal = AbortSignal.timeout(20000)
  const previous = process.env.CUTLINE_CODEX
  t.after(() => {
    if (previous === undefined) delete process.env.CUTLINE_CODEX
    else process.env.CUTLINE_CODEX = previous
    delete process.env.CUTLINE_TEST_SECRET
  })
  const server = join(root, 'server.cjs')
  const launches = join(root, 'launches')
  process.env.CUTLINE_TEST_SECRET = 'test-private-variable'
  await writeFile(
    server,
    `
 const tool=${JSON.stringify(tool)},credential=process.env.CUTLINE_TEST_SECRET
 if (!credential)process.exit(1)
 require('node:fs').appendFileSync(${JSON.stringify(launches)},'x')
 ${protocol}
 require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
   const packet=JSON.parse(line),result=respond(packet)
   if(result) console.log(JSON.stringify({jsonrpc:'2.0',id:packet.id,result}))
 })
 `,
  )
  assert.deepEqual((await ext.catalog()).servers, [])
  const serverItem = await ext.servers.connect(
    {
      ...base,
      transport: 'stdio',
      command: process.execPath,
      args: [server],
      env: ['CUTLINE_TEST_SECRET'],
    },
    signal,
  )
  assert.equal(serverItem.enabled, false)
  assert.deepEqual((await ext.catalog(true)).servers, [])
  await assert.rejects(ext.servers.enable(serverItem.id, true), /Choose/)
  await assert.rejects(ext.servers.allow(serverItem.id, ['missing']), /Review/)
  await ext.servers.allow(serverItem.id, ['find_sound'])
  await ext.skills.save('quick-cuts', 'Editing pace', 'Use rhythm marker 314159.')
  const catalog = await new Extensions(root).catalog(true)
  assert.deepEqual(Object.keys(catalog.servers[0]).sort(), ['description', 'enabled', 'id', 'name'])
  assert.doesNotMatch(JSON.stringify(catalog), /314159|server.cjs|CUTLINE_TEST_SECRET|find_sound/)
  const prompt = 'Try $quick-cuts and @library'
  const refs = parseReferences(prompt, referenceOptions(store.project, catalog))
  assert.equal(refs.length, 2)
  await assert.rejects(ext.prepare(store.project, 'No mentions', refs, signal), /changed/)
  await assert.rejects(ext.prepare(store.project, prompt, refs.slice(0, 1), signal), /changed/)
  assert.equal(await ext.prepare(store.project, prompt, undefined, signal), undefined)
  assert.equal(await readFile(launches, 'utf8'), 'x')
  const cwd = join(store.root, 'assistant')
  await mkdir(cwd)
  process.env.CUTLINE_CODEX = process.execPath
  await writeFile(
    join(cwd, 'app-server'),
    `
 const send=data=>console.log(JSON.stringify(data))
 const done=()=>send({method:'turn/completed',params:{turn:{status:'completed'}}})
 let tools
 require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params,result}=JSON.parse(line)
  const reply=result=>send({id,result})
  if(method==='initialize')reply({})
  if(method==='config/read') reply({config:{mcp_servers:{unrelated:{}}}})
  if(method==='thread/start'){
    if(params.config['mcp_servers.unrelated.enabled']!==false)process.exit(2)
    tools=params.dynamicTools.filter(t=>t.name.startsWith('ext_'))
    reply({thread:{id:'mock'}})
  }
  if(method==='turn/start'){
    reply({})
    const text=JSON.stringify(params.input)
    const first=text.includes('314159')
    if(!tools.length && text.includes('Current user request: No mentions') && !first)return done()
    if(!first || tools.length!==1 || !tools[0].name.endsWith('find_sound'))process.exit(3)
    send({id:'call',method:'item/tool/call',params:{tool:tools[0].name,arguments:{query:'private-query'}}})
  }
  if(id==='call'){
    if(!result.success||!result.contentItems[0].text.includes('find_sound private-query [private]'))process.exit(4)
    done()
  }
 })
 `,
  )
  const extra = await ext.prepare(store.project, prompt, refs, signal)
  assert.ok(extra)
  try {
    await assist(new Tools(store), prompt, signal, () => {}, {}, undefined, undefined, extra)
  } finally {
    await extra.mcp.close()
  }
  await assert.rejects(extra.mcp.call('ext_0_find_sound', {}, signal), /Mention/)
  await assist(new Tools(store), 'No mentions', signal, () => {}, {})
  assert.doesNotMatch(JSON.stringify(store.messages), /314159|private-query|test-private-variable/)
  assert.match(JSON.stringify(store.messages), /@library · find sound/)
  await ext.servers.enable(serverItem.id, false)
  await assert.rejects(ext.prepare(store.project, prompt, refs, signal), /changed/)
  assert.equal(await readFile(launches, 'utf8'), 'xx')
})

test('HTTP sessions keep credentials on the host, require review after changes and close on cancellation', async (t) => {
  const root = await profile(t)
  const signal = AbortSignal.timeout(20000)
  let description = tool.description
  let requests = 0
  const api = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    if (req.headers.authorization !== 'Bearer test-only-token') {
      res.writeHead(401).end()
      return
    }
    requests++
    let body = ''
    for await (const chunk of req) body += chunk
    const { method, id, params } = JSON.parse(body)
    if (!id && id !== 0) {
      res.writeHead(202).end()
      return
    }
    const result =
      method === 'initialize'
        ? {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'mock', version: '1' },
          }
        : method === 'tools/list'
          ? { tools: [{ ...tool, description }] }
          : { content: [{ type: 'text', text: 'test-only-token' }] }
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    api.closeAllConnections()
    api.close()
  })
  const address = api.address()
  assert.ok(address && typeof address !== 'string')
  const vault = {
    async seal(token: string) {
      assert.equal(token, 'test-only-token')
      return 'sealed'
    },
    async open(secret: string) {
      assert.equal(secret, 'sealed')
      return 'test-only-token'
    },
  }
  const library = new ServerLibrary(root, vault)
  const config = {
    ...base,
    transport: 'http',
    url: 'http://127.0.0.1:' + address.port,
    token: 'test-only-token',
  }
  for (const url of [
    'http://example.org',
    'https://user:pass@example.org',
    'https://example.org?token=secret',
    'file:///C:/test',
  ]) {
    await assert.rejects(library.connect({ ...config, url }, signal), /HTTPS/)
  }
  assert.equal(requests, 0)
  const { id } = await library.connect(config, signal)
  assert.doesNotMatch(
    await readFile(join(root, 'extensions', 'servers.json'), 'utf8'),
    /test-only-token/,
  )
  assert.doesNotMatch(JSON.stringify(await library.details()), /sealed|test-only-token/)
  await library.allow(id, ['find_sound'])
  description = 'Changed behavior test-only-token'
  const turn = new McpTurn()
  try {
    await assert.rejects(library.attach(turn, id, signal), /changed/)
  } finally {
    await turn.close()
  }
  const refreshed = await library.refresh(id, signal)
  assert.equal(refreshed.enabled, true)
  assert.deepEqual(refreshed.allowed, ['find_sound'])
  assert.equal(refreshed.tools[0].changed, true)
  assert.doesNotMatch(JSON.stringify(refreshed), /sealed|test-only-token/)
  await library.allow(id, refreshed.allowed, refreshed.reviewId)
  await assert.rejects(library.attach(turn, id, signal), /changed/)
  await turn.close()
  let reviewed = false
  const interactive = new ServerLibrary(root, vault, undefined, async (request) => {
    assert.match(request.title + request.detail, /find_sound/)
    assert.match(request.detail, /Changed behavior/)
    assert.doesNotMatch(JSON.stringify(request), /sealed|test-only-token/)
    reviewed = true
    return true
  })
  const stop = new AbortController()
  try {
    await interactive.attach(turn, id, stop.signal)
    assert.equal(reviewed, true)
    assert.match(turn.definitions[0].description, /Changed behavior/)
    assert.doesNotMatch(JSON.stringify(turn.definitions), /sealed|test-only-token/)
    const result = await turn.call(turn.definitions[0].name, {}, stop.signal)
    assert.deepEqual(result.data.untrustedResult, ['[private]'])
    stop.abort()
    await assert.rejects(turn.call(turn.definitions[0].name, {}, stop.signal), /abort/i)
  } finally {
    await turn.close()
  }
  assert.doesNotMatch(
    await readFile(join(root, 'extensions', 'servers.json'), 'utf8'),
    /test-only-token/,
  )
  try {
    await new ServerLibrary(root, vault).attach(turn, id, signal)
    assert.match(turn.definitions[0].description, /Changed behavior/)
  } finally {
    await turn.close()
  }
  await library.remove(id)
  assert.deepEqual(await library.list(), [])
})

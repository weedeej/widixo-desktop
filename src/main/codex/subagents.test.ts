import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../store'
import { Tools, dynamicTools } from '../tools'
import { run } from '../process'
import { probeMedia } from '../perception'
import type { Tokens } from '@widixo/core/shared/bridge'

test('subagents run independently, use assigned sources, account for work and stop with the editor', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cutline-subagents-'))
  const original = process.env.CUTLINE_CODEX
  const store = new Store(root)
  const tools = new Tools(store)
  t.after(async () => {
    if (original === undefined) delete process.env.CUTLINE_CODEX
    else process.env.CUTLINE_CODEX = original
    await tools.subagents.close()
    await tools.workshop?.close()
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const cwd = join(root, 'assistant')
  await mkdir(cwd)
  process.env.CUTLINE_CODEX = process.execPath
  // A local app-server peer exercises the actual child-process and tool protocol.
  // The shot worker must see the writer start before it can complete.
  await writeFile(
    join(cwd, 'app-server'),
    [
      "const fs = require('node:fs'), send = packet => console.log(JSON.stringify(packet))",
      "const event = (method,params)=>send({method,params:{...params,threadId:'work'}})",
      "const finish = text=>{ event('item/completed',{item:{type:'agentMessage',text}});event('turn/completed',{turn:{status:'completed'}}) }",
      "const ask = (id,tool,args)=>send({method:'item/tool/call',id,params:{tool,arguments:args}})",
      'let settings, task, input, denied = 0',
      "require('node:readline').createInterface({input:process.stdin}).on('line', line=>{",
      'const {method,id,params,result}=JSON.parse(line);const reply=result=>send({id,result})',
      "if(method==='initialize')reply({})",
      "if(method==='config/read')reply({config:{mcp_servers:{outside:{}}}})",
      "if(method==='thread/start'){settings=params;reply({thread:{id:'work'}})}",
      "if(method==='turn/start'){",
      'reply({});input=JSON.parse(params.input[0].text);task=input.task',
      "for(const n of [2,12])event('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:n,outputTokens:4,cachedInputTokens:1}}})",
      "if(task==='Writer'){fs.writeFileSync('writer','ok');ask('docs','search_remotion',{})}",
      "if(task==='Shots'){ask('other','inspect_frames',{mediaId:'private'})}",
      '}',
      "if(id==='docs')finish(result.success?'Written draft':'No docs')",
      "if(id==='other'){if(!result.success)denied++;ask('mutate','clear_track',{track:'video'})}",
      "if(id==='mutate'){if(!result.success)denied++;ask('sample','inspect_frames',{mediaId:input.sources[0].mediaId})}",
      "if(id==='sample'){const done=()=>{if(!fs.existsSync('writer'))return setTimeout(done,10);finish(JSON.stringify({input,denied,image:result.contentItems[1]?.imageUrl.startsWith('data:image/jpeg;base64,'),tools:settings.dynamicTools.map(t=>t.name),config:settings.config}))};done()}",
      '})',
    ].join('\n'),
  )
  const file = join(root, 'source.jpg')
  await run('ffmpeg', [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=160x120',
    '-frames:v',
    '1',
    file,
  ])
  const source = await probeMedia(file, store.cache)
  store.putMedia([source, { ...source, id: 'private', context: 'Not in assignment' }])
  const before = store.snapshot
  const usage: Tokens[] = []
  let reads = 0
  const abort = new AbortController()
  const signal = AbortSignal.any([abort.signal, t.signal, AbortSignal.timeout(30000)])
  const call = async (tool: string, args: Record<string, unknown>) =>
    (await tools.execute({ tool, args }, signal)).data as Record<string, string>
  for (const tool of ['spawn_agent', 'wait_agent', 'cancel_agent']) {
    assert.ok(dynamicTools().some((item) => item.name === tool))
    assert.ok(!dynamicTools(true).some((item) => item.name === tool))
  }
  await assert.rejects(call('spawn_agent', { task: 'No session' }), /active editing/)
  tools.startAgent()
  tools.specialists = {
    prompt: 'Private dialog',
    options: {},
    onUsage: (value) => usage.push(value),
    onTool: () => reads++,
  }
  await assert.rejects(call('spawn_agent', { task: 'bad', mediaIds: ['unknown'] }), /Unknown media/)
  const a = await call('spawn_agent', { task: 'Shots', mediaIds: [source.id] })
  const b = await call('spawn_agent', { task: 'Writer' })
  const c = await call('spawn_agent', { task: 'Idle' })
  assert.equal(tools.subagents.pending, 3)
  await assert.rejects(call('spawn_agent', { task: 'overflow' }), /Collect/)
  const shots = await call('wait_agent', { agentId: a.agentId })
  const data = JSON.parse(shots.output)
  assert.equal(data.denied, 2)
  assert.equal(data.image, true)
  assert.deepEqual(
    data.tools.sort(),
    [
      'inspect_frames',
      'search_remotion',
      'read_remotion',
      'spawn_agent',
      'wait_agent',
      'cancel_agent',
      'run_script',
      'collect_job',
    ].sort(),
  )
  assert.equal(data.config['mcp_servers.outside.enabled'], false)
  assert.doesNotMatch(shots.output, /Private dialog|Not in assignment|cutline-subagents-/)
  assert.equal((await call('wait_agent', { agentId: b.agentId })).output, 'Written draft')
  assert.equal(reads, 4)
  await assert.rejects(call('wait_agent', { agentId: b.agentId }), /completed subagent/)
  await call('cancel_agent', { agentId: c.agentId })
  assert.ok(usage.length >= 2)
  for (const item of usage) assert.deepEqual(item, { input: 12, output: 4, cached: 1 })
  const last = await call('spawn_agent', { task: 'Idle' })
  const pending = call('wait_agent', { agentId: last.agentId })
  abort.abort()
  await assert.rejects(pending, /abort/i)
  await tools.subagents.close()
  assert.equal(tools.subagents.pending, 0)
  assert.deepEqual(store.snapshot, before)
})

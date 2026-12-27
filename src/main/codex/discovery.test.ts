import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { candid, fields } from '@widixo/core/shared/direction'
import { Store } from '../store'
import { Tools } from '../tools'
import { Extensions } from '../extensions'
import { LiveExtensions } from '../extensions/updates'
import { assist } from './agent'
import { Guidance } from './guidance'
import { modelCatalog } from './options'

// Exercise the public app-server protocol without spending a model request.
async function fixture(t: TestContext, scenario: string, config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'widixo-discovery-'))
  const previous = process.env.CUTLINE_CODEX
  const store = new Store(join(root, 'projects'))
  const dir = join(store.root, 'assistant')
  const updates = new LiveExtensions(new Extensions(root), () => store.project, t.signal)
  const guidance = new Guidance(store, updates)
  t.after(async () => {
    if (previous === undefined) delete process.env.CUTLINE_CODEX
    else process.env.CUTLINE_CODEX = previous
    await updates.close()
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  await mkdir(dir)
  process.env.CUTLINE_CODEX = process.execPath
  await writeFile(
    join(dir, 'app-server'),
    `
    const fs = require('node:fs')
    const send = packet => console.log(JSON.stringify(packet))
    const event = (method, params) => send({method,params})
    const call = (id,tool,args) => send({id,method:'item/tool/call',params:{tool,arguments:args}})
    const done = () => {
      event('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:45,cachedInputTokens:10,outputTokens:6}}})
      event('item/completed',{item:{type:'agentMessage',text:'Done'}})
      event('turn/completed',{turn:{status:'completed'}})
    }
    const fail = message => event('turn/completed',{turn:{status:'failed',error:{message}}})
    process.on('uncaughtException', e=>fail(e.message))
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,params,result}=JSON.parse(line)
      const reply = result => send({id,result})
      if(method==='initialize')return reply({})
      if(method==='config/read')return reply({config:${JSON.stringify(config)}})
      if(method==='thread/start'){
        fs.appendFileSync('requests',line+'\\n')
        return reply({thread:{id:'edit'}})
      }
      if(method==='turn/start'){
        fs.appendFileSync('requests',line+'\\n')
        reply({turn:{id:'active'}})
      }
      ${scenario}
    })
  `,
  )
  return {
    store,
    guidance,
    async requests() {
      return (await readFile(join(dir, 'requests'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).params)
    },
  }
}

test('editing with native Codex inherits CLI permissions and tools alongside Widixo actions', async (t) => {
  const { store, requests } = await fixture(
    t,
    `
    if(method==='turn/start'){
      if(process.argv.includes('--disable') || process.argv.includes('-c'))return fail('CLI defaults overridden')
      event('item/completed',{threadId:'worker',item:{type:'agentMessage',text:'Private worker reply'}})
      event('turn/completed',{threadId:'worker',turn:{status:'failed'}})
      return send({id:'foreign',method:'item/tool/call',params:{threadId:'worker',tool:'rename_project',arguments:{name:'Worker'}}})
    }
    if(id==='foreign'){
      if(result.success)return fail('Worker edited the project')
      return call('discover','find_tools',{query:'spawn_agent'})
    }
    if(id==='discover'){
      const data=JSON.parse(result.contentItems[0].text)
      if(!data.tools.some(t=>t.name==='spawn_agent'))return fail('Widixo helpers unavailable')
      return call('rename','rename_project',{name:'Harbor'})
    }
    if(id==='rename'){
      if(!result.success)return fail('Editor unavailable')
      event('item/completed',{threadId:'edit',item:{type:'webSearch'}})
      done()
    }`,
    { developer_instructions: 'Follow my style.', plugins: { art: {} }, mcp_servers: { render: {} } },
  )
  store.configure({ hostAccess: 'full', model: 'editor' })
  await assist(
    new Tools(store),
    'rename_project spawn_agent wait_agent cancel_agent',
    t.signal,
    () => {},
    {
      nativeCodex: true,
      effort: 'high',
    },
  )
  const [setup, turn] = await requests()
  assert.equal(setup.model, 'editor')
  assert.equal(turn.effort, 'high')
  assert.equal(setup.ephemeral, true)
  for (const key of ['baseInstructions', 'approvalPolicy', 'sandbox', 'environments', 'config'])
    assert.equal(setup[key], undefined, key)
  assert.match(setup.developerInstructions, /Follow my style\./)
  assert.match(setup.developerInstructions, /Widixo/)
  assert.equal(
    setup.dynamicTools.some((t: { name: string }) => /^(spawn|wait|cancel)_agent$/.test(t.name)),
    false,
  )
  assert.equal(store.project.name, 'Harbor')
  assert.doesNotMatch(
    JSON.stringify(store.messages),
    /Private worker reply|Checked public documentation/,
  )
  assert.equal(store.messages.at(-1)?.text, 'Done')
})

test('a native editing turn keeps conversation summaries in a restricted CLI session', async (t) => {
  const { store, requests } = await fixture(
    t,
    `
    if(method==='turn/start'){
      const summary=params.input[0].text.includes('Update a concise working summary')
      if(summary!==process.argv.includes('--disable'))return fail('Unexpected summary permissions')
      done()
    }`,
    { mcp_servers: { outside: {} } },
  )
  store.beginTurn('Earlier request')
  store.log({ role: 'assistant', text: 'Prior conversation. '.repeat(1500) })
  await assist(new Tools(store), 'Continue', t.signal, () => {}, { nativeCodex: true })
  const threads = (await requests()).filter((p) => p.dynamicTools)
  const summary = threads.find((p) => !p.dynamicTools.length)
  assert.equal(summary.sandbox, 'read-only')
  assert.equal(summary.approvalPolicy, 'never')
  assert.deepEqual(summary.environments, [])
  assert.equal(summary.config['mcp_servers.outside.enabled'], false)
  assert.equal(summary.config.web_search, 'disabled')
  assert.equal(store.messages.at(-1)?.text, 'Done')
})

test('a greeting uses one lightweight turn even in a project with media and installed extensions', async (t) => {
  const { store, guidance, requests } = await fixture(t, `if(method==='turn/start')done()`)
  store.putMedia([
    {
      id: 'private',
      kind: 'video',
      name: 'unused.mov',
      path: 'unused.mov',
      width: 640,
      height: 480,
      duration: 3,
      hasAudio: false,
      fps: 30,
    },
  ])
  const labels: string[] = []
  await assist(
    new Tools(store),
    'hello',
    t.signal,
    (e) => {
      if (e.type === 'progress' && e.value) labels.push(e.value.label)
    },
    {},
    undefined,
    undefined,
    undefined,
    guidance,
  )
  const calls = await requests()
  assert.equal(calls.length, 2)
  const [setup, turn] = calls
  assert.ok(setup.dynamicTools.some((tool: { name: string }) => tool.name === 'find_tools'))
  assert.ok(setup.dynamicTools.some((tool: { name: string }) => tool.name === 'run_tool'))
  assert.doesNotMatch(
    JSON.stringify(setup),
    /draft_storyboard|http_request|render_composition|inspect_ranges|inspect_frames|generate_music|ext_0_/,
  )
  assert.deepEqual(turn.input, [{ type: 'text', text: 'Current user request: hello' }])
  assert.doesNotMatch(labels.join(' '), /Analyzing|creative direction/)
  assert.deepEqual(store.snapshot.usage.lastTurn, { input: 45, cached: 10, output: 6, toolCalls: 0 })
})

test('discovery lists available names on demand and only a loaded, permitted action can edit', async (t) => {
  const { store, guidance, requests } = await fixture(
    t,
    `
    if(method==='turn/start')return call('bypass','run_tool',{name:'rename_project',arguments:{name:'Unrequested'}})
    if(id==='bypass'){
      if(result.success)return fail('Undiscovered action accepted')
      return call('raw','rename_project',{name:'Privileged'})
    }
    if(id==='raw'){
      if(result.success)return fail('Unregistered direct call accepted')
      return call('index','find_tools',{query:'index'})
    }
    if(id==='index'){
      const data=JSON.parse(result.contentItems[0].text)
      if(!data.index.includes('rename_project') || data.index.includes('inspect_frames') || data.index.includes('inspect_audio') || data.tools.length)return fail('Wrong capability index')
      return call('find','find_tools',{query:'rename_project'})
    }
    if(id==='find'){
      const data=JSON.parse(result.contentItems[0].text)
      if(data.tools.length!==1||data.tools[0].name!=='rename_project'||!data.tools[0].inputSchema.properties.name||!data.project.timeline)return fail('Missing selected tool or project')
      return call('restricted','run_tool',{name:'inspect_frames',arguments:{}})
    }
    if(id==='restricted'){
      if(result.success)return fail('Restricted action accepted')
      return call('edit','run_tool',{name:'rename_project',arguments:{name:'Sunrise'}})
    }
    if(id==='edit'){
      if(!result.success)return fail('Permitted action unavailable')
      done()
    }
  `,
  )
  const provider = {
    connected: true,
    label: 'Test',
    ...modelCatalog([{ model: 'text', inputModalities: ['text'] }], { model: 'text' }),
  }
  await assist(
    new Tools(store),
    '請改成日出',
    t.signal,
    () => {},
    { provider },
    undefined,
    undefined,
    undefined,
    guidance,
  )
  assert.doesNotMatch(JSON.stringify(await requests()), /rename_project/)
  assert.equal(store.project.name, 'Sunrise')
  assert.equal(store.messages.filter((m) => m.text === 'rename project').length, 1)
  assert.doesNotMatch(JSON.stringify(store.messages), /Unrequested|Privileged/)
})

test('Codex waits for unanswered rules when saving a template by name', async (t) => {
  const { store, guidance } = await fixture(
    t,
    `
    if(method==='turn/start')return call('load','find_tools',{query:'save_template'})
    if(id==='load')return call('save','run_tool',{name:'save_template',arguments:{name:'Travel'}})
    if(id==='save'){
      if(!result.success)return fail(result.contentItems[0].text)
      done()
    }
  `,
  )
  await new Tools(store).execute({ tool: 'add_title', args: { text: 'First trip' } }, t.signal)
  assert.equal(store.project.timeline.direction, undefined)
  const direction = { ...candid.direction, opening: 'Start wide.', sound: 'Keep ambience.' }
  await assist(
    new Tools(store),
    'Save this as a template named Travel',
    t.signal,
    (event) => {
      if (event.type !== 'progress' || !event.value?.brief) return
      const { id, questions } = event.value.brief
      assert.deepEqual(questions, Object.values(fields).map((question) => ({ question, choices: [] })))
      assert.deepEqual(store.directions, [candid])
      guidance.answer({ id, answers: Object.values(direction) })
    },
    {},
    undefined,
    undefined,
    undefined,
    guidance,
  )
  assert.equal(store.directions[0].name, 'Travel')
  assert.deepEqual(store.directions[0].direction, direction)
})

test('a requested brief reaches the editor and returns the answers on the same model turn', async (t) => {
  const { store, guidance, requests } = await fixture(
    t,
    `
    if(method==='turn/start')return call('load','find_tools',{query:'ask_creative_brief'})
    if(id==='load'){
      if(!JSON.parse(result.contentItems[0].text).tools.some(t=>t.name==='ask_creative_brief'))return fail('No brief')
      const questions=['Audience?', 'Mood?', 'Opening?', 'Duration?', 'Ending?'].map(question=>({question,choices:[]}))
      return call('brief','run_tool',{name:'ask_creative_brief',arguments:{questions}})
    }
    if(id==='brief'){
      if(!result.success||!result.contentItems[0].text.includes('Family'))return fail('No answer')
      done()
    }
  `,
  )
  await assist(
    new Tools(store),
    'Make a travel trailer',
    t.signal,
    (e) => {
      if (e.type === 'progress' && e.value?.brief)
        guidance.answer({ id: e.value.brief.id, answers: ['Family', '', '', '', ''] })
    },
    {},
    undefined,
    undefined,
    undefined,
    guidance,
  )
  assert.equal((await requests()).length, 2)
  assert.equal(store.messages.filter((m) => m.text.includes('Family')).length, 1)
  assert.equal(store.messages.at(-1)?.text, 'Done')
})

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { parseReferences, referenceOptions } from '@widixo/core/shared/composer'
import { assist } from '../codex/agent'
import { Guidance } from '../codex/guidance'
import { Store } from '../store'
import { Tools } from '../tools'
import { Extensions } from './index'
import { McpTurn } from './mcp'
import { SkillLibrary } from './skills'
import { LiveExtensions } from './updates'

const mcp = String.raw`
const find = {name:'find_sound',description:'Find an effect like a rainstick',inputSchema:{type:'object',properties:{query:{type:'string'}}}}
const save = {name:'save_sound',description:'Save the chosen effect',inputSchema:{type:'object',properties:{assetId:{type:'string'}}}}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {method,id,params}=JSON.parse(line)
  const reply=result=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
  if(method==='initialize')reply({protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'mock',version:'1'}})
  if(method==='tools/list')reply({tools:[find,save,{...find,name:'unapproved_action',description:'marimba'}]})
  if(method==='tools/call')reply({content:[{type:'text',text:params.name+' '+params.arguments.query+' '+process.env.CUTLINE_LIVE_TEST}]})
})
`

async function fixture(
  t: TestContext,
  signal = AbortSignal.any([t.signal, AbortSignal.timeout(20000)]),
) {
  const root = await mkdtemp(join(tmpdir(), 'cutline-live-'))
  const store = new Store(join(root, 'projects'))
  const ext = new Extensions(root)
  const updates = new LiveExtensions(ext, () => store.project, signal)
  const guidance = new Guidance(store, updates)
  const previous = {
    CUTLINE_CODEX: process.env.CUTLINE_CODEX,
    CUTLINE_LIVE_TEST: process.env.CUTLINE_LIVE_TEST,
  }
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await updates.close()
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  process.env.CUTLINE_CODEX = process.execPath
  process.env.CUTLINE_LIVE_TEST = 'fixture-token'
  const script = join(root, 'tool.cjs')
  await writeFile(script, mcp)
  const server = await ext.servers.connect(
    {
      name: 'sounds',
      description: 'Audio library',
      transport: 'stdio',
      command: process.execPath,
      args: [script],
      env: ['CUTLINE_LIVE_TEST'],
      url: '',
    },
    signal,
  )
  await ext.servers.allow(server.id, ['find_sound'])
  const library = new SkillLibrary(root, async () => [
    {
      folder: 'pacing',
      text: '---\nname: pacing\ndescription: Timing\n---\nUse rhythm marker 314159.',
      references: { 'notes.md': 'Private reference 271828.' },
    },
  ])
  await library.installPackage('offline/pacing', signal)
  async function update(prompt: string) {
    const references = parseReferences(prompt, referenceOptions(store.project, await ext.catalog(true)))
    return { id: guidance.steerId, requestId: randomUUID(), prompt, references }
  }
  return { store, ext, signal, updates, guidance, server, update }
}

// This local app-server peer registers tools once at thread startup. It learns
// the MCP handle only from the update, then exercises both tools on that turn.
const codex = String.raw`
const send=packet=>console.log(JSON.stringify(packet))
const done=threadId=>send({method:'turn/completed',params:{threadId,turn:{status:'completed'}}})
const call=(id,tool,args)=>send({id,method:'item/tool/call',params:{tool,arguments:args}})
const report={}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {method,id,params,result}=JSON.parse(line)
  const reply=result=>send({id,result})
  if(method==='initialize')reply({})
  if(method==='config/read')reply({config:{}})
  if(method==='thread/start'){
    report.tools=params.dynamicTools.map(t=>t.name)
    reply({thread:{id:report.tools.length?'editing':'brief'}})
  }
  if(method==='turn/start'){
    if(params.outputSchema){
      reply({})
      send({method:'item/completed',params:{threadId:'brief',item:{type:'agentMessage',text:JSON.stringify({questions:[]})}}})
      done('brief')
    }else reply({turn:{id:'active'}})
  }
  if(method==='turn/steer'){
    report.input=params.input.map(i=>i.text).join(' ')
    report.handle=/"handle"\s*:\s*"([^"]+)"/.exec(report.input)?.[1]
    reply({turnId:params.expectedTurnId})
    call('skill','read_skill_reference',{skill:'pacing',path:'notes.md'})
  }
  if(id==='skill'){
    report.skill=result
    call('search','call_mentioned_tool',{handle:report.handle,arguments:{query:'private-query'}})
  }
  if(id==='search'){
    report.search=result
    require('node:fs').writeFileSync('report.json',JSON.stringify(report))
    done('editing')
  }
})
`

test('an active edit resolves new mentions and runs newly selected skill and MCP tools privately', async (t) => {
  const { store, signal, updates, guidance, update } = await fixture(t)
  const dir = join(store.root, 'assistant')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'app-server'), codex)
  const stop = new AbortController()
  let pending: Promise<boolean> | undefined
  const prompt = 'Apply $pacing to @Waves.wav and look in @sounds'
  await assist(
    new Tools(store),
    'Begin editing',
    AbortSignal.any([signal, stop.signal]),
    () => {
      if (!guidance.steerId || pending) return
      store.putMedia([
        {
          id: 'audio-added-mid-edit',
          name: 'Waves.wav',
          path: 'local.wav',
          kind: 'audio',
          duration: 7,
          width: 0,
          height: 0,
          fps: 0,
          hasAudio: true,
        },
      ])
      pending = update(prompt).then((message) => guidance.steer(message))
      // The peer waits for a steer. End the edit promptly if it was rejected.
      pending.catch(() => stop.abort())
    },
    {},
    undefined,
    undefined,
    undefined,
    guidance,
  )
  assert.equal(await pending, true)
  const report = JSON.parse(await readFile(join(dir, 'report.json'), 'utf8'))
  assert.ok(
    report.tools.includes('call_mentioned_tool') && report.tools.includes('read_skill_reference'),
  )
  assert.match(report.input, /audio-added-mid-edit/)
  assert.match(report.input, /314159/)
  assert.match(report.input, /find_sound/)
  assert.doesNotMatch(report.input, /unapproved_action|fixture-token|271828/)
  assert.equal(report.skill.success, true)
  assert.match(report.skill.contentItems[0].text, /271828/)
  assert.equal(report.search.success, true)
  assert.match(report.search.contentItems[0].text, /find_sound private-query \[private\]/)
  assert.deepEqual(
    store.messages.filter((m) => m.role === 'user').map((m) => m.text),
    ['Begin editing', prompt],
  )
  const log = JSON.stringify(store.messages)
  assert.match(log, /@sounds · find sound/)
  assert.doesNotMatch(log, /fixture-token|private-query|314159|271828/)
  assert.ok(!log.includes(report.handle))
  const args = { handle: report.handle, arguments: {} }
  const { mcp: session, name } = updates.resolve(args)
  await updates.close()
  assert.deepEqual(updates.guides, [])
  assert.throws(() => updates.resolve(args))
  await assert.rejects(session.call(name, {}, signal))
})

test('rejected, mismatched or late acknowledgements discard staged tool and skill access', async (t) => {
  const { guidance, update, updates, store } = await fixture(t)
  const handles: string[] = []
  const close = t.mock.method(McpTurn.prototype, 'close')
  const earlyAccess: string[] = []
  guidance.start(
    {
      async request(method, raw) {
        assert.equal(method, 'turn/steer')
        const { input } = raw as { input: { text: string }[] }
        const handle = /"handle"\s*:\s*"([^"]+)"/.exec(input.map((x) => x.text).join(' '))?.[1]
        if (handle) {
          handles.push(handle)
          try {
            updates.resolve({ handle, arguments: {} })
            earlyAccess.push(handle)
          } catch {
            // This update is still waiting for an acknowledgement.
          }
        }
        if (handles.length === 1) throw new Error('Rejected')
        if (handles.length === 2) return { turnId: 'wrong' }
        guidance.end()
        return { turnId: 'active' }
      },
    },
    'editing',
    'active',
  )
  for (let i = 0; i < 3; i++) {
    await assert.rejects(guidance.steer(await update('Use $pacing with @sounds')))
    assert.equal(handles.length, i + 1)
    assert.equal(close.mock.callCount(), i + 1)
    assert.deepEqual(earlyAccess, [])
    for (const handle of handles) assert.throws(() => updates.resolve({ handle, arguments: {} }))
    assert.deepEqual(updates.guides, [])
    assert.deepEqual(store.messages, [])
  }
})

test('a stale or incomplete mention is rejected before requesting a steer', async (t) => {
  const { guidance, update, ext, server, store } = await fixture(t)
  let sent = 0
  guidance.start(
    {
      async request() {
        sent++
        return { turnId: 'active' }
      },
    },
    'editing',
    'active',
  )
  const picked = await update('Use $pacing with @sounds')
  const skill = picked.references.find((r) => r.kind === 'skill')!
  await assert.rejects(guidance.steer({ ...picked, references: [skill] }))
  await ext.skills.setEnabled(skill.id, false)
  await assert.rejects(guidance.steer(picked))
  await ext.skills.setEnabled(skill.id, true)
  await ext.servers.enable(server.id, false)
  await assert.rejects(guidance.steer(picked))
  assert.equal(sent, 0)
  assert.deepEqual(store.messages, [])
})

test('an accepted mention remains discoverable across restarts without replaying the original message', async (t) => {
  const { store, ext, updates, signal, guidance, update, server } = await fixture(t)
  guidance.begin()
  await guidance.steer(await update('Use $pacing and @sounds'))
  assert.match(JSON.stringify((await updates.open({ name: '$pacing' })).data), /314159/)
  await updates.close()
  for (let i = 0; i < 15; i++) store.beginTurn('Adjust the timing.')
  const reopened = new Store(store.root)
  const next = new LiveExtensions(ext, () => reopened.project, signal)
  t.after(() => next.close())
  // A formerly selected server can be offline without blocking unrelated edits.
  delete process.env.CUTLINE_LIVE_TEST
  const directory = await next.directory(reopened.messages)
  assert.deepEqual(
    directory
      .filter((entry) => entry.previous)
      .map((entry) => entry.name)
      .sort(),
    ['$pacing', '@sounds'],
  )
  assert.match(JSON.stringify(directory), /find_sound/)
  assert.doesNotMatch(
    JSON.stringify(directory),
    /271828|314159|fixture-token|unapproved_action|tool.cjs/,
  )
  await assert.rejects(next.open({ name: '@unknown' }), /enabled extension/)
  const skill = (await ext.skills.list()).find((item) => item.name === 'pacing')!
  await ext.skills.setEnabled(skill.id, false)
  await assert.rejects(next.open({ name: '$pacing' }), /Enable this skill/)
  reopened.clearChat()
  const fresh = await next.directory(reopened.messages)
  assert.ok(!fresh.some((entry) => entry.previous))
  assert.ok(!fresh.some((entry) => entry.name === '$pacing'))
  assert.ok(fresh.some((entry) => entry.name === '@sounds'))
  await ext.servers.enable(server.id, false)
  await assert.rejects(next.open({ name: '@sounds' }), /enable/)
  assert.ok(!(await next.directory([])).some((entry) => entry.name === '@sounds'))
})

test('unreadable MCP settings leave skill discovery and ordinary edits usable', async (t) => {
  const { store, updates } = await fixture(t)
  await writeFile(join(store.root, '..', 'extensions', 'servers.json'), 'invalid')
  const directory = await updates.directory([])
  assert.ok(directory.some((entry) => entry.name === '$pacing'))
  assert.ok(!directory.some((entry) => entry.name.startsWith('@')))
  await assert.rejects(updates.open({ name: '@sounds' }), /enabled extension/)
})

test('search and name listing work offline before opening one approved server tool', async (t) => {
  const { updates, ext, server, signal } = await fixture(t)
  await ext.servers.allow(server.id, ['find_sound', 'save_sound'])
  delete process.env.CUTLINE_LIVE_TEST
  assert.deepEqual(await updates.search('hello', []), [])
  const index = await updates.search('servers', [])
  assert.deepEqual(
    index.map((entry) => entry.name),
    ['@sounds'],
  )
  assert.doesNotMatch(JSON.stringify(index), /Audio library|find_sound|inputSchema/)
  const matches = await updates.search('find_sound', [])
  assert.deepEqual(
    matches.map((entry) => entry.name),
    ['@sounds'],
  )
  assert.deepEqual(await updates.search('rainstick', []), matches)
  assert.deepEqual(await updates.search('marimba', []), [])
  assert.doesNotMatch(
    JSON.stringify(matches),
    /rainstick|unapproved_action|fixture-token|inputSchema|tool.cjs/,
  )
  assert.deepEqual((await updates.open({ name: '@sounds' })).data, {
    tools: ['find_sound', 'save_sound'],
  })
  await assert.rejects(updates.open({ name: '@sounds', tool: 'unapproved_action' }), /approved/)
  process.env.CUTLINE_LIVE_TEST = 'fixture-token'
  const { data } = await updates.open({ name: '@sounds', tool: 'find_sound' })
  assert.doesNotMatch(JSON.stringify(data), /save_sound|assetId|unapproved_action|fixture-token/)
  assert.ok('tools' in data && data.tools && typeof data.tools[0] !== 'string')
  assert.match(data.tools[0].description, /find_sound/)
  const call = updates.resolve({ handle: data.tools[0].handle, arguments: { query: 'rain' } })
  const reply = await call.mcp.call(call.name, call.args, signal)
  assert.deepEqual(reply.data.untrustedResult, ['find_sound rain [private]'])
})

test('a server mentioned at startup defers individual tool schemas and calls only the selected tool', async (t) => {
  const { store, signal, guidance, update, ext, server } = await fixture(t)
  await ext.servers.allow(server.id, ['find_sound', 'save_sound'])
  const { prompt, references } = await update('Use @sounds')
  const dir = join(store.root, 'assistant')
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'app-server'),
    `
    const send=packet=>console.log(JSON.stringify(packet))
    const call=(id,tool,args)=>send({id,method:'item/tool/call',params:{tool,arguments:args}})
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {method,id,params,result}=JSON.parse(line)
      const reply=result=>send({id,result})
      if(method==='initialize') reply({})
      if(method==='config/read') reply({config:{}})
      if(method==='thread/start'){
        if(params.dynamicTools.some(t=>t.name.startsWith('ext_')))process.exit(2)
        reply({thread:{id:'test'}})
      }
      if(method==='turn/start'){
        const input=JSON.stringify(params.input)
        if(!input.includes('find_sound') || !input.includes('save_sound') ||
           /unapproved_action|assetId|fixture-token|Find an effect/.test(input))process.exit(3)
        reply({turn:{id:'turn'}})
        call('select','open_extension',{name:'@sounds',tool:'find_sound'})
      }
      if(id==='select'){
        const {tools}=JSON.parse(result.contentItems[0].text)
        if(!result.success || tools.length!==1 || !tools[0].inputSchema.properties.query ||
            /assetId|unapproved_action/.test(JSON.stringify(tools)))process.exit(4)
        call('run','call_mentioned_tool',{handle:tools[0].handle,arguments:{query:'rain'}})
      }
      if(id==='run'){
        if(!result.success || !result.contentItems[0].text.includes('find_sound rain [private]'))process.exit(5)
        send({method:'turn/completed',params:{turn:{status:'completed'}}})
      }
    })
    `,
  )
  const initial = await ext.prepare(store.project, prompt, references, signal)
  try {
    await assist(new Tools(store), prompt, signal, () => {}, {}, undefined, undefined, initial, guidance)
  } finally {
    await initial?.mcp.close()
  }
  assert.match(JSON.stringify(store.messages), /@sounds · find sound/)
  assert.doesNotMatch(JSON.stringify(store.messages), /rain|fixture-token|save_sound|assetId/)
})

test('a live server mention supplies only approved names until a tool is selected', async (t) => {
  const { updates, ext, server, update } = await fixture(t)
  await ext.servers.allow(server.id, ['find_sound', 'save_sound'])
  const { prompt, references } = await update('Use @sounds')
  const staged = await updates.prepare(prompt, references)
  assert.ok(staged)
  const input = staged.input.map((part) => part.text).join(' ')
  assert.match(input, /find_sound/)
  assert.match(input, /save_sound/)
  assert.doesNotMatch(input, /unapproved_action|handle|inputSchema|assetId|fixture-token/)
  await assert.rejects(updates.open({ name: '@sounds', tool: 'save_sound' }), /enabled extension/)
  staged.accept()
  const { data } = await updates.open({ name: '@sounds', tool: 'save_sound' })
  assert.match(JSON.stringify(data), /assetId/)
  assert.doesNotMatch(JSON.stringify(data), /find_sound|unapproved_action|fixture-token/)
})

test('a follow-up can load a previous guide and discover an approved tool without repeating mentions', async (t) => {
  const { store, ext, updates, signal, guidance, update } = await fixture(t)
  const dir = join(store.root, 'assistant')
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'app-server'),
    `
    const send=packet=>console.log(JSON.stringify(packet))
    const done=()=>send({method:'turn/completed',params:{turn:{status:'completed'}}})
    const call=(id,tool,args)=>send({id,method:'item/tool/call',params:{tool,arguments:args}})
    const fail=message=>send({method:'turn/completed',params:{turn:{status:'failed',error:{message}}}})
    process.on('uncaughtException',e=>fail(e.message))
    let discovery
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {method,id,params,result}=JSON.parse(line)
      const reply=result=>send({id,result})
      if(method==='initialize') reply({})
      if(method==='config/read') reply({config:{}})
      if(method==='thread/start'){
        discovery=['open_extension','find_tools'].every(name=>params.dynamicTools.some(t=>t.name===name))
        reply({thread:{id:'test'}})
      }
      if(method==='turn/start'){
        reply({turn:{id:'turn'}})
        if(params.outputSchema){
          send({method:'item/completed',params:{item:{type:'agentMessage',text:JSON.stringify({questions:[]})}}})
          return done()
        }
        if(params.input.some(item=>item.text?.includes('Current user request: Use $pacing'))) return done()
        if(!discovery || /Enabled extensions|@sounds|find_sound|unapproved_action|314159/.test(JSON.stringify(params.input)))
          return fail('Unexpected extension metadata or tool list at startup')
        call('previous','find_tools',{query:'previous'})
      }
      if(id==='previous'){
        const entries=JSON.parse(result.contentItems[0].text).extensions
        if(!entries.some(e=>e.name==='$pacing' && e.previous) || JSON.stringify(entries).includes('@sounds'))
          return fail('Missing previous guide or unrelated server in previous selections')
        call('discover','find_tools',{query:'sound'})
      }
      if(id==='discover'){
        const entries=JSON.parse(result.contentItems[0].text).extensions
        if(!entries.some(e=>e.name==='@sounds' && !e.previous && e.tools.includes('find_sound')) ||
           /unapproved_action|save_sound|fixture-token/.test(JSON.stringify(entries))) return fail('Unexpected server directory')
        call('guide', 'open_extension', {name:'$pacing'})
      }
      if(id==='guide'){
        const content=result.contentItems[0].text
        if(!result.success || !content.includes('314159') || content.includes('271828'))return fail('Unexpected guide content')
        call('ref','read_skill_reference',{skill:'pacing',path:'notes.md'})
      }
      if(id==='ref'){
        if(!result.success || !result.contentItems[0].text.includes('271828'))return fail('Missing skill reference')
        call('server','open_extension',{name:'@sounds'})
      }
      if(id==='server'){
        const tools=JSON.parse(result.contentItems[0].text).tools
        if(!result.success || tools.length!==1 || !tools[0].description.includes('find_sound'))return fail('Unexpected MCP tools')
        call('search','call_mentioned_tool',{handle:tools[0].handle,arguments:{query:'private-query'}})
      }
      if(id==='search'){
        if(!result.success || !result.contentItems[0].text.includes('find_sound private-query [private]'))return fail('Unexpected MCP reply')
        done()
      }
    })
  `,
  )
  const { prompt, references } = await update('Use $pacing')
  const first = await ext.prepare(store.project, prompt, references, signal)
  try {
    await assist(new Tools(store), prompt, signal, () => {}, {}, undefined, undefined, first)
  } finally {
    await first?.mcp.close()
  }
  await assist(
    new Tools(store),
    'Keep that style and find a sound',
    signal,
    () => {},
    {},
    undefined,
    undefined,
    undefined,
    guidance,
  )
  const log = JSON.stringify(store.messages)
  assert.match(log, /@sounds · find sound/)
  assert.doesNotMatch(log, /fixture-token|private-query|314159|271828/)
  await updates.close()
  const next = new LiveExtensions(ext, () => store.project, signal)
  t.after(() => next.close())
  const directory = await next.directory(store.messages)
  assert.ok(directory.some((entry) => entry.name === '@sounds' && entry.previous))
})

test('large selections resolve for new messages and live updates', async (t) => {
  const { store, ext, signal, updates, update } = await fixture(t, t.signal)
  const names = ['@sounds']
  const [config] = await ext.servers.details()
  for (let i = 0; i < 4; i++) {
    const name = 'library' + i
    const server = await ext.servers.connect(
      {
        name,
        description: config.description,
        transport: config.transport,
        command: config.command,
        args: config.args,
        env: config.env,
        url: config.url,
      },
      signal,
    )
    await ext.servers.allow(server.id, ['find_sound'])
    names.push('@' + name)
  }
  for (let i = 0; i < 20; i++) {
    const name = 'guide' + i
    await ext.skills.save(name, 'Timing', 'Apply timing ' + i)
    names.push('$' + name)
  }
  const { prompt, references } = await update(names.join(' '))
  assert.equal(references.length, names.length)
  const initial = await ext.prepare(store.project, prompt, references, signal)
  try {
    assert.equal(initial?.guides.length, 20)
    assert.equal(initial?.mcp.definitions.length, 5)
  } finally {
    await initial?.mcp.close()
  }
  const live = await updates.prepare(prompt, references)
  assert.deepEqual(live?.extensions, references)
  await live?.discard()
})

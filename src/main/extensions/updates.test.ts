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
const find = {name:'find_sound',description:'Find an effect',inputSchema:{type:'object',properties:{query:{type:'string'}}}}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {method,id,params}=JSON.parse(line)
  const reply=result=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
  if(method==='initialize')reply({protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'mock',version:'1'}})
  if(method==='tools/list')reply({tools:[find,{...find,name:'unapproved_action'}]})
  if(method==='tools/call')reply({content:[{type:'text',text:params.name+' '+params.arguments.query+' '+process.env.CUTLINE_LIVE_TEST}]})
})
`

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'cutline-live-'))
  const store = new Store(join(root, 'projects'))
  const ext = new Extensions(root)
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(20000)])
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

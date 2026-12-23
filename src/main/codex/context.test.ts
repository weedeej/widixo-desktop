import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Store } from '../store'
import { Tools } from '../tools'
import { assist } from './agent'
import { Guidance } from './guidance'
import { CodexCatalog } from './options'

test('model window controls history, summary calls are read-only and native compaction leaves a divider', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'widixo-memory-'))
  const previous = process.env.CUTLINE_CODEX
  t.after(async () => {
    if (previous === undefined) delete process.env.CUTLINE_CODEX
    else process.env.CUTLINE_CODEX = previous
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const store = new Store(root)
  const dir = join(root, 'assistant')
  await mkdir(dir)
  process.env.CUTLINE_CODEX = process.execPath
  await writeFile(
    join(dir, 'app-server'),
    `
    const send = packet => console.log(JSON.stringify(packet))
    let setup, serial = 0
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method,params}=JSON.parse(line)
      const reply=result=>send({id,result})
      if(method==='initialize')reply({})
      if(method==='config/read')reply({config:{model:'editor',model_context_window:1000000}})
      if(method==='thread/start'){
        setup=params
        reply({thread:{id:String(++serial)}})
      }
      if(method!=='turn/start')return
      reply({turn:{id:'active'}})
      const event=(method,extra)=>send({method,params:{threadId:params.threadId,...extra}})
      const text=params.input.map(part=>part.text).join(' ')
      const summary=!setup.dynamicTools.length
      const greeting=text.includes('Current user request: hello')
      const fail=message=>event('turn/completed',{turn:{status:'failed',error:{message}}})
      if(summary&&(setup.config.web_search!=='disabled'||setup.sandbox!=='read-only'||!setup.ephemeral))
        return fail('Summary thread has unsafe options')
      if(!summary&&!greeting){
        if(!text.includes('SUMMARIZED DECISION')||!text.includes('Latest correction')||text.includes('Keep the original sound.'))
          return fail('History was not budgeted for the reported window')
        event('item/started',{item:{type:'contextCompaction'}})
        event('item/completed',{item:{type:'contextCompaction'}})
      }
      const result=greeting?'Hello':summary?'SUMMARIZED DECISION':'Edited.'
      event('thread/tokenUsage/updated',{tokenUsage:{modelContextWindow:100000,total:{inputTokens:70,cachedInputTokens:5,outputTokens:9}}})
      event('item/completed',{item:{type:'agentMessage',text:result}})
      event('turn/completed',{turn:{status:'completed'}})
    })
  `,
  )
  // Usage from the first reply reports a smaller window than config/read.
  const capabilities = new CodexCatalog()
  await assist(new Tools(store), 'hello', t.signal, () => {}, { capabilities })
  store.beginTurn('Keep the original sound.')
  for (let i = 0; i < 12; i++) store.log({ role: 'assistant', text: 'Transcript material '.repeat(750) })
  store.beginTurn('Latest correction')
  const states: boolean[] = []
  store.onChange = (state) => {
    if (state.compacting !== states.at(-1)) states.push(!!state.compacting)
  }
  const guidance = new Guidance(store)
  guidance.begin()
  await assist(
    new Tools(store),
    'Continue',
    t.signal,
    () => {},
    { capabilities },
    undefined,
    undefined,
    undefined,
    guidance,
  )
  assert.deepEqual(states, [false, true, false, true, false])
  assert.equal(store.messages.filter((m) => m.compacted).length, 2)
  assert.equal(store.messages.at(-1)?.text, 'Edited.')
  assert.ok(store.snapshot.usage.input >= 210)
  assert.ok(new Store(root).messages.some((m) => m.text.includes('Transcript material')))
})

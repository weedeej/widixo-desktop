import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Tokens } from '@widixo/core/shared/bridge'
import { Store } from '../store'
import { Tools } from '../tools'
import { probeMedia } from '../perception'
import { run } from '../process'
import { runSpecialists } from './specialists'

test('parallel specialists isolate selected samples, count each thread once and stop with the edit', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cutline reviews '))
  const previous = process.env.CUTLINE_CODEX
  t.after(async () => {
    if (previous === undefined) delete process.env.CUTLINE_CODEX
    else process.env.CUTLINE_CODEX = previous
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  // Exercise the real app-server transport against local Node processes.
  // The first reviewer waits for its peer, so a serial dispatch would time out.
  const cwd = join(root, 'assistant')
  await mkdir(cwd)
  process.env.CUTLINE_CODEX = process.execPath
  await writeFile(
    join(cwd, 'app-server'),
    `
    const {existsSync,writeFileSync}=require('node:fs')
    const send=value=>console.log(JSON.stringify(value))
    let settings
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {method,id,params,result}=JSON.parse(line)
      const call=(id,tool,args)=>send({method:'item/tool/call',id,params:{tool,arguments:args}})
      const finish=text=>{
        send({method:'item/completed',params:{threadId:'test',item:{type:'agentMessage',text}}})
        send({method:'turn/completed',params:{threadId:'test',turn:{status:'completed'}}})
      }
      if(id==='outside')return result.success?finish('leaked'):call('spawn','spawn_agent',{task:'Compute'})
      if(id==='spawn')return call('wait','wait_agent',{agentId:JSON.parse(result.contentItems[0].text).agentId})
      if(id==='wait'||id==='collect')return finish(JSON.parse(result.contentItems[0].text).output)
      if(id==='script')return call('collect','collect_job',{jobId:JSON.parse(result.contentItems[0].text).jobId})
      if(id==='deny')return finish(result.success?'ran':'denied')
      const reply=result=>send({id,result})
      if(method==='initialize')reply({})
      if(method==='config/read')reply({config:{plugins:{external:{}},mcp_servers:{outside:{}}}})
      if(method==='thread/start'){
        settings=params
        reply({thread:{id:'test'}})
      }
      if(method!=='turn/start')return
      reply({})
      const {question,brief,task}=JSON.parse(params.input[0].text)
      const event=(method,data)=>send({method,params:{threadId:'test',...data}})
      for(const inputTokens of [5,30])event('thread/tokenUsage/updated',{tokenUsage:{
        total:{inputTokens,cachedInputTokens:4,outputTokens:3}
      }})
      if(question==='CancelTree')return call('spawn','spawn_agent',{task:'WaitForApproval'})
      if(task==='WaitForApproval')return call('pending','run_script',{language:'node',code:'console.log(2)',background:true})
      if(question==='Delegate')return call('outside','spawn_agent',{task:'Compute',mediaIds:['private']})
      if(task==='Compute')return call('script','run_script',{language:'node',code:'console.log(6*7)',background:true})
      if(question==='Denied')return call('deny','run_script',{language:'node',code:'console.log(1)'})
      writeFileSync(question,'started')
      if(question==='Wait')return
      const respond=()=>{
        if(question==='Still'&&!existsSync('Song'))return setTimeout(respond,10)
        const {sandbox,config,ephemeral,dynamicTools,model}=settings
        const source=JSON.parse(params.input[1].text)
        const text=JSON.stringify({source,question,brief,model,effort:params.effort,
          image:params.input[2]?.url.startsWith('data:image/jpeg;base64,'),
          sandbox,config,ephemeral,dynamicTools:dynamicTools.map(({name})=>({name}))})
        event('item/completed',{item:{type:'agentMessage',text}})
        event('turn/completed',{turn:{status:'completed'}})
      }
      respond()
    })
  `,
  )
  const store = new Store(root)
  store.configure({ model: 'test-model' })
  const path = join(root, 'blue.jpg')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=blue:s=128x96',
    '-frames:v',
    '1',
    path,
  ])
  const photo = await probeMedia(path, store.cache)
  const music = {
    bpm: 120,
    confidence: 1,
    beats: [0, 0.5, 1, 5],
    downbeats: [0],
    sections: [],
    energy: [],
  }
  store.putMedia([
    { ...photo, context: 'In the harbor' },
    { ...photo, id: 'private', context: 'Private holiday' },
    { ...photo, id: 'bed', kind: 'audio', name: 'song.wav', hasAudio: true, duration: 6, music },
  ])
  const tools = new Tools(store, { templateId: 'candid', version: 1, mediaIds: [photo.id, 'bed'] })
  let started!: () => void
  const requested = new Promise<void>((resolve) => {
    started = resolve
  })
  let cancelled = false
  const requests: string[] = []
  tools.confirmHost = async (action, signal) => {
    if (action.detail === 'console.log(2)') {
      started()
      return new Promise<boolean>((resolve) =>
        signal.addEventListener(
          'abort',
          () => {
            cancelled = true
            resolve(false)
          },
          { once: true },
        ),
      )
    }
    requests.push(action.detail)
    return action.detail === 'console.log(6*7)'
  }
  tools.startAgent()
  const before = store.snapshot
  const still = { role: 'context', question: 'Still', sources: [{ mediaId: photo.id }] }
  const song = { role: 'rhythm', question: 'Song', sources: [{ mediaId: 'bed', times: [0.5] }] }
  const usage: Tokens[] = []
  const session = {
    prompt: 'Our trip',
    options: { effort: 'low' },
    onUsage: (t: Tokens) => usage.push(t),
  }
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(20000)])
  const review = (...reviews: unknown[]) => runSpecialists(tools, { reviews }, signal, session)
  await assert.rejects(review(song, { ...still, sources: [{ mediaId: 'private' }] }), /Unknown media ID/)
  await assert.rejects(review(song, song, song, song))
  assert.deepEqual(await readdir(cwd), ['app-server'])
  const {
    data: { reviews },
  } = await review(still, song)
  assert.deepEqual(usage, Array(2).fill({ input: 30, cached: 4, output: 3 }))
  assert.doesNotMatch(JSON.stringify(reviews), /Private holiday|cutline reviews/)
  const [picture, track] = reviews.map((r) => JSON.parse(r.advice!))
  assert.equal(picture.source.userNotes, 'In the harbor')
  assert.equal(picture.image, true)
  assert.equal(track.image, undefined)
  assert.deepEqual(track.source.music.beats, [0, 0.5, 1])
  assert.equal(track.brief, session.prompt)
  assert.equal(track.model, 'test-model')
  assert.equal(track.effort, 'low')
  assert.equal(track.sandbox, 'read-only')
  assert.equal(track.ephemeral, true)
  const names = track.dynamicTools.map((tool: { name: string }) => tool.name)
  for (const name of ['run_script', 'collect_job', 'spawn_agent', 'wait_agent', 'cancel_agent'])
    assert.ok(names.includes(name))
  assert.ok(!names.includes('clear_track'))
  assert.equal(track.config['plugins.external.enabled'], false)
  assert.equal(track.config['mcp_servers.outside.enabled'], false)
  assert.deepEqual(store.snapshot, before)
  await assert.rejects(
    tools.execute(
      {
        tool: 'record_context',
        args: {
          moments: [
            {
              mediaId: photo.id,
              time: 0,
              event: 'Vacation',
              observation: 'Harbor',
            },
          ],
        },
      },
      signal,
    ),
    /displayed sample/,
  )
  const delegated = await review({ ...song, question: 'Delegate' })
  assert.equal(delegated.data.reviews[0].advice, '42')
  assert.equal(usage.length, 4)
  const denied = await review({ ...song, question: 'Denied' })
  assert.equal(denied.data.reviews[0].advice, 'denied')
  assert.deepEqual(requests, ['console.log(6*7)', 'console.log(1)'])
  assert.equal(tools.workshop?.pending, 0)
  const stopTree = new AbortController()
  const tree = runSpecialists(
    tools,
    { reviews: [{ ...song, question: 'CancelTree' }] },
    AbortSignal.any([signal, stopTree.signal]),
    session,
  )
  await Promise.race([requested, tree.then(() => assert.fail('Nested script never requested approval'))])
  stopTree.abort()
  await assert.rejects(tree, { name: 'AbortError' })
  assert.equal(cancelled, true)
  assert.equal(usage.length, 7)
  assert.equal(tools.workshop?.pending, 0)
  const stop = new AbortController()
  await assert.rejects(
    runSpecialists(
      tools,
      { reviews: [song, { ...song, question: 'Wait' }] },
      AbortSignal.any([signal, stop.signal]),
      session,
      () => stop.abort(),
    ),
    { name: 'AbortError' },
  )
  assert.deepEqual(store.snapshot, before)
})

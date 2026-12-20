import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from '../process'
import { probeMedia } from '../perception'
import { Store } from '../store'
import { Tools } from '../tools'
import { CodexClient } from './client'
import { assist } from './agent'
import { CodexMedia } from './media'
import { CodexCatalog, modelCatalog } from './options'

const model = 'gpt-6.3-astra'
const astra = { model, inputModalities: ['text', 'image', 'audio'] }

test('only explicit typed media rejection changes later turns on the same Codex route', () => {
  const catalog = new CodexCatalog()
  const check = (account = 'account') =>
    catalog.update(account, [astra], { model }, true).capabilities[model].audioInput
  assert.equal(check(), 'supported')
  catalog.observe(model, { codexErrorInfo: 'rateLimitExceeded', message: 'Unsupported audio input' })
  assert.equal(check(), 'supported')
  catalog.observe(model, { codexErrorInfo: 'badRequest', message: 'Unsupported audio input' })
  assert.equal(check(), 'unsupported')
  assert.equal(check('other'), 'supported')
})

test('Codex resolves model capabilities separately from media sharing and preserves unknowns', () => {
  const catalog = modelCatalog(
    [astra, { model: 'text', inputModalities: ['text'] }, { model: 'unlisted' }],
    { model },
    true,
  )
  const provider = { connected: true, label: 'Test', ...catalog }
  assert.equal(catalog.capabilities[model].codexVideoUnderstanding, 'supported')
  assert.equal(catalog.capabilities.unlisted.audioInput, 'unknown')
  assert.equal(
    modelCatalog([astra], { model }, false).capabilities[model].codexVideoUnderstanding,
    'unsupported',
  )
  const prefs = { model: '', linked: true, tourDone: true }
  const signal = new AbortController().signal
  const current = (settings = prefs) => new CodexMedia('.', settings, provider, undefined, signal)
  assert.equal(current().audio, false)
  assert.equal(current({ ...prefs, model: 'text' }).canCall('inspect_ranges'), false)
  assert.equal(current({ ...prefs, model: 'text' }).canCall('transcribe'), true)
  assert.equal(current({ ...prefs, model: 'text' }).canCall('inspect_audio'), false)
  assert.equal(current().vision, true)
})

// Exercise two independent CLI processes. The editor can only call Widixo
// tools. The connector never sees a model prompt, unrelated files or tools.
const peer = `
const send = packet => console.log(JSON.stringify(packet))
const fs = require('node:fs')
const editor = process.argv.includes('apps')
const audit = what => fs.appendFileSync('audit', what+'\\n')
const ask = (id, tool, args) => send({id,method:'item/tool/call',params:{tool,arguments:args}})
const finish = (text) => {
 send({method:'item/completed',params:{threadId:'edit',item:{type:'agentMessage',text}}})
 send({method:'turn/completed',params:{threadId:'edit',turn:{status:'completed'}}})
}
const range = {mediaId:'clip',sourceIn:0,duration:0.5}
let audioTool, views = 0
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id, method, params, result}=JSON.parse(line)
  const reply=result=>send({id,result})
  if(method==='initialize')return reply({})
  if(method==='config/read')return reply({config:{model:'gpt-6.3-astra',mcp_servers:{outside:{}}}})
  if(method==='account/read')return reply({account:{}})
  if(method==='account/rateLimits/read')return reply({})
  if(method==='model/list')return reply({data:[${JSON.stringify(astra)}]})
  if(method==='app/installed'){
    if(editor) audit('leak')
    return reply({apps:[{id:'connector_openai_video_tool',enabled:true,callable:true}]})
  }
  if(method==='mcpServerStatus/list')return reply({data:[{name:'codex_apps',tools:{
    'video_understanding.get_metadata':{}, 'video_understanding.video_view':{}
  }}]})
  if(method==='thread/start'){
    if(params.config['mcp_servers.outside.enabled']!==false) audit('leak')
    audioTool=params.dynamicTools?.some(t=>t.name==='inspect_audio')
    return reply({thread:{id:editor?'edit':'media'}})
  }
  if(method==='mcpServer/tool/call'){
    if(editor || params.server!=='codex_apps'||params.threadId!=='media') audit('leak')
    if(params.tool==='video_understanding.get_metadata'){
      audit('upload')
      if(params.arguments.path!==require('node:path').resolve('..','clip.mp4'))audit('leak')
      return reply({structuredContent:{source_ref:'sediment://file_test'}})
    }
    if(params.tool==='video_understanding.video_view'){
      audit('view')
      if(params.arguments.source_ref!=='sediment://file_test'||![0.5,1].includes(params.arguments.end)) audit('leak')
      if(fs.existsSync('partial') && ++views===3)return reply({content:[]})
      if(fs.existsSync('offline'))return reply({isError:true,content:[{type:'text',text:'private error'}]})
      return reply({content:[{type:'image',mimeType:'image/png',data:'dGVzdA=='},{type:'audio',mimeType:'audio/wav',data:'dGVzdA=='}]})
    }
  }
  if(method==='turn/start'){
    if(!editor)audit('leak')
    if(params.input.some(p=>p.url?.startsWith('data:image/png;')))audit('native overview')
    reply({turn:{id:'turn'}})
    return ask('ranges','inspect_ranges',{ranges:[range,range]})
  }
  if(id==='ranges'){
    const parts=result.contentItems
    audit(JSON.stringify({audioTool,frames:parts.some(p=>p.imageUrl?.startsWith('data:image/jpeg;')),
      plugin:parts.some(p=>p.imageUrl?.startsWith('data:image/png;')),
      audio:parts.some(p=>p.audioUrl?.startsWith('data:audio/wav;'))}))
    if(audioTool)return ask('audio','inspect_audio',range)
    return finish('Done')
  }
  if(id==='audio'){
    const wav=Buffer.from(result.contentItems[1].audioUrl.split(',')[1],'base64')
    audit('wav '+wav.toString('ascii',0,4)+' '+(wav.readUInt32LE(4)===wav.length-8))
    return finish('Done')
  }
})
`

test('Codex opt-ins gate uploads and sound, prefer native video and label actual fallback', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'widixo-codex-media-'))
  const prior = process.env.CUTLINE_CODEX
  t.after(async () => {
    if (prior === undefined) delete process.env.CUTLINE_CODEX
    else process.env.CUTLINE_CODEX = prior
    await rm(root, { force: true, recursive: true, maxRetries: 4 })
  })
  const cwd = join(root, 'assistant')
  await mkdir(cwd)
  await writeFile(join(cwd, 'app-server'), peer)
  process.env.CUTLINE_CODEX = process.execPath
  const store = new Store(root)
  const path = join(root, 'clip.mp4')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=160x120:d=1',
    '-f',
    'lavfi',
    '-i',
    'sine=duration=1',
    '-pix_fmt',
    'yuv420p',
    path,
  ])
  store.putMedia([{ ...(await probeMedia(path, store.cache)), id: 'clip' }])
  const client = new CodexClient(cwd, false, 'media')
  const provider = await (async () => {
    try {
      await client.connect()
      await assert.rejects(client.request('turn/start'), /cannot start/)
      return await client.info()
    } finally {
      client.stop()
    }
  })()
  assert.equal(provider.capabilities?.[model].codexVideoUnderstanding, 'supported')
  const audit = join(cwd, 'audit')
  const runTurn = async (shareAudio: boolean, shareVideo: boolean) => {
    await writeFile(audit, '')
    store.configure({ model, shareAudio, shareVideo })
    const labels: string[] = []
    await assist(
      new Tools(store),
      'Inspect the range',
      t.signal,
      (e) => {
        if (e.type === 'progress' && e.value) labels.push(e.value.label)
      },
      { provider },
    )
    const report = await readFile(audit, 'utf8')
    assert.doesNotMatch(report, /leak/)
    assert.match(report, /"(frames|plugin)":true/)
    assert.equal(store.messages.at(-1)?.text, 'Done')
    assert.doesNotMatch(JSON.stringify(store.messages), /sediment:|private error|data:audio/)
    const action = store.messages.at(-2)!
    assert.ok(labels.includes(action.text))
    return { report, action: action.text }
  }
  const local = await runTurn(false, false)
  assert.equal(local.action, 'Analyzing clip.mp4 via media processing')
  assert.doesNotMatch(local.report, /upload|"audio":true|"audioTool":true/)
  const audio = await runTurn(true, false)
  assert.equal(audio.action, 'Analyzing clip.mp4 via native')
  assert.match(audio.report, /wav RIFF true/)
  assert.match(audio.report, /"audio":true/)
  assert.doesNotMatch(audio.report, /upload/)
  const plugin = await runTurn(false, true)
  assert.equal(plugin.action, 'Analyzing clip.mp4 via native')
  assert.equal(plugin.report.match(/upload/g)?.length, 1)
  assert.match(plugin.report, /"plugin":true/)
  assert.match(plugin.report, /native overview/)
  assert.doesNotMatch(plugin.report, /"frames":true/)
  assert.doesNotMatch(plugin.report, /"audio":true/)
  await writeFile(join(cwd, 'partial'), '')
  const mixed = await runTurn(false, true)
  assert.match(mixed.report, /"frames":true/)
  assert.match(mixed.report, /"plugin":true/)
  await rm(join(cwd, 'partial'))
  await writeFile(join(cwd, 'offline'), '')
  const fallback = await runTurn(false, true)
  assert.equal(fallback.action, 'Analyzing clip.mp4 via media processing')
  assert.match(fallback.report, /view/)
  assert.match(fallback.report, /"frames":true/)
  assert.doesNotMatch(fallback.report, /"audio":true|"plugin":true/)
})

import assert from 'node:assert/strict'
import dns from 'node:dns'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ApiDesktopTools } from './accounts/api-edit'
import { assist } from './codex/agent'
import { Store } from './store'
import { dynamicTools, Tools } from './tools'
import { HostApprovals } from './workshop/approvals'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'widixo HTTP '))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  const store = new Store(root)
  store.configure({ hostAccess: 'full', linked: true })
  const received: string[] = []
  const server = createServer(async (request, response) => {
    let data = ''
    for await (const chunk of request) data += chunk
    received.push([request.method, request.url, request.headers['content-type'], data].join(' '))
    response.writeHead(201, { 'Content-Type': 'text/plain' }).end('response-private')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const command = {
    tool: 'http_request',
    args: {
      method: 'POST',
      url: 'http://127.0.0.1:' + address.port + '/private-path',
      headers: [{ name: 'Content-Type', value: 'application/json' }],
      body: '{"message":"private-body"}',
    },
  }
  return { store, command, received }
}

test('Codex and API edits require an independent desktop decision for every request even with full access', async (t) => {
  const { store, command, received } = await fixture(t)
  assert.ok(!dynamicTools(true).some(({ name }) => name === command.tool))
  for (const Client of [Tools, ApiDesktopTools]) {
    const extract = new Client(store, undefined, true)
    extract.startAgent()
    await assert.rejects(extract.execute(command, t.signal))
    const edit = new Client(store)
    await assert.rejects(edit.execute(command, t.signal))
    edit.startAgent()
    await assert.rejects(edit.execute(command, t.signal))
    const approvals = new HostApprovals(() => {})
    edit.confirmHost = approvals.request
    const first = edit.execute(command, t.signal)
    const pending = approvals.pending!
    assert.ok(pending.detail.includes(command.args.url))
    assert.match(pending.detail, /private-body/)
    assert.match(pending.detail, /application\/json/)
    assert.deepEqual(received, [])
    approvals.answer(pending.id, true)
    const { data } = await first
    assert.match(JSON.stringify(data), /response-private/)
    assert.deepEqual(received, ['POST /private-path application/json ' + command.args.body])
    received.length = 0

    const second = edit.execute(command, t.signal)
    assert.notEqual(approvals.pending!.id, pending.id)
    approvals.answer(approvals.pending!.id, false)
    await assert.rejects(second)
    const abort = new AbortController()
    const third = edit.execute(command, abort.signal)
    abort.abort()
    await assert.rejects(third)
    assert.equal(approvals.pending, null)
    assert.deepEqual(received, [])
  }
})

test('a public hostname resolving to the desktop cannot reach a local endpoint', async (t) => {
  const { store, command, received } = await fixture(t)
  const tools = new Tools(store)
  tools.startAgent()
  tools.confirmHost = async () => true
  const hosts: string[] = []
  t.mock.method(
    dns,
    'lookup',
    (
      host: string,
      _: dns.LookupOptions,
      reply: (error: null, addresses: dns.LookupAddress[]) => void,
    ) => {
      hosts.push(host)
      reply(null, [{ address: '127.0.0.1', family: 4 }])
    },
  )
  command.args.url = command.args.url.replace('127.0.0.1', 'service.example.test')
  await assert.rejects(tools.execute(command, t.signal))
  assert.deepEqual(hosts, ['service.example.test'])
  assert.deepEqual(received, [])
  command.args.url = command.args.url.replace('service.example.test', 'localhost')
  await tools.execute(command, t.signal)
  assert.equal(received.length, 1)
})

test('Codex can read an approved HTTP result without putting the request or response in activity history', async (t) => {
  const { store, command, received } = await fixture(t)
  const cwd = join(store.root, 'assistant')
  await mkdir(cwd)
  const previous = process.env.CUTLINE_CODEX
  process.env.CUTLINE_CODEX = process.execPath
  t.after(() => {
    if (previous === undefined) delete process.env.CUTLINE_CODEX
    else process.env.CUTLINE_CODEX = previous
  })
  await writeFile(
    join(cwd, 'app-server'),
    `
    const send = value => console.log(JSON.stringify(value))
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params,result} = JSON.parse(line)
      if (method === 'initialize') send({id,result:{}})
      if (method === 'config/read') send({id,result:{config:{}}})
      if (method === 'thread/start') {
        if (!params.dynamicTools.some(t => t.name === 'http_request')) process.exit(2)
        send({id,result:{thread:{id:'editor'}}})
      }
      if (method === 'turn/start') {
        send({id,result:{}})
        send({id:'send',method:'item/tool/call',params:{tool:'http_request',arguments:${JSON.stringify(command.args)}}})
      }
      if (id === 'send') {
        if (!result.success || JSON.parse(result.contentItems[0].text).body !== 'response-private') process.exit(3)
        send({method:'turn/completed',params:{turn:{status:'completed'}}})
      }
    })
  `,
  )
  const tools = new Tools(store)
  tools.confirmHost = async () => true
  await assist(tools, 'Submit the reviewed webhook.', t.signal, () => {}, {})
  assert.equal(received.length, 1)
  const saved = new Store(store.root)
  assert.ok(saved.messages.some((m) => m.role === 'tool'))
  assert.doesNotMatch(JSON.stringify(saved.messages), /private-path|private-body|response-private/)
})

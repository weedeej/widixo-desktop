import assert from 'node:assert/strict'
import dns from 'node:dns'
import { EventEmitter, once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { HostApproval } from '@widixo/core/shared/bridge'
import { ApiDesktopTools } from './accounts/api-edit'
import { assist } from './codex/agent'
import { Guidance } from './codex/guidance'
import { Store } from './store'
import { dynamicTools, Tools } from './tools'
import { HostApprovals } from './workshop/approvals'

async function fixture(t: TestContext, status: number | 'disconnect' | number[] = 201) {
  const root = await mkdtemp(join(tmpdir(), 'widixo HTTP '))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  const store = new Store(root)
  store.configure({ linked: true })
  const received: string[] = []
  const server = createServer(async (request, response) => {
    let data = ''
    for await (const chunk of request) data += chunk
    received.push([request.method, request.url, request.headers['content-type'], data].join(' '))
    if (status === 'disconnect') response.destroy()
    else {
      const code = Array.isArray(status) ? status[received.length - 1] : status
      response.writeHead(code, { 'Content-Type': 'text/plain' }).end('response-private')
    }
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

function desktop(profile: string) {
  const events = new EventEmitter()
  const approvals = new HostApprovals((request) => {
    if (request) events.emit('review', request)
  }, profile)
  const review = async (operation: Promise<unknown>): Promise<HostApproval> =>
    approvals.pending ??
    Promise.race([
      once(events, 'review').then(([request]) => request),
      operation.then(() => assert.fail('Expected a desktop approval.')),
    ])
  return { approvals, review }
}

for (const [provider, Client] of [
  ['Codex', Tools],
  ['API', ApiDesktopTools],
] as const) {
  test(`${provider} Full access sends HTTP requests without prompting or remembering the origin`, async (t) => {
    const { store, command, received } = await fixture(t)
    const edit = new Client(store)
    edit.startAgent()
    store.configure({ hostAccess: 'full' })
    edit.confirmHost = async () => assert.fail('Full access requested desktop approval')
    const { data } = await edit.execute(command, t.signal)
    assert.match(JSON.stringify(data), /response-private/)
    assert.deepEqual(received, ['POST /private-path application/json ' + command.args.body])

    store.configure({ hostAccess: 'ask' })
    const { approvals, review } = desktop(store.root)
    edit.confirmHost = approvals.request
    const next = edit.execute(command, t.signal)
    const request = await review(next)
    approvals.answer(request.id, false)
    await assert.rejects(next, /declined/)
    assert.equal(received.length, 1)
  })
}

test('Full access keeps HTTP requests limited to active editing assistants on the host', async (t) => {
  const { store, command, received } = await fixture(t)
  store.configure({ hostAccess: 'full' })
  assert.ok(!dynamicTools(true).some(({ name }) => name === command.tool))
  for (const Client of [Tools, ApiDesktopTools]) {
    const extract = new Client(store, undefined, true)
    extract.confirmHost = async () => true
    extract.startAgent()
    await assert.rejects(extract.execute(command, t.signal))
    const edit = new Client(store)
    edit.confirmHost = async () => true
    await assert.rejects(edit.execute(command, t.signal))
    edit.confirmHost = undefined
    edit.startAgent()
    await assert.rejects(edit.execute(command, t.signal))
  }
  assert.deepEqual(received, [])
})

test('Allow once and denial keep later Codex and API requests subject to review by default', async (t) => {
  const { store, command, received } = await fixture(t)
  for (const Client of [Tools, ApiDesktopTools]) {
    const edit = new Client(store)
    edit.startAgent()
    const { approvals, review } = desktop(store.root)
    edit.confirmHost = approvals.request
    const first = edit.execute(command, t.signal)
    const pending = await review(first)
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
    const again = await review(second)
    assert.notEqual(again.id, pending.id)
    assert.throws(() => approvals.answer(again.id, false, true))
    approvals.answer(again.id, false)
    await assert.rejects(second)
    const abort = new AbortController()
    const third = edit.execute(command, abort.signal)
    await review(third)
    abort.abort()
    await assert.rejects(third)
    assert.equal(approvals.pending, null)
    assert.deepEqual(received, [])
  }
})

test('Allow always survives restart on the same origin and profile until cleared', async (t) => {
  const { store, command, received } = await fixture(t)
  const other = await fixture(t)
  const first = desktop(store.root)
  const edit = new Tools(store)
  edit.startAgent()
  edit.confirmHost = first.approvals.request
  const post = edit.execute(command, t.signal)
  const pending = await first.review(post)
  first.approvals.answer(pending.id, true, true)
  await post
  assert.throws(() => first.approvals.answer(pending.id, true, true))

  const api = new ApiDesktopTools(store)
  api.startAgent()
  api.confirmHost = new HostApprovals((request) => {
    if (request) assert.fail('Expected the desktop to remember the origin.')
  }, store.root).request
  const { url } = command.args
  await api.execute(
    {
      tool: command.tool,
      args: { ...command.args, method: 'PATCH', url: url + '/another?query=1', body: '{}' },
    },
    t.signal,
  )
  assert.deepEqual(received, [
    'POST /private-path application/json ' + command.args.body,
    'PATCH /private-path/another?query=1 application/json {}',
  ])

  async function deny(host: ReturnType<typeof desktop>, target: string) {
    api.confirmHost = host.approvals.request
    const operation = api.execute({ ...command, args: { ...command.args, url: target } }, t.signal)
    const request = await host.review(operation)
    host.approvals.answer(request.id, false)
    await assert.rejects(operation, /declined/)
  }
  const next = desktop(store.root)
  await deny(next, other.command.args.url)
  await deny(next, url.replace('127.0.0.1', 'localhost'))
  await deny(next, url.replace('http:', 'https:'))
  await deny(desktop(other.store.root), url)
  next.approvals.clearHttpApprovals()
  await deny(next, url)
  await deny(desktop(store.root), url)
  assert.equal(received.length, 2)
  assert.deepEqual(other.received, [])
})

test('Allow always is unavailable for other host actions', async (t) => {
  const { store } = await fixture(t)
  const { approvals, review } = desktop(store.root)
  const job = approvals.request({ title: 'Run script?', detail: 'console.log(1)' }, t.signal)
  const pending = await review(job)
  assert.throws(() => approvals.answer(pending.id, true, true))
  approvals.answer(pending.id, false)
  assert.equal(await job, false)
})

test('a public hostname resolving to the desktop cannot reach a local endpoint', async (t) => {
  const { store, command, received } = await fixture(t)
  store.configure({ hostAccess: 'full' })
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

async function codex(t: TestContext, store: Store, args: object, scenario: string) {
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
    const post = id => {
      if (!post.enabled) return finish('HTTP was not available for the requested webhook.')
      send({id,method:'item/tool/call',params:{tool:'http_request',arguments:${JSON.stringify(args)}}})
    }
    const finish = message => send({method:'turn/completed',params:{
      turn:message ? {status:'failed',error:{message}} : {status:'completed'}
    }})
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params,result} = JSON.parse(line)
      if (method === 'initialize') send({id,result:{}})
      if (method === 'config/read') send({id,result:{config:{}}})
      if (method === 'thread/start') {
        if (!params.dynamicTools.some(t => t.name === 'find_tools')) process.exit(2)
        if (params.dynamicTools.some(t => t.name === 'http_request')) post.enabled = true
        send({id,result:{thread:{id:'editor'}}})
      }
      if (method === 'turn/start') send({id,result:{}})
      ${scenario}
    })
  `,
  )
  const tools = new Tools(store)
  tools.confirmHost = async () => true
  return tools
}

for (const source of ['user', 'tool'] as const) {
  test(`Codex handles a sign-in challenge for a ${source} URL and continues the turn`, async (t) => {
    const { store, command, received } = await fixture(t, 401)
    const { url } = command.args
    const prompt = 'Rename the project and send the webhook ' + (source === 'user' ? url : 'from the tool result')
    store.log({ role: 'user', text: prompt })
    if (source === 'tool') store.log({ role: 'tool', text: url })
    const tools = await codex(
      t,
      store,
      command.args,
      `
      if (method === 'turn/start') post('send')
      if (id === 'send') {
        if (result.success) return finish('Unexpected HTTP success.')
        send({id:'next',method:'item/tool/call',params:{tool:'rename_project',arguments:{name:'Continued'}}})
      }
      if (id === 'next') finish()
    `,
    )
    const guidance = new Guidance(store)
    const reviews: string[] = []
    const replacement = 'https://other.example.test/public'
    tools.confirmHost = async ({ detail }) => {
      reviews.push(detail)
      return detail.includes(url)
    }
    const prompts: string[] = []
    await assist(
      tools,
      prompt,
      t.signal,
      (event) => {
        if (event.type !== 'progress' || !event.value?.mediaLink) return
        const { id, kind } = event.value.mediaLink
        prompts.push(String(kind))
        guidance.mediaReplacement.answer({ id, url: replacement })
      },
      {},
      undefined,
      undefined,
      undefined,
      guidance,
    )
    assert.deepEqual(prompts, source === 'user' ? ['web'] : [])
    assert.equal(reviews.length, source === 'user' ? 2 : 1)
    if (source === 'user') assert.ok(reviews[1].includes(replacement))
    assert.equal(received.length, 1)
    assert.equal(new Store(store.root).project.name, 'Continued')
  })
}

test('Codex can read an approved HTTP result without putting the request or response in activity history', async (t) => {
  const { store, command, received } = await fixture(t)
  const tools = await codex(
    t,
    store,
    command.args,
    `
    if (method === 'turn/start') post('send')
    if (id === 'send') {
      if (!result.success || JSON.parse(result.contentItems[0].text).body !== 'response-private')
        return finish('Missing HTTP response.')
      finish()
    }
  `,
  )
  await assist(tools, 'Submit the reviewed webhook.', t.signal, () => {}, {})
  assert.equal(received.length, 1)
  const saved = new Store(store.root)
  assert.ok(saved.messages.some((m) => m.role === 'tool'))
  assert.doesNotMatch(JSON.stringify(saved.messages), /private-path|private-body|response-private/)
})

test('a discovered HTTP tool still needs desktop approval and cannot retry a denial', async (t) => {
  const { store, command, received } = await fixture(t)
  const tools = await codex(
    t,
    store,
    command.args,
    `
    const request = id => send({id,method:'item/tool/call',params:{
      tool:'run_tool',arguments:{name:'http_request',arguments:${JSON.stringify(command.args)}}
    }})
    if(method==='turn/start'){
      if(post.enabled) return finish('Unexpected preload')
      send({id:'find',method:'item/tool/call',params:{tool:'find_tools',arguments:{query:'http_request'}}})
    }
    if(id==='find'){
      const data=JSON.parse(result.contentItems[0].text)
      if(!data.tools.some(tool=>tool.name==='http_request')||!data.guidance.includes('do not resend'))
        return finish('Missing request schema or guidance')
      request('first')
    }
    if(id==='first') {
      if(result.success) return finish('Skipped approval')
      request('repeat')
    }
    if(id==='repeat') finish()
  `,
  )
  let approvals = 0
  tools.confirmHost = async () => {
    approvals++
    return false
  }
  await assert.rejects(
    assist(tools, 'Submit the reviewed form.', t.signal, () => {}, {}),
    /blocked a repeated HTTP request/i,
  )
  assert.equal(approvals, 1)
  assert.deepEqual(received, [])
  assert.doesNotMatch(JSON.stringify(store.messages), /private-path|private-body|response-private/)
})

test('Codex can fix a rejected webhook payload and receive the successful response', async (t) => {
  const { store, command, received } = await fixture(t, [422, 201])
  const fixed = { ...command.args, body: '{"text":"private-body"}' }
  const tools = await codex(
    t,
    store,
    command.args,
    `
    if (method === 'turn/start') post('first')
    if (id === 'first') {
      const data = JSON.parse(result.contentItems[0].text)
      if (result.success || data.status !== 422 || !/correct/i.test(data.guidance))
        return finish('Missing correction guidance.')
      send({id:'fixed',method:'item/tool/call',params:{tool:'http_request',arguments:${JSON.stringify(fixed)}}})
    }
    if (id === 'fixed') {
      const data = JSON.parse(result.contentItems[0].text)
      if (!result.success || data.status !== 201 || data.body !== 'response-private')
        return finish('Missing successful response after correction.')
      finish()
    }
  `,
  )
  await assist(tools, 'Send the webhook.', t.signal, () => {}, {})
  assert.deepEqual(received, [
    'POST /private-path application/json ' + command.args.body,
    'POST /private-path application/json ' + fixed.body,
  ])
  assert.doesNotMatch(JSON.stringify(store.messages), /private-path|private-body|response-private/)
})

test('Codex stops a repeated failed HTTP request and cancels queued edits', async (t) => {
  const { store, command, received } = await fixture(t, 'disconnect')
  const original = store.project.name
  const tools = await codex(
    t,
    store,
    command.args,
    `
    if (method === 'turn/start') post('first')
    if (id === 'first') {
      post('repeat')
      send({id:'queued',method:'item/tool/call',params:{tool:'rename_project',arguments:{name:'Too late'}}})
    }
    if (id === 'queued') finish()
  `,
  )
  store.configure({ hostAccess: 'full' })
  await assert.rejects(
    assist(tools, 'Send the webhook.', t.signal, () => {}, {}),
    (error) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /blocked a repeated HTTP request/i)
      assert.doesNotMatch(error.message, /private-path|private-body|response-private/)
      return true
    },
  )
  assert.equal(received.length, 1)
  assert.equal(store.project.name, original)
  const saved = new Store(store.root)
  assert.match(
    saved.messages.find((m) => m.role === 'error')?.detail ?? '',
    /may have reached the server/i,
  )
  assert.doesNotMatch(JSON.stringify(saved.messages), /private-path|private-body|response-private/)
})

test('Codex never prompts twice for a declined HTTP request even if the provider reports completion', async (t) => {
  const { store, command, received } = await fixture(t)
  const tools = await codex(
    t,
    store,
    command.args,
    `
    if (method === 'turn/start') post('first')
    if (id === 'first') {
      post('repeat')
      finish()
    }
  `,
  )
  let prompts = 0
  tools.confirmHost = async () => {
    prompts++
    return false
  }
  await assert.rejects(
    assist(tools, 'Send the webhook.', t.signal, () => {}, {}),
    /blocked a repeated HTTP request/i,
  )
  assert.equal(prompts, 1)
  assert.deepEqual(received, [])
  assert.match(store.messages.find((m) => m.role === 'error')?.detail ?? '', /declined/i)
})

test('Codex stops repeating a malformed HTTP request before approval or transmission', async (t) => {
  const { store, command, received } = await fixture(t)
  const tools = await codex(
    t,
    store,
    { ...command.args, method: 'GET' },
    `
    if (method === 'turn/start') post('first')
    if (id === 'first') {
      if (result.success || !/omit the body/i.test(result.contentItems[0].text))
        return finish('Missing validation feedback.')
      post('repeat')
    }
    if (id === 'repeat') finish()
  `,
  )
  let prompts = 0
  tools.confirmHost = async () => {
    prompts++
    return false
  }
  await assert.rejects(
    assist(tools, 'Read the webhook result.', t.signal, () => {}, {}),
    /blocked a repeated HTTP request/i,
  )
  assert.equal(prompts, 0)
  assert.deepEqual(received, [])
  assert.doesNotMatch(JSON.stringify(store.messages), /private-path|private-body|response-private/)
})

test('stopping Codex clears HTTP review and cancels a queued request', async (t) => {
  const { store, command, received } = await fixture(t)
  const tools = await codex(
    t,
    store,
    command.args,
    `
    if (method === 'turn/start') {
      post('first')
      post('repeat')
    }
    if (id === 'repeat') finish()
  `,
  )
  const { approvals, review } = desktop(store.root)
  tools.confirmHost = approvals.request
  const cancel = new AbortController()
  const signal = AbortSignal.any([cancel.signal, t.signal])
  const operation = assist(tools, 'Send the webhook.', signal, () => {}, {})
  await review(operation)
  cancel.abort()
  await assert.rejects(operation, /Stopped/)
  assert.equal(approvals.pending, null)
  assert.deepEqual(received, [])
  assert.ok(!store.messages.some((m) => m.text === 'http request'))
})

test('Codex receives HTTP failure guidance and can continue independent work', async (t) => {
  const { store, command, received } = await fixture(t, 503)
  const tools = await codex(
    t,
    store,
    command.args,
    `
    if (method === 'turn/start') post('first')
    if (id === 'first') {
      const data = JSON.parse(result.contentItems[0].text)
      if (result.success || data.status !== 503 || !data.guidance)
        return finish('Missing HTTP failure status or guidance.')
      send({id:'edit',method:'item/tool/call',params:{tool:'rename_project',arguments:{name:'Independent'}}})
    }
    if (id === 'edit') finish()
  `,
  )
  await assist(tools, 'Post the webhook and rename the project.', t.signal, () => {}, {})
  assert.equal(received.length, 1)
  const saved = new Store(store.root)
  assert.equal(saved.project.name, 'Independent')
  assert.match(saved.messages.find((m) => m.role === 'error')?.detail ?? '', /unsuccessful HTTP status/i)
  assert.doesNotMatch(JSON.stringify(saved.messages), /private-path|private-body|response-private/)
})

test('Codex sees an interrupted HTTP request as background when asked to continue', async (t) => {
  const { store, command, received } = await fixture(t)
  store.beginTurn('Send the webhook.')
  store.log({ role: 'assistant', text: 'Sending the webhook now.' })
  store.log({ role: 'error', text: 'http request', detail: 'Task failed' })
  const tools = await codex(
    t,
    store,
    command.args,
    `
    if (method === 'turn/start') {
      const text = params.input.map(item => item.text).join(' ')
      if (post.enabled) return finish('Continuation must not auto-select another HTTP request.')
      if (!/HTTP request failed[^"]*continue[^"]*retry/i.test(text))
        return finish('Missing earlier HTTP failure context.')
      finish()
    }
  `,
  )
  await assist(tools, 'Continue.', t.signal, () => {}, {})
  assert.deepEqual(received, [])
  assert.deepEqual(
    store.messages.filter((m) => m.role === 'user').map((m) => m.text),
    ['Send the webhook.', 'Continue.'],
  )
})

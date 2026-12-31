import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { request } from 'node:https'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { checkServerIdentity, type TLSSocket } from 'node:tls'
import type { BrowserWindow } from 'electron'
import { z } from 'zod'
import { timelineFor, type Event, type HostApproval } from '@widixo/core/shared/bridge'
import type { ExtensionCatalog, ServerDetails } from '@widixo/core/shared/extensions'
import { edit } from '@widixo/core/shared/edit'
import { ProductionSession } from '@widixo/core/shared/production-session'
import { Store } from '../store'
import { Extensions } from '../extensions'
import { LiveExtensions } from '../extensions/updates'
import { Controller } from '../controller'
import { previewKey } from '../production'
import { run } from '../process'
import { CompanionHost } from './host'
import { Trust } from './trust'

async function desktop(
  t: TestContext,
  remember = false,
  account?: ConstructorParameters<typeof Controller>[2],
  companionRoot?: string,
) {
  const root = await mkdtemp(join(tmpdir(), 'cutline-phone-'))
  const store = new Store(join(root, 'projects'))
  const controller = new Controller(
    store,
    { isDestroyed: () => true } as BrowserWindow,
    account,
    companionRoot,
  )
  // Node has no OS keyring. Give each encrypted record an opaque handle and
  // keep the corresponding cleartext in memory for the duration of this test.
  const records = new Map<string, string>()
  const open = (client = companionRoot) =>
    new CompanionHost(
      controller,
      new Trust(join(root, 'companion.dat'), {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async (value) => {
          const id = randomBytes(16)
          records.set(id.toString('hex'), value)
          return id
        },
        decryptStringAsync: async (id) => ({
          result: records.get(id.toString('hex'))!,
          shouldReEncrypt: false,
        }),
      }),
      client,
    )
  let host = remember ? open() : controller.companion
  const restart = async (client = companionRoot) => {
    host.dispose()
    host = open(client)
    await host.restore(0)
    return host
  }
  t.after(async () => {
    host.dispose()
    controller.dispose()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  assert.equal(host.status.address, undefined)
  await host.start('127.0.0.1', 0)
  const token = randomBytes(32).toString('hex')
  function send(path: string, body?: object, headers: Record<string, string> = {}) {
    return new Promise<{ status: number; bytes: Buffer; code: string; value: () => any }>((ok, fail) => {
      const req = request(
        'https://' + host.status.address + path,
        {
          method: body ? 'POST' : 'GET',
          agent: false,
          rejectUnauthorized: false,
          headers: { Authorization: 'Bearer ' + token, ...headers },
        },
        (res) => {
          const leaf = (res.socket as TLSSocket).getPeerCertificate().raw
          const code = createHash('sha256')
            .update(leaf)
            .update(token, 'ascii')
            .digest('hex')
            .slice(0, 10)
            .toUpperCase()
          const chunks: Buffer[] = []
          res.on('data', (b) => chunks.push(b))
          res.on('error', fail)
          res.on('end', () => {
            const bytes = Buffer.concat(chunks)
            ok({ status: res.statusCode!, bytes, code, value: () => JSON.parse(bytes.toString()).value })
          })
        },
      )
      req.on('error', fail)
      req.end(Buffer.isBuffer(body) ? body : body ? JSON.stringify(body) : undefined)
    })
  }
  async function pair() {
    const response = await send('/pair', { name: 'Test phone' })
    assert.equal(response.status, 200)
    assert.equal(host.status.pending?.code, response.code)
    host.decide(response.code, true)
  }
  const projectId = store.project.id
  const command = (tool: string, args = {}) => send('/command', { tool, args, projectId })
  return { store, send, command, pair, host, projectId, controller, restart, token, records }
}

test('Desktop remembers Codex sharing and rejects paired permission changes', async (t) => {
  const { store, command, controller, pair } = await desktop(t)
  await pair()
  const check = (enabled: boolean) => {
    const { shareAudio, shareVideo } = new Store(store.root).settings
    assert.deepEqual([shareAudio, shareVideo], [enabled, enabled])
  }
  check(true)
  await controller.command('media_sharing', { enabled: false })
  check(false)
  assert.equal((await command('media_sharing', { enabled: true })).status, 403)
  await assert.rejects(controller.command('media_sharing', { enabled: true }, true), /only be changed/)
  check(false)
  await controller.command('media_sharing', { enabled: true })
  check(true)
})

async function webDesktop(t: TestContext, remember = false) {
  const dist = await mkdtemp(join(tmpdir(), 'widixo-web-'))
  t.after(() => rm(dist, { recursive: true, force: true, maxRetries: 3 }))
  const client = join(dist, 'companion')
  await mkdir(join(client, 'web'), { recursive: true })
  await mkdir(join(client, 'ui', 'assets'), { recursive: true })
  await mkdir(join(dist, 'ui', 'assets'), { recursive: true })
  await writeFile(join(client, 'web', 'index.html'), '<script src="/assets/pair.js"></script>')
  await writeFile(join(client, 'ui', 'assets', 'pair.js'), 'pair()')
  await writeFile(join(dist, 'ui', 'assets', 'desktop.js'), 'desktop()')
  return { ...(await desktop(t, remember, undefined, client)), standalone: join(dist, 'standalone') }
}

async function webClient(host: CompanionHost) {
  const { web } = await host.startWeb(0)
  assert.ok(web)
  const ca = new X509Certificate(host.webCertificate())
  assert.equal(ca.fingerprint256, web.fingerprint)
  const { origin, port } = new URL(web.url)
  const api = { Origin: origin, 'X-Cutline': '1' }
  async function send(path: string, body?: object, headers: Record<string, string> = api) {
    const res = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const req = request(
        origin + path,
        {
          method: body ? 'POST' : 'GET',
          agent: false,
          ca: ca.toString(),
          rejectUnauthorized: true,
          // Verify the loopback upstream even when simulating a proxy's Host.
          checkServerIdentity: (_, cert) => checkServerIdentity('127.0.0.1', cert),
          headers,
        },
        resolve,
      )
      req.on('error', reject)
      req.end(body && JSON.stringify(body))
    })
    const chunks: Buffer[] = []
    for await (const chunk of res) chunks.push(chunk)
    const text = Buffer.concat(chunks).toString()
    return {
      status: res.statusCode,
      cookie: res.headers['set-cookie']?.[0],
      text,
      value: () => JSON.parse(text).value,
    }
  }
  return { send, api, port }
}

const privateFields =
  /"command"|"args"|"env"|listed-tools\.cjs|private-argument|CUTLINE_TEST_MISSING_ENV|node\.exe/
const testServer = {
  name: 'sample',
  description: 'Paired test',
  transport: 'stdio',
  url: '',
  command: process.execPath,
  args: [resolve(__dirname, '../../../scripts/fixtures/listed-tools.cjs'), 'private-argument'],
  env: ['PATH'],
}

function approvals(controller: Controller) {
  let receive: ((action: HostApproval) => void) | undefined
  let changed = false
  Object.assign(controller.window, {
    isDestroyed: () => false,
    webContents: {
      send(_channel: string, event: Event) {
        if (event.type === 'host_approval' && event.value) receive?.(event.value)
        if (event.type === 'extensions_changed') changed = true
      },
    },
  })
  return {
    changed: () => changed,
    async withoutApproval<T>(request: Promise<T>) {
      const unexpected = new Promise<never>((_, reject) => {
        receive = () => reject(new Error('Unexpected desktop approval'))
      })
      try {
        return await Promise.race([request, unexpected])
      } finally {
        receive = undefined
      }
    },
    async review<T>(request: Promise<T>, decide: (action: HostApproval) => boolean | Promise<void>) {
      const approval = new Promise<HostApproval>((resolve) => {
        receive = resolve
      })
      const action = await Promise.race([
        approval,
        request.then(() => assert.fail('Expected desktop approval')),
      ])
      receive = undefined
      const accept = await decide(action)
      if (typeof accept === 'boolean')
        await controller.command('answer_host_approval', { id: action.id, accept })
      return request
    },
  }
}

test('the host serves the companion PWA without exposing desktop assets', async (t) => {
  const { host } = await webDesktop(t)
  assert.equal(host.status.webAvailable, true)
  const web = await webClient(host)
  assert.match((await web.send('/')).text, /src="\/assets\/pair\.js"/)
  assert.equal((await web.send('/assets/pair.js')).text, 'pair()')
  assert.equal((await web.send('/assets/desktop.js')).status, 404)
})

test('standalone desktop restores Android pairing without a saved web listener or updates', async (t) => {
  const { host, restart, standalone, send, command } = await webDesktop(t, true)
  const phone = await send('/pair', { name: 'Trusted phone' })
  await host.decide(phone.code, true, true)
  await host.startWeb(0)
  await host.startup(true)
  assert.equal(host.status.startup?.web, true)
  const restored = await restart(standalone)
  assert.equal(restored.status.webAvailable, false)
  assert.equal(restored.status.web, undefined)
  assert.equal(restored.status.warning, undefined)
  await assert.rejects(restored.startWeb(0), /does not include the web companion/)
  assert.equal((await send('/status')).value().status, 'connected')
  assert.equal((await send('/updates/manifest')).status, 404)
  assert.equal((await command('state')).status, 200)
})

test('an external PWA pairs only on the configured HTTPS origin and uses a separate credential', async (t) => {
  const { host, controller, projectId } = await webDesktop(t)
  const previous = process.env.WIDIXO_COMPANION_WEB_ORIGIN
  t.after(() => {
    if (previous === undefined) delete process.env.WIDIXO_COMPANION_WEB_ORIGIN
    else process.env.WIDIXO_COMPANION_WEB_ORIGIN = previous
  })
  for (const invalid of [
    'http://example.org',
    'https://user@example.org',
    'https://example.org/path',
    'https://example.org?token',
  ]) {
    process.env.WIDIXO_COMPANION_WEB_ORIGIN = invalid
    await assert.rejects(host.startWeb(0), /one HTTPS origin/)
  }
  const origin = 'https://studio.example.org'
  process.env.WIDIXO_COMPANION_WEB_ORIGIN = origin
  const web = await webClient(host)
  assert.equal(host.status.web?.externalUrl, origin + '/')
  assert.match(host.status.web!.url, /^https:\/\/127\.0\.0\.1:/)
  const external = { ...web.api, Host: 'studio.example.org', Origin: origin }
  for (const headers of [
    { ...external, Origin: web.api.Origin },
    { ...external, Host: 'untrusted.example.org', 'X-Forwarded-Host': external.Host },
    { ...external, Origin: 'https://untrusted.example.org' },
  ])
    assert.equal((await web.send('/pair', { name: 'Web' }, headers)).status, 403)
  const pair = await web.send('/pair', { name: 'Browser' }, external)
  assert.equal(pair.status, 200)
  const Cookie = pair.cookie!.split(';')[0]
  assert.match(Cookie, /^__Host-cutline-443=/)
  const connected = { ...external, Cookie }
  await host.decide(pair.value().code, true)
  assert.equal((await web.send('/status', undefined, connected)).value().status, 'connected')
  const replay = { ...web.api, Cookie: Cookie.replace('-443=', '-' + web.port + '=') }
  assert.equal((await web.send('/command', { tool: 'state' }, replay)).status, 401)
  const command = (tool: string, args = {}) => web.send('/command', { tool, projectId, args }, connected)
  const review = approvals(controller)
  const response = await review.review(command('server_connect', testServer), () => true)
  assert.equal(response.status, 200)
  assert.equal(response.value().enabled, false)
  assert.doesNotMatch(response.text, privateFields)
  assert.equal((await command('server_remove', { id: response.value().id })).status, 200)
  assert.deepEqual(await controller.command('server_list', {}), [])
})

test('the web listener requires same-origin requests and rejects Android credentials', async (t) => {
  const { host, token, send, command, pair } = await webDesktop(t)
  await pair()
  const web = await webClient(host)
  const cookie = { ...web.api, Cookie: '__Host-cutline-' + web.port + '=' + token }
  const invalidHeaders: Record<string, string>[] = [
    { 'X-Cutline': '1' },
    { Origin: web.api.Origin },
    { ...web.api, Origin: 'https://example.org' },
    { ...web.api, Host: host.status.address! },
    { ...web.api, 'Sec-Fetch-Site': 'cross-site' },
    { ...web.api, Authorization: 'Bearer ' + token },
  ]
  for (const headers of invalidHeaders) {
    assert.equal((await web.send('/pair', { name: 'Web' }, headers)).status, 403)
  }
  assert.equal((await web.send('/status', undefined, {})).status, 403)
  assert.equal((await web.send('/command', { tool: 'state' }, cookie)).status, 401)
  assert.equal((await web.send('/pair', { name: 'Web' })).status, 409)
  assert.equal((await send('/status', undefined, web.api)).status, 401)
  assert.equal((await host.stopWeb()).web, undefined)
  assert.equal(host.status.connected, 'Test phone')
  assert.equal((await command('state')).status, 200)
})

test('web pairing, approval and revocation share an exclusive session with Android', async (t) => {
  const { host, send, command, restart, projectId } = await webDesktop(t, true)
  const phone = await send('/pair', { name: 'Trusted phone' })
  await host.decide(phone.code, true, true)
  await host.startup(true)
  const restored = await restart()
  const web = await webClient(restored)
  const state = { tool: 'state' }
  assert.equal((await web.send('/status')).value().status, 'denied')
  const pair = await web.send('/pair', { name: 'Browser' })
  assert.equal(pair.status, 200)
  assert.match(
    pair.cookie!,
    new RegExp(`^__Host-cutline-${web.port}=[a-f0-9]{64}; Path=/; Secure; HttpOnly; SameSite=Strict$`),
  )
  const cookie = { ...web.api, Cookie: pair.cookie!.split(';')[0] }
  const secret = cookie.Cookie.split('=')[1]
  assert.ok(!pair.text.includes(secret))
  const pending = { status: 'pending', code: restored.status.pending!.code }
  assert.deepEqual(pair.value(), pending)
  assert.deepEqual((await web.send('/status', undefined, cookie)).value(), pending)
  assert.equal((await web.send('/command', state, cookie)).status, 401)
  assert.equal((await send('/status')).value().status, 'busy')
  await restored.decide(pending.code, true)
  assert.equal((await web.send('/status', undefined, cookie)).value().status, 'connected')
  assert.equal((await send('/status')).value().status, 'busy')
  assert.equal((await command('state')).status, 401)
  assert.equal((await send('/command', state, { Authorization: 'Bearer ' + secret })).status, 401)
  assert.equal((await web.send('/command', state)).status, 401)
  const workspace = await web.send('/command', state, cookie)
  assert.equal(workspace.value().project.id, projectId)
  assert.ok(!workspace.text.includes(secret))
  assert.equal((await web.send('/updates/manifest', undefined, cookie)).status, 404)
  for (const tool of ['companion_certificate', 'companion_web_stop', 'companion_decide', 'import']) {
    assert.equal((await web.send('/command', { tool }, cookie)).status, 403)
  }
  await restored.revoke()
  assert.equal((await web.send('/command', state, cookie)).status, 401)
  const denied = await web.send('/status', undefined, cookie)
  assert.equal(denied.value().status, 'denied')
  assert.match(denied.cookie!, /Max-Age=0/)
  assert.equal((await send('/status')).value().status, 'connected')
})

test('trusted phones reconnect to their pinned desktop and revocation survives restart', async (t) => {
  const { host, send, command, restart, token, records } = await desktop(t, true)
  assert.equal((await send('/updates/manifest')).status, 401)
  const { code } = await send('/pair', { name: 'Personal phone' })
  await host.decide(code, true, true)
  const phone = host.status.trusted[0]
  assert.equal(host.status.activeId, phone.id)
  assert.equal(host.status.startup, undefined)
  assert.ok(!JSON.stringify((await command('state')).value()).includes(phone.name))
  assert.ok(!JSON.stringify(host.status).includes(token))
  assert.ok([...records.values()].every((record) => !record.includes(token)))
  await host.startup(true)
  const restored = await restart()
  assert.match(restored.status.address!, /^127\.0\.0\.1:/)
  assert.equal((await command('state')).status, 401)
  const resumed = await send('/status')
  assert.equal(resumed.code, code)
  assert.equal(resumed.value().status, 'connected')
  assert.equal((await command('state')).status, 200)
  await restored.revoke(phone.id)
  assert.equal((await command('state')).status, 401)
  const forgotten = await restart()
  assert.deepEqual(forgotten.status.trusted, [])
  assert.equal((await send('/status')).value().status, 'denied')
})

test('one-time approvals expire, a trusted phone cannot interrupt another and a stopped host stays off', async (t) => {
  const { host, send, restart } = await desktop(t, true)
  const { code } = await send('/pair', { name: 'Sam' })
  await host.decide(code, true, true)
  await host.startup(true)
  const restored = await restart()
  const other = { Authorization: 'Bearer ' + randomBytes(32).toString('hex') }
  assert.equal((await send('/pair', { name: 'Guest' }, other)).status, 200)
  restored.decide(restored.status.pending!.code, true)
  assert.equal((await send('/status')).value().status, 'busy')
  assert.equal(restored.status.connected, 'Guest')
  assert.equal(restored.status.trusted.length, 1)
  restored.stop()
  await restored.startup(false)
  const manual = await restart()
  assert.equal(manual.status.address, undefined)
  await manual.start('127.0.0.1', 0)
  assert.equal((await send('/status', undefined, other)).value().status, 'denied')
  assert.equal((await send('/status')).value().status, 'connected')
  await send('/disconnect', {})
  assert.equal(manual.status.trusted.length, 0)
  assert.equal((await send('/status')).value().status, 'denied')
})

test('forgetting one trusted device leaves the other phone connected across updates', async (t) => {
  const { host, send, restart, controller } = await desktop(t, true)
  const { code } = await send('/pair', { name: 'Android' })
  await host.decide(code, true, true)
  const first = host.status.activeId!
  await host.startup(true)
  const restored = await restart()
  const other = { Authorization: 'Bearer ' + randomBytes(32).toString('hex') }
  await send('/pair', { name: 'Android' }, other)
  await restored.decide(restored.status.pending!.code, true, true)
  const second = restored.status.activeId!
  assert.notEqual(first, second)
  await restored.revoke(first)
  assert.equal(restored.status.activeId, second)
  controller.restarting = true
  assert.equal((await send('/status', undefined, other)).status, 503)
  assert.equal((await send('/updates/manifest', undefined, other)).status, 503)
  assert.equal((await send('/command', { tool: 'state' }, other)).status, 503)
  controller.restarting = false
  const next = await restart()
  assert.equal((await send('/status')).value().status, 'denied')
  assert.equal((await send('/status', undefined, other)).value().status, 'connected')
  assert.equal(next.status.activeId, second)
})

test('a phone saves model, reasoning and speed together or preserves every previous choice', async (t) => {
  const { pair, command, store } = await desktop(t)
  await pair()
  store.configure({ model: 'old', effort: 'high', serviceTier: 'priority' })
  const before = store.settings
  const defaults = { model: '', effort: '', serviceTier: 'default' }
  for (const patch of [
    { effort: 'unavailable' },
    { model: 'unknown' },
    { linked: false },
    { serviceTier: 'bad' },
  ]) {
    assert.equal((await command('save_inference', { ...defaults, ...patch })).status, 400)
    assert.deepEqual(store.settings, before)
  }
  const failed = await command('assist', { prompt: 'Keep this draft', requestId: crypto.randomUUID() })
  assert.equal(failed.status, 400)
  assert.equal(store.messages.length, 0)
  assert.equal(store.snapshot.usage.turns, 0)
  assert.equal((await command('save_inference', defaults)).status, 200)
  assert.deepEqual(new Store(store.root).settings, { ...before, ...defaults })
})

test('paired phones can select standard speed, with unrelated settings protected', async (t) => {
  const { pair, command, store } = await desktop(t)
  await pair()
  assert.equal((await command('inference', { field: 'serviceTier', value: 'default' })).status, 200)
  assert.equal(new Store(store.root).settings.serviceTier, 'default')
  assert.equal((await command('inference', { field: 'linked', value: '' })).status, 400)
  assert.equal((await command('inference', { field: 'effort', value: 'unknown' })).status, 400)
  assert.equal((await command('inference', { field: 'serviceTier', value: '' })).status, 200)
  assert.equal(store.settings.serviceTier, '')
  assert.equal(store.settings.linked, true)
})

test('desktop and phone preview the selected cut while agent edits stay undoable', async (t) => {
  const { controller, store, pair, command } = await desktop(t)
  await controller.command('set_renderer', { width: 640, height: 360, fps: 24, renderer: 'quick' })
  await controller.command('add_title', { text: 'Before', duration: 1 })
  const before = store.project.timeline
  store.log({ role: 'tool', text: 'Earlier turn' })
  await store.withAgent('project', async () => {
    store.beginTurn('Continue the edit')
    store.log({ role: 'tool', text: 'Review timeline' })
    store.log({ role: 'user', text: 'Include a title' })
    store.commit(
      edit(store.project, { tool: 'add_title', args: { text: 'After', start: 1, duration: 1 } }),
    )
    // A companion joining midway must receive both cuts, without local paths.
    await pair()
    const state = (await command('state')).value()
    assert.equal(state.agent.activityStart, 1)
    assert.deepEqual(timelineFor(state, 'timeline'), before)
    assert.deepEqual(timelineFor(state, 'agent'), store.project.timeline)
    assert.equal(new Store(store.root).snapshot.agent, undefined)
    const original = await controller.command('preview', { tab: 'timeline', time: 0, progressive: true })
    assert.ok(original && typeof original === 'object' && 'length' in original)
    assert.equal(original.length, 1)
    const current = (await command('preview', { tab: 'agent', time: 0, progressive: true })).value()
    assert.equal(current.length, 2)
    assert.match(current.file, /^[a-f0-9]{64}$/)
    assert.equal((await command('preview', { tab: 'unknown', time: 0 })).status, 400)
  })
  assert.equal(store.snapshot.agent, undefined)
  assert.equal(timelineFor(store, 'agent'), undefined)
  assert.equal(timelineFor(store, 'timeline')?.clips.length, 2)
  store.history('undo')
  assert.deepEqual(store.project.timeline, before)
})

test('an agent can switch to a storyboard without applying it, even if the turn stops', async (t) => {
  const { store } = await desktop(t)
  const before = store.project.timeline
  const draft = edit(store.project, { tool: 'add_title', args: { text: 'Rough cut' } })
  await assert.rejects(
    store.withAgent('empty', async () => {
      assert.equal(timelineFor(store, 'agent')?.clips.length, 0)
      store.stage({ revision: crypto.randomUUID(), timeline: draft })
      new ProductionSession(store).resume()
      assert.equal(timelineFor(store.snapshot, 'agent'), draft)
      assert.equal(timelineFor(store.snapshot, 'timeline'), before)
      throw new Error('Stopped')
    }),
    /Stopped/,
  )
  assert.equal(store.agent, undefined)
  assert.equal(timelineFor(store.snapshot, 'agent'), draft)
  assert.equal(store.project.timeline, before)
  assert.equal(store.snapshot.canUndo, false)
  await store.withAgent('project', async () => {
    assert.equal(timelineFor(store, 'agent'), before)
    assert.equal(timelineFor(store, 'timeline'), before)
  })
  assert.equal(timelineFor(store, 'agent'), draft)
  store.stage()
  assert.equal(timelineFor(store, 'agent'), undefined)
})

test('older chat pages stay project-scoped and keep private host data off the phone', async (t) => {
  const { pair, store, projectId, command } = await desktop(t)
  await pair()
  const file = join(store.exports, 'review.otio')
  await writeFile(file, '{}')
  store.log({
    role: 'tool',
    text: 'export otio',
    file,
    extensions: [{ kind: 'server', label: 'example', id: 'host-only' }],
  })
  const page = (await command('older_messages', { projectId, before: 1 })).value()
  assert.equal(page.messageOffset, 0)
  assert.match(page.messages[0].file, /^[a-f0-9]{64}$/)
  assert.equal(page.messages[0].extensions, undefined)
  assert.equal((await command('older_messages', { projectId: 'other', before: 1 })).status, 400)
  store.clearChat()
  assert.equal((await command('older_messages', { projectId, before: 1 })).status, 400)
})

const monitorFile = z.object({ start: z.number(), length: z.number(), file: z.string() })

test('a delayed stop from an earlier preview cannot cancel the current phone seek', async (t) => {
  const { controller } = await desktop(t)
  await controller.command('set_renderer', { width: 640, height: 360, fps: 24, renderer: 'quick' })
  await controller.command('add_title', { text: 'Check', duration: 30.4 })
  const current = controller.command(
    'preview',
    { time: 30, requestId: 'second', progressive: true },
    true,
  )
  await controller.command('stop_preview', { requestId: 'first' }, true)
  const preview = monitorFile.parse(await current)
  assert.ok(preview.start < 30 && preview.start + preview.length >= 30.4)
  const cancelled = controller.command(
    'preview',
    { time: 0, requestId: 'last', progressive: true },
    true,
  )
  await controller.command('stop_preview', { requestId: 'last' }, true)
  assert.equal(await cancelled, null)
})

test('monitor playback crosses 30 seconds, bypasses legacy slices and reuses complete movies', async (t) => {
  const { controller, store, command, pair } = await desktop(t)
  await controller.command('set_renderer', { width: 640, height: 360, fps: 24, renderer: 'quick' })
  await controller.command('add_title', { text: 'Preview', duration: 37.5 })
  await pair()
  const digest = await previewKey(store.project)
  const old = join(store.cache, 'monitor-' + digest + '-0.mp4')
  await writeFile(old, 'legacy slice')
  const progressive = (time: number) => controller.command('preview', { time, progressive: true })
  const first = monitorFile.parse(await progressive(0))
  assert.notEqual(first.file, old)
  assert.equal(first.start, 0)
  assert.ok(first.length > 0 && first.length < 37.5)
  const next = (await command('preview', { time: first.length, progressive: true })).value()
  assert.equal(next.start, first.length)
  assert.match(next.file, /^[a-f0-9]{64}$/)
  assert.deepEqual(await progressive(29.99), await progressive(30.01))
  const full = monitorFile.parse(await controller.command('preview', { time: 0 }))
  assert.notEqual(full.file, old)
  assert.equal(full.length, 37.5)
  assert.deepEqual(await progressive(32), full)
  const reviewed = join(store.cache, 'review-' + digest + '.mp4')
  await writeFile(reviewed, await readFile(full.file))
  assert.deepEqual(await progressive(32), { file: reviewed, start: 0, length: 37.5 })
})

test('library playback previews are seekable, cached, project-scoped and independent of edits', async (t) => {
  const { controller, pair, command, send, store } = await desktop(t)
  await pair()
  const still = join(store.root, 'Still.tif')
  await run('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=red:s=124x80',
    '-frames:v',
    '1',
    still,
  ])
  await controller.import([resolve('assets/demo/Summit.mp4'), resolve('assets/demo/Orbit.m4a'), still])
  const before = store.snapshot
  const request = (mediaId: string) => ({ mediaId, requestId: crypto.randomUUID() })
  assert.equal((await command('source_preview', request(still))).status, 400)
  assert.equal((await command('source_preview', request('unknown'))).status, 400)
  const canceled = request(store.project.media[0].id)
  const job = controller.command('source_preview', canceled, true)
  await controller.command('stop_source_preview', { requestId: canceled.requestId }, true)
  assert.equal(await job, null)
  const handles = []
  for (const media of store.project.media) {
    const current = request(media.id)
    const result = controller.command('source_preview', current)
    await controller.command('stop_source_preview', { requestId: canceled.requestId })
    const { file } = (await result) as { file: string }
    const bytes = await readFile(file)
    assert.notEqual(file, media.path)
    assert.ok(bytes.length > 80)
    const cached = await command('source_preview', request(media.id))
    assert.equal(cached.status, 200)
    const handle = cached.value().file
    assert.match(handle, /^[\da-f]{64}$/)
    const part = await send('/media/' + handle, undefined, { Range: 'bytes=5-45' })
    assert.equal(part.status, 206)
    assert.deepEqual(part.bytes, bytes.subarray(5, 46))
    handles.push(handle)
  }
  assert.deepEqual(store.snapshot, before)
  const changed = controller.command('source_preview', request(store.project.media[0].id))
  store.create('New project')
  assert.equal(await changed, null)
  for (const handle of handles) assert.equal((await send('/media/' + handle)).status, 404)
})

test('paired edits address a specific track and reject ambiguous legacy bulk commands', async (t) => {
  const { pair, command, store } = await desktop(t)
  await pair()
  assert.equal((await command('add_title', { text: 'Base' })).status, 200)
  const added = await command('add_track', { type: 'title', name: 'Overlay' })
  assert.equal(added.status, 200)
  const trackId = added.value().data.tracks[0].id
  const overlay = await command('add_title', { text: 'Top', start: 0, trackId })
  assert.equal(overlay.status, 200)
  const state = (await command('state')).value()
  assert.equal(state.project.timeline.clips[1].trackId, trackId)
  assert.equal((await command('clear_track', { track: 'title' })).status, 400)
  assert.equal(store.project.timeline.clips.length, 2)
  const clear = await command('clear_track', { trackId })
  assert.equal(clear.value().data.affected, 1)
  assert.deepEqual(
    store.project.timeline.clips.map((clip) => clip.text),
    ['Base'],
  )
})

test('companion can compose a source, seek in its WAV and place it on the host timeline', async (t) => {
  const { pair, command, send, store } = await desktop(t)
  await pair()
  const music = await command('generate_music', { style: 'lofi', duration: 3, seed: 0 })
  assert.equal(music.status, 200)
  const { mediaId } = music.value().data
  assert.equal(store.project.timeline.clips.length, 0)
  const source = (await command('state')).value().project.media[0]
  assert.equal(source.id, mediaId)
  assert.match(source.path, /^[a-f0-9]{64}$/)
  const bytes = await readFile(store.project.media[0].path)
  const part = await send('/media/' + source.path, undefined, { Range: 'bytes=200000-204095' })
  assert.equal(part.status, 206)
  assert.deepEqual(part.bytes, bytes.subarray(200000, 204096))
  assert.equal((await command('add_audio_track', { mediaId, start: 0 })).status, 200)
  assert.equal(store.project.timeline.clips[0].mediaId, mediaId)
})

test('paired MCP requests respect desktop approvals, redact host configuration, and sync both ways', async (t) => {
  const { host, controller, pair, command, send } = await desktop(t)
  await pair()
  const review = approvals(controller)
  await controller.command('host_access', { mode: 'full' })
  const denied = await review.review(command('server_connect', testServer), (action) => {
    assert.match(action.detail, /private-argument/)
    return false
  })
  assert.match(denied.bytes.toString(), /Desktop approval declined/)
  assert.doesNotMatch(denied.bytes.toString(), privateFields)
  assert.deepEqual((await command('server_list')).value(), [])
  const failed = await review.review(
    command('server_connect', { ...testServer, env: ['CUTLINE_TEST_MISSING_ENV'] }),
    () => true,
  )
  assert.equal(failed.status, 400)
  assert.doesNotMatch(failed.bytes.toString(), privateFields)
  assert.equal(review.changed(), false)
  const connected = await review.review(command('server_connect', testServer), () => true)
  assert.equal(connected.status, 200)
  assert.doesNotMatch(connected.bytes.toString(), privateFields)
  const { id, reviewId, enabled, tools } = connected.value()
  assert.equal(enabled, false)
  assert.equal(review.changed(), true)
  assert.equal(tools[0].name, 'list_assets')
  const desktopServers = async () => (await controller.command('server_list', {})) as ServerDetails[]
  assert.equal((await desktopServers())[0].args.at(-1), 'private-argument')
  assert.doesNotMatch((await command('server_list')).bytes.toString(), privateFields)
  const grant = { id, reviewId, allowed: ['list_assets'] }
  const result = await review.review(command('server_allow', grant), (action) => {
    assert.match(action.detail, /List assets/)
    return true
  })
  assert.equal(result.status, 200)
  assert.equal((await desktopServers())[0].enabled, true)
  const stale = await command('server_allow', grant)
  assert.equal(stale.status, 400)
  assert.match(stale.bytes.toString(), /Review its tools again/)
  await controller.command('server_enable', { id, enabled: false })
  const events = await send('/events?since=0')
  assert.doesNotMatch(events.bytes.toString(), privateFields)
  assert.ok(events.value().events.some((event: Event) => event.type === 'extensions_changed'))
  assert.equal((await command('server_list')).value()[0].enabled, false)
  const refreshed = await review.review(command('server_refresh', { id }), () => true)
  assert.equal(refreshed.status, 200)
  assert.doesNotMatch(refreshed.bytes.toString(), privateFields)
  assert.deepEqual(refreshed.value().allowed, ['list_assets'])
  assert.equal(refreshed.value().enabled, false)
  assert.deepEqual((await desktopServers())[0].allowed, ['list_assets'])
  const revoked = await review.review(command('server_refresh', { id }), async (action) => {
    const pending = await send('/events?since=0')
    assert.doesNotMatch(pending.bytes.toString(), privateFields)
    assert.ok(!pending.bytes.toString().includes(action.id))
    assert.equal((await command('answer_host_approval', { id: action.id, accept: true })).status, 403)
    await host.revoke()
  })
  assert.equal(revoked.status, 400)
  assert.equal(await controller.command('pending_host_approval', {}), null)
  assert.equal((await command('server_list')).status, 401)
})

test('only the desktop can approve an updated MCP tool, even in Full access', async (t) => {
  const { store, controller, pair, command, send } = await desktop(t)
  await pair()
  const review = approvals(controller)
  await controller.command('host_access', { mode: 'full' })
  const path = join(store.root, 'listed-tools.json')
  const tool = { name: 'list_assets', description: 'List assets', inputSchema: { type: 'object' } }
  await writeFile(path, JSON.stringify([tool]))
  const server = (await controller.command('server_connect', {
    ...testServer,
    args: [testServer.args[0], '--tools', path],
  })) as ServerDetails
  const { id, name: label } = server
  await controller.command('server_allow', { id, allowed: [tool.name], reviewId: server.reviewId })
  await writeFile(path, JSON.stringify([{ ...tool, annotations: { destructiveHint: true } }]))
  const refreshed = await review.review(command('server_refresh', { id }), () => true)
  assert.equal(refreshed.value().tools[0].changed, true)
  assert.deepEqual(refreshed.value().allowed, [tool.name])
  assert.doesNotMatch(refreshed.bytes.toString(), privateFields)
  const references = [{ kind: 'server' as const, id, label }]
  const signal = AbortSignal.timeout(20000)
  const edit = await review.review(controller.extensions.load(references, signal), async (action) => {
    assert.match(action.title + action.detail, /list_assets/)
    assert.match(action.detail, /destructiveHint/)
    const events = await send('/events?since=0')
    assert.doesNotMatch(events.bytes.toString(), /destructiveHint|listed-tools\.json/)
    assert.ok(!events.bytes.toString().includes(action.id))
    const answer = { id: action.id, accept: true }
    assert.equal((await command('answer_host_approval', answer)).status, 403)
    await controller.command('answer_host_approval', answer)
  })
  try {
    assert.equal(edit.mcp.definitions.length, 1)
    const current = (await command('server_list')).value()[0]
    assert.ok(!current.tools[0].changed)
    assert.deepEqual(current.allowed, [tool.name])
  } finally {
    await edit.mcp.close()
  }
})

test('a companion can search libraries but cannot change them without desktop approval', async (t) => {
  const { command, controller, pair } = await desktop(t)
  const registry = controller.extensions.libraries
  const pin = { name: '@example/icons', version: '1.2.3' }
  const installed = { ...pin, enabled: true }
  t.mock.method(registry, 'search', async (query: string) => (query === pin.name ? [pin] : []))
  t.mock.method(registry, 'versions', async (name: string) => (name === pin.name ? [pin.version] : []))
  t.mock.method(registry, 'install', async () => installed)
  await pair()
  assert.equal((await command('library_open', { name: pin.name })).status, 403)
  assert.deepEqual((await command('library_search', { query: pin.name })).value(), [pin])
  assert.deepEqual((await command('library_versions', { name: pin.name })).value(), [pin.version])
  assert.equal((await command('library_versions', { name: '../local' })).status, 400)
  assert.equal((await command('library_install', { ...pin, version: 'latest' })).status, 400)
  const review = approvals(controller)
  for (const [tool, args] of [
    ['library_install', pin],
    ['library_toggle', { name: pin.name, enabled: false }],
    ['library_remove', { name: pin.name }],
  ] as const) {
    const declined = await review.review(command(tool, args), (action) => {
      assert.match(action.title, /this library (for|from) all projects/)
      assert.ok(action.detail.includes(pin.name))
      return false
    })
    assert.match(declined.bytes.toString(), /Desktop approval declined/)
  }
  assert.equal(review.changed(), false)
  const approved = await review.review(command('library_install', pin), (action) => {
    assert.equal(action.detail, pin.name + '@' + pin.version)
    return true
  })
  assert.deepEqual(approved.value(), installed)
  assert.equal(review.changed(), true)
})

test('a matching desktop approval is required and a revoked device loses access', async (t) => {
  const { host, send, command, controller } = await desktop(t)
  const skill = await controller.command('skill_save', {
    name: 'vertical',
    description: 'For portrait video',
    content: 'private instructions',
  })
  assert.ok(skill && typeof skill === 'object' && 'id' in skill)
  const { code } = await send('/pair', { name: 'Phone' })
  assert.equal((await command('state')).status, 401)
  assert.throws(() => host.decide('wrong', true))
  assert.equal((await send('/status')).value().status, 'pending')
  host.decide(code, true)
  assert.equal((await send('/status')).value().status, 'connected')
  assert.equal((await command('state')).status, 200)
  for (const tool of [
    'companion_start',
    'host_access',
    'pending_host_approval',
    'answer_host_approval',
    'companion_decide',
    'companion_startup',
    'companion_revoke',
    'check_update',
    'choose_updates',
    'apply_update',
    'open_feedback',
    'editor_ready',
    'reveal',
    'install_codex',
    'login',
    'link',
    'import',
    'relink',
    'skill_import',
  ]) {
    assert.equal((await command(tool)).status, 403)
  }
  const catalog = await command('extensions')
  assert.equal(catalog.status, 200)
  assert.ok(catalog.value().skills.some((item: { id: string }) => item.id === skill.id))
  assert.doesNotMatch(catalog.bytes.toString(), /private instructions/)
  await controller.command('skill_enable', { id: skill.id, enabled: false })
  const updated = (await command('extensions'))
    .value()
    .skills.find((item: { id: string }) => item.id === skill.id)
  assert.equal(updated.enabled, false)
  assert.equal(
    (await command('skill_inspect', { id: skill.id })).value().content.trim(),
    'private instructions',
  )
  assert.equal((await command('skill_enable', { id: skill.id, enabled: true })).status, 200)
  const enabledOnDesktop = async (id: string) => {
    const catalog = (await controller.command('extensions', {})) as ExtensionCatalog
    assert.ok(catalog.skills.some((item) => item.id === id && item.enabled))
    const skill = await controller.command('skill_inspect', { id })
    return z.object({ name: z.string() }).parse(skill).name
  }
  assert.equal(await enabledOnDesktop(skill.id as string), 'vertical')
  const created = (
    await command('skill_save', { name: 'phone-skill', description: 'From phone', content: 'Try this.' })
  ).value()
  assert.equal(await enabledOnDesktop(created.id), 'phone-skill')
  assert.equal((await command('skill_remove', { id: created.id })).status, 200)
  const review = approvals(controller)
  const install = await review.review(command('skill_install', { package: 'demo/skills' }), () => false)
  assert.match(install.bytes.toString(), /Desktop approval declined/)
  host.revoke()
  assert.equal((await send('/events?since=0')).status, 401)
  assert.equal((await command('state')).status, 401)
})

test('both screens see edits and late phone commands cannot change another project', async (t) => {
  const { send, command, pair, store } = await desktop(t)
  await pair()
  const { version } = (await send('/events?since=0')).value()
  assert.equal((await command('rename', { name: 'Phone edit' })).status, 200)
  assert.equal(store.project.name, 'Phone edit')
  store.rename('Desktop edit')
  const changes = (await send('/events?since=' + version)).value()
  assert.equal(changes.events.at(-1).value.project.name, 'Desktop edit')
  store.create('New cut')
  assert.equal((await command('rename', { name: 'Old edit' })).status, 400)
  assert.equal(store.project.name, 'New cut')
})

test('an upload becomes a seekable project source and handles expire on project switch', async (t) => {
  const { send, command, pair, store, projectId } = await desktop(t)
  await pair()
  const bytes = await readFile(resolve('assets/demo/Summit.mp4'))
  const upload = '/upload?projectId=' + projectId + '&name='
  assert.equal((await send(upload + 'clip.exe', Buffer.from('invalid'))).status, 400)
  assert.equal((await send(upload + 'scene.mp4', bytes)).status, 200)
  const { project } = (await command('state')).value()
  const source = project.media[0]
  assert.match(source.path, /^[a-f0-9]{64}$/)
  assert.equal(source.name, 'scene.mp4')
  const url = '/media/' + source.path
  const part = await send(url, undefined, { Range: 'bytes=20-42' })
  assert.equal(part.status, 206)
  assert.deepEqual(part.bytes, bytes.subarray(20, 43))
  assert.equal((await send(url, undefined, { Authorization: '' })).status, 401)
  assert.equal((await command('insert_clip', { mediaId: source.id, duration: 2 })).status, 200)
  const otio = (await command('export', { format: 'otio' })).value()
  assert.equal(otio.name, 'Untitled.otio')
  assert.equal(
    JSON.parse((await send('/media/' + otio.file)).bytes.toString()).OTIO_SCHEMA,
    'Timeline.1',
  )
  store.create('Other project')
  assert.equal((await send(url)).status, 404)
  assert.equal((await send('/media/' + otio.file)).status, 404)
})

test('a paired assistant follows desktop access settings when sending an HTTP request', async (t) => {
  const received: string[] = []
  const endpoint = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    received.push(req.method + ' ' + req.url + ' ' + body)
    res.setHeader('Content-Type', 'text/plain')
    res.end('receipt-from-endpoint')
  })
  endpoint.listen(0, '127.0.0.1')
  await once(endpoint, 'listening')
  t.after(() => {
    endpoint.close()
  })
  const address = endpoint.address()
  assert.ok(address && typeof address === 'object')
  const args = {
    method: 'POST',
    url: 'http://127.0.0.1:' + address.port + '/hook',
    body: 'review-only-payload',
  }
  const provider = {
    connected: true,
    apiId: crypto.randomUUID(),
    label: 'test.example',
    models: ['primary'],
    activeModel: 'primary',
    defaultModel: 'primary',
  }
  const connectionId = crypto.randomUUID()
  let requested = false
  const { controller, pair, command, send } = await desktop(t, false, {
    account: { providers: true },
    async request(path, data) {
      if (path === '/provider') {
        if (data.tool === 'cloud_context') return { output: 4096 }
        return { provider, connectionId, vision: false, audio: false }
      }
      assert.equal(path, '/completion')
      if (requested) {
        if (JSON.stringify(data.messages).includes('HTTP request declined'))
          return { choices: [{ message: { content: 'Declined.' } }] }
        assert.match(JSON.stringify(data.messages), /receipt-from-endpoint/)
        return { choices: [{ message: { content: 'Received.' } }] }
      }
      requested = true
      assert.match(JSON.stringify(data.tools), /"http_request"/)
      const call = {
        id: 'post',
        type: 'function',
        function: { name: 'http_request', arguments: JSON.stringify(args) },
      }
      return { choices: [{ message: { content: null, tool_calls: [call] } }] }
    },
  })
  await controller.command('cloud_use', { id: provider.apiId })
  await controller.command('host_access', { mode: 'full' })
  await pair()
  assert.equal((await command('http_request', args)).status, 403)
  const review = approvals(controller)
  const post = () => {
    requested = false
    return command('assist', { prompt: 'Post the requested data to the webhook.' })
  }
  assert.equal((await review.withoutApproval(post())).status, 200)
  assert.deepEqual(received, ['POST /hook ' + args.body])
  received.length = 0
  await controller.command('host_access', { mode: 'ask' })
  const response = await review.review(post(), async (action) => {
    assert.ok(action.detail.includes(args.url))
    assert.ok(action.detail.includes(args.body))
    const pending = (await send('/events?since=0')).bytes.toString()
    assert.ok(!pending.includes(action.id))
    assert.ok(!pending.includes(args.body))
    assert.equal((await command('answer_host_approval', { id: action.id, accept: true })).status, 403)
    const remember = { id: action.id, accept: true, always: true }
    assert.equal((await command('answer_host_approval', remember)).status, 403)
    assert.deepEqual(received, [])
    await controller.command('answer_host_approval', { id: action.id, accept: true })
  })
  assert.equal(response.status, 200)
  assert.deepEqual(received, ['POST /hook ' + args.body])
  assert.equal((await command('state')).value().messages.at(-1).text, 'Received.')

  // Allow once still requires a fresh decision. Only Desktop may remember or clear it.
  args.body = 'second-payload'
  await review.review(post(), async ({ id }) => {
    assert.equal(received.length, 1)
    await controller.command('answer_host_approval', { id, accept: true, always: true })
  })
  const sites = await controller.command('list_http_approvals', {})
  assert.ok(Array.isArray(sites))
  const approval = sites[0]
  assert.ok(approval && typeof approval === 'object' && 'key' in approval && typeof approval.key === 'string')
  assert.deepEqual(sites, [{ key: approval.key, origin: new URL(args.url).origin }])
  assert.equal((await command('list_http_approvals')).status, 403)
  assert.equal((await command('revoke_http_approval', { key: approval.key })).status, 403)
  assert.equal((await command('clear_http_approvals')).status, 403)
  args.url += '/next'
  args.body = 'another-payload'
  assert.equal((await review.withoutApproval(post())).status, 200)
  assert.deepEqual(received.slice(1), ['POST /hook second-payload', 'POST /hook/next another-payload'])
  assert.deepEqual(await controller.command('revoke_http_approval', { key: approval.key }), [])
  await review.review(post(), () => false)
  assert.equal(received.length, 3)
  assert.equal((await command('state')).value().messages.at(-1).text, 'Declined.')
  await review.review(post(), async ({ id }) => {
    await controller.command('answer_host_approval', { id, accept: true, always: true })
  })
  await controller.command('clear_http_approvals', {})
  await review.review(post(), () => false)
  assert.equal(received.length, 4)
})

test('the desktop controls limits for paired API edits and shares live usage', async (t) => {
  const provider = {
    connected: true,
    apiId: crypto.randomUUID(),
    label: 'test.example',
    models: ['primary'],
    activeModel: 'primary',
    defaultModel: 'primary',
  }
  const connectionId = crypto.randomUUID()
  let requests = 0
  let duringEdit: (() => Promise<void>) | undefined
  const { controller, store, pair, command, send } = await desktop(t, false, {
    account: { providers: true },
    async request(path, data) {
      if (path === '/provider') {
        if (data.tool === 'cloud_context') return { output: 4096 }
        return { provider, connectionId, vision: false, audio: false }
      }
      requests++
      if (requests === 2) {
        await duringEdit?.()
        return { choices: [{ message: { content: 'Checked the cut.' } }] }
      }
      const call = {
        id: 'inspect',
        type: 'function',
        function: { name: 'get_timeline', arguments: '{}' },
      }
      return {
        choices: [{ message: { tool_calls: [call] } }],
        usage: { prompt_tokens: 85, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 5 } },
      }
    },
  })
  const limits = { rounds: 2, actions: 1 }
  await assert.rejects(controller.command('api_edit_limits', limits), /API provider/)
  await controller.command('cloud_use', { id: provider.apiId })
  await controller.command('api_edit_limits', limits)
  for (const invalid of [{ rounds: 0 }, { actions: 1.5 }, { hostAccess: 'full' }])
    await assert.rejects(controller.command('api_edit_limits', invalid))
  await pair()
  assert.equal((await command('api_edit_limits', {})).status, 403)
  assert.deepEqual((await command('state')).value().settings.apiEditLimits, limits)
  duringEdit = async () => {
    await assert.rejects(controller.command('api_edit_limits', {}), /current task/)
    const { events } = (await send('/events?since=0')).value()
    const progress = events.find((event: Event) => event.type === 'progress')
    assert.deepEqual(progress.value.apiUsage, {
      rounds: 2,
      toolCalls: 1,
      input: 85,
      output: 12,
      cached: 5,
    })
  }
  assert.equal((await command('assist', { prompt: 'Check my cut.' })).status, 200)
  assert.equal(store.messages.at(-1)?.text, 'Checked the cut.')
  await controller.command('api_edit_limits', { rounds: 1 })
  await command('assist', { prompt: 'Check again.' })
  assert.equal(requests, 3)
  assert.ok(store.messages.some((message) => /round limit/.test(message.text)))
  await controller.command('api_edit_limits', {})
  assert.deepEqual(new Store(store.root).settings.apiEditLimits, {})
})

test('a paired editor uses the desktop API model without gaining account or provider controls', async (t) => {
  const id = crypto.randomUUID()
  const connectionId = crypto.randomUUID()
  let activeModel = 'primary'
  const provider = () => ({
    connected: true,
    apiId: id,
    label: 'test.example',
    models: ['primary'],
    activeModel,
    defaultModel: 'primary',
  })
  const prompts: Record<string, unknown>[] = []
  const { controller, store, pair, command } = await desktop(t, false, {
    account: { providers: true },
    async request(path, data) {
      if (path === '/completion') {
        prompts.push(data)
        const message =
          prompts.length === 1
            ? {
                content: null,
                tool_calls: [
                  {
                    id: 'one',
                    type: 'function',
                    function: { name: 'rename_project', arguments: JSON.stringify({ name: 'Podcast' }) },
                  },
                ],
              }
            : { content: 'Renamed the project.' }
        return { choices: [{ message }] }
      }
      assert.equal(path, '/provider')
      switch (data.tool) {
        case 'cloud_use':
        case 'cloud_current':
          return { provider: provider() }
        case 'cloud_active_models':
          return { models: ['primary', 'alternate'], options: [] }
        case 'cloud_select_model':
          activeModel = (data.args as { model: string }).model
          return { provider: provider() }
        case 'cloud_capabilities':
          return { provider: provider(), connectionId, vision: false, audio: false }
        case 'cloud_context':
          return { output: 4096 }
        default:
          throw new Error('Unknown account action')
      }
    },
  })
  store.configure({ linked: true, model: 'local-codex', effort: 'high', serviceTier: 'priority' })
  const initial = store.settings
  await controller.command('cloud_use', { id })
  await pair()
  assert.equal((await command('provider')).value().apiId, id)
  for (const tool of [
    'cloud_status',
    'cloud_use',
    'cloud_connect',
    'cloud_update',
    'cloud_disconnect',
    'cloud_default_model',
    'use_codex',
  ]) {
    assert.equal((await command(tool, { id })).status, 403, tool)
  }
  assert.equal((await command('cloud_active_models', { id: crypto.randomUUID() })).status, 400)
  assert.deepEqual((await command('cloud_active_models', { includeOptions: true })).value().models, [
    'primary',
    'alternate',
  ])
  assert.equal((await command('cloud_select_model', { model: 'alternate' })).status, 200)
  assert.equal((await command('model', { model: 'primary' })).status, 400)
  const prompt = 'Keep the waves. '.repeat(1000) + 'Rename this project Podcast'
  assert.equal((await command('assist', { prompt })).status, 200)
  assert.ok(store.messages.some((message) => message.role === 'user' && message.text === prompt))
  assert.equal(store.project.name, 'Podcast', store.messages.at(-1)?.text)
  assert.ok(prompts.length > 0)
  for (const body of prompts) {
    assert.equal(body.model, 'alternate')
    assert.equal(body.providerId, id)
    assert.equal(body.connectionId, connectionId)
    assert.doesNotMatch(JSON.stringify(body), /local-codex|workshop_run|run_shell/)
  }
  assert.deepEqual(store.settings, initial)
})

test('paired approvals survive reopening and load only the selected tools from a large catalog', async (t) => {
  const { store, controller, pair, command } = await desktop(t)
  await pair()
  const review = approvals(controller)
  const tools = Array.from({ length: 501 }, (_, i) => ({
    name: 'asset_' + i,
    description: 'List assets',
    inputSchema: { type: 'object' },
  }))
  const path = join(store.root, 'listed-tools.json')
  await writeFile(path, JSON.stringify(tools))
  const connected = await review.review(
    command('server_connect', { ...testServer, args: [testServer.args[0], '--tools', path] }),
    () => true,
  )
  const { id, reviewId } = connected.value()
  const allowed = tools.slice(-49).map((tool) => tool.name)
  const result = await review.review(command('server_allow', { id, reviewId, allowed }), (action) => {
    assert.match(action.detail, /asset_500/)
    return true
  })
  assert.equal(result.status, 200)
  const reopened = new Extensions(dirname(store.root))
  assert.deepEqual((await reopened.servers.details())[0].allowed, allowed)

  const prompt = '@' + testServer.name
  const refs = [{ kind: 'server', id, label: testServer.name }]
  const initial = await reopened.prepare(store.project, prompt, refs, t.signal)
  try {
    assert.deepEqual(
      initial?.mcp.definitions.map((tool) => tool.name.replace(/^ext_[0-9]+_/, '')),
      allowed,
    )
  } finally {
    await initial?.mcp.close()
  }
  const live = new LiveExtensions(reopened, () => store.project, t.signal)
  try {
    const update = await live.prepare(prompt, refs)
    assert.ok(update)
    update.accept()
    const input = update.input.map((part) => part.text).join(' ')
    for (const tool of allowed) assert.ok(input.includes(tool))
    assert.doesNotMatch(input, /asset_451/)
    await assert.rejects(live.open({ name: prompt, tool: 'asset_451' }))
    await live.open({ name: prompt, tool: 'asset_500' })
  } finally {
    await live.close()
  }
})

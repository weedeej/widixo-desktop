import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ServerLibrary } from './servers'
import { McpTurn } from './mcp'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'cutline-oauth-'))
  const signal = AbortSignal.timeout(15000)
  const records = new Map<string, string>()
  const vault = {
    async seal(value: string) {
      const handle = randomUUID()
      records.set(handle, value)
      return handle
    },
    async open(handle: string) {
      return records.get(handle)!
    },
  }
  const audit = {
    leaks: [] as string[],
    opened: [] as URL[],
    headers: [] as (string | undefined)[],
    metadata: 0,
    access: 'test-access-token',
    renewals: [] as string[],
    verifier: '',
    redirect: '',
    invalidState: 0,
    protected: true,
    expireRefresh: false,
    issuerMismatch: false,
  }
  const api = createServer(async (req, res) => {
    const path = req.url!
    const auth = req.headers.authorization
    const key = req.headers['x-library-key'] as string | undefined
    if (path !== '/mcp' && (auth || key)) audit.leaks.push(path)
    const json = (value: object) =>
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
    let body = ''
    for await (const chunk of req) body += chunk
    switch (path) {
      case '/resource-info':
        audit.metadata++
        return json({ resource: url, authorization_servers: [origin], scopes_supported: ['fallback'] })
      case '/.well-known/oauth-authorization-server':
        return json({
          issuer: origin + (audit.issuerMismatch ? '/different' : ''),
          registration_endpoint: origin + '/register',
          authorization_endpoint: origin + '/authorize',
          token_endpoint: origin + '/token',
          token_endpoint_auth_methods_supported: ['none'],
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
        })
      case '/register': {
        const registration = JSON.parse(body)
        audit.redirect = registration.redirect_uris[0]
        return json({ ...registration, client_id: 'cutline-test' })
      }
      case '/token': {
        const params = new URLSearchParams(body)
        if (params.get('resource') !== url || params.get('client_id') !== 'cutline-test')
          return res.writeHead(400).end()
        if (params.get('grant_type') === 'refresh_token') {
          audit.renewals.push(params.get('refresh_token')!)
          if (audit.expireRefresh) return res.writeHead(400).end('{"error":"invalid_grant"}')
        } else {
          audit.verifier = params.get('code_verifier')!
          if (params.get('code') !== 'test-code' || params.get('redirect_uri') !== audit.redirect)
            return res.writeHead(400).end()
        }
        return json({
          access_token: audit.access,
          refresh_token: 'test-refresh-' + audit.renewals.length,
          token_type: 'Bearer',
        })
      }
      case '/mcp': {
        if (req.method !== 'POST') return res.writeHead(405).end()
        audit.headers.push(key)
        if (audit.protected && auth !== 'Bearer ' + audit.access)
          return res
            .writeHead(401, {
              'WWW-Authenticate':
                'Bearer resource_metadata="' + origin + '/resource-info", scope="music.read"',
            })
            .end()
        const { method, id, params } = JSON.parse(body)
        if (id == null) return res.writeHead(202).end()
        const result =
          method === 'initialize'
            ? {
                protocolVersion: params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: 'mock', version: '1' },
              }
            : method === 'tools/list'
              ? {
                  tools: [
                    {
                      name: 'browse',
                      inputSchema: { type: 'object' },
                      description: 'Search ' + (key ?? ''),
                    },
                  ],
                }
              : { content: [{ type: 'text', text: [key, audit.access, 'test-refresh-1'].join(' ') }] }
        return json({ jsonrpc: '2.0', id, result })
      }
      default:
        return res.writeHead(404).end()
    }
  })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  t.after(async () => {
    api.close()
    api.closeAllConnections()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const address = api.address()
  assert.ok(address && typeof address !== 'string')
  const origin = 'http://127.0.0.1:' + address.port
  const url = origin + '/mcp'
  const config = {
    name: 'library',
    description: '',
    url,
    token: '',
    transport: 'http',
    command: '',
    args: [],
    env: [],
    headers: [{ name: 'X-Library-Key', value: 'test-api-key' }],
  }
  const launch = async (href: string) => {
    const request = new URL(href)
    audit.opened.push(request)
    const callback = new URL(request.searchParams.get('redirect_uri')!)
    callback.searchParams.set('code', 'test-code')
    callback.searchParams.set('state', 'wrong-state')
    audit.invalidState = (await fetch(callback)).status
    callback.searchParams.set('state', request.searchParams.get('state')!)
    await fetch(callback)
  }
  return { audit, config, root, vault, signal, launch }
}

test('OAuth discovery, loopback PKCE, encrypted custom headers, silent refresh and sign-out', async (t) => {
  const { audit, config, root, vault, signal, launch } = await fixture(t)
  const initial = new ServerLibrary(root, vault, launch)
  const details = await initial.connect(config, signal)
  assert.equal(details.hasToken, false)
  assert.equal(details.hasOAuth, true)
  assert.equal(details.headerCount, 1)
  assert.equal(details.enabled, false)
  assert.equal(details.tools[0].description, 'Search [private]')
  assert.equal(audit.invalidState, 400)
  assert.equal(audit.opened.length, 1)
  const query = audit.opened[0].searchParams
  assert.equal(query.get('scope'), 'music.read')
  assert.equal(query.get('resource'), config.url)
  assert.equal(query.get('code_challenge_method'), 'S256')
  assert.equal(
    query.get('code_challenge'),
    createHash('sha256').update(audit.verifier).digest('base64url'),
  )
  assert.match(audit.redirect, /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/)
  assert.ok(audit.headers.every((value) => value === 'test-api-key'))
  await initial.allow(details.id, ['browse'])
  const library = new ServerLibrary(root, vault, launch)
  const turn = new McpTurn()
  try {
    audit.access = 'test-rotated-access'
    await library.attach(turn, details.id, signal)
    assert.deepEqual(audit.renewals, ['test-refresh-0'])
    const result = await turn.call(turn.definitions[0].name, {}, signal)
    assert.deepEqual(result.data.untrustedResult, ['[private] [private] [private]'])
    audit.access = 'test-different-access'
    await turn.call(turn.definitions[0].name, {}, signal)
    assert.deepEqual(audit.renewals, ['test-refresh-0', 'test-refresh-1'])
    assert.deepEqual((await library.refresh(details.id, signal)).allowed, ['browse'])
    assert.equal(audit.opened.length, 1)
    assert.deepEqual(audit.leaks, [])
    for (const value of [
      JSON.stringify(await library.details()),
      JSON.stringify(turn.definitions),
      await readFile(join(root, 'extensions', 'servers.json'), 'utf8'),
    ])
      assert.doesNotMatch(value, /test-(access|api-key|refresh|rotated|different|code)|X-Library-Key/)
  } finally {
    await turn.close()
  }
  audit.expireRefresh = true
  audit.access = 'test-new-access'
  const expired = new McpTurn()
  await assert.rejects(library.attach(expired, details.id, signal), /Sign in again/)
  assert.equal(audit.opened.length, 1)
  assert.equal(audit.renewals.at(-1), 'test-refresh-2')
  const signedOut = await library.signOut(details.id)
  assert.equal(signedOut.hasOAuth, false)
  assert.equal(signedOut.enabled, false)
  assert.deepEqual(signedOut.allowed, [])
  assert.equal((await library.refresh(details.id, signal)).hasOAuth, true)
  assert.equal(audit.opened.length, 2)
})

test('custom headers can be replaced and removed, with no browser for public servers or manual tokens', async (t) => {
  const { audit, config, root, vault, signal, launch } = await fixture(t)
  const library = new ServerLibrary(root, vault, launch)
  for (const headers of [
    [{ name: 'Authorization', value: 'private' }],
    [{ name: 'Host', value: 'private' }],
    [{ name: 'X-A', value: 'private\r\nh: invalid' }],
    [
      { name: 'X-A', value: 'one' },
      { name: 'x-a', value: 'two' },
    ],
  ])
    await assert.rejects(library.connect({ ...config, headers }, signal), /header/i)
  assert.equal(audit.headers.length, 0)
  await assert.rejects(library.connect({ ...config, token: 'wrong' }, signal), /Could not list/)
  const manual = await library.connect({ ...config, token: audit.access }, signal)
  assert.ok(manual.hasToken && !manual.hasOAuth)
  await library.remove(manual.id)
  audit.protected = false
  const server = await library.connect(config, signal)
  assert.equal(server.hasOAuth, false)
  await library.allow(server.id, ['browse'])
  const replacement = await library.refresh(server.id, signal, [
    { name: 'X-Library-Key', value: 'fresh-secret' },
  ])
  assert.equal(replacement.enabled, false)
  assert.deepEqual(replacement.allowed, [])
  assert.equal(audit.headers.at(-1), 'fresh-secret')
  assert.equal((await library.refresh(server.id, signal, [])).headerCount, 0)
  assert.equal(audit.headers.at(-1), undefined)
  assert.equal(audit.opened.length, 0)
  assert.equal(audit.metadata, 0)
})

test('OAuth verifies the issuer, handles denial, and closes its loopback receiver when stopped', async (t) => {
  const { audit, config, root, vault, signal, launch } = await fixture(t)
  audit.issuerMismatch = true
  await assert.rejects(new ServerLibrary(root, vault, launch).connect(config, signal), /verify OAuth/)
  assert.equal(audit.opened.length, 0)
  audit.issuerMismatch = false
  const denied = new ServerLibrary(root, vault, async (url) => {
    const params = new URL(url).searchParams
    const callback = new URL(params.get('redirect_uri')!)
    callback.searchParams.set('state', params.get('state')!)
    callback.searchParams.set('error', 'access_denied')
    await fetch(callback)
  })
  await assert.rejects(denied.connect(config, signal), /declined/)
  const cancel = new AbortController()
  const stopped = new ServerLibrary(root, vault, async () => cancel.abort())
  await assert.rejects(stopped.connect(config, cancel.signal), /abort/i)
  await assert.rejects(fetch(audit.redirect), /fetch failed/)
  assert.deepEqual(await stopped.details(), [])
})

test('many custom headers survive reopening and are sent to the server', async (t) => {
  const { audit, config, root, vault, signal, launch } = await fixture(t)
  audit.protected = false
  const headers = Array.from({ length: 24 }, (_, i) => ({ name: 'X-Field-' + i, value: 'test-value' }))
  headers.push({ name: 'X-Library-Key', value: 'last-secret' })
  const server = await new ServerLibrary(root, vault, launch).connect({ ...config, headers }, signal)
  const reopened = new ServerLibrary(root, vault, launch)
  audit.headers.length = 0
  assert.equal((await reopened.refresh(server.id, signal)).headerCount, headers.length)
  assert.equal(audit.headers.at(-1), 'last-secret')
})

import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js'
import { checkResourceAllowed } from '@modelcontextprotocol/sdk/shared/auth-utils.js'
import type { OAuthClientInformation, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'

export interface OAuthGrant {
  server: string
  issuer: string
  tokenEndpoint: string
  resource: string
  client: OAuthClientInformation
  tokens: OAuthTokens
}
export type OpenBrowser = (url: string) => Promise<void>
export class SignInError extends Error {}

const local = (url: URL) => ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
function checkURL(url: URL, server: URL) {
  if (
    url.username ||
    url.password ||
    url.hash ||
    (local(url) && !local(server)) ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && local(url)))
  )
    throw new SignInError('This server returned an unsafe OAuth address. Check the server URL.')
}
const identity = (value: string) => new URL(value).href.replace(/\/$/, '')

// A one-use loopback receiver. The callback and PKCE verifier never go through
// the renderer, companion or saved settings. Ignore unsolicited callbacks.
async function receiveCode(
  signal: AbortSignal,
  issuer: string,
  start: (redirect: URL, state: string) => Promise<void>,
) {
  signal.throwIfAborted()
  const server = createServer({ headersTimeout: 8000, requestTimeout: 8000 })
  const state = randomBytes(32).toString('base64url')
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening', { signal })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No callback address')
    const redirect = new URL('http://127.0.0.1:' + address.port + '/oauth/callback')
    return await new Promise<{ redirect: URL; code: string }>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      server.once('close', () => signal.removeEventListener('abort', abort))
      server.once('error', reject)
      server.on('request', (req, res) => {
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.setHeader('Content-Security-Policy', "default-src 'none'")
        res.setHeader('Referrer-Policy', 'no-referrer')
        if (
          req.method !== 'GET' ||
          req.headers.host !== redirect.host ||
          !req.url?.startsWith(redirect.pathname + '?')
        ) {
          res.writeHead(404).end()
          return
        }
        const query = new URL(req.url, redirect).searchParams
        if (query.get('state') !== state || (query.has('iss') && query.get('iss') !== issuer)) {
          res.writeHead(400).end('This sign-in link does not match Widixo. Return to your browser.')
          return
        }
        const code = query.get('code')
        if (query.has('error') || !code) {
          res.writeHead(400).end('Sign-in was not completed. Return to Widixo to try again.')
          reject(new SignInError('Sign-in was canceled or declined. Try connecting again.'))
          return
        }
        res.end('Return to Widixo to finish connecting. You can close this tab.')
        resolve({ redirect, code })
      })
      start(redirect, state).catch(reject)
    })
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

const reconnect = () =>
  new SignInError('Sign in again from MCP servers on the desktop using Refresh tools.')

// Only explicit desktop connect/refresh actions receive an openBrowser callback.
// An agent turn can renew a previously granted token but cannot open a browser.
export class OAuthSession {
  private pending?: Promise<void>
  readonly secrets: string[] = []
  failure?: SignInError
  constructor(
    private server: URL,
    private grant: OAuthGrant | undefined,
    private save: (grant: OAuthGrant) => Promise<void>,
    private openBrowser?: OpenBrowser,
  ) {
    if (grant) {
      if (grant.server !== server.href) throw reconnect()
      this.remember(grant)
    }
  }
  get interactive() {
    return !!this.openBrowser
  }
  private remember({ client, tokens }: OAuthGrant) {
    for (const value of [
      client.client_secret,
      tokens.access_token,
      tokens.refresh_token,
      tokens.id_token,
    ])
      if (value) this.secrets.push(value)
  }

  async request(url: string | URL, options: RequestInit, signal: AbortSignal) {
    if (new URL(url).href !== this.server.href) throw new Error('Unexpected MCP endpoint')
    const send = async () => {
      const headers = new Headers(options.headers)
      if (this.grant) headers.set('Authorization', 'Bearer ' + this.grant.tokens.access_token)
      const init = { ...options, headers, signal, redirect: 'error' as const }
      if (!this.interactive) return fetch(url, init)
      // Allow time for a human to sign in without making unreachable servers
      // take several minutes to fail. An open SSE stream can outlive this timer.
      const deadline = new AbortController()
      const timeout = setTimeout(() => deadline.abort(), 20000)
      try {
        return await fetch(url, { ...init, signal: AbortSignal.any([signal, deadline.signal]) })
      } finally {
        clearTimeout(timeout)
      }
    }
    const previous = this.grant
    const response = await send()
    if (options.method === 'DELETE' || (response.status !== 401 && response.status !== 403))
      return response
    const challenge = extractWWWAuthenticateParams(response)
    const upscope = challenge.error === 'insufficient_scope'
    if (response.status === 403 && !upscope) return response
    await response.body?.cancel()
    try {
      if (previous === this.grant) {
        this.pending ??= this.authorize(challenge, signal, upscope).finally(() => {
          this.pending = undefined
        })
        await this.pending
      }
      signal.throwIfAborted()
      const retry = await send()
      if (retry.status !== 401) return retry
      await retry.body?.cancel()
      throw reconnect()
    } catch (e) {
      signal.throwIfAborted()
      this.failure =
        e instanceof SignInError
          ? e
          : new SignInError(
              'Could not sign in to the MCP server. Check its OAuth support or enter a bearer token.',
            )
      throw this.failure
    }
  }

  private async authorize(
    { resourceMetadataUrl, scope }: ReturnType<typeof extractWWWAuthenticateParams>,
    signal: AbortSignal,
    upscope: boolean,
  ) {
    const previous = this.grant
    if (!this.openBrowser && (!previous?.tokens.refresh_token || upscope)) throw reconnect()
    // Do not forward MCP headers, session IDs or tokens to discovery or
    // registration. An authorization server can be on a different origin.
    const fetchFn: FetchLike = (url, init) => {
      checkURL(new URL(url), this.server)
      return fetch(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      })
    }
    const info = await discoverOAuthServerInfo(this.server, { resourceMetadataUrl, fetchFn })
    const {
      authorizationServerUrl: issuer,
      authorizationServerMetadata: metadata,
      resourceMetadata,
    } = info
    const resource = resourceMetadata?.resource || this.server.href
    if (
      !metadata ||
      identity(issuer) !== identity(metadata.issuer) ||
      !checkResourceAllowed({ requestedResource: this.server, configuredResource: resource })
    )
      throw new SignInError(
        'Could not verify OAuth for this server. Check its URL or enter a bearer token.',
      )
    for (const url of [issuer, metadata.authorization_endpoint, metadata.token_endpoint, resource])
      checkURL(new URL(url), this.server)
    const tokenEndpoint = metadata.token_endpoint
    const options = { metadata, resource, fetchFn }
    const store = async (client: OAuthClientInformation, tokens: OAuthTokens) => {
      signal.throwIfAborted()
      if (!tokens.access_token || tokens.token_type.toLowerCase() !== 'bearer') throw reconnect()
      const grant = { server: this.server.href, issuer, tokenEndpoint, resource, client, tokens }
      await this.save(grant)
      this.remember(grant)
      this.grant = grant
    }
    if (
      !upscope &&
      previous?.tokens.refresh_token &&
      previous.issuer === issuer &&
      previous.tokenEndpoint === tokenEndpoint &&
      previous.resource === resource
    ) {
      const tokens = await refreshAuthorization(issuer, {
        ...options,
        clientInformation: previous.client,
        refreshToken: previous.tokens.refresh_token,
      }).catch(() => undefined)
      if (tokens) return store(previous.client, tokens)
    }
    signal.throwIfAborted()
    const launch = this.openBrowser
    if (!launch) throw reconnect()
    if (!metadata.registration_endpoint)
      throw new SignInError('This provider requires a registered client. Enter a bearer token instead.')
    scope ||= resourceMetadata?.scopes_supported?.join(' ')
    let client!: OAuthClientInformation
    let verifier!: string
    const { code, redirect } = await receiveCode(signal, metadata.issuer, async (redirectUrl, state) => {
      const registration = await registerClient(issuer, {
        metadata,
        scope,
        fetchFn,
        clientMetadata: {
          client_name: 'Widixo',
          redirect_uris: [redirectUrl.href],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
      })
      client = { client_id: registration.client_id, client_secret: registration.client_secret }
      const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
        ...options,
        clientInformation: client,
        state,
        scope,
        redirectUrl,
      })
      verifier = codeVerifier
      signal.throwIfAborted()
      await launch(authorizationUrl.href)
    })
    const tokens = await exchangeAuthorization(issuer, {
      ...options,
      clientInformation: client,
      authorizationCode: code,
      codeVerifier: verifier,
      redirectUri: redirect,
    })
    await store(client, tokens)
  }
}

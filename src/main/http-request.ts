import { Address6 } from 'ip-address'
import { Agent } from 'undici'
import { executeHttpRequest, type WavImport } from '@widixo/core/shared/http-request'
import { checkedLookup, parseAddress } from './network-address'
import type { ConfirmHost } from './workshop/approvals'

const blocked = () => new Error('Choose a public endpoint, localhost or an explicit private IP address.')
const lookup = checkedLookup((ip, host) => {
  if (host === 'localhost') return ip.isLoopback()
  const ipv4 = ip instanceof Address6 ? ip.embeddedIPv4() : ip
  return ip.isGlobal() && ipv4?.correctForm() !== '168.63.129.16'
}, blocked)

export async function requestFromDesktop(
  args: unknown,
  signal: AbortSignal,
  confirm: ConfirmHost,
  wav?: WavImport,
) {
  // Scope sockets to this approval. Use Node's transport without browser
  // session state, system proxies or cached connections from another turn.
  const dispatcher = new Agent({
    connect: { lookup, rejectUnauthorized: true },
    // Let Core's per-request deadline cover slow synthesis before any headers
    // arrive. Ordinary requests still use the shorter HTTP timeout.
    headersTimeout: wav?.mediaTimeout,
    bodyTimeout: wav?.mediaTimeout,
  })
  try {
    const send = (input: string, init: RequestInit) => {
      // Literal addresses bypass socket lookup. Core also validates the URL
      // before review, including cloud metadata destinations.
      const ip = parseAddress(new URL(input).hostname.replace(/^\[|\]$/g, ''))
      if (ip && !ip.isGlobal() && !ip.isLoopback() && !ip.isPrivate()) throw blocked()
      const options = { ...init, dispatcher }
      return fetch(input, options)
    }
    return await executeHttpRequest(args, signal, confirm, send, wav)
  } finally {
    await dispatcher.destroy()
  }
}

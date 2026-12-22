import dns from 'node:dns'
import { isIP, type LookupFunction } from 'node:net'
import { Address4, Address6 } from 'ip-address'

export function parseAddress(address: string) {
  switch (isIP(address)) {
    case 4:
      return new Address4(address)
    case 6:
      return new Address6(address)
  }
}

// Validate the exact records used by the socket. A separate DNS preflight
// would allow a second lookup to return a different, private address.
export function checkedLookup(
  allowed: (address: Address4 | Address6, hostname: string) => boolean,
  blocked: () => Error,
): LookupFunction {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (error, records) => {
      if (error) return callback(error, '')
      const safe =
        records.length &&
        records.every(({ address }) => {
          const ip = parseAddress(address)
          return ip && allowed(ip, hostname)
        })
      if (!safe) return callback(blocked(), '')
      if (options.all) callback(null, records)
      else callback(null, records[0].address, records[0].family)
    })
  }
}

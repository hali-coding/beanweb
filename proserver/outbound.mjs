import { lookup as dnsLookup } from 'node:dns'
import { BlockList, isIP } from 'node:net'

/**
 * Where a drive may connect to. Users type the address and this server is what
 * calls it, from a network that has the database and the daemons on it, so only
 * the public internet is allowed, over https.
 *
 * The address checked is the address connected to: `publicLookup` is the
 * socket's own lookup, so a name that answers differently a moment later gains
 * nothing. Node does not look up an IP address, so `parseEndpoint` checks one.
 *
 * DRIVES_ALLOWED_ENDPOINTS names exact exceptions. They skip all of this.
 */

const refused = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
  // Azure's metadata service, on a public address.
  ['168.63.129.16', 32],
]) refused.addSubnet(net, bits, 'ipv4')
// Inside 2000::/3, which is all of IPv6 that is public: what wraps an IPv4 address, and documentation.
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) refused.addSubnet(net, bits, 'ipv6')
const global6 = new BlockList()
global6.addSubnet('2000::', 3, 'ipv6')

export function isPublic(address) {
  const family = isIP(address)
  if (family === 4) return !refused.check(address, 'ipv4')
  return family === 6 && global6.check(address, 'ipv6') && !refused.check(address, 'ipv6')
}

export class AddressRefused extends Error {
  constructor() {
    super('That address cannot be used. Only public https addresses can, unless whoever runs this BeanWeb allows it.')
    this.name = 'AddressRefused'
  }
}

/** For `net.connect`: every address of the name has to be public. */
export function publicLookup(hostname, options, callback, lookup = dnsLookup) {
  lookup(hostname, { ...options, all: true }, (err, found) => {
    if (err) return callback(err)
    if (!found.length || !found.every((a) => isPublic(a.address))) return callback(new AddressRefused())
    if (options.all) callback(null, found)
    else callback(null, found[0].address, found[0].family)
  })
}

/** `{ url, allowed }` for what somebody typed, or throws a sentence for them. */
export function parseEndpoint(text, allowedEndpoints) {
  let url
  try {
    url = new URL(typeof text === 'string' && !/^[a-z]+:\/\//i.test(text.trim()) ? `https://${text.trim()}` : text)
  } catch {
    throw new Error('The endpoint is an address such as https://s3.eu-north-1.amazonaws.com')
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error('The endpoint has to begin with https://')
  if (url.username || url.password) throw new Error('Leave the keys out of the endpoint. They have fields of their own.')
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('The endpoint is only the server, without a bucket or a path after it.')
  const allowed = allowedEndpoints.includes(url.origin)
  if (!allowed) {
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (url.protocol !== 'https:' || (isIP(host) && !isPublic(host))) throw new AddressRefused()
  }
  return { endpoint: url.origin, allowed }
}

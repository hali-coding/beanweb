import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Who is asking: the one thing a BeanWeb Pro app service has to get right,
 * and the file a company copies into its own app.
 *
 * Every request reaches the service through the Pro server's gateway, which
 * has already checked the user's session and that their groups allow this
 * app. It then signs who they are into `X-BeanWeb-Identity`:
 *
 *     base64url(JSON) "." base64url(HMAC-SHA256(secret, base64url(JSON)))
 *
 * with the JSON holding `app`, `sub`, `name`, `displayName`, `groups`,
 * `admin` and `iat` (seconds). The secret is this service's own, handed to
 * its container as BEANWEB_GATEWAY_SECRET and never to a browser.
 *
 * Check all three: the MAC (constant time), that `app` is this app -- every
 * service has a different secret, but checking costs nothing -- and that `iat`
 * is recent, so a header that leaked into a log is useless a minute later.
 * Anything that fails is "nobody", and the service answers 401.
 */

export const IDENTITY_HEADER = 'x-beanweb-identity'

export function verifyIdentity(header, { secret, appId, maxSkewSeconds = 60, now = Date.now() }) {
  if (typeof header !== 'string' || !secret) return null
  const dot = header.indexOf('.')
  if (dot < 1 || dot !== header.lastIndexOf('.')) return null
  const data = header.slice(0, dot)
  const given = Buffer.from(header.slice(dot + 1))
  const expected = Buffer.from(createHmac('sha256', secret).update(data).digest('base64url'))
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  let id
  try {
    id = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!id || typeof id !== 'object' || id.app !== appId) return null
  if (typeof id.iat !== 'number' || Math.abs(now / 1000 - id.iat) > maxSkewSeconds) return null
  if (typeof id.sub !== 'string' || typeof id.name !== 'string') return null
  return {
    sub: id.sub,
    name: id.name,
    displayName: typeof id.displayName === 'string' ? id.displayName : id.name,
    groups: Array.isArray(id.groups) ? id.groups.filter((g) => typeof g === 'string') : [],
    admin: id.admin === true,
  }
}

/** For tests and local development: the header the gateway would send. */
export function signIdentity(secret, identity) {
  const data = Buffer.from(JSON.stringify(identity)).toString('base64url')
  return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`
}

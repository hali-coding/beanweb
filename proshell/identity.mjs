import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Proof that a request came from proserver, in the form its gateway already
 * uses for Pro apps (`signIdentity` in proserver/apps.mjs):
 * `base64url(json).base64url(hmac)`. proserver has checked the session and the
 * policy; all this service is told is whose container it is about.
 *
 * `user` is a hash proserver makes, never a name or a database id. `name` is
 * what they are called, for the account in the container, and decides nothing.
 */

export const IDENTITY_HEADER = 'x-beanweb-identity'
export const APP_ID = 'beancontainer'
const USER = /^[0-9a-f]{32}$/

export function verifyIdentity(header, { secret, maxSkewSeconds = 60, now = Date.now() }) {
  if (typeof header !== 'string' || !secret) return null
  const [data, mac, extra] = header.split('.')
  if (!data || !mac || extra !== undefined) return null
  const given = Buffer.from(mac)
  const expected = Buffer.from(createHmac('sha256', secret).update(data).digest('base64url'))
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  let id
  try {
    id = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (id?.app !== APP_ID || typeof id.user !== 'string' || !USER.test(id.user)) return null
  if (typeof id.iat !== 'number' || Math.abs(now / 1000 - id.iat) > maxSkewSeconds) return null
  return { user: id.user, name: typeof id.name === 'string' ? id.name : '' }
}

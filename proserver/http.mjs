import { gzipSync } from 'node:zlib'
import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * The few HTTP helpers a framework would otherwise bring: cookies, a bounded
 * body reader, JSON responses and signed values. Plain `node:http`, the same
 * choice coffeeshop/ made and for the same reason -- the routes are few and
 * the image stays Node plus two dependencies.
 */

export class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/**
 * Something behind this server failed, and the message says what. Not 502 or
 * 504: Cloudflare, which the hosts are behind, puts a page of its own in place
 * of those, and the person would be told a number.
 */
export const BEHIND_FAILED = 424

export function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(payload)
}

/** The same, squeezed if the browser can take it: a directory of a thousand people is half a megabyte, and mostly the same words. */
export function sendLargeJson(req, res, body) {
  if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) return sendJson(res, 200, body)
  const payload = gzipSync(JSON.stringify(body))
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Encoding': 'gzip',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    Vary: 'Accept-Encoding',
  })
  res.end(payload)
}

export function redirect(res, location, headers = {}) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...headers })
  res.end()
}

/** Read the whole body, refusing past `limit` bytes with a 413. */
export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    if (declared > limit) {
      reject(new HttpError(413, 'too large'))
      req.resume()
      return
    }
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new HttpError(413, 'too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

export async function readJson(req, limit = 16 * 1024) {
  const body = await readBody(req, limit)
  if (!body.length) return {}
  try {
    const value = JSON.parse(body.toString('utf8'))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error()
    return value
  } catch {
    throw new HttpError(400, 'expected a JSON object')
  }
}

export function parseCookies(header = '') {
  const out = {}
  for (const part of header.split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    const name = part.slice(0, i).trim()
    if (name && !(name in out)) {
      try {
        out[name] = decodeURIComponent(part.slice(i + 1).trim())
      } catch {
        /* a malformed cookie is no cookie */
      }
    }
  }
  return out
}

/**
 * A `Set-Cookie` value. HttpOnly and SameSite=Lax always: no script on the
 * page ever needs a session token, and Lax is what lets the identity
 * provider's redirect back carry the sign-in flow cookie while still refusing
 * it to a cross-site POST.
 */
export function cookie(name, value, { path, maxAge, secure }) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, 'HttpOnly', 'SameSite=Lax']
  if (secure) parts.push('Secure')
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`)
  return parts.join('; ')
}

/* --- signed values -------------------------------------------------------- */

const mac = (secret, data) => createHmac('sha256', secret).update(data).digest('base64url')

/** `payload` as JSON, with an expiry and a MAC, safe to hand to a browser. */
export function sign(secret, payload, ttlSeconds) {
  const data = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + ttlSeconds * 1000 })).toString('base64url')
  return `${data}.${mac(secret, data)}`
}

/** The payload if the MAC checks out and it has not expired, else null. */
export function unsign(secret, value) {
  if (typeof value !== 'string') return null
  const dot = value.lastIndexOf('.')
  if (dot < 0) return null
  const data = value.slice(0, dot)
  const given = Buffer.from(value.slice(dot + 1))
  const expected = Buffer.from(mac(secret, data))
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'))
    return typeof payload.exp === 'number' && payload.exp > Date.now() ? payload : null
  } catch {
    return null
  }
}

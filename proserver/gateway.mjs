import { request as httpRequest } from 'node:http'
import { BEHIND_FAILED, HttpError, readBody } from './http.mjs'

/**
 * Forwarding one request to an app's service. The checks -- signed in,
 * allowed the app, service deployed -- happen in app.mjs before this is
 * called; this is only the hop, and what it must never carry across.
 *
 *  - **Nothing of the browser's session goes through.** Cookie and
 *    Authorization are dropped; the service learns who is asking from the
 *    signed identity header and nothing else. Only a short allowlist of
 *    request headers is copied at all.
 *  - **Bounded both ways.** The body in and the answer out are capped, and
 *    the hop has a deadline, so a slow or chatty service costs this server a
 *    request, not its memory.
 *  - **The answer is data to a sandboxed frame**, never a page: it goes back
 *    with `nosniff` and `no-store`, and only its status and content type are
 *    kept from the service's headers. `nosniff` does not stop a declared
 *    `text/html` or SVG from running if someone opens the gateway URL
 *    directly -- on this origin, signed in -- so every answer also carries a
 *    CSP that sandboxes it into an opaque origin with nothing allowed to
 *    load. The host reads these with `fetch`, where the CSP changes nothing.
 */

const GATEWAY_CSP = "sandbox; default-src 'none'; frame-ancestors 'none'"

export const MAX_GATEWAY_BODY = 256 * 1024 + 1024
export const MAX_GATEWAY_RESPONSE = 1024 * 1024
export const GATEWAY_TIMEOUT_MS = 15_000

const COPY_HEADERS = ['content-type', 'accept', 'accept-language', 'if-match', 'if-none-match']

export async function forward(req, res, { upstream, path, identity, timeoutMs = GATEWAY_TIMEOUT_MS }) {
  const body = ['GET', 'HEAD'].includes(req.method) ? Buffer.alloc(0) : await readBody(req, MAX_GATEWAY_BODY)
  const target = new URL(path, upstream)
  // `path` is joined onto the upstream's origin; a path that tried to name
  // another host would show up here as a different origin.
  if (target.origin !== new URL(upstream).origin) throw new HttpError(400, 'not a path on this service')

  const headers = { 'x-beanweb-identity': identity, 'content-length': String(body.length) }
  for (const name of COPY_HEADERS) {
    const value = req.headers[name]
    if (typeof value === 'string') headers[name] = value
  }

  const answer = await new Promise((done, fail) => {
    const resolve = (v) => { clearTimeout(deadline); done(v) }
    const reject = (e) => { clearTimeout(deadline); fail(e) }
    // A deadline on the whole hop, not the socket's idle `timeout`: a service
    // sending a byte every few seconds never goes idle and would hold this
    // request, and its buffered answer, for as long as it liked.
    const deadline = setTimeout(() => {
      out.destroy()
      reject(new HttpError(BEHIND_FAILED, 'the service took too long to answer'))
    }, timeoutMs)
    const out = httpRequest(target, { method: req.method, headers }, (up) => {
      const chunks = []
      let size = 0
      up.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_GATEWAY_RESPONSE) {
          up.destroy()
          reject(new HttpError(BEHIND_FAILED, 'the service answered with more than this server will pass on'))
          return
        }
        chunks.push(chunk)
      })
      up.on('end', () => resolve({ status: [undefined, 502, 504].includes(up.statusCode) ? BEHIND_FAILED : up.statusCode, type: up.headers['content-type'], body: Buffer.concat(chunks) }))
      up.on('error', () => reject(new HttpError(BEHIND_FAILED, 'the service stopped answering')))
    })
    out.on('error', (err) => {
      if (err instanceof HttpError) reject(err)
      else reject(new HttpError(BEHIND_FAILED, 'the service is not answering'))
    })
    out.end(body)
  })

  res.writeHead(answer.status, {
    'Content-Type': typeof answer.type === 'string' ? answer.type : 'application/octet-stream',
    'Content-Length': answer.body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': GATEWAY_CSP,
  })
  res.end(req.method === 'HEAD' ? undefined : answer.body)
}

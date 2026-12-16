/** Requests in, JSON out, and the checks on a body's fields. */

const MAX_BODY = 64 * 1024

export class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function send(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

export function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      // Read on without keeping it, so the refusal can still be answered.
      if (size > MAX_BODY) reject(new HttpError(413, 'That is too much to send at once.'))
      else chunks.push(c)
    })
    req.on('end', () => {
      if (!size) return resolve({})
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error()
        resolve(v)
      } catch {
        reject(new HttpError(400, 'Expected a JSON object.'))
      }
    })
    req.on('error', reject)
  })
}

/**
 * As many rows, from the first, as fit in `bytes` of JSON. The bridge refuses
 * an answer over 1 MiB and then nothing shows at all, so a list is cut by what
 * it weighs as sent -- escaping included -- and not only by a number of rows.
 * `more` says that some were left out, for the window to say so too.
 */
export function fit(rows, bytes) {
  let size = 0
  const n = rows.findIndex((r) => (size += Buffer.byteLength(JSON.stringify(r)) + 1) > bytes)
  return n < 0 ? { rows, more: false } : { rows: rows.slice(0, n), more: true }
}

/** A trimmed string field, or null when empty and optional. */
export function text(body, field, { max, required = false, label = field }) {
  const v = body[field]
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) {
    if (required) throw new HttpError(400, `${label} is required.`)
    return null
  }
  // Postgres cannot store a NUL in text at all.
  if (typeof v !== 'string' || v.includes('\0')) throw new HttpError(400, `${label} must be text.`)
  const t = v.trim()
  if (t.length > max) throw new HttpError(400, `${label} is longer than ${max} characters.`)
  return t
}

/** One of a fixed set, or `fallback` when left out. */
export function choice(body, field, options, { fallback, label = field } = {}) {
  const v = body[field]
  if (v === undefined || v === null || v === '') {
    if (fallback === undefined) throw new HttpError(400, `${label} is required.`)
    return fallback
  }
  if (typeof v !== 'string' || !Object.hasOwn(options, v)) {
    throw new HttpError(400, `${label}: expected one of ${Object.keys(options).join(', ')}.`)
  }
  return v
}

/** A calendar day as `YYYY-MM-DD`, or null. Never a Date: a day has no time zone. */
export function day(body, field, { label = field } = {}) {
  const v = text(body, field, { max: 10, label })
  if (v === null) return null
  const d = new Date(`${v}T00:00:00Z`)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) {
    throw new HttpError(400, `${label} must be a date, as YYYY-MM-DD.`)
  }
  return v
}

/** An amount of money, to two decimals. Empty is zero. */
export function money(body, field, { label = field } = {}) {
  const v = body[field]
  if (v === undefined || v === null || v === '') return 0
  const n = typeof v === 'string' ? Number(v) : v
  // Rounded before it is checked: just under the limit can round up onto it.
  const rounded = typeof n === 'number' ? Math.round(n * 100) / 100 : NaN
  if (!Number.isFinite(rounded) || n < 0 || rounded >= 1e12) {
    throw new HttpError(400, `${label} must be an amount, zero or more.`)
  }
  return rounded
}

export const idOf = (s) => {
  if (!/^\d{1,18}$/.test(String(s))) throw new HttpError(404, 'Not found.')
  return String(s)
}

/** The version a PATCH was based on. */
export function versionOf(body) {
  if (!Number.isInteger(body.version)) throw new HttpError(400, 'version is required: the one you last saw.')
  return body.version
}

/** A search term as an ILIKE pattern, its own % and _ meaning themselves. */
export const likePattern = (q) => `%${q.replace(/[\\%_]/g, '\\$&')}%`

export const searchParams = (req) => new URL(req.url, 'http://x').searchParams

export const queryText = (req) => searchParams(req).get('q')?.replaceAll('\0', '').trim().slice(0, 100) ?? ''

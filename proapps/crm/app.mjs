import { IDENTITY_HEADER, verifyIdentity } from './identity.mjs'

/**
 * Mini CRM's routes: companies, their contacts, and notes on them. The sample
 * BeanWeb Pro app (docs/pro-apps.md) -- small on purpose, so what it shows is
 * the shape every company app has:
 *
 *  - every route but `/health` starts by verifying the gateway's identity,
 *    and answers 401 without one;
 *  - the data is shared by the whole organisation, and *who did what* comes
 *    from that identity, never from the request body;
 *  - deleting is for whoever created the thing, or an admin.
 *
 * Plain `node:http` and `pg`, the same choice proserver/ and coffeeshop/ made.
 */

const MAX_BODY = 64 * 1024

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function send(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'That is too much to send at once.'))
        req.destroy()
        return
      }
      chunks.push(c)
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

/** A trimmed string field, or null when empty and optional. */
function text(body, field, { max, required = false }) {
  const v = body[field]
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) {
    if (required) throw new HttpError(400, `${field} is required.`)
    return null
  }
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be text.`)
  const t = v.trim()
  if (t.length > max) throw new HttpError(400, `${field} is longer than ${max} characters.`)
  return t
}

const idOf = (s) => {
  if (!/^\d{1,18}$/.test(s)) throw new HttpError(404, 'Not found.')
  return s
}

const mayDelete = (who, createdBy) => who.admin || who.sub === createdBy

export function createApp({ pool, secret, appId, version, schemaVersion }) {
  const routes = []
  const route = (method, pattern, handler) => routes.push({ method, pattern, handler })

  route('GET', /^\/health$/, async (req, res) => {
    await pool.query('SELECT 1')
    send(res, 200, { ok: true, version, schemaVersion })
  })

  route('GET', /^\/me$/, async (req, res, who) => send(res, 200, who))

  route('GET', /^\/companies$/, async (req, res) => {
    const q = new URL(req.url, 'http://x').searchParams.get('q')?.trim().slice(0, 100) ?? ''
    const { rows } = await pool.query(
      `SELECT c.id, c.name, c.website, c.created_at,
              (SELECT count(*)::int FROM contacts WHERE company_id = c.id) AS contacts,
              (SELECT max(created_at) FROM notes WHERE company_id = c.id) AS last_note
         FROM companies c
        WHERE $1 = '' OR c.name ILIKE '%' || $1 || '%'
        ORDER BY lower(c.name)
        LIMIT 500`,
      [q],
    )
    send(res, 200, { companies: rows })
  })

  route('POST', /^\/companies$/, async (req, res, who) => {
    const body = await readJson(req)
    const { rows } = await pool.query(
      `INSERT INTO companies (name, website, created_by) VALUES ($1, $2, $3) RETURNING *`,
      [text(body, 'name', { max: 200, required: true }), text(body, 'website', { max: 500 }), who.sub],
    )
    send(res, 201, { company: rows[0] })
  })

  route('GET', /^\/companies\/([^/]+)$/, async (req, res, who, [id]) => {
    const company = (await pool.query(`SELECT * FROM companies WHERE id = $1`, [idOf(id)])).rows[0]
    if (!company) throw new HttpError(404, 'That company is not in the CRM.')
    const contacts = (await pool.query(`SELECT * FROM contacts WHERE company_id = $1 ORDER BY lower(name)`, [id])).rows
    const notes = (
      await pool.query(`SELECT * FROM notes WHERE company_id = $1 ORDER BY created_at DESC, id DESC LIMIT 200`, [id])
    ).rows
    const own = (createdBy) => mayDelete(who, createdBy)
    send(res, 200, {
      company: { ...company, mayDelete: own(company.created_by) },
      contacts: contacts.map((c) => ({ ...c, mayDelete: own(c.created_by) })),
      notes: notes.map((n) => ({ ...n, mayDelete: own(n.author_sub) })),
    })
  })

  route('PATCH', /^\/companies\/([^/]+)$/, async (req, res, who, [id]) => {
    const body = await readJson(req)
    const { rows } = await pool.query(
      `UPDATE companies SET name = COALESCE($2, name), website = CASE WHEN $3 THEN $4 ELSE website END, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [idOf(id), text(body, 'name', { max: 200 }), 'website' in body, text(body, 'website', { max: 500 })],
    )
    if (!rows[0]) throw new HttpError(404, 'That company is not in the CRM.')
    send(res, 200, { company: rows[0] })
  })

  route('DELETE', /^\/companies\/([^/]+)$/, async (req, res, who, [id]) => {
    const row = (await pool.query(`SELECT created_by FROM companies WHERE id = $1`, [idOf(id)])).rows[0]
    if (!row) throw new HttpError(404, 'That company is not in the CRM.')
    if (!mayDelete(who, row.created_by)) throw new HttpError(403, 'Only whoever added a company, or an admin, can delete it.')
    await pool.query(`DELETE FROM companies WHERE id = $1`, [id])
    send(res, 200, { ok: true })
  })

  route('POST', /^\/companies\/([^/]+)\/contacts$/, async (req, res, who, [id]) => {
    const body = await readJson(req)
    const { rows } = await pool.query(
      `INSERT INTO contacts (company_id, name, title, email, phone, created_by)
       SELECT id, $2, $3, $4, $5, $6 FROM companies WHERE id = $1 RETURNING *`,
      [
        idOf(id),
        text(body, 'name', { max: 200, required: true }),
        text(body, 'title', { max: 200 }),
        text(body, 'email', { max: 320 }),
        text(body, 'phone', { max: 50 }),
        who.sub,
      ],
    )
    if (!rows[0]) throw new HttpError(404, 'That company is not in the CRM.')
    send(res, 201, { contact: rows[0] })
  })

  route('DELETE', /^\/contacts\/([^/]+)$/, async (req, res, who, [id]) => {
    const row = (await pool.query(`SELECT created_by FROM contacts WHERE id = $1`, [idOf(id)])).rows[0]
    if (!row) throw new HttpError(404, 'That contact is not in the CRM.')
    if (!mayDelete(who, row.created_by)) throw new HttpError(403, 'Only whoever added a contact, or an admin, can delete it.')
    await pool.query(`DELETE FROM contacts WHERE id = $1`, [id])
    send(res, 200, { ok: true })
  })

  route('POST', /^\/companies\/([^/]+)\/notes$/, async (req, res, who, [id]) => {
    const body = await readJson(req)
    const { rows } = await pool.query(
      `INSERT INTO notes (company_id, body, author_sub, author_name)
       SELECT id, $2, $3, $4 FROM companies WHERE id = $1 RETURNING *`,
      [idOf(id), text(body, 'body', { max: 10000, required: true }), who.sub, who.displayName],
    )
    if (!rows[0]) throw new HttpError(404, 'That company is not in the CRM.')
    send(res, 201, { note: { ...rows[0], mayDelete: true } })
  })

  route('DELETE', /^\/notes\/([^/]+)$/, async (req, res, who, [id]) => {
    const row = (await pool.query(`SELECT author_sub FROM notes WHERE id = $1`, [idOf(id)])).rows[0]
    if (!row) throw new HttpError(404, 'That note is not in the CRM.')
    if (!mayDelete(who, row.author_sub)) throw new HttpError(403, 'Only the author of a note, or an admin, can delete it.')
    await pool.query(`DELETE FROM notes WHERE id = $1`, [id])
    send(res, 200, { ok: true })
  })

  return async function handle(req, res) {
    const path = new URL(req.url, 'http://x').pathname
    try {
      // Health is the deployer's question, asked before anyone signs in.
      const who =
        path === '/health' ? null : verifyIdentity(req.headers[IDENTITY_HEADER], { secret, appId })
      if (path !== '/health' && !who) throw new HttpError(401, 'This service only answers through BeanWeb.')
      let allowed = false
      for (const r of routes) {
        const m = r.pattern.exec(path)
        if (!m) continue
        allowed = true
        if (r.method !== req.method) continue
        await r.handler(req, res, who, m.slice(1).map(decodeURIComponent))
        return
      }
      throw new HttpError(allowed ? 405 : 404, allowed ? 'Method not allowed.' : 'Not found.')
    } catch (err) {
      if (res.headersSent) return void res.destroy()
      if (err instanceof HttpError) send(res, err.status, { error: err.message })
      else {
        console.error(`[crm] ${req.method} ${path}:`, err)
        send(res, 500, { error: 'Something went wrong in the CRM.' })
      }
    }
  }
}

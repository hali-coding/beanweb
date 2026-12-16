import { tx } from './db.mjs'
import { HttpError, fit, idOf, likePattern, queryText, readJson, send, text } from './http.mjs'
import { IDENTITY_HEADER, verifyIdentity } from './identity.mjs'
import { mayDelete, rememberPerson } from './records.mjs'
import { LOST_REASONS, SOURCES, STAGES, dealCounts, dealRoutes, dealsOfCompany } from './deals.mjs'
import {
  CATEGORIES, CHANNELS, PRIORITIES, STATUSES, complaintCounts, complaintRoutes, complaintsOfCompany,
} from './complaints.mjs'

/**
 * Mini CRM's routes: companies, their contacts, and notes on them here, the
 * sales pipeline in deals.mjs and customer complaints in complaints.mjs. The
 * sample BeanWeb Pro app (docs/pro-apps.md), so what it shows is the shape
 * every company app has:
 *
 *  - every route but `/health` starts by verifying the gateway's identity,
 *    and answers 401 without one;
 *  - the data is shared by the whole organisation, and *who did what* comes
 *    from that identity, never from the request body;
 *  - deleting is for whoever created the thing, or an admin (a complaint: an
 *    admin only);
 *  - two people may have the same deal open, so an edit names the version it
 *    was based on and a stale one is refused (409).
 *
 * Plain `node:http` and `pg`, the same choice proserver/ and coffeeshop/ made.
 */

/** Notes go out newest first until this much text; the bridge refuses an answer over 1 MiB. */
const NOTES_CHARS = 300_000
/** How many of each a company's page reads, and its share of an answer under 1 MiB. */
const PAGE_ROWS = { contacts: 1000, notes: 200, deals: 100, complaints: 100 }
const PAGE_CHARS = { contacts: 250_000, notes: 450_000, deals: 150_000, complaints: 150_000 }

const CONTACT = {
  name: { max: 200, required: true },
  title: { max: 200 },
  email: { max: 320 },
  phone: { max: 50 },
}

const decodeSegment = (s) => {
  try {
    return decodeURIComponent(s)
  } catch {
    throw new HttpError(400, 'Not a path.')
  }
}

export function createApp({ pool, secret, appId, version, schemaVersion }) {
  const routes = []
  const route = (method, pattern, handler) => routes.push({ method, pattern, handler })

  route('GET', /^\/health$/, async (req, res) => {
    await pool.query('SELECT 1')
    send(res, 200, { ok: true, version, schemaVersion })
  })

  route('GET', /^\/me$/, async (req, res, who) => {
    await rememberPerson(pool, who)
    send(res, 200, who)
  })

  // What the window's menus offer. The service owns the lists, so a package
  // one version behind still shows the choices this one accepts.
  route('GET', /^\/options$/, async (req, res) =>
    send(res, 200, {
      stages: STAGES,
      sources: SOURCES,
      lostReasons: LOST_REASONS,
      statuses: STATUSES,
      priorities: PRIORITIES,
      categories: CATEGORIES,
      channels: CHANNELS,
    }),
  )

  route('GET', /^\/people$/, async (req, res) => {
    const { rows } = await pool.query('SELECT sub, display_name FROM people ORDER BY lower(display_name), sub LIMIT 1000')
    send(res, 200, { people: rows })
  })

  route('GET', /^\/summary$/, async (req, res) =>
    send(res, 200, { deals: await dealCounts(pool), complaints: await complaintCounts(pool) }),
  )

  route('GET', /^\/companies$/, async (req, res) => {
    const { rows } = await pool.query(
      `SELECT c.id, c.name, c.website, c.created_at,
              (SELECT count(*)::int FROM contacts WHERE company_id = c.id) AS contacts,
              (SELECT max(created_at) FROM notes WHERE company_id = c.id) AS last_note
         FROM companies c
        WHERE c.name ILIKE $1
        ORDER BY lower(c.name)
        LIMIT 500`,
      [likePattern(queryText(req))],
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
    const contacts = (await pool.query(`SELECT * FROM contacts WHERE company_id = $1 ORDER BY lower(name), id LIMIT ${PAGE_ROWS.contacts}`, [id])).rows
    const notes = (
      await pool.query(
        `SELECT id, company_id, body, author_sub, author_name, created_at FROM (
           SELECT *, sum(length(body)) OVER (ORDER BY created_at DESC, id DESC) AS running
             FROM notes WHERE company_id = $1 ORDER BY created_at DESC, id DESC LIMIT ${PAGE_ROWS.notes}
         ) n WHERE running <= ${NOTES_CHARS} ORDER BY created_at DESC, id DESC`,
        [id],
      )
    ).rows
    const own = (createdBy) => mayDelete(who, createdBy)
    const { rows: totals } = await pool.query(
      `SELECT ${Object.keys(PAGE_ROWS).map((t) => `(SELECT count(*)::int FROM ${t} WHERE company_id = $1) AS ${t}`).join(', ')}`,
      [id],
    )
    const parts = {
      contacts: contacts.map((c) => ({ ...c, mayDelete: own(c.created_by) })),
      notes: notes.map((n) => ({ ...n, mayDelete: own(n.author_sub) })),
      deals: await dealsOfCompany(pool, id, PAGE_ROWS.deals),
      complaints: await complaintsOfCompany(pool, id, PAGE_ROWS.complaints),
    }
    for (const part of Object.keys(parts)) parts[part] = fit(parts[part], PAGE_CHARS[part]).rows
    // `totals` lets the window say how many of each it is not showing.
    send(res, 200, { company: { ...company, mayDelete: own(company.created_by) }, ...parts, totals: totals[0] })
  })

  route('PATCH', /^\/companies\/([^/]+)$/, async (req, res, who, [id]) => {
    const body = await readJson(req)
    const { rows } = await pool.query(
      `UPDATE companies SET name = COALESCE($2, name), website = CASE WHEN $3 THEN $4 ELSE website END, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [
        idOf(id),
        'name' in body ? text(body, 'name', { max: 200, required: true }) : null,
        'website' in body,
        text(body, 'website', { max: 500 }),
      ],
    )
    if (!rows[0]) throw new HttpError(404, 'That company is not in the CRM.')
    send(res, 200, { company: rows[0] })
  })

  route('DELETE', /^\/companies\/([^/]+)$/, async (req, res, who, [id]) => {
    const row = (await pool.query(`SELECT created_by FROM companies WHERE id = $1`, [idOf(id)])).rows[0]
    if (!row) throw new HttpError(404, 'That company is not in the CRM.')
    if (!mayDelete(who, row.created_by)) throw new HttpError(403, 'Only whoever added a company, or an admin, can delete it.')
    // Its deals and complaints stay, under the name it had on the way out. That
    // is a change to each, so an edit begun before it has to look again.
    await tx(pool, async (db) => {
      for (const table of ['deals', 'complaints']) {
        await db.query(
          `UPDATE ${table} t SET customer = c.name, version = t.version + 1, updated_at = now() FROM companies c WHERE c.id = t.company_id AND c.id = $1`,
          [id],
        )
      }
      await db.query(`DELETE FROM companies WHERE id = $1`, [id])
    })
    send(res, 200, { ok: true })
  })

  route('POST', /^\/companies\/([^/]+)\/contacts$/, async (req, res, who, [id]) => {
    const body = await readJson(req)
    const { rows } = await pool.query(
      `INSERT INTO contacts (company_id, name, title, email, phone, created_by)
       SELECT id, $2, $3, $4, $5, $6 FROM companies WHERE id = $1 RETURNING *`,
      [idOf(id), ...Object.entries(CONTACT).map(([field, rule]) => text(body, field, rule)), who.sub],
    )
    if (!rows[0]) throw new HttpError(404, 'That company is not in the CRM.')
    send(res, 201, { contact: rows[0] })
  })

  route('PATCH', /^\/contacts\/([^/]+)$/, async (req, res, who, [id]) => {
    const body = await readJson(req)
    const fields = Object.keys(CONTACT).filter((f) => f in body)
    if (!fields.length) throw new HttpError(400, 'There is nothing to change.')
    const { rows } = await pool.query(
      `UPDATE contacts SET ${fields.map((f, i) => `${f} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`,
      [idOf(id), ...fields.map((f) => text(body, f, CONTACT[f]))],
    )
    if (!rows[0]) throw new HttpError(404, 'That contact is not in the CRM.')
    send(res, 200, { contact: rows[0] })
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

  dealRoutes(route, pool)
  complaintRoutes(route, pool)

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
        await r.handler(req, res, who, m.slice(1).map(decodeSegment))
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

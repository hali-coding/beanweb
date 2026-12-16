import { HttpError, choice, fit, idOf, likePattern, queryText, readJson, searchParams, send, text, versionOf } from './http.mjs'
import { tx } from './db.mjs'
import {
  addEvent, adoptCompany, customerFrom, insert, lockVersion, ownerClause, ownerFrom, rememberPerson, timeline, update,
} from './records.mjs'

/**
 * Complaints. The steps are the ones ISO 10002 describes -- receive,
 * acknowledge, investigate, resolve, close -- and two clocks run: one to the
 * acknowledgement, one to the resolution, both set by the priority.
 *
 *  - The only ways forward are the ones in `NEXT`. *Resolved* is ours to say
 *    and takes the resolution in writing; *closed* means the customer has been
 *    told, so it only follows resolved.
 *  - Either can be reopened, with a reason, and gets a fresh deadline.
 *  - Deleting one is for an admin alone: a complaint someone would rather
 *    was not there is exactly the one worth keeping.
 */
export const STATUSES = {
  new: 'New', acknowledged: 'Acknowledged', investigating: 'Investigating', waiting: 'Waiting on customer',
  resolved: 'Resolved', closed: 'Closed',
}
export const NEXT = {
  new: ['acknowledged', 'investigating', 'waiting', 'resolved'],
  acknowledged: ['investigating', 'waiting', 'resolved'],
  investigating: ['waiting', 'resolved'],
  waiting: ['investigating', 'resolved'],
  resolved: ['closed', 'investigating'],
  closed: ['investigating'],
}
/** In days, around the clock. */
export const PRIORITIES = {
  urgent: { label: 'Urgent', ackDays: 1, days: 2 },
  high: { label: 'High', ackDays: 1, days: 5 },
  normal: { label: 'Normal', ackDays: 2, days: 10 },
  low: { label: 'Low', ackDays: 2, days: 20 },
}
export const CATEGORIES = {
  product: 'Product or quality', delivery: 'Delivery', billing: 'Billing', service: 'Service', other: 'Other',
}
export const CHANNELS = {
  phone: 'Phone', email: 'Email', web: 'Web site', person: 'In person', letter: 'Letter', social: 'Social media',
  other: 'Other',
}

const OPEN = ['new', 'acknowledged', 'investigating', 'waiting']
const LIST_LIMIT = 500
const LIST_CHARS = 900_000
/** Short of an event's 4000, so the timeline keeps all of it when a reopening clears the field. */
const RESOLUTION_MAX = 3500
const DAY = 24 * 60 * 60 * 1000
const after = (from, days) => new Date(new Date(from).getTime() + days * DAY)

const IS_OPEN = `t.status IN (${OPEN.map((s) => `'${s}'`).join(', ')})`
/** Late to resolve, or still not even acknowledged. */
const OVERDUE = `(${IS_OPEN} AND (t.due_at < now() OR (t.acknowledged_at IS NULL AND t.ack_due_at < now())))`

const COLUMNS = `t.id, t.subject, t.company_id, coalesce(c.name, t.customer) AS customer, t.contact_name, t.channel,
  t.category, t.priority, t.status, t.owner_sub, p.display_name AS owner_name, t.ack_due_at, t.due_at,
  t.acknowledged_at, t.resolved_at, t.closed_at, t.reopened, t.version, t.created_at, ${OVERDUE} AS overdue,
  CASE WHEN t.acknowledged_at IS NULL THEN least(t.ack_due_at, t.due_at) ELSE t.due_at END AS next_due_at`
const FROM = `complaints t LEFT JOIN companies c ON c.id = t.company_id LEFT JOIN people p ON p.sub = t.owner_sub`

const FIELDS = {
  subject: (b) => text(b, 'subject', { max: 200, required: true, label: 'Subject' }),
  description: (b) => text(b, 'description', { max: 4000, label: 'Description' }),
  wanted: (b) => text(b, 'wanted', { max: 1000, label: 'What they want' }),
  channel: (b) => choice(b, 'channel', CHANNELS, { fallback: 'other', label: 'Came in by' }),
  category: (b) => choice(b, 'category', CATEGORIES, { fallback: 'other', label: 'About' }),
  priority: (b) => choice(b, 'priority', PRIORITIES, { fallback: 'normal', label: 'Priority' }),
  root_cause: (b) => text(b, 'root_cause', { max: 1000, label: 'Root cause' }),
}

const fieldsFrom = (body) =>
  Object.fromEntries(Object.entries(FIELDS).filter(([f]) => f in body).map(([f, read]) => [f, read(body)]))

export async function complaintDetail(db, id, who) {
  const { rows } = await db.query(
    `SELECT ${COLUMNS}, t.description, t.wanted, t.contact_email, t.contact_phone, t.resolution, t.root_cause
       FROM ${FROM} WHERE t.id = $1`,
    [idOf(id)],
  )
  if (!rows[0]) throw new HttpError(404, 'That complaint is not in the CRM.')
  return {
    complaint: { ...rows[0], next: NEXT[rows[0].status], mayDelete: who.admin },
    events: await timeline(db, 'complaints', id),
  }
}

export async function complaintsOfCompany(db, companyId, limit) {
  const { rows } = await db.query(
    `SELECT ${COLUMNS} FROM ${FROM} WHERE t.company_id = $1 ORDER BY t.resolved_at DESC NULLS FIRST, t.id DESC LIMIT $2`,
    [companyId, limit],
  )
  return rows
}

export async function complaintCounts(db) {
  const { rows } = await db.query(
    `SELECT count(*) FILTER (WHERE ${IS_OPEN})::int AS open,
            count(*) FILTER (WHERE ${OVERDUE})::int AS overdue,
            count(*) FILTER (WHERE ${IS_OPEN} AND t.owner_sub IS NULL)::int AS unassigned
       FROM complaints t`,
  )
  // What keeps coming up, which is the reason to write complaints down at all.
  const { rows: recent } = await db.query(
    `SELECT category, count(*)::int AS count FROM complaints
      WHERE created_at > now() - interval '90 days' GROUP BY category ORDER BY count(*) DESC, category`,
  )
  return { ...rows[0], recent }
}

export function complaintRoutes(route, pool) {
  route('GET', /^\/complaints$/, async (req, res, who) => {
    const params = searchParams(req)
    const view = params.get('view') ?? 'open'
    const views = { open: OPEN, resolved: ['resolved'], closed: ['closed'] }
    if (!Object.hasOwn(views, view)) throw new HttpError(400, 'view: expected open, resolved or closed.')
    const q = queryText(req)
    // `#12`, as the window writes it, finds complaint 12.
    const number = /^#?(\d{1,18})$/.exec(q)?.[1] ?? null
    const owner = ownerClause(params.get('owner'), who, 5)
    const { rows: found } = await pool.query(
      `SELECT ${COLUMNS} FROM ${FROM}
        WHERE t.status = ANY($1) AND ${owner.sql}
          AND ($2 = '' OR t.id = $4::bigint OR t.subject ILIKE $3 OR coalesce(c.name, t.customer) ILIKE $3 OR t.contact_name ILIKE $3)
        ORDER BY ${view === 'open' ? 'next_due_at' : 't.resolved_at DESC'}, t.id LIMIT ${LIST_LIMIT}`,
      [views[view], q, likePattern(q), number, ...owner.params],
    )
    const { rows, more } = fit(found, LIST_CHARS)
    send(res, 200, { complaints: rows, more: more || found.length === LIST_LIMIT })
  })

  route('POST', /^\/complaints$/, async (req, res, who) => {
    const body = await readJson(req)
    const id = await tx(pool, async (db) => {
      await rememberPerson(db, who)
      const from = await customerFrom(db, body)
      if (!from.customer) throw new HttpError(400, 'Say who is complaining.')
      const owner = await ownerFrom(db, body)
      const fields = fieldsFrom({ subject: undefined, priority: undefined, ...body })
      const rule = PRIORITIES[fields.priority]
      const id = await insert(db, 'complaints', {
        ...fields,
        ...from,
        owner_sub: owner?.sub ?? null,
        ack_due_at: after(Date.now(), rule.ackDays),
        due_at: after(Date.now(), rule.days),
        created_by: who.sub,
      })
      await addEvent(db, 'complaints', id, who, 'change', owner ? `Received, for ${owner.display_name}` : 'Received')
      return id
    })
    send(res, 201, await complaintDetail(pool, id, who))
  })

  route('GET', /^\/complaints\/([^/]+)$/, async (req, res, who, [id]) =>
    send(res, 200, await complaintDetail(pool, id, who)),
  )

  route('PATCH', /^\/complaints\/([^/]+)$/, async (req, res, who, [id]) => {
    const body = await readJson(req)
    const version = versionOf(body)
    await tx(pool, async (db) => {
      await rememberPerson(db, who)
      const row = await lockVersion(db, 'complaints', id, version, 'complaint')
      const changes = { ...fieldsFrom(body), ...(await customerFrom(db, body)) }
      if ('customer' in changes && !changes.customer) throw new HttpError(400, 'Say who is complaining.')
      const priority = changes.priority ?? row.priority
      const status = 'status' in body ? choice(body, 'status', STATUSES, { label: 'Status' }) : row.status
      const said = []

      if ('owner_sub' in body) {
        const owner = await ownerFrom(db, body)
        changes.owner_sub = owner?.sub ?? null
        if (changes.owner_sub !== row.owner_sub) said.push(owner ? `Assigned to ${owner.display_name}` : 'Unassigned')
      }
      if (priority !== row.priority) {
        said.push(`Priority ${PRIORITIES[row.priority].label} → ${PRIORITIES[priority].label}`)
        // The clock started when it came in (or was reopened), not now.
        const shift = (PRIORITIES[priority].days - PRIORITIES[row.priority].days) * DAY
        changes.due_at = new Date(row.due_at.getTime() + shift)
        changes.ack_due_at = after(row.created_at, PRIORITIES[priority].ackDays)
      }
      if (status !== row.status) {
        if (!NEXT[row.status].includes(status)) {
          throw new HttpError(409, `A complaint that is ${STATUSES[row.status].toLowerCase()} cannot become ${STATUSES[status].toLowerCase()}.`)
        }
        changes.status = status
        let line = `${STATUSES[row.status]} → ${STATUSES[status]}`
        if (!row.acknowledged_at) changes.acknowledged_at = new Date()
        if (status === 'resolved') {
          changes.resolution = text(body, 'resolution', { max: RESOLUTION_MAX, required: true, label: 'What was done' })
          changes.resolved_at = new Date()
        } else if (status === 'closed') {
          changes.closed_at = new Date()
        } else if (!OPEN.includes(row.status)) {
          const why = text(body, 'reason', { max: 1000, required: true, label: 'Why it is being reopened' })
          line = `Reopened: ${why}`
          // What was done the first time stays on the timeline.
          Object.assign(changes, {
            resolved_at: null,
            closed_at: null,
            resolution: null,
            reopened: row.reopened + 1,
            due_at: after(Date.now(), PRIORITIES[priority].days),
          })
        }
        // Whoever first picks one up owns it, unless they said otherwise.
        if (!row.owner_sub && !('owner_sub' in body)) {
          changes.owner_sub = who.sub
          line += `, taken by ${who.displayName}`
        }
        said.unshift(line)
        if (status === 'resolved') said.push(`What was done: ${changes.resolution}`)
      }
      await update(db, 'complaints', row.id, changes)
      for (const line of said) await addEvent(db, 'complaints', row.id, who, 'change', line)
    })
    send(res, 200, await complaintDetail(pool, id, who))
  })

  route('POST', /^\/complaints\/([^/]+)\/comments$/, async (req, res, who, [id]) => {
    const comment = text(await readJson(req), 'body', { max: 4000, required: true, label: 'Comment' })
    await tx(pool, async (db) => {
      const row = await lockVersion(db, 'complaints', id, undefined, 'complaint')
      await addEvent(db, 'complaints', row.id, who, 'comment', comment)
    })
    send(res, 201, await complaintDetail(pool, id, who))
  })

  route('POST', /^\/complaints\/([^/]+)\/company$/, async (req, res, who, [id]) => {
    await tx(pool, async (db) =>
      adoptCompany(db, 'complaints', await lockVersion(db, 'complaints', id, undefined, 'complaint'), who),
    )
    send(res, 200, await complaintDetail(pool, id, who))
  })

  route('DELETE', /^\/complaints\/([^/]+)$/, async (req, res, who, [id]) => {
    if (!who.admin) throw new HttpError(403, 'Only an admin can delete a complaint.')
    const { rowCount } = await pool.query('DELETE FROM complaints WHERE id = $1', [idOf(id)])
    if (!rowCount) throw new HttpError(404, 'That complaint is not in the CRM.')
    send(res, 200, { ok: true })
  })
}

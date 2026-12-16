import { HttpError, choice, day, fit, idOf, likePattern, money, queryText, readJson, searchParams, send, text, versionOf } from './http.mjs'
import { tx } from './db.mjs'
import {
  addEvent, adoptCompany, customerFrom, insert, lockVersion, mayDelete, ownerClause, ownerFrom, rememberPerson,
  timeline, update,
} from './records.mjs'

/**
 * The pipeline. A deal comes in as a lead with nobody on it, moves through the
 * open stages, and ends won or lost.
 *
 *  - `probability` is the stage's, not the deal's: a guess made once and
 *    applied evenly is a forecast, one made per deal is optimism.
 *  - `staleDays` is how long an open deal may sit with nothing happening to it
 *    before the board says so. A new lead goes cold fastest.
 *  - Losing a deal takes a reason, and the database holds that too.
 */
export const STAGES = {
  incoming: { label: 'Incoming', open: true, probability: 10, staleDays: 3 },
  qualified: { label: 'Qualified', open: true, probability: 25, staleDays: 14 },
  proposal: { label: 'Proposal', open: true, probability: 50, staleDays: 14 },
  negotiation: { label: 'Negotiation', open: true, probability: 75, staleDays: 14 },
  won: { label: 'Won', open: false, probability: 100 },
  lost: { label: 'Lost', open: false, probability: 0 },
}
export const SOURCES = {
  web: 'Web site', email: 'Email', phone: 'Phone', referral: 'Referral', event: 'Event',
  existing: 'Existing customer', outreach: 'Our outreach', other: 'Other',
}
export const LOST_REASONS = {
  price: 'Price', competitor: 'Went with a competitor', 'no-decision': 'Decided not to buy', timing: 'Bad timing',
  fit: 'Not a good fit', 'no-response': 'Stopped answering', other: 'Other',
}

const OPEN = Object.keys(STAGES).filter((s) => STAGES[s].open)
const LIST_LIMIT = 500
const LIST_BYTES = 900_000

const sqlCase = (column, pick) =>
  `CASE ${column} ${Object.entries(STAGES).map(([id, s]) => `WHEN '${id}' THEN ${pick(s)}`).join(' ')} END`
const STALE = `(t.stage IN (${OPEN.map((s) => `'${s}'`).join(', ')})
  AND t.last_activity_at < now() - make_interval(days => ${sqlCase('t.stage', (s) => s.staleDays ?? 0)}))`
const NEXT_OVERDUE = `(t.stage IN (${OPEN.map((s) => `'${s}'`).join(', ')}) AND t.next_step_due < CURRENT_DATE)`

/** What a list row and the detail share. Dates as text: a day has no time zone. */
const COLUMNS = `t.id, t.title, t.company_id, coalesce(c.name, t.customer) AS customer, t.contact_name, t.stage,
  t.value::float8 AS value, t.currency, t.expected_close::text, t.next_step, t.next_step_due::text, t.source,
  t.owner_sub, p.display_name AS owner_name, t.lost_reason, t.stage_changed_at, t.last_activity_at, t.closed_at,
  t.version, t.created_at, ${STALE} AS stale, coalesce(${NEXT_OVERDUE}, false) AS next_overdue`
const FROM = `deals t LEFT JOIN companies c ON c.id = t.company_id LEFT JOIN people p ON p.sub = t.owner_sub`

const currencyOf = (body) => {
  const v = text(body, 'currency', { max: 3, label: 'Currency' })?.toUpperCase()
  if (v && !/^[A-Z]{3}$/.test(v)) throw new HttpError(400, 'Currency must be a three-letter code, such as EUR.')
  return v
}

const FIELDS = {
  title: (b) => text(b, 'title', { max: 200, required: true, label: 'Title' }),
  description: (b) => text(b, 'description', { max: 4000, label: 'Description' }),
  source: (b) => choice(b, 'source', SOURCES, { fallback: 'other', label: 'Source' }),
  value: (b) => money(b, 'value', { label: 'Value' }),
  expected_close: (b) => day(b, 'expected_close', { label: 'Expected close' }),
  next_step: (b) => text(b, 'next_step', { max: 200, label: 'Next step' }),
  next_step_due: (b) => day(b, 'next_step_due', { label: 'Next step due' }),
}

const fieldsFrom = (body) =>
  Object.fromEntries(Object.entries(FIELDS).filter(([f]) => f in body).map(([f, read]) => [f, read(body)]))

/** The currency most deals here are in, offered for the next one. */
async function usualCurrency(db) {
  const { rows } = await db.query('SELECT currency FROM deals GROUP BY currency ORDER BY count(*) DESC, currency LIMIT 1')
  return rows[0]?.currency ?? 'EUR'
}

export async function dealDetail(db, id, who) {
  const { rows } = await db.query(
    `SELECT ${COLUMNS}, t.description, t.contact_email, t.contact_phone, t.lost_note, t.created_by FROM ${FROM} WHERE t.id = $1`,
    [idOf(id)],
  )
  if (!rows[0]) throw new HttpError(404, 'That deal is not in the CRM.')
  const { created_by, ...deal } = rows[0]
  return { deal: { ...deal, mayDelete: mayDelete(who, created_by) }, events: await timeline(db, 'deals', id) }
}

export async function dealsOfCompany(db, companyId, limit) {
  const { rows } = await db.query(
    `SELECT ${COLUMNS} FROM ${FROM} WHERE t.company_id = $1 ORDER BY t.closed_at DESC NULLS FIRST, t.id DESC LIMIT $2`,
    [companyId, limit],
  )
  return rows
}

/** What the Pipeline tab says about itself. */
export async function dealCounts(db) {
  const { rows } = await db.query(
    `SELECT count(*) FILTER (WHERE t.stage = 'incoming' AND t.owner_sub IS NULL)::int AS unclaimed,
            count(*) FILTER (WHERE ${NEXT_OVERDUE} OR ${STALE})::int AS attention
       FROM deals t`,
  )
  return rows[0]
}

export function dealRoutes(route, pool) {
  route('GET', /^\/deals$/, async (req, res, who) => {
    const params = searchParams(req)
    const view = params.get('view') ?? 'open'
    if (!['open', 'won', 'lost'].includes(view)) throw new HttpError(400, 'view: expected open, won or lost.')
    const q = queryText(req)
    const owner = ownerClause(params.get('owner'), who, 4)
    const where = `t.stage = ANY($1) AND ${owner.sql}
      AND ($2 = '' OR t.title ILIKE $3 OR coalesce(c.name, t.customer) ILIKE $3 OR t.contact_name ILIKE $3)`
    const args = [view === 'open' ? OPEN : [view], q, likePattern(q), ...owner.params]
    const { rows: deals } = await pool.query(
      `SELECT ${COLUMNS} FROM ${FROM} WHERE ${where}
        ORDER BY t.closed_at DESC NULLS FIRST, t.last_activity_at DESC, t.id DESC LIMIT ${LIST_LIMIT}`,
      args,
    )
    // Summed here rather than from the rows sent, which stop at a limit. Per
    // currency, because adding euros to dollars is not a number.
    const { rows: totals } = await pool.query(
      `SELECT t.stage, t.currency, count(*)::int AS count, sum(t.value)::float8 AS value,
              round(sum(t.value) * ${sqlCase('t.stage', (s) => s.probability)} / 100, 2)::float8 AS weighted
         FROM ${FROM} WHERE ${where} GROUP BY t.stage, t.currency ORDER BY sum(t.value) DESC`,
      args,
    )
    const { rows, more } = fit(deals, LIST_BYTES)
    send(res, 200, { deals: rows, more: more || deals.length === LIST_LIMIT, totals, currency: await usualCurrency(pool) })
  })

  route('POST', /^\/deals$/, async (req, res, who) => {
    const body = await readJson(req)
    const id = await tx(pool, async (db) => {
      await rememberPerson(db, who)
      const from = await customerFrom(db, body)
      if (!from.customer) throw new HttpError(400, 'Say who this is from.')
      const owner = await ownerFrom(db, body)
      const id = await insert(db, 'deals', {
        ...fieldsFrom({ title: undefined, ...body }),
        ...from,
        currency: currencyOf(body) ?? (await usualCurrency(db)),
        owner_sub: owner?.sub ?? null,
        created_by: who.sub,
      })
      await addEvent(db, 'deals', id, who, 'change', owner ? `Added, for ${owner.display_name}` : 'Added')
      return id
    })
    send(res, 201, await dealDetail(pool, id, who))
  })

  route('GET', /^\/deals\/([^/]+)$/, async (req, res, who, [id]) => send(res, 200, await dealDetail(pool, id, who)))

  route('PATCH', /^\/deals\/([^/]+)$/, async (req, res, who, [id]) => {
    const body = await readJson(req)
    const version = versionOf(body)
    await tx(pool, async (db) => {
      await rememberPerson(db, who)
      const row = await lockVersion(db, 'deals', id, version, 'deal')
      const changes = { ...fieldsFrom(body), ...(await customerFrom(db, body)) }
      if ('customer' in changes && !changes.customer) throw new HttpError(400, 'Say who this is from.')
      const currency = currencyOf(body)
      if (currency) changes.currency = currency
      const said = []

      if (('value' in changes && changes.value !== Number(row.value)) || (currency && currency !== row.currency)) {
        said.push(`Value ${Number(row.value)} ${row.currency} → ${changes.value ?? Number(row.value)} ${currency ?? row.currency}`)
      }
      if ('owner_sub' in body) {
        const owner = await ownerFrom(db, body)
        changes.owner_sub = owner?.sub ?? null
        if (changes.owner_sub !== row.owner_sub) said.push(owner ? `Assigned to ${owner.display_name}` : 'Unassigned')
      }
      const stage = 'stage' in body ? choice(body, 'stage', STAGES, { label: 'Stage' }) : row.stage
      if (stage !== row.stage) {
        Object.assign(changes, {
          stage,
          stage_changed_at: new Date(),
          closed_at: STAGES[stage].open ? null : new Date(),
          lost_reason: null,
          lost_note: null,
        })
        let line = `${STAGES[row.stage].label} → ${STAGES[stage].label}`
        if (stage === 'lost') {
          changes.lost_reason = choice(body, 'lost_reason', LOST_REASONS, { label: 'Why it was lost' })
          changes.lost_note = text(body, 'lost_note', { max: 1000, label: 'Note' })
          line += `: ${LOST_REASONS[changes.lost_reason]}${changes.lost_note ? `. ${changes.lost_note}` : ''}`
        }
        // Whoever first moves a lead on has taken it, unless they said otherwise.
        if (!row.owner_sub && !('owner_sub' in body)) {
          changes.owner_sub = who.sub
          line += `, taken by ${who.displayName}`
        }
        said.unshift(line)
      }
      await update(db, 'deals', row.id, { ...changes, last_activity_at: new Date() })
      for (const line of said) await addEvent(db, 'deals', row.id, who, 'change', line)
    })
    send(res, 200, await dealDetail(pool, id, who))
  })

  route('POST', /^\/deals\/([^/]+)\/comments$/, async (req, res, who, [id]) => {
    const comment = text(await readJson(req), 'body', { max: 4000, required: true, label: 'Comment' })
    await tx(pool, async (db) => {
      const row = await lockVersion(db, 'deals', id, undefined, 'deal')
      await addEvent(db, 'deals', row.id, who, 'comment', comment)
      await db.query('UPDATE deals SET last_activity_at = now() WHERE id = $1', [row.id])
    })
    send(res, 201, await dealDetail(pool, id, who))
  })

  route('POST', /^\/deals\/([^/]+)\/company$/, async (req, res, who, [id]) => {
    await tx(pool, async (db) => adoptCompany(db, 'deals', await lockVersion(db, 'deals', id, undefined, 'deal'), who))
    send(res, 200, await dealDetail(pool, id, who))
  })

  route('DELETE', /^\/deals\/([^/]+)$/, async (req, res, who, [id]) => {
    await tx(pool, async (db) => {
      const row = await lockVersion(db, 'deals', id, undefined, 'deal')
      if (!mayDelete(who, row.created_by)) throw new HttpError(403, 'Only whoever added a deal, or an admin, can delete it.')
      await db.query('DELETE FROM deals WHERE id = $1', [row.id])
    })
    send(res, 200, { ok: true })
  })
}

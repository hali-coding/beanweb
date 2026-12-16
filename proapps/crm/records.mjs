import { HttpError, idOf, text } from './http.mjs'

/**
 * What a deal and a complaint have in common: someone outside the company they
 * are from, someone inside who owns them, and a timeline.
 *
 * `table` is always one of this file's own two names, never anything from a
 * request.
 */
const COLUMN = { deals: 'deal_id', complaints: 'complaint_id' }

/** How much of a timeline is sent. The bridge refuses an answer over 1 MiB. */
const TIMELINE_ROWS = 200
const TIMELINE_CHARS = 300_000

export const mayDelete = (who, createdBy) => who.admin || who.sub === createdBy

/* --- people ---------------------------------------------------------------- */

/** Remember who this is, so a colleague can assign something to them. */
export async function rememberPerson(db, who) {
  await db.query(
    `INSERT INTO people (sub, display_name) VALUES ($1, $2)
     ON CONFLICT (sub) DO UPDATE SET display_name = EXCLUDED.display_name, last_seen = now()`,
    [who.sub, who.displayName],
  )
}

/** The person an `owner_sub` in a body names; null for nobody. */
export async function ownerFrom(db, body) {
  const sub = text(body, 'owner_sub', { max: 500 })
  if (!sub) return null
  const { rows } = await db.query('SELECT sub, display_name FROM people WHERE sub = $1', [sub])
  if (!rows[0]) throw new HttpError(400, 'That person has not opened the CRM yet, so nothing can be assigned to them.')
  return rows[0]
}

/* --- who it is from --------------------------------------------------------- */

const CUSTOMER = {
  customer: { max: 200, label: 'Customer' },
  contact_name: { max: 200, label: 'Contact name' },
  contact_email: { max: 320, label: 'Email' },
  contact_phone: { max: 50, label: 'Phone' },
}

/** The customer columns a body sets, as `{ column: value }`. A linked company wins over a typed name. */
export async function customerFrom(db, body) {
  const out = {}
  for (const [field, rule] of Object.entries(CUSTOMER)) {
    if (field in body) out[field] = text(body, field, rule)
  }
  if (body.company_id !== undefined) {
    out.company_id = null
    if (body.company_id !== null && body.company_id !== '') {
      const { rows } = await db.query('SELECT id, name FROM companies WHERE id = $1', [idOf(body.company_id)])
      if (!rows[0]) throw new HttpError(404, 'That company is not in the CRM.')
      out.company_id = rows[0].id
      out.customer = rows[0].name
    }
  }
  return out
}

/**
 * Put who a deal or complaint is from into the companies list, and link it.
 * A company that is already there under that name is linked, not duplicated,
 * and the contact is added unless they are there too.
 *
 * Looking and adding are two steps, so two people doing this for one company at
 * once take turns: the second then finds what the first has added.
 */
export async function adoptCompany(db, table, row, who) {
  if (row.company_id) throw new HttpError(409, 'This is already linked to a company.')
  if (!row.customer) throw new HttpError(400, 'Say who this is from first.')
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':adopt:' || lower($1), 0))`, [row.customer])
  const { rows: existing } = await db.query(
    'SELECT id, name FROM companies WHERE lower(name) = lower($1) ORDER BY id LIMIT 1',
    [row.customer],
  )
  const company =
    existing[0] ??
    (await db.query('INSERT INTO companies (name, created_by) VALUES ($1, $2) RETURNING id, name', [row.customer, who.sub]))
      .rows[0]
  if (row.contact_name) {
    await db.query(
      `INSERT INTO contacts (company_id, name, email, phone, created_by)
       SELECT $1, $2, $3, $4, $5
        WHERE NOT EXISTS (SELECT 1 FROM contacts WHERE company_id = $1 AND lower(name) = lower($2))`,
      [company.id, row.contact_name, row.contact_email, row.contact_phone, who.sub],
    )
  }
  await db.query(
    `UPDATE ${table} SET company_id = $2, customer = $3, version = version + 1, updated_at = now() WHERE id = $1`,
    [row.id, company.id, company.name],
  )
  await addEvent(db, table, row.id, who, 'change', `Linked to ${company.name}`)
  return company
}

/* --- the timeline ----------------------------------------------------------- */

export async function addEvent(db, table, id, who, kind, body) {
  await db.query(
    `INSERT INTO events (${COLUMN[table]}, kind, body, author_sub, author_name) VALUES ($1, $2, $3, $4, $5)`,
    [id, kind, body.slice(0, 4000), who.sub, who.displayName],
  )
}

/** Newest first, as much of it as fits in one answer. */
export async function timeline(db, table, id) {
  const { rows } = await db.query(
    `SELECT id, kind, body, author_name, created_at FROM (
       SELECT *, sum(length(body)) OVER (ORDER BY id DESC) AS running
         FROM events WHERE ${COLUMN[table]} = $1 ORDER BY id DESC LIMIT ${TIMELINE_ROWS}
     ) e WHERE running <= ${TIMELINE_CHARS} ORDER BY id DESC`,
    [id],
  )
  return rows
}

/* --- editing ------------------------------------------------------------------ */

/** The row, locked, if it is still the version the edit was based on. */
export async function lockVersion(db, table, id, version, what) {
  const { rows } = await db.query(`SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [idOf(id)])
  if (!rows[0]) throw new HttpError(404, `That ${what} is not in the CRM.`)
  if (version !== undefined && rows[0].version !== version) {
    throw new HttpError(409, `Someone else changed this ${what} while you had it open.`)
  }
  return rows[0]
}

/** Write `changes` (column -> value; the columns are the caller's own names). */
export async function update(db, table, id, changes) {
  const cols = Object.keys(changes)
  const sets = cols.map((c, i) => `${c} = $${i + 2}`)
  await db.query(
    `UPDATE ${table} SET ${[...sets, 'version = version + 1', 'updated_at = now()'].join(', ')} WHERE id = $1`,
    [id, ...cols.map((c) => changes[c])],
  )
}

export async function insert(db, table, values) {
  const cols = Object.keys(values)
  const { rows } = await db.query(
    `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    cols.map((c) => values[c]),
  )
  return rows[0].id
}

/** `?owner=`: `me`, `none`, or everyone. `n` is the next free parameter. */
export function ownerClause(value, who, n) {
  if (value === 'me') return { sql: `t.owner_sub = $${n}`, params: [who.sub] }
  if (value === 'none') return { sql: 't.owner_sub IS NULL', params: [] }
  return { sql: 'true', params: [] }
}

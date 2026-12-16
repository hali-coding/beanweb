import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { createApp } from '../app.mjs'
import { createPool, migrate, migrationFiles, pending, schemaVersionOf } from '../db.mjs'
import { signIdentity, verifyIdentity } from '../identity.mjs'

/**
 * Mini CRM against a real Postgres (TEST_DATABASE_URL, as proserver/'s suite),
 * in a schema of its own -- which is exactly how it runs when deployed.
 */

const DB = process.env.TEST_DATABASE_URL
const needsDb = DB ? {} : { skip: 'TEST_DATABASE_URL is not set' }
const SECRET = 'g'.repeat(43)
const APP = 'com.halicode.crm'

const who = (over = {}) => ({
  app: APP,
  sub: 'local:ada',
  name: 'ada',
  displayName: 'Ada Lovelace',
  groups: ['sales'],
  admin: false,
  iat: Math.floor(Date.now() / 1000),
  ...over,
})

describe('verifyIdentity', () => {
  test('accepts what the gateway signed, for this app, recently', () => {
    const id = verifyIdentity(signIdentity(SECRET, who()), { secret: SECRET, appId: APP })
    assert.deepEqual(id, { sub: 'local:ada', name: 'ada', displayName: 'Ada Lovelace', groups: ['sales'], admin: false })
  })

  test('refuses a forged, foreign, stale or mangled header', () => {
    const check = (h) => verifyIdentity(h, { secret: SECRET, appId: APP })
    assert.equal(check(signIdentity('another secret entirely, 32+ chars', who())), null)
    assert.equal(check(signIdentity(SECRET, who({ app: 'com.halicode.other' }))), null)
    assert.equal(check(signIdentity(SECRET, who({ iat: Math.floor(Date.now() / 1000) - 120 }))), null)
    assert.equal(check(signIdentity(SECRET, who({ sub: 42 }))), null)
    const good = signIdentity(SECRET, who())
    assert.equal(check(good.replace(/^./, 'x')), null)
    assert.equal(check(`${good}.extra`), null)
    assert.equal(check(undefined), null)
    assert.equal(verifyIdentity(good, { secret: '', appId: APP }), null)
  })
})

describe('Mini CRM', needsDb, () => {
  const schema = `app_t${randomBytes(5).toString('hex')}`
  let pool, server, base

  const call = async (method, path, body, identity = who()) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(identity ? { 'X-BeanWeb-Identity': signIdentity(SECRET, identity) } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, body: await res.json() }
  }

  before(async () => {
    const admin = new pg.Client({ connectionString: DB })
    await admin.connect()
    await admin.query(`CREATE SCHEMA ${schema}`)
    await admin.end()
    pool = createPool(DB, schema)
  })
  after(async () => {
    server?.close()
    await pool.query(`DROP SCHEMA ${schema} CASCADE`)
    await pool.end()
  })

  test('migrates its own schema, once, and knows its schema version', async () => {
    assert.deepEqual(await pending(pool), migrationFiles())
    assert.deepEqual(await migrate(pool), [
      '001_companies_contacts.sql',
      '002_notes.sql',
      '003_deals.sql',
      '004_complaints.sql',
    ])
    assert.deepEqual(await migrate(pool), [])
    assert.deepEqual(await pending(pool), [])
    assert.equal(schemaVersionOf(migrationFiles()), 4)
    const { rows } = await pool.query(`SELECT table_schema FROM information_schema.tables WHERE table_name = 'notes'`)
    assert.deepEqual(rows.map((r) => r.table_schema), [schema])

    server = createServer(createApp({ pool, secret: SECRET, appId: APP, version: '1.0.0', schemaVersion: 4 }))
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${server.address().port}`
  })

  test('answers health without an identity, and nothing else', async () => {
    assert.deepEqual((await call('GET', '/health', null, null)).body, { ok: true, version: '1.0.0', schemaVersion: 4 })
    assert.equal((await call('GET', '/companies', null, null)).status, 401)
    assert.equal((await call('GET', '/companies', null, who({ app: 'com.other' }))).status, 401)
  })

  test('keeps companies, contacts and notes, stamped with who added them', async () => {
    const created = await call('POST', '/companies', { name: '  Acme Beans  ', website: 'https://acme.example', created_by: 'forged' })
    assert.equal(created.status, 201)
    assert.equal(created.body.company.name, 'Acme Beans')
    assert.equal(created.body.company.created_by, 'local:ada', 'who comes from the identity, never the body')
    const id = created.body.company.id

    assert.equal((await call('POST', `/companies/${id}/contacts`, { name: 'Grace', email: 'grace@acme.example' })).status, 201)
    const note = await call('POST', `/companies/${id}/notes`, { body: 'Wants 40 kg a month.' })
    assert.equal(note.body.note.author_name, 'Ada Lovelace')

    const list = await call('GET', '/companies?q=acme')
    assert.equal(list.body.companies.length, 1)
    assert.equal(list.body.companies[0].contacts, 1)

    const detail = await call('GET', `/companies/${id}`, null, who({ sub: 'local:bob', name: 'bob', displayName: 'Bob' }))
    assert.equal(detail.body.contacts[0].name, 'Grace')
    assert.equal(detail.body.notes[0].body, 'Wants 40 kg a month.')
    assert.equal(detail.body.notes[0].mayDelete, false, "Bob did not write Ada's note")
  })

  test('lets only the author or an admin delete', async () => {
    const id = (await call('POST', '/companies', { name: 'Delete Me' })).body.company.id
    const noteId = (await call('POST', `/companies/${id}/notes`, { body: 'hello' })).body.note.id
    const bob = who({ sub: 'local:bob', name: 'bob' })
    assert.equal((await call('DELETE', `/notes/${noteId}`, null, bob)).status, 403)
    assert.equal((await call('DELETE', `/companies/${id}`, null, bob)).status, 403)
    assert.equal((await call('DELETE', `/notes/${noteId}`, null, who({ sub: 'local:root', admin: true }))).status, 200)
    assert.equal((await call('DELETE', `/companies/${id}`)).status, 200)
    assert.equal((await call('GET', `/companies/${id}`)).status, 404)
  })

  test('refuses bad input with a sentence', async () => {
    const empty = await call('POST', '/companies', { name: '   ' })
    assert.equal(empty.status, 400)
    assert.match(empty.body.error, /name is required/)
    assert.equal((await call('POST', '/companies', { name: 'x'.repeat(201) })).status, 400)
    assert.equal((await call('POST', '/companies/999999/notes', { body: 'x' })).status, 404)
    assert.equal((await call('GET', '/companies/abc')).status, 404)
    assert.equal((await call('PUT', '/companies')).status, 405)
  })

  /* --- people --------------------------------------------------------------- */

  const bob = (over = {}) => who({ sub: 'local:bob', name: 'bob', displayName: 'Bob', ...over })
  const root = () => who({ sub: 'local:root', name: 'root', displayName: 'Root', admin: true })
  const sql = (q, args) => pool.query(q, args).then((r) => r.rows)

  test('remembers who has opened it, so work can go to a colleague', async () => {
    const lead = { title: 'For someone unknown', customer: 'X', owner_sub: 'local:bob' }
    const early = await call('POST', '/deals', lead)
    assert.equal(early.status, 400)
    assert.match(early.body.error, /has not opened the CRM/)
    await call('GET', '/me', null, bob())
    await call('GET', '/me', null, bob({ displayName: 'Bob B.' }))
    const { body } = await call('GET', '/people')
    assert.deepEqual(body.people.find((p) => p.sub === 'local:bob'), { sub: 'local:bob', display_name: 'Bob B.' })
    await call('GET', '/me', null, bob())
  })

  /* --- deals ------------------------------------------------------------------ */

  const addDeal = async (over = {}) =>
    (await call('POST', '/deals', { title: '40 kg a month', customer: 'Bean There', value: 1200, currency: 'EUR', ...over })).body.deal

  test('takes a lead from incoming to won, and says what happened', async () => {
    const lead = await addDeal({ contact_name: 'Grace', contact_email: 'grace@there.example', expected_close: '2027-03-01' })
    assert.equal(lead.stage, 'incoming')
    assert.equal(lead.owner_sub, null)
    assert.equal(lead.value, 1200)
    assert.equal(lead.expected_close, '2027-03-01', 'a day is a day in every time zone')

    const moved = await call('PATCH', `/deals/${lead.id}`, { version: lead.version, stage: 'qualified' }, bob())
    assert.equal(moved.body.deal.owner_name, 'Bob', 'whoever first moves a lead has taken it')

    const won = await call('PATCH', `/deals/${lead.id}`, { version: moved.body.deal.version, stage: 'won', value: 1500 })
    assert.ok(won.body.deal.closed_at)
    assert.equal(won.body.deal.owner_name, 'Bob')
    assert.deepEqual(
      won.body.events.map((e) => [e.author_name, e.body]),
      [
        ['Ada Lovelace', 'Value 1200 EUR → 1500 EUR'],
        ['Ada Lovelace', 'Qualified → Won'],
        ['Bob', 'Incoming → Qualified, taken by Bob'],
        ['Ada Lovelace', 'Added'],
      ],
    )
    const open = await call('GET', '/deals')
    assert.ok(!open.body.deals.some((d) => d.id === lead.id))
    assert.ok((await call('GET', '/deals?view=won')).body.deals.some((d) => d.id === lead.id))
  })

  test('will not lose a deal without a reason, nor forget it on reopening', async () => {
    const deal = await addDeal()
    const bare = await call('PATCH', `/deals/${deal.id}`, { version: 1, stage: 'lost' })
    assert.equal(bare.status, 400)
    assert.match(bare.body.error, /Why it was lost is required/)
    assert.equal((await call('PATCH', `/deals/${deal.id}`, { version: 1, stage: 'lost', lost_reason: 'toString' })).status, 400)
    const lost = await call('PATCH', `/deals/${deal.id}`, { version: 1, stage: 'lost', lost_reason: 'price', lost_note: 'Wanted 900' })
    assert.equal(lost.body.deal.lost_reason, 'price')
    const back = await call('PATCH', `/deals/${deal.id}`, { version: lost.body.deal.version, stage: 'proposal' })
    assert.equal(back.body.deal.lost_reason, null)
    assert.equal(back.body.deal.closed_at, null)
    assert.ok(back.body.events.some((e) => /→ Lost: Price\. Wanted 900/.test(e.body)))
  })

  test('refuses an edit based on an old version, and changes nothing', async () => {
    const deal = await addDeal()
    assert.equal((await call('PATCH', `/deals/${deal.id}`, { version: 1, title: 'Mine' })).status, 200)
    const stale = await call('PATCH', `/deals/${deal.id}`, { version: 1, title: 'Theirs', stage: 'won' }, bob())
    assert.equal(stale.status, 409)
    const now = (await call('GET', `/deals/${deal.id}`)).body.deal
    assert.deepEqual([now.title, now.stage], ['Mine', 'incoming'])
    assert.equal((await call('PATCH', `/deals/${deal.id}`, { title: 'No version' })).status, 400)
  })

  test('adds up the pipeline per currency, weighted by stage', async () => {
    await pool.query('DELETE FROM deals')
    await addDeal({ value: 1000 })
    const b = await addDeal({ value: '2000.50' })
    await addDeal({ value: 300, currency: 'usd' })
    await call('PATCH', `/deals/${b.id}`, { version: 1, stage: 'proposal' })
    const { totals, currency } = (await call('GET', '/deals')).body
    const row = (stage, c) => totals.find((t) => t.stage === stage && t.currency === c)
    assert.deepEqual(row('incoming', 'EUR'), { stage: 'incoming', currency: 'EUR', count: 1, value: 1000, weighted: 100 })
    assert.equal(row('proposal', 'EUR').weighted, 1000.25)
    assert.equal(row('incoming', 'USD').value, 300)
    assert.equal(currency, 'EUR', 'the next deal is offered the currency most are in')
    assert.equal((await call('GET', '/deals?owner=me')).body.deals.length, 1)
    assert.equal((await call('GET', '/deals?owner=none')).body.deals.length, 2)
    assert.equal((await call('GET', '/deals?q=%25')).body.deals.length, 0, 'a % is a %')
    assert.equal((await call('GET', '/deals?q=bean')).body.deals.length, 3)
  })

  test('says which deals have gone quiet or missed their next step', async () => {
    await pool.query('DELETE FROM deals')
    const quiet = await addDeal({ title: 'Quiet' })
    const late = await addDeal({ title: 'Late', next_step: 'Call', next_step_due: '2020-01-01' })
    await addDeal({ title: 'Fine' })
    await pool.query(`UPDATE deals SET last_activity_at = now() - interval '4 days' WHERE id = $1`, [quiet.id])
    const { deals } = (await call('GET', '/deals')).body
    const flags = Object.fromEntries(deals.map((d) => [d.title, [d.stale, d.next_overdue]]))
    assert.deepEqual(flags, { Quiet: [true, false], Late: [false, true], Fine: [false, false] })
    assert.deepEqual((await call('GET', '/summary')).body.deals, { unclaimed: 3, attention: 2 })
    await call('POST', `/deals/${quiet.id}/comments`, { body: 'Rang them.' })
    assert.equal((await call('GET', `/deals/${quiet.id}`)).body.deal.stale, false, 'a comment is activity')
    assert.equal(late.next_step_due, '2020-01-01')
  })

  test('turns a lead into a company and a contact, once', async () => {
    const deal = await addDeal({ customer: 'Roast Co', contact_name: 'Lin', contact_phone: '555' })
    await pool.query(`UPDATE deals SET last_activity_at = now() - interval '9 days' WHERE id = $1`, [deal.id])
    const linked = (await call('POST', `/deals/${deal.id}/company`)).body.deal
    assert.equal(linked.stale, false, 'adding it is something happening to it')
    assert.ok(linked.company_id)
    assert.equal((await call('POST', `/deals/${deal.id}/company`)).status, 409)
    const again = await addDeal({ customer: 'roast co', contact_name: 'lin' })
    const second = (await call('POST', `/deals/${again.id}/company`)).body.deal
    assert.equal(second.company_id, linked.company_id, 'the same name is the same company')
    const company = (await call('GET', `/companies/${linked.company_id}`)).body
    assert.deepEqual(company.contacts.map((c) => [c.name, c.phone]), [['Lin', '555']])
    assert.equal(company.deals.length, 2)
  })

  test('makes one company when several people add it at the same moment', async () => {
    const deals = []
    for (let i = 0; i < 3; i++) deals.push(await addDeal({ customer: i % 2 ? 'Rush Ltd' : 'RUSH LTD', contact_name: 'Kim' }))
    // Nobody can add a company until all of them have looked for it. As three
    // people: one person's own requests already queue, on their row in `people`.
    const gate = await pool.connect()
    await gate.query('BEGIN; LOCK TABLE companies IN SHARE MODE')
    const adopting = Promise.all(
      deals.map((d, i) => call('POST', `/deals/${d.id}/company`, undefined, who({ sub: `local:rush${i}`, displayName: `Rush ${i}` }))),
    )
    await new Promise((done) => setTimeout(done, 400))
    await gate.query('COMMIT')
    gate.release()
    const made = await adopting
    assert.deepEqual(made.map((r) => r.status), [200, 200, 200])
    assert.equal(new Set(made.map((r) => r.body.deal.company_id)).size, 1)
    const { body } = await call('GET', `/companies/${made[0].body.deal.company_id}`)
    assert.equal(body.contacts.length, 1)
  })

  test('keeps deals and complaints when their company goes, under its last name', async () => {
    const { company } = (await call('POST', '/companies', { name: 'Old Name' })).body
    const deal = await addDeal({ company_id: company.id })
    const complaint = (await call('POST', '/complaints', { subject: 'Cold', company_id: company.id })).body.complaint
    assert.equal(deal.customer, 'Old Name')
    await call('PATCH', `/companies/${company.id}`, { name: 'New Name' })
    assert.equal((await call('GET', `/deals/${deal.id}`)).body.deal.customer, 'New Name')
    assert.equal((await call('DELETE', `/companies/${company.id}`)).status, 200)
    const left = (await call('GET', `/deals/${deal.id}`)).body.deal
    assert.deepEqual([left.company_id, left.customer], [null, 'New Name'])
    assert.equal((await call('GET', `/complaints/${complaint.id}`)).body.complaint.customer, 'New Name')
    // Someone who had either open before is looking at what is no longer so.
    assert.equal((await call('PATCH', `/deals/${deal.id}`, { version: deal.version, title: 'x' })).status, 409)
    assert.equal((await call('PATCH', `/complaints/${complaint.id}`, { version: complaint.version, subject: 'x' })).status, 409)
  })

  test('lets only its creator or an admin delete a deal', async () => {
    const deal = await addDeal()
    assert.equal((await call('DELETE', `/deals/${deal.id}`, null, bob())).status, 403)
    assert.equal((await call('DELETE', `/deals/${deal.id}`)).status, 200)
    assert.equal((await call('GET', `/deals/${deal.id}`)).status, 404)
    assert.deepEqual(await sql('SELECT 1 FROM events WHERE deal_id = $1', [deal.id]), [])
  })

  test('refuses a deal that does not make sense', async () => {
    const bad = async (over) => (await call('POST', '/deals', { title: 'T', customer: 'C', ...over })).status
    assert.equal(await bad({}), 201)
    for (const over of [
      { title: '' }, { customer: ' ' }, { value: -1 }, { value: 'lots' }, { value: 1e12 }, { value: 999999999999.999 }, { currency: 'EURO' },
      { currency: '€€€' }, { source: 'nowhere' }, { expected_close: '2027-02-30' }, { expected_close: 'soon' },
      { title: 'a\0b' },
    ]) {
      assert.equal(await bad(over), 400, JSON.stringify(over))
    }
    assert.equal(await bad({ company_id: 999999 }), 404)
    assert.equal((await call('GET', '/deals?view=everything')).status, 400)
    assert.equal((await call('GET', '/deals/%zz')).status, 400)
  })

  /* --- complaints -------------------------------------------------------------- */

  const addComplaint = async (over = {}) =>
    (await call('POST', '/complaints', { subject: 'Stale beans', customer: 'Bean There', category: 'product', ...over })).body.complaint
  const days = (from, to) => (new Date(to) - new Date(from)) / 864e5

  test('takes a complaint from received to closed, and back', async () => {
    const c = await addComplaint({ priority: 'high', wanted: 'A refund' })
    assert.equal(c.status, 'new')
    assert.equal(Math.round(days(c.created_at, c.ack_due_at)), 1)
    assert.equal(Math.round(days(c.created_at, c.due_at)), 5)
    const step = async (version, over, as = bob()) => call('PATCH', `/complaints/${c.id}`, { version, ...over }, as)

    assert.equal((await step(1, { status: 'closed' })).status, 409, 'closed only follows resolved')
    const ack = (await step(1, { status: 'acknowledged' })).body.complaint
    assert.ok(ack.acknowledged_at)
    assert.equal(ack.owner_name, 'Bob')

    const bare = await step(2, { status: 'resolved' })
    assert.equal(bare.status, 400)
    assert.match(bare.body.error, /What was done is required/)
    const done = (await step(2, { status: 'resolved', resolution: 'Refunded.', root_cause: 'Old stock' })).body.complaint
    assert.deepEqual([done.resolution, done.root_cause, done.next], ['Refunded.', 'Old stock', ['closed', 'investigating']])
    assert.equal((await step(3, { status: 'closed' })).body.complaint.status, 'closed')

    assert.equal((await step(4, { status: 'investigating' })).status, 400, 'reopening takes a reason')
    const back = (await step(4, { status: 'investigating', reason: 'It happened again' })).body
    assert.deepEqual([back.complaint.reopened, back.complaint.resolution, back.complaint.closed_at], [1, null, null])
    assert.ok(back.events.some((e) => e.body === 'What was done: Refunded.'), 'the first answer is still on record')
  })

  test('knows what is late, and moves the deadline with the priority', async () => {
    await pool.query('DELETE FROM complaints')
    const unread = await addComplaint({ subject: 'Unread', priority: 'low' })
    const slow = await addComplaint({ subject: 'Slow' })
    await addComplaint({ subject: 'Fresh' })
    await call('PATCH', `/complaints/${slow.id}`, { version: 1, status: 'acknowledged' })
    // Three days in: the low one was never acknowledged; the other was, and has a week left.
    await pool.query(
      `UPDATE complaints SET created_at = created_at - interval '3 days', ack_due_at = ack_due_at - interval '3 days',
              due_at = due_at - interval '3 days' WHERE subject <> 'Fresh'`,
    )
    const list = (await call('GET', '/complaints')).body.complaints
    assert.deepEqual(list.map((c) => [c.subject, c.overdue]), [['Unread', true], ['Fresh', false], ['Slow', false]])

    const urgent = (await call('PATCH', `/complaints/${slow.id}`, { version: 2, priority: 'urgent' })).body.complaint
    assert.equal(Math.round(days(urgent.created_at, urgent.due_at)), 2, 'counted from when it came in')
    assert.equal(urgent.overdue, true)
    const { complaints } = (await call('GET', '/summary')).body
    assert.deepEqual(complaints, { open: 3, overdue: 2, unassigned: 2, recent: [{ category: 'product', count: 3 }] })
    assert.equal((await call('GET', `/complaints?q=%23${unread.id}`)).body.complaints[0].subject, 'Unread')
  })

  test('lets only an admin delete a complaint, even its author', async () => {
    const c = await addComplaint()
    assert.equal(c.mayDelete, false)
    assert.equal((await call('DELETE', `/complaints/${c.id}`)).status, 403)
    assert.equal((await call('DELETE', `/complaints/${c.id}`, null, root())).status, 200)
  })

  /* --- the edges of an answer ----------------------------------------------------- */

  test('keeps every answer under what the bridge will carry', async () => {
    const { company } = (await call('POST', '/companies', { name: 'Talkative' })).body
    const deal = await addDeal()
    await pool.query(
      `INSERT INTO notes (company_id, body, author_sub, author_name) SELECT $1, repeat('"', 10000), 'a', 'A' FROM generate_series(1, 200)`,
      [company.id],
    )
    await pool.query(
      `INSERT INTO events (deal_id, kind, body, author_sub, author_name) SELECT $1, 'comment', repeat('"', 4000), 'a', 'A' FROM generate_series(1, 300)`,
      [deal.id],
    )
    const q = `repeat('"', 200)`
    await pool.query(
      `INSERT INTO contacts (company_id, name, title, email, phone, created_by)
       SELECT $1, ${q}, ${q}, repeat('"', 320), repeat('"', 50), 'a' FROM generate_series(1, 1500)`,
      [company.id],
    )
    await pool.query(
      `INSERT INTO deals (title, company_id, customer, contact_name, next_step, created_by, currency)
       SELECT ${q}, $1, ${q}, ${q}, ${q}, 'a', 'EUR' FROM generate_series(1, 600)`,
      [company.id],
    )
    const { contacts, totals } = (await call('GET', `/companies/${company.id}`)).body
    assert.ok(contacts.length > 100 && contacts.length < 1500)
    assert.deepEqual([totals.contacts, totals.deals, totals.notes], [1500, 600, 200])
    const list = await call('GET', '/deals')
    assert.equal(list.body.more, true)
    assert.ok(JSON.stringify(list.body).length < 1024 * 1024)
    // What counts is bytes: an emoji is two characters here, one in Postgres, and four bytes.
    const loud = await addDeal()
    await pool.query(
      `INSERT INTO events (deal_id, kind, body, author_sub, author_name) SELECT $1, 'comment', repeat('☕🫘', 2000), 'a', 'A' FROM generate_series(1, 200)`,
      [loud.id],
    )
    await pool.query(`INSERT INTO companies (name, website, created_by) SELECT repeat('豆', 200), repeat('豆', 500), 'a' FROM generate_series(1, 500)`)
    const size = async (path) => Buffer.byteLength(JSON.stringify((await call('GET', path)).body))
    for (const path of [`/deals/${loud.id}`, '/companies', '/deals']) assert.ok((await size(path)) < 1024 * 1024, path)
    assert.equal((await call('GET', '/companies')).body.more, true)
    for (const path of [`/companies/${company.id}`, `/deals/${deal.id}`]) {
      const { body } = await call('GET', path)
      assert.ok(Buffer.byteLength(JSON.stringify(body)) < 1024 * 1024, path)
      assert.ok((body.notes ?? body.events).length > 20, path)
    }
  })

  test('answers a body that is too big rather than hanging up', async () => {
    const { company } = (await call('POST', '/companies', { name: 'Big' })).body
    assert.equal((await call('POST', `/companies/${company.id}/notes`, { body: 'x'.repeat(70 * 1024) })).status, 413)
  })

  test('edits a contact, and will not blank a name', async () => {
    const { company } = (await call('POST', '/companies', { name: 'Edits' })).body
    const { contact } = (await call('POST', `/companies/${company.id}/contacts`, { name: 'Gerace', phone: '1' })).body
    const fixed = (await call('PATCH', `/contacts/${contact.id}`, { name: 'Grace', phone: '' })).body.contact
    assert.deepEqual([fixed.name, fixed.phone], ['Grace', null])
    assert.equal((await call('PATCH', `/contacts/${contact.id}`, { name: ' ' })).status, 400)
    assert.equal((await call('PATCH', `/companies/${company.id}`, { name: ' ' })).status, 400)
  })

  test('leaves version 1.0 able to run against this schema', async () => {
    // What 1.0 does that could trip over a table it has never heard of.
    const { company } = (await call('POST', '/companies', { name: 'From before' })).body
    await addDeal({ company_id: company.id })
    await pool.query('DELETE FROM companies WHERE id = $1', [company.id])
  })
})

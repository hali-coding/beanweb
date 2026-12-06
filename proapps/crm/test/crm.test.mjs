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
    assert.deepEqual(await migrate(pool), ['001_companies_contacts.sql', '002_notes.sql'])
    assert.deepEqual(await migrate(pool), [])
    assert.deepEqual(await pending(pool), [])
    assert.equal(schemaVersionOf(migrationFiles()), 2)
    const { rows } = await pool.query(`SELECT table_schema FROM information_schema.tables WHERE table_name = 'notes'`)
    assert.deepEqual(rows.map((r) => r.table_schema), [schema])

    server = createServer(createApp({ pool, secret: SECRET, appId: APP, version: '1.0.0', schemaVersion: 2 }))
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${server.address().port}`
  })

  test('answers health without an identity, and nothing else', async () => {
    assert.deepEqual((await call('GET', '/health', null, null)).body, { ok: true, version: '1.0.0', schemaVersion: 2 })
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
})

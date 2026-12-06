import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { provision, snapshot } from '../database.mjs'
import { createStore } from '../store.mjs'

/**
 * Provisioning against a real Postgres (TEST_DATABASE_URL, the owner account,
 * as proserver/'s suite uses). What has to hold: an app's role owns its schema
 * and can do nothing outside it -- not read the Pro server's tables, not read
 * another app's.
 */

const DB = process.env.TEST_DATABASE_URL
const needsDb = DB ? {} : { skip: 'TEST_DATABASE_URL is not set' }
// pg_dump refuses a server newer than itself, and a CI runner's client can
// lag the postgres:17 service; the image the deployer ships carries client 17.
let pgDumpMajor = 0
try {
  pgDumpMajor = Number(/(\d+)/.exec(execFileSync('pg_dump', ['--version']).toString())?.[1] ?? 0)
} catch {
  /* not installed */
}

const asRole = (slug, password) => {
  const url = new URL(DB)
  url.username = `app_${slug}`
  url.password = password
  return new pg.Client({ connectionString: url.toString() })
}

describe('provisioning an app', needsDb, () => {
  const a = `t${randomBytes(4).toString('hex')}`
  const b = `t${randomBytes(4).toString('hex')}`
  let pool
  before(async () => {
    pool = new pg.Pool({ connectionString: DB })
    // Stand-ins for the Pro server's own tables in public.
    await pool.query(`CREATE TABLE IF NOT EXISTS public.deployer_test_user_state (secret text)`)
    await pool.query(`INSERT INTO public.deployer_test_user_state VALUES ('desktop')`)
  })
  after(async () => {
    for (const s of [a, b]) {
      await pool.query(`DROP SCHEMA IF EXISTS app_${s} CASCADE`)
      await pool.query(`DROP ROLE IF EXISTS app_${s}`)
    }
    await pool.query(`DROP TABLE IF EXISTS public.deployer_test_user_state`)
    await pool.end()
  })

  test('gives it a role and a schema it owns, idempotently', async () => {
    await provision(pool, a, 'first-password')
    await provision(pool, a, 'second-password')
    const c = asRole(a, 'second-password')
    await c.connect()
    try {
      // Its search path is its own schema: an unqualified table lands there.
      await c.query('CREATE TABLE companies (id int)')
      const { rows } = await c.query(`SELECT table_schema FROM information_schema.tables WHERE table_name = 'companies'`)
      assert.deepEqual(rows.map((r) => r.table_schema), [`app_${a}`])
    } finally {
      await c.end()
    }
    await assert.rejects(async () => {
      const old = asRole(a, 'first-password')
      try {
        await old.connect()
      } finally {
        await old.end().catch(() => undefined)
      }
    }, /password authentication failed/)
  })

  test("cannot read the Pro server's tables, or another app's", async () => {
    await provision(pool, b, 'b-password')
    const c = asRole(b, 'b-password')
    await c.connect()
    try {
      await assert.rejects(c.query('SELECT * FROM public.deployer_test_user_state'), /permission denied/)
      await assert.rejects(c.query(`SELECT * FROM app_${a}.companies`), /permission denied/)
      await assert.rejects(c.query('CREATE TABLE public.sneaky (x int)'), /permission denied/)
      await assert.rejects(c.query(`CREATE ROLE sneaky`), /permission denied/)
    } finally {
      await c.end()
    }
  })

  test('snapshots one schema and keeps the last few', async (t) => {
    const server = Number((await pool.query('SHOW server_version_num')).rows[0].server_version_num) / 10000
    if (pgDumpMajor < Math.floor(server)) return t.skip(`pg_dump ${pgDumpMajor || 'is missing'}; the server is ${Math.floor(server)}`)
    const dir = mkdtempSync(join(tmpdir(), 'snapshots-'))
    try {
      for (let i = 0; i < 3; i++) {
        await snapshot({ databaseUrl: DB, dir, slug: a, version: `1.0.${i}`, keep: 2 })
        await new Promise((r) => setTimeout(r, 5))
      }
      const files = readdirSync(join(dir, a))
      assert.equal(files.length, 2)
      assert.match(files.sort().at(-1), /1\.0\.2\.dump$/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('recording what was done', needsDb, () => {
  const schema = `t_${randomBytes(5).toString('hex')}`
  let pool
  before(async () => {
    const admin = new pg.Client({ connectionString: DB })
    await admin.connect()
    await admin.query(`CREATE SCHEMA ${schema}`)
    await admin.end()
    pool = new pg.Pool({ connectionString: DB, options: `-c search_path=${schema}` })
    await pool.query(`CREATE TABLE app_backends (
      app_id text PRIMARY KEY, slug text, host_port int, desired text, desired_spec jsonb, current_spec jsonb,
      previous_spec jsonb, status text, status_detail text, generation int, attempted int, gateway_secret text,
      updated_at timestamptz)`)
  })
  after(async () => {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`)
    await pool.end()
  })

  test("writes the status only for the generation it acted on, but always what is running", async () => {
    await pool.query(
      `INSERT INTO app_backends VALUES ('a.b', 'b', 18000, 'running', '{"version":"2"}', '{"version":"1"}', null, 'pending', null, 5, 4, 's', now())`,
    )
    const store = createStore(pool)
    const [row] = await store.rows()
    // An admin asks again while this pass is deploying generation 5.
    await pool.query(`UPDATE app_backends SET generation = 6`)
    await store.record(row, { status: 'running', detail: null, current: { version: '2' }, previous: { version: '1' } })
    const after = (await pool.query(`SELECT * FROM app_backends`)).rows[0]
    assert.equal(after.status, 'pending', 'the newer request is still waiting')
    assert.deepEqual(after.current_spec, { version: '2' })
    assert.deepEqual(after.previous_spec, { version: '1' })
    assert.equal(after.attempted, 5)
  })
})

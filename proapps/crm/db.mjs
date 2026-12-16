import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

/**
 * The service's database: one schema of its own, reached with a role of its
 * own. The deployer creates both and hands the container
 *
 *   DATABASE_URL     postgres://app_<slug>:<password>@db:5432/beanweb
 *   DATABASE_SCHEMA  app_<slug>
 *
 * and this sets the search path to that schema, so the SQL here never names
 * it. The role owns the schema and nothing else: it cannot read the Pro
 * server's tables, or any other app's.
 *
 * Migrations are numbered `.sql` files baked into the image, the same rule
 * proserver/db.mjs keeps: applied in order, each in one transaction (Postgres
 * DDL is transactional, so a failed migration leaves nothing half-done),
 * recorded in `schema_migrations`, never edited once shipped. `node main.mjs
 * migrate` runs them as a one-off job before the new version starts, and
 * `serve` refuses to start while any are pending.
 */

const MIGRATIONS = fileURLToPath(new URL('./migrations/', import.meta.url))

export function createPool(databaseUrl, schema) {
  if (schema && !/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error(`DATABASE_SCHEMA: "${schema}" is not a schema name`)
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 5,
    ...(schema ? { options: `-c search_path=${schema}` } : {}),
  })
  pool.on('error', (err) => console.error('[crm] idle database client:', err.message))
  return pool
}

export function migrationFiles(dir = MIGRATIONS) {
  return readdirSync(dir)
    .filter((f) => /^\d{3}_.+\.sql$/.test(f))
    .sort()
}

/** The highest migration number this build carries -- the manifest's `schemaVersion`. */
export const schemaVersionOf = (files) => (files.length ? Number(files.at(-1).slice(0, 3)) : 0)

async function ensureTable(client) {
  await client.query(
    'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
  )
}

export async function pending(pool, dir = MIGRATIONS) {
  const client = await pool.connect()
  try {
    await ensureTable(client)
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name))
    return migrationFiles(dir).filter((f) => !done.has(f))
  } finally {
    client.release()
  }
}

export async function migrate(pool, dir = MIGRATIONS) {
  const client = await pool.connect()
  // One lock per schema, so two jobs for the same app cannot race, and two
  // different apps do not wait on each other.
  const { rows } = await client.query(`SELECT hashtext(current_schema())::bigint AS key`)
  const key = rows[0].key
  try {
    await client.query('SELECT pg_advisory_lock($1)', [key])
    await ensureTable(client)
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name))
    const applied = []
    for (const name of migrationFiles(dir)) {
      if (done.has(name)) continue
      await client.query('BEGIN')
      try {
        await client.query(readFileSync(join(dir, name), 'utf8'))
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name])
        await client.query('COMMIT')
        applied.push(name)
      } catch (err) {
        await client.query('ROLLBACK')
        throw new Error(`migration ${name} failed: ${err.message}`)
      }
    }
    return applied
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [key]).catch(() => undefined)
    client.release()
  }
}

/** Run `fn` with a client inside a transaction. */
export async function tx(pool, fn) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const out = await fn(client)
    await client.query('COMMIT')
    return out
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
}

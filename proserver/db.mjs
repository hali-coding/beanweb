import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

/**
 * The connection pool and the migrator.
 *
 * Migrations are plain numbered `.sql` files, applied in name order inside one
 * transaction each, and recorded in `schema_migrations`. An advisory lock
 * keeps two containers starting at once from racing each other through them.
 * There is no down: a migration that shipped is fixed by the next one.
 */

const MIGRATIONS = new URL('./migrations/', import.meta.url)
const LOCK = 0x6265616e // 'bean'

/** `schema` is for the tests, which each work in a schema of their own. */
export function createPool(databaseUrl, { schema } = {}) {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 10,
    ...(schema ? { options: `-c search_path=${schema}` } : {}),
  })
  // An idle client losing its connection must not take the process down.
  pool.on('error', (err) => console.error('[proserver] idle database client:', err.message))
  return pool
}

export async function migrate(pool, dir = MIGRATIONS) {
  const client = await pool.connect()
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK])
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    )
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name))
    const path = dir instanceof URL ? fileURLToPath(dir) : dir
    const files = readdirSync(path)
      .filter((f) => f.endsWith('.sql'))
      .sort()
    const applied = []
    for (const name of files) {
      if (done.has(name)) continue
      const sql = readFileSync(join(path, name), 'utf8')
      await client.query('BEGIN')
      try {
        await client.query(sql)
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
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK]).catch(() => undefined)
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

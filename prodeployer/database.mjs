import { execFile } from 'node:child_process'
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { roleName, schemaName } from './plan.mjs'

const run = promisify(execFile)

/**
 * The database side of a deploy, run with the Pro database's owner account.
 *
 * Each app gets a login role and a schema it owns, and nothing else: it is
 * granted nothing in `public`, where proserver's tables live, and no other
 * app's schema, so a compromised app reads no one's desktop and no other
 * app's data. Identifiers are fixed-pattern slugs and are quoted anyway.
 *
 * Nothing here ever drops a role, a schema or a table. Stopping an app keeps
 * its data; removing it for good is a by-hand step (deploy/README.md).
 */

const ident = (s) => `"${s.replace(/"/g, '""')}"`

export async function provision(pool, slug, password) {
  const role = roleName(slug)
  const schema = schemaName(slug)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // Two deployers must not race to create the same role.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`provision:${slug}`])
    const exists = (await client.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role])).rowCount
    // A literal, not a parameter: utility statements take none. The password
    // is base64url, so it holds no quote, and is escaped regardless.
    const literal = `'${password.replace(/'/g, "''")}'`
    if (!exists) {
      await client.query(`CREATE ROLE ${ident(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD ${literal}`)
    } else {
      await client.query(`ALTER ROLE ${ident(role)} WITH LOGIN PASSWORD ${literal}`)
    }
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${ident(schema)} AUTHORIZATION ${ident(role)}`)
    // `public` is open to PUBLIC by default for USAGE (and, before 15, CREATE);
    // a role cannot be revoked out of a PUBLIC grant, so close it for this
    // role by pointing its search path away and holding no table grants.
    // Postgres 15+ no longer grants CREATE on public to PUBLIC.
    await client.query(`ALTER ROLE ${ident(role)} SET search_path = ${ident(schema)}`)
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
}

/**
 * A snapshot of one app's schema before it is migrated: `pg_dump` in custom
 * format into `<dir>/<slug>/<time>-<version>.dump`, keeping the last `keep`.
 * The rollback for a migration that broke the expand/contract rule; the
 * nightly dump of the whole database (deploy/backup/) still covers the rest.
 */
export async function snapshot({ databaseUrl, dir, slug, version, keep = 5 }) {
  const url = new URL(databaseUrl)
  const password = decodeURIComponent(url.password)
  url.password = ''
  const folder = join(dir, slug)
  mkdirSync(folder, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const file = join(folder, `${stamp}-${String(version).replace(/[^0-9A-Za-z.-]/g, '_')}.dump`)
  // The password goes in the environment, not on a command line `ps` can read.
  await run('pg_dump', ['--dbname', url.toString(), '--schema', schemaName(slug), '--format=custom', '--file', file], {
    env: { ...process.env, PGPASSWORD: password },
    timeout: 10 * 60_000,
  })
  const all = readdirSync(folder).filter((f) => f.endsWith('.dump')).sort()
  for (const old of all.slice(0, Math.max(0, all.length - keep))) rmSync(join(folder, old), { force: true })
  return file
}

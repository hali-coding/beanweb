/**
 * Mini CRM's entry point. One image, two commands -- the contract every
 * BeanWeb Pro app keeps (docs/pro-apps.md):
 *
 *   node main.mjs migrate   apply pending migrations, then exit 0 (or 1)
 *   node main.mjs serve     refuse to start if any are pending; else listen
 *
 * The deployer runs `migrate` as a one-off job with the *new* image, and only
 * when it succeeds replaces the running container with one running `serve`.
 * So a failed migration never takes down the version that was working.
 *
 * Environment, all set by the deployer:
 *   DATABASE_URL, DATABASE_SCHEMA   its own role and schema
 *   BEANWEB_GATEWAY_SECRET          verifies X-BeanWeb-Identity
 *   BEANWEB_APP_ID                  the app id the identity must name
 *   PORT                            default 8080
 */

import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { createApp } from './app.mjs'
import { createPool, migrate, migrationFiles, pending, schemaVersionOf } from './db.mjs'

const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const command = process.argv[2] ?? 'serve'

const need = (name) => {
  const v = process.env[name]
  if (!v) {
    console.error(`[crm] ${name} is required`)
    process.exit(1)
  }
  return v
}

const pool = createPool(need('DATABASE_URL'), process.env.DATABASE_SCHEMA)

if (command === 'migrate') {
  try {
    const applied = await migrate(pool)
    console.log(applied.length ? `[crm] applied: ${applied.join(', ')}` : '[crm] nothing to migrate')
    await pool.end()
    process.exit(0)
  } catch (err) {
    console.error(`[crm] ${err.message}`)
    process.exit(1)
  }
} else if (command === 'serve') {
  const left = await pending(pool)
  if (left.length) {
    console.error(`[crm] migrations pending (${left.join(', ')}); run "migrate" first`)
    process.exit(1)
  }
  const app = createApp({
    pool,
    secret: need('BEANWEB_GATEWAY_SECRET'),
    appId: need('BEANWEB_APP_ID'),
    version,
    schemaVersion: schemaVersionOf(migrationFiles()),
  })
  const port = Number(process.env.PORT) || 8080
  const server = createServer(app)
  server.listen(port, '0.0.0.0', () => console.log(`[crm] ${version} listening on ${port}`))
  const stop = () => {
    server.close(() => void pool.end().then(() => process.exit(0)))
    setTimeout(() => process.exit(0), 5000).unref()
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
} else {
  console.error(`[crm] unknown command "${command}"; expected migrate or serve`)
  process.exit(2)
}

/**
 * BeanWeb Pro's app deployer. Runs beside proserver in the same compose
 * project, under the `apps` profile, and has no network listener at all: its
 * only input is the `app_backends` table, its only output the containers it
 * runs inside appsd (the Docker-in-Docker daemon next to it) and the status it
 * writes back. README.md has the configuration and deploy/README.md the
 * operator's side.
 */

import { request } from 'node:http'
import pg from 'pg'
import { createDocker } from './docker.mjs'
import { provision, snapshot } from './database.mjs'
import { reconcileAll } from './reconcile.mjs'
import { appDatabaseUrl } from './plan.mjs'
import { createStore } from './store.mjs'

const env = process.env
const problems = []
const need = (name, check = (v) => !!v, hint = '') => {
  if (!check(env[name])) problems.push(`${name}: required${hint ? `, ${hint}` : ''}`)
  return env[name]
}
const list = (v) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)
const bytes = (v, fallback) => {
  if (!v) return fallback
  const m = /^(\d+)([kmg]?)$/i.exec(v.trim())
  if (!m) throw new Error(`"${v}" is not a size like 256m`)
  return Number(m[1]) * { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2].toLowerCase()]
}

const databaseUrl = need('DATABASE_URL')
const secret = need('DEPLOYER_SECRET', (v) => (v ?? '').length >= 32, 'at least 32 characters')
const imagePrefixes = list(need('APP_IMAGE_PREFIXES', (v) => list(v).length > 0, 'e.g. ghcr.io/acme/beanweb-app-'))
if (problems.length) {
  console.error(`[deployer] not configured:\n  ${problems.join('\n  ')}`)
  process.exit(1)
}

const docker = createDocker()
const appsHost = env.APPSD_HOST || new URL(env.DOCKER_HOST).hostname
const pool = new pg.Pool({ connectionString: databaseUrl, max: 3 })
pool.on('error', (err) => console.error('[deployer] idle database client:', err.message))

const healthTimeoutMs = Number(env.HEALTH_TIMEOUT_SECONDS || 60) * 1000

/** Poll the new container's health path until it answers 200, or give up. */
async function healthy(port, path) {
  const deadline = Date.now() + healthTimeoutMs
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const req = request({ host: appsHost, port, path, timeout: 3000 }, (res) => {
        res.resume()
        resolve(res.statusCode === 200)
      })
      req.on('timeout', () => req.destroy())
      req.on('error', () => resolve(false))
      req.end()
    })
    if (ok) return true
    await new Promise((r) => setTimeout(r, 1000))
  }
  return false
}

const deps = {
  docker,
  store: createStore(pool),
  log: (line) => console.log(line),
  secret,
  imagePrefixes,
  // What app containers connect to: see appDatabaseUrl.
  databaseUrl: appDatabaseUrl(databaseUrl, env.APP_DATABASE_HOST),
  registryAuth: env.REGISTRY_AUTH || undefined,
  limits: {
    memory: bytes(env.APP_MEMORY, 256 * 1024 ** 2),
    nanoCpus: Math.round(Number(env.APP_CPUS || 0.5) * 1e9),
    pids: Number(env.APP_PIDS || 128),
  },
  migrateTimeoutMs: Number(env.MIGRATE_TIMEOUT_SECONDS || 300) * 1000,
  provision: (slug, password) => provision(pool, slug, password),
  snapshot: (slug, version) => snapshot({ databaseUrl, dir: env.BACKUP_DIR || '/backups', slug, version }),
  healthy,
}

/* One pass at a time; a notification during a pass asks for one more after it. */
let running = false
let again = false
async function pass() {
  if (running) {
    again = true
    return
  }
  running = true
  try {
    do {
      again = false
      await reconcileAll(deps)
    } while (again)
  } catch (err) {
    console.error(`[deployer] pass failed: ${err.message}`)
  } finally {
    running = false
  }
}

async function listen() {
  for (;;) {
    const client = new pg.Client({ connectionString: databaseUrl })
    try {
      await client.connect()
      await client.query('LISTEN app_backends')
      client.on('notification', () => void pass())
      console.log('[deployer] listening for app_backends')
      await new Promise((_, reject) => {
        client.on('error', reject)
        client.on('end', () => reject(new Error('connection ended')))
      })
    } catch (err) {
      console.error(`[deployer] listen: ${err.message}; retrying`)
      await client.end().catch(() => undefined)
      await new Promise((r) => setTimeout(r, 5000))
    }
  }
}

// appsd and the database may still be starting; proserver creates the table.
for (let attempt = 1; ; attempt++) {
  try {
    await docker.ping()
    await pool.query('SELECT 1 FROM app_backends LIMIT 1')
    break
  } catch (err) {
    if (attempt === 1 || attempt % 10 === 0) console.log(`[deployer] waiting for appsd and the database: ${err.message}`)
    await new Promise((r) => setTimeout(r, 3000))
  }
}

console.log(`[deployer] ready; images from ${imagePrefixes.join(', ')}; apps published on ${appsHost}`)
void listen()
await pass()
setInterval(() => void pass(), Number(env.RECONCILE_SECONDS || 30) * 1000)

const stop = () => void pool.end().finally(() => process.exit(0))
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

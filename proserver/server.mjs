/**
 * BeanWeb Pro's server: sign-in, users and groups, and each user's roaming
 * desktop. Mounted at `/api/pro` behind nginx (deploy/nginx/), or behind
 * Vite's dev proxy (vite.config.ts) when run locally. README.md has the
 * configuration reference.
 */

import { createServer } from 'node:http'
import { loadConfig, RETIRED } from './config.mjs'
import { createPool, migrate } from './db.mjs'
import { createProviders } from './auth/index.mjs'
import { createApp } from './app.mjs'
import { countAdministrators } from './directory.mjs'
import { purgeSessions, purgeShared } from './store.mjs'

let config
try {
  config = loadConfig()
} catch (err) {
  console.error(err.message)
  process.exit(1)
}

const pool = createPool(config.databaseUrl)

// The database container may still be starting; give it a minute.
for (let attempt = 1; ; attempt++) {
  try {
    const applied = await migrate(pool)
    if (applied.length) console.log(`[proserver] applied migrations: ${applied.join(', ')}`)
    break
  } catch (err) {
    if (attempt >= 30) {
      console.error(`[proserver] database unavailable: ${err.message}`)
      process.exit(1)
    }
    await new Promise((r) => setTimeout(r, 2000))
  }
}

const retired = RETIRED.filter((name) => process.env[name])
if (retired.length) {
  console.warn(`[proserver] no longer read, as roles and policies are in the database now: ${retired.join(', ')}. See README.md.`)
}
if (!(await countAdministrators(pool, config)) && !config.bootstrapAdmin) {
  console.warn('[proserver] nobody is an Administrator, and BOOTSTRAP_ADMIN is not set. To make one: node accounts.mjs rescue <name>')
}

const providers = createProviders(config, { pool })
const app = createApp({ config, pool, providers })
const server = createServer(app)
server.on('upgrade', app.upgrade)

setInterval(() => {
  purgeSessions(pool, config.idleMinutes).catch((err) => console.error('[proserver] purge:', err.message))
  purgeShared(pool, config.sessionHours).catch((err) => console.error('[proserver] purge:', err.message))
  app.removeContainers().catch((err) => console.error('[proserver] container removal:', err.message))
}, 15 * 60 * 1000).unref()

server.listen(config.port, config.host, () => {
  const names = [...providers.values()].map((p) => `${p.id} (${p.kind})`).join(', ')
  console.log(`[proserver] listening on ${config.host}:${config.port} for ${config.publicOrigin}; sign-in: ${names}`)
})

const stop = () => {
  app.close()
  server.close(() => void pool.end().then(() => process.exit(0)))
  setTimeout(() => process.exit(0), 5000).unref()
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

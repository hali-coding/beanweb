import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { loadConfig } from '../config.mjs'
import { createPool, migrate } from '../db.mjs'
import { createProviders } from '../auth/index.mjs'
import { createApp } from '../app.mjs'
import * as directory from '../directory.mjs'
import { createSession, upsertUser } from '../store.mjs'

/**
 * The database tests need a real Postgres: `TEST_DATABASE_URL`, which CI sets
 * from a service container and README.md shows how to start locally. Without
 * it they are skipped, loudly, rather than failing.
 */
export const DB = process.env.TEST_DATABASE_URL
export const needsDb = DB ? {} : { skip: 'TEST_DATABASE_URL is not set' }

/** A policy that gives little, for telling what something else adds to it. */
export const NARROW = {
  apps: ['tracker', 'styledit', 'terminal', 'preferences'],
  allowInstall: false, allowFactoryReset: false, allowShutdown: false, allowOwnDrives: false, sharedDrive: 'none', startup: 'own',
}

/** Make a policy and give it to a group. */
export async function give(app, groupId, settings, name = `for ${groupId}`) {
  const id = await directory.createPolicy(app.pool, app.by, { name, settings })
  await directory.setGroupPolicy(app.pool, app.by, groupId, id, true)
  return id
}

export const setEveryone = async (app, settings) =>
  directory.updatePolicy(app.pool, app.by, (await directory.everyonePolicy(app.pool)).id, { settings: { ...NARROW, ...settings } })

/**
 * A server on a free port, in a schema of its own, with `env` on top of a
 * working config. `withOrigin` is for what needs the server's address before
 * it is configured -- an identity provider's registered redirect URI -- and
 * returns more env. `everyone` narrows Everyone's policy to NARROW with these on
 * top; without it, it is as open as on any new server.
 */
export async function startApp(env = {}, { withOrigin, recheckMs, everyone } = {}) {
  const schema = `t_${randomBytes(6).toString('hex')}`
  const admin = new pg.Client({ connectionString: DB })
  await admin.connect()
  await admin.query(`CREATE SCHEMA ${schema}`)
  await admin.end()

  const server = createServer()
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`

  const config = loadConfig({
    PUBLIC_ORIGIN: origin,
    SESSION_SECRET: 'x'.repeat(40),
    DATABASE_URL: DB,
    AUTH_PROVIDERS: 'kiosk',
    ...env,
    ...(withOrigin ? await withOrigin(origin) : {}),
  })
  const pool = createPool(DB, { schema })
  await migrate(pool)
  const providers = createProviders(config, { pool })
  const by = { cli: true, name: 'test', config }
  if (everyone) await setEveryone({ pool, by }, everyone)
  const app = createApp({ config, pool, providers, recheckMs })
  server.on('request', app)
  server.on('upgrade', app.upgrade)

  return {
    origin,
    config,
    pool,
    app,
    /** For directory.mjs, as the command line would be. */
    by,
    client: () => new Client(origin),
    async close() {
      app.close()
      await new Promise((r) => server.close(r))
      await pool.query(`DROP SCHEMA ${schema} CASCADE`)
      await pool.end()
    },
  }
}

/** Someone signed in, without the password dance local.test.mjs is about. */
export async function signedIn(app, username, { groups = [], role, provider = 'local', displayName = username } = {}) {
  const id =
    provider === 'local'
      ? await directory.createLocalUser(app.pool, app.by, { provider, username, displayName, passwordHash: '', groupNames: groups })
      : Number((await upsertUser(app.pool, { provider, subject: username, username, displayName, groups })).id)
  if (role) await directory.setRole(app.pool, app.by, 'user', id, role, true)
  const token = await createSession(app.pool, { userId: id, provider, hours: 1 })
  const client = app.client()
  client.jar.set(app.origin, new Map([['beanweb_pro_session', token]]))
  return { id, client, token }
}

/**
 * Just enough of a browser: a cookie jar per origin, `Origin` sent on every
 * request that is not a GET, and redirects returned rather than followed so
 * a test can look at each one.
 */
export class Client {
  constructor(origin) {
    this.origin = origin
    this.jar = new Map() // origin -> Map(name -> value)
    this.setCookies = [] // every Set-Cookie seen, for asserting on flags
  }

  cookies(origin = this.origin) {
    return this.jar.get(origin) ?? new Map()
  }

  async fetch(url, init = {}) {
    const target = new URL(url, this.origin)
    const jar = this.jar.get(target.origin) ?? new Map()
    const headers = { ...(init.headers ?? {}) }
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    const method = init.method ?? 'GET'
    if (method !== 'GET' && method !== 'HEAD' && !('origin' in headers) && !('Origin' in headers)) {
      headers.origin = this.origin
    }
    const res = await fetch(target, { ...init, headers, redirect: 'manual' })
    for (const line of res.headers.getSetCookie()) {
      this.setCookies.push(line)
      const [pair, ...attrs] = line.split(';')
      const i = pair.indexOf('=')
      const name = pair.slice(0, i).trim()
      const value = pair.slice(i + 1).trim()
      const expired = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))
      if (expired || value === '') jar.delete(name)
      else jar.set(name, value)
    }
    this.jar.set(target.origin, jar)
    return res
  }

  async json(url, init) {
    const res = await this.fetch(url, init)
    return { status: res.status, body: await res.json().catch(() => null), res }
  }
}

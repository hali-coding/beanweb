import { HttpError, cookie, parseCookies, readBody, readJson, redirect, sendJson, sign, unsign } from './http.mjs'
import { isAdmin, resolvePolicy } from './policy.mjs'
import { chooseProvider } from './auth/index.mjs'
import * as store from './store.mjs'

/**
 * Every route under `/api/pro`. `createApp` returns a plain request handler,
 * so the tests drive it over a real socket without a framework in between.
 *
 * Three rules every route keeps:
 *
 *  - **The session is a cookie, and only its hash is stored.** HttpOnly,
 *    SameSite=Lax, Secure on https, scoped to `/api/pro`. No script on the page
 *    ever sees it.
 *  - **Every request that changes something must come from `PUBLIC_ORIGIN`.**
 *    Browsers send `Origin` on every non-GET request, so a write without one,
 *    or from anywhere else, is refused. That and SameSite are the CSRF defence.
 *  - **A user only ever reaches their own rows.** Every query takes the user
 *    id from the session, never from the request.
 *
 * What the client hides because of a policy (an app, the install button) is
 * presentation; what is refused *here* -- a payload upload without
 * `allowInstall`, any write from a session that does not persist, every admin
 * route without admin -- is the enforcement.
 */

export const BASE = '/api/pro'
const SESSION_COOKIE = 'beanweb_pro_session'
const FLOW_COOKIE = 'beanweb_pro_flow'
const FLOW_SECONDS = 600

const STATE_KEY = /^beanweb\.[a-z0-9.-]{1,64}$/
const PACKAGE_ID = /^[A-Za-z0-9._-]{1,128}$/
const APP_ID = /^[A-Za-z0-9._-]{1,128}$/
const GROUP_NAME = /^[^\s,][^,]{0,99}$/
/** One record or payload per request; the quotas bound the total. */
const MAX_VALUE_BYTES = 8 * 1024 * 1024
const MAX_PAYLOAD_BYTES = 12 * 1024 * 1024

export function createApp({ config, pool, providers }) {
  const secure = config.secureCookies

  const sessionCookie = (token, maxAge) =>
    cookie(SESSION_COOKIE, token, { path: BASE, maxAge, secure })
  const flowCookie = (value, maxAge) => cookie(FLOW_COOKIE, value, { path: `${BASE}/auth`, maxAge, secure })

  /* --- who is asking ------------------------------------------------------ */

  /** The signed-in user, their groups and their policy -- or null. */
  async function context(req) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]
    const user = await store.sessionUser(pool, token, config.idleMinutes)
    if (!user) return null
    // A session from a provider since removed from the configuration is not
    // one this server will honour any more.
    const provider = providers.get(user.session_provider)
    if (!provider) return null
    const groups = await store.userGroups(pool, user.id)
    const admin = isAdmin({ config, user, groups })
    const policy = resolvePolicy({
      defaults: config.defaults,
      groupPolicies: await store.groupPoliciesFor(pool, user.id),
      admin,
      persist: provider.persist !== false,
    })
    return { token, user, groups, admin, policy }
  }

  async function required(req) {
    const ctx = await context(req)
    if (!ctx) throw new HttpError(401, 'not signed in')
    return ctx
  }

  const sessionBody = (ctx) => ({
    user: { name: ctx.user.username, displayName: ctx.user.display_name, groups: ctx.groups, admin: ctx.admin },
    policy: ctx.policy,
  })

  /** Record the sign-in and start a session: the token and its Set-Cookie. */
  async function signIn(provider, identity) {
    if (!identity?.subject) throw new HttpError(401, 'The sign-in did not say who you are.')
    if (provider.requireGroups.length && !identity.groups.some((g) => provider.requireGroups.includes(g))) {
      throw new HttpError(403, 'Your account is not in a group allowed to use this BeanWeb.')
    }
    const user = await store.upsertUser(pool, identity)
    const token = await store.createSession(pool, { userId: user.id, provider: provider.id, hours: config.sessionHours })
    console.log(`[proserver] sign-in: ${provider.id}:${user.username}`)
    return { token, set: sessionCookie(token, config.sessionHours * 3600) }
  }

  /* --- routes ------------------------------------------------------------- */

  const routes = []
  const route = (method, pattern, handler) => routes.push({ method, pattern, handler })

  route('GET', /^\/health$/, async (req, res) => {
    await pool.query('SELECT 1')
    sendJson(res, 200, { ok: true })
  })

  route('GET', /^\/auth\/providers$/, async (req, res) => {
    sendJson(res, 200, {
      providers: [...providers.values()].map((p) => ({ id: p.id, kind: p.kind, label: p.label })),
    })
  })

  // The first step of the login screen: a name in, the way to sign in out.
  route('POST', /^\/auth\/discover$/, async (req, res) => {
    const { username } = await readJson(req)
    const name = typeof username === 'string' ? username.trim() : ''
    if (!name || name.length > 256) throw new HttpError(400, 'Enter your name.')
    const provider = await chooseProvider(providers, config, name)
    if (!provider) throw new HttpError(404, 'There is no way to log in to this BeanWeb yet.')
    sendJson(res, 200, { provider: { id: provider.id, kind: provider.kind, label: provider.label } })
  })

  route('GET', /^\/auth\/([^/]+)\/login$/, async (req, res, [id]) => {
    const provider = providers.get(id)
    if (!provider) throw new HttpError(404, 'no such provider')
    if (provider.kind !== 'redirect') throw new HttpError(405, 'this provider signs in with POST')
    const hint = new URL(req.url, 'http://x').searchParams.get('login_hint')?.trim().slice(0, 256)
    try {
      const { url, flow } = await provider.begin({ loginHint: hint || undefined })
      redirect(res, url, {
        'Set-Cookie': flowCookie(sign(config.sessionSecret, { ...flow, provider: id }, FLOW_SECONDS), FLOW_SECONDS),
      })
    } catch (err) {
      console.error(`[proserver] ${id}: could not begin sign-in: ${err.message}`)
      loginError(res, `Logging in with ${provider.label.replace(/^Log in with /, '')} is not working right now.`)
    }
  })

  route('GET', /^\/auth\/([^/]+)\/callback$/, async (req, res, [id]) => {
    const provider = providers.get(id)
    if (!provider || provider.kind !== 'redirect') throw new HttpError(404, 'no such provider')
    const flow = unsign(config.sessionSecret, parseCookies(req.headers.cookie)[FLOW_COOKIE])
    const clearFlow = flowCookie('', 0)
    if (!flow || flow.provider !== id) {
      loginError(res, 'That sign-in took too long or was started elsewhere. Please try again.', clearFlow)
      return
    }
    // The callback as the browser asked for it, on the public origin: the
    // identity provider checks it against the redirect URI it was given.
    const currentUrl = new URL(req.url, config.publicOrigin)
    let set
    try {
      ;({ set } = await signIn(provider, await provider.callback({ currentUrl }, flow)))
    } catch (err) {
      console.error(`[proserver] ${id}: sign-in failed: ${err.message}`)
      loginError(res, err instanceof HttpError ? err.message : 'Logging in did not work. Please try again.', clearFlow)
      return
    }
    redirect(res, '/', { 'Set-Cookie': [set, clearFlow] })
  })

  route('POST', /^\/auth\/([^/]+)\/login$/, async (req, res, [id]) => {
    const provider = providers.get(id)
    if (!provider) throw new HttpError(404, 'no such provider')
    let identity
    if (provider.kind === 'auto') identity = await provider.authenticate()
    else if (provider.kind === 'credentials') {
      const body = await readJson(req)
      identity = await provider.verify(body)
      if (!identity) throw new HttpError(401, 'That name and password did not match.')
    } else throw new HttpError(405, 'this provider signs in by redirect')
    const { set } = await signIn(provider, identity)
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': set })
  })

  route('GET', /^\/session$/, async (req, res) => {
    let ctx = await context(req)
    if (!ctx && config.autoLogin) {
      // A kiosk with no login: sign the visitor in as the guest on the spot.
      const provider = providers.get(config.autoLogin)
      const { token, set } = await signIn(provider, await provider.authenticate())
      ctx = await context({ headers: { cookie: `${SESSION_COOKIE}=${token}` } })
      sendJson(res, 200, sessionBody(ctx), { 'Set-Cookie': set })
      return
    }
    // Nobody signed in is an answer, not an error: 200 with no user, so the
    // login screen's first question does not log a failed request.
    sendJson(res, 200, ctx ? sessionBody(ctx) : { user: null })
  })

  route('POST', /^\/logout$/, async (req, res) => {
    await store.deleteSession(pool, parseCookies(req.headers.cookie)[SESSION_COOKIE])
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) })
  })

  /* --- the user's records -------------------------------------------------- */

  route('GET', /^\/state$/, async (req, res) => {
    const ctx = await required(req)
    sendJson(res, 200, { state: ctx.policy.persist ? await store.readState(pool, ctx.user.id) : {} })
  })

  const writable = async (req, key) => {
    const ctx = await required(req)
    if (!ctx.policy.persist) throw new HttpError(403, 'this session does not keep a desktop')
    if (!STATE_KEY.test(key)) throw new HttpError(400, 'not a storage key')
    return { ctx, ifMatch: ifMatch(req) }
  }

  route('PUT', /^\/state\/([^/]+)$/, async (req, res, [key]) => {
    const { ctx, ifMatch: version } = await writable(req, key)
    const value = (await readBody(req, MAX_VALUE_BYTES)).toString('utf8')
    const result = await store.writeState(pool, {
      userId: ctx.user.id,
      key,
      value,
      ifMatch: version,
      quota: config.quota.stateBytes,
    })
    if (result.overQuota) throw new HttpError(413, 'over this account\'s storage quota')
    if (result.conflict) throw new HttpError(409, 'changed in another session')
    sendJson(res, 200, { version: result.version })
  })

  route('DELETE', /^\/state\/([^/]+)$/, async (req, res, [key]) => {
    const { ctx, ifMatch: version } = await writable(req, key)
    const result = await store.deleteState(pool, { userId: ctx.user.id, key, ifMatch: version })
    if (result.conflict) throw new HttpError(409, 'changed in another session')
    sendJson(res, 200, { version: 0 })
  })

  /* --- package payloads ---------------------------------------------------- */

  const packageId = (id) => {
    if (!PACKAGE_ID.test(id)) throw new HttpError(400, 'not a package id')
    return id
  }

  route('GET', /^\/payloads\/([^/]+)$/, async (req, res, [id]) => {
    const ctx = await required(req)
    const bytes = ctx.policy.persist ? await store.readPayload(pool, ctx.user.id, packageId(id)) : null
    if (!bytes) throw new HttpError(404, 'not installed')
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': bytes.length,
      'Cache-Control': 'no-store',
    })
    res.end(bytes)
  })

  route('PUT', /^\/payloads\/([^/]+)$/, async (req, res, [id]) => {
    const ctx = await required(req)
    if (!ctx.policy.allowInstall) throw new HttpError(403, 'installing is turned off for this account')
    if (!ctx.policy.persist) throw new HttpError(403, 'this session does not keep a desktop')
    const bytes = await readBody(req, MAX_PAYLOAD_BYTES)
    const result = await store.writePayload(pool, {
      userId: ctx.user.id,
      packageId: packageId(id),
      bytes,
      quota: config.quota.payloadBytes,
    })
    if (result.overQuota) throw new HttpError(413, 'over this account\'s storage quota')
    sendJson(res, 200, { ok: true })
  })

  route('DELETE', /^\/payloads\/([^/]+)$/, async (req, res, [id]) => {
    const ctx = await required(req)
    if (!ctx.policy.allowInstall) throw new HttpError(403, 'installing is turned off for this account')
    await store.deletePayload(pool, ctx.user.id, packageId(id))
    sendJson(res, 200, { ok: true })
  })

  /* --- administration ------------------------------------------------------ */

  const admin = async (req) => {
    const ctx = await required(req)
    if (!ctx.admin) throw new HttpError(403, 'admins only')
    return ctx
  }
  const numericId = (s) => {
    if (!/^\d{1,18}$/.test(s)) throw new HttpError(400, 'not an id')
    return s
  }
  const found = (ok) => {
    if (!ok) throw new HttpError(404, 'not found')
  }

  route('GET', /^\/admin\/users$/, async (req, res) => {
    await admin(req)
    sendJson(res, 200, { users: await store.listUsers(pool) })
  })

  route('PATCH', /^\/admin\/users\/([^/]+)$/, async (req, res, [id]) => {
    await admin(req)
    const body = await readJson(req)
    if (typeof body.admin !== 'boolean') throw new HttpError(400, 'expected { admin: boolean }')
    found(await store.setUserAdmin(pool, numericId(id), body.admin))
    sendJson(res, 200, { ok: true })
  })

  route('DELETE', /^\/admin\/users\/([^/]+)$/, async (req, res, [id]) => {
    const ctx = await admin(req)
    if (String(ctx.user.id) === id) throw new HttpError(400, 'you cannot delete yourself')
    found(await store.deleteUser(pool, numericId(id)))
    sendJson(res, 200, { ok: true })
  })

  route('GET', /^\/admin\/groups$/, async (req, res) => {
    await admin(req)
    sendJson(res, 200, { groups: await store.listGroups(pool) })
  })

  route('POST', /^\/admin\/groups$/, async (req, res) => {
    await admin(req)
    const { name } = await readJson(req)
    if (typeof name !== 'string' || !GROUP_NAME.test(name.trim())) throw new HttpError(400, 'expected { name }')
    const id = await store.createGroup(pool, name.trim())
    if (!id) throw new HttpError(409, 'a group with that name exists')
    sendJson(res, 201, { id })
  })

  route('DELETE', /^\/admin\/groups\/([^/]+)$/, async (req, res, [id]) => {
    await admin(req)
    found(await store.deleteGroup(pool, numericId(id)))
    sendJson(res, 200, { ok: true })
  })

  route('PUT', /^\/admin\/groups\/([^/]+)\/members\/([^/]+)$/, async (req, res, [id, userId]) => {
    await admin(req)
    await store.addMember(pool, numericId(id), numericId(userId))
    sendJson(res, 200, { ok: true })
  })

  route('DELETE', /^\/admin\/groups\/([^/]+)\/members\/([^/]+)$/, async (req, res, [id, userId]) => {
    await admin(req)
    found(await store.removeMember(pool, numericId(id), numericId(userId)))
    sendJson(res, 200, { ok: true })
  })

  route('PUT', /^\/admin\/groups\/([^/]+)\/policy$/, async (req, res, [id]) => {
    await admin(req)
    found(await store.setGroupPolicy(pool, numericId(id), parsePolicy(await readJson(req))))
    sendJson(res, 200, { ok: true })
  })

  route('DELETE', /^\/admin\/groups\/([^/]+)\/policy$/, async (req, res, [id]) => {
    await admin(req)
    found(await store.deleteGroupPolicy(pool, numericId(id)))
    sendJson(res, 200, { ok: true })
  })

  /* --- dispatch ------------------------------------------------------------ */

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://x')
    if (!url.pathname.startsWith(`${BASE}/`)) {
      sendJson(res, 404, { error: 'not found' })
      return
    }
    const path = url.pathname.slice(BASE.length)
    try {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers.origin !== config.publicOrigin) {
        throw new HttpError(403, 'cross-origin request refused')
      }
      let allowed = false
      for (const r of routes) {
        const m = r.pattern.exec(path)
        if (!m) continue
        allowed = true
        if (r.method !== req.method) continue
        await r.handler(req, res, m.slice(1).map(decodeURIComponent))
        return
      }
      throw new HttpError(allowed ? 405 : 404, allowed ? 'method not allowed' : 'not found')
    } catch (err) {
      if (res.headersSent) {
        res.destroy()
        return
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message })
      } else {
        console.error(`[proserver] ${req.method} ${path}:`, err)
        sendJson(res, 500, { error: 'internal error' })
      }
    }
  }
}

/** A failed sign-in goes back to the login screen with a sentence to show. */
function loginError(res, message, setCookie) {
  redirect(res, `/?login_error=${encodeURIComponent(message)}`, setCookie ? { 'Set-Cookie': setCookie } : {})
}

function ifMatch(req) {
  const raw = String(req.headers['if-match'] ?? '').replace(/^W\//, '').replace(/"/g, '').trim()
  if (!/^\d{1,9}$/.test(raw)) throw new HttpError(428, 'If-Match: the version last seen is required')
  return Number(raw)
}

function parsePolicy(body) {
  const ids = (v, field) => {
    if (v === null || v === undefined) return null
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && APP_ID.test(x))) {
      throw new HttpError(400, `${field}: expected null or a list of app ids`)
    }
    return [...new Set(v)]
  }
  const flag = (v, field) => {
    if (v === undefined) return false
    if (typeof v !== 'boolean') throw new HttpError(400, `${field}: expected true or false`)
    return v
  }
  const priority = body.priority ?? 100
  if (!Number.isInteger(priority) || priority < 0 || priority > 10000) {
    throw new HttpError(400, 'priority: expected a whole number 0-10000')
  }
  return {
    apps: ids(body.apps, 'apps'),
    allowInstall: flag(body.allowInstall, 'allowInstall'),
    allowFactoryReset: flag(body.allowFactoryReset, 'allowFactoryReset'),
    allowShutdown: flag(body.allowShutdown, 'allowShutdown'),
    startup: ids(body.startup, 'startup'),
    priority,
  }
}

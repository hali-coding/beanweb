import { pipeline } from 'node:stream/promises'
import { HttpError, cookie, parseCookies, readBody, readJson, redirect, sendJson, sendLargeJson, sign, unsign } from './http.mjs'
import { explainPolicy, resolvePolicy, SETTINGS } from './policy.mjs'
import { chooseProvider } from './auth/index.mjs'
import { hashPassword, normalizeUsername, passwordProblem, USERNAME } from './auth/local.mjs'
import { HAS_CONTAINERS } from './config.mjs'
import * as directory from './directory.mjs'
import { createDrives } from './drives.mjs'
import * as store from './store.mjs'
import { newGatewaySecret, readCatalogueManifest, signIdentity, slugFor, specFromManifest } from './apps.mjs'
import { forward } from './gateway.mjs'
import { MAX_SHARED_FILE, SHARED_ACCESS, sharedName, sharedPath, sharedText } from './shared.mjs'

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
 *    id from the session, never from the request. What users have in common is
 *    the shared drive, behind its own policy field, and the organisation's S3
 *    drives, behind who each is given to.
 *
 * What the client hides because of a policy (an app, the install button) is
 * presentation; what is refused *here* -- a payload upload without
 * `allowInstall`, any write from a session that does not persist, an admin
 * route without the capability it names -- is the enforcement.
 */

export const BASE = '/api/pro'
const SESSION_COOKIE = 'beanweb_pro_session'
const FLOW_COOKIE = 'beanweb_pro_flow'
const FLOW_SECONDS = 600

const STATE_KEY = /^beanweb\.[a-z0-9.-]{1,64}$/
const PACKAGE_ID = /^[A-Za-z0-9._-]{1,128}$/
const APP_ID = /^[A-Za-z0-9._-]{1,128}$/
// Not in every build: see HAS_CONTAINERS.
const createContainers = HAS_CONTAINERS ? (await import('./containers.mjs')).createContainers : null

const GROUP_NAME = /^[^\s,][^,]{0,99}$/
/** One record or payload per request; the quotas bound the total. */
/** Less than this and a shell with an editor in it is killed. */
const MIN_CONTAINER_MB = 256
const MAX_VALUE_BYTES = 8 * 1024 * 1024
const MAX_PAYLOAD_BYTES = 12 * 1024 * 1024

export function createApp({ config, pool, providers, recheckMs }) {
  const secure = config.secureCookies

  const sessionCookie = (token, maxAge) =>
    cookie(SESSION_COOKIE, token, { path: BASE, maxAge, secure })
  const flowCookie = (value, maxAge) => cookie(FLOW_COOKIE, value, { path: `${BASE}/auth`, maxAge, secure })

  /* --- who is asking ------------------------------------------------------ */

  // Off until there is a key to encrypt people's keys with.
  const drives = config.drives.keys.length ? createDrives({ config, pool }) : null
  const containers = config.containers.enabled ? createContainers({ config, context, recheckMs }) : null

  /** The signed-in user, their groups and their policy -- or null. */
  async function context(req, { touch = true } = {}) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]
    const user = await store.sessionUser(pool, token, config.idleMinutes, { touch })
    if (!user) return null
    // A session from a provider since removed from the configuration is not
    // one this server will honour any more.
    const provider = providers.get(user.session_provider)
    if (!provider) return null
    return { token, user, groups: await store.userGroups(pool, user.id), ...(await standing(user, provider)) }
  }

  /**
   * What a user may do. `provider` is the one they sign in with, which may be
   * gone from the configuration when it is asked about someone else.
   */
  async function standing(user, provider, db = pool) {
    // `auto` is a sign-in nobody had to say who they were for: a guest, who
    // therefore never holds a role, whatever groups it is in.
    const guest = provider?.kind === 'auto'
    const persist = provider?.persist !== false
    const capabilities = guest ? new Set() : await directory.capabilitiesOf(db, user.id)
    const everyone = await directory.everyonePolicy(db)
    const policies = await store.policiesFor(db, user.id)
    const policy = resolvePolicy({
      everyone,
      policies,
      unrestricted: capabilities.has('desktop.unrestricted'),
      organization: capabilities.has('directory.read'),
      persist,
      shared: !guest,
      drives: !!drives && !guest && persist,
      container: !!containers && persist && capabilities.has('container.use'),
    })
    return { guest, capabilities, policy, everyone, policies }
  }

  async function required(req, options) {
    const ctx = await context(req, options)
    if (!ctx) throw new HttpError(401, 'not signed in')
    return ctx
  }

  const sessionBody = (ctx) => ({
    user: { name: ctx.user.username, displayName: ctx.user.display_name, groups: ctx.groups, admin: ctx.capabilities.has('apps.admin'), capabilities: [...ctx.capabilities].sort() },
    policy: ctx.policy,
  })

  /** Record the sign-in and start a session: the token and its Set-Cookie. */
  async function signIn(provider, identity) {
    if (!identity?.subject) throw new HttpError(401, 'The sign-in did not say who you are.')
    if (provider.requireGroups.length && !(identity.memberOf ?? identity.groups).some((g) => provider.requireGroups.includes(g))) {
      throw new HttpError(403, 'Your account is not in a group allowed to use this BeanWeb.')
    }
    const user = await store.upsertUser(pool, identity)
    if (user.disabled_at) throw new HttpError(403, 'Your account has been turned off. Ask whoever runs this BeanWeb.')
    if (provider.kind !== 'auto' && (await directory.bootstrap(pool, config, user))) {
      console.log(`[proserver] BOOTSTRAP_ADMIN: ${provider.id}:${user.username} is an Administrator`)
    }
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

  /* --- the shared drive ---------------------------------------------------- */

  const shared = async (req, need, options) => {
    const ctx = await required(req, options)
    if (SHARED_ACCESS.indexOf(ctx.policy.sharedDrive) < SHARED_ACCESS.indexOf(need)) {
      throw new HttpError(403, need === 'read' ? 'Your account has no shared drive.' : 'Your account can read the shared drive, but not change it.')
    }
    return ctx
  }
  const queryOf = (req) => new URL(req.url, 'http://x').searchParams

  /** A change's outcome: what it returned, or the refusal in words. */
  const sendShared = (res, result) => {
    if (result.overQuota) throw new HttpError(413, 'The shared drive is full.')
    if (result.noParent) throw new HttpError(404, 'The folder it goes in is no longer on the shared drive.')
    if (result.missing) throw new HttpError(404, 'That is no longer on the shared drive.')
    if (result.tooLong) throw new HttpError(400, 'That name would make a path too long for the shared drive.')
    if (result.conflict) sendJson(res, 409, { error: 'changed by someone else', conflict: result.conflict })
    else sendJson(res, 200, result)
  }

  // With `since`, only what changed: what every open desktop asks every few
  // seconds. That is a timer and not a person, so it does not count as the
  // session being used -- or no session would ever go idle again.
  route('GET', /^\/shared$/, async (req, res) => {
    const since = queryOf(req).get('since')
    if (since !== null && !/^\d{1,15}$/.test(since)) throw new HttpError(400, 'since: expected a revision')
    const ctx = await shared(req, 'read', { touch: since === null })
    const changes = await store.readShared(pool, since === null ? null : Number(since))
    // The policy can change under an open desktop, and this is where it hears.
    sendJson(res, 200, { ...changes, access: ctx.policy.sharedDrive })
  })

  route('PUT', /^\/shared\/file$/, async (req, res) => {
    const ctx = await shared(req, 'write')
    const path = sharedPath(queryOf(req).get('path'))
    const version = ifMatch(req, 15)
    const content = sharedText(await readBody(req, MAX_SHARED_FILE))
    sendShared(res, await store.writeShared(pool, { path, content, ifMatch: version, user: ctx.user, quota: config.quota.sharedBytes }))
  })

  route('POST', /^\/shared\/folder$/, async (req, res) => {
    const ctx = await shared(req, 'write')
    const path = sharedPath((await readJson(req)).path)
    sendShared(res, await store.mkdirShared(pool, { path, user: ctx.user, quota: config.quota.sharedBytes }))
  })

  route('POST', /^\/shared\/rename$/, async (req, res) => {
    const ctx = await shared(req, 'write')
    const { path, name } = await readJson(req)
    sendShared(res, await store.renameShared(pool, { path: sharedPath(path), name: sharedName(name), user: ctx.user, quota: config.quota.sharedBytes }))
  })

  route('DELETE', /^\/shared\/node$/, async (req, res) => {
    const ctx = await shared(req, 'write')
    const path = sharedPath(queryOf(req).get('path'))
    sendShared(res, await store.removeShared(pool, { path, seen: ifMatch(req, 15), user: ctx.user }))
  })

  /* --- S3 drives (drives.mjs) ------------------------------------------------ */

  const driven = async (req) => {
    const ctx = await required(req)
    if (!ctx.policy.drives) throw new HttpError(404, 'Your account has no drives.')
    return ctx
  }
  const ON_DRIVE = 'this drive'
  const drivePath = (req) => sharedPath(queryOf(req).get('path'), ON_DRIVE)
  const DRIVE_BODY = 16 * 1024

  route('GET', /^\/drives$/, async (req, res) => {
    sendJson(res, 200, { drives: await drives.list(await driven(req)) })
  })
  route('POST', /^\/drives$/, async (req, res) => {
    const ctx = await driven(req)
    sendJson(res, 200, await drives.saveOwn(ctx, by(ctx), await readJson(req, DRIVE_BODY)))
  })
  route('DELETE', /^\/drives$/, async (req, res) => {
    const ctx = await driven(req)
    await drives.removeAllOwn(ctx, by(ctx))
    sendJson(res, 200, { ok: true })
  })
  route('POST', /^\/drives\/test$/, async (req, res) => {
    sendJson(res, 200, await drives.test(await driven(req), await readJson(req, DRIVE_BODY)))
  })
  route('PUT', /^\/drives\/([^/]+)$/, async (req, res, [id]) => {
    const ctx = await driven(req)
    sendJson(res, 200, await drives.saveOwn(ctx, by(ctx), await readJson(req, DRIVE_BODY), id))
  })
  route('DELETE', /^\/drives\/([^/]+)$/, async (req, res, [id]) => {
    const ctx = await driven(req)
    await drives.removeOwn(ctx, by(ctx), id)
    sendJson(res, 200, { ok: true })
  })

  route('GET', /^\/drives\/([^/]+)\/list$/, async (req, res, [id]) => {
    const ctx = await driven(req)
    const at = queryOf(req).get('path')
    const token = queryOf(req).get('token') ?? ''
    if (token.length > 4096) throw new HttpError(400, 'token: too long')
    sendLargeJson(req, res, await drives.run(ctx, id, 'read', 'list', at === '/' ? at : drivePath(req), token))
  })
  route('GET', /^\/drives\/([^/]+)\/file$/, async (req, res, [id]) => {
    sendLargeJson(req, res, await drives.run(await driven(req), id, 'read', 'read', drivePath(req)))
  })

  // Never as what it says it is: a page in a bucket would be a page of this site.
  route('GET', /^\/drives\/([^/]+)\/download$/, async (req, res, [id]) => {
    const ctx = await driven(req)
    const path = drivePath(req)
    const gone = new AbortController()
    res.on('close', () => gone.abort())
    await drives.download(ctx, id, path, gone.signal, async ({ body, size }) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        ...(Number.isInteger(size) ? { 'Content-Length': size } : {}),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.slice(path.lastIndexOf('/') + 1)).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'no-store',
      })
      // A stream that stops early must not look like a whole file: the socket goes with it.
      await pipeline(body, res).catch(() => res.destroy())
    })
  })

  route('PUT', /^\/drives\/([^/]+)\/file$/, async (req, res, [id]) => {
    const ctx = await driven(req)
    const path = drivePath(req)
    const version = req.headers['if-none-match'] === '*' ? 0 : etag(req)
    const content = sharedText(await readBody(req, MAX_SHARED_FILE), ON_DRIVE)
    sendShared(res, await drives.run(ctx, id, 'write', 'write', path, content, version))
  })
  route('POST', /^\/drives\/([^/]+)\/folder$/, async (req, res, [id]) => {
    const ctx = await driven(req)
    sendShared(res, await drives.run(ctx, id, 'write', 'mkdir', sharedPath((await readJson(req)).path, ON_DRIVE)))
  })
  route('POST', /^\/drives\/([^/]+)\/rename$/, async (req, res, [id]) => {
    const ctx = await driven(req)
    const { path, name } = await readJson(req)
    sendShared(res, await drives.run(ctx, id, 'write', 'rename', sharedPath(path, ON_DRIVE), sharedName(name, ON_DRIVE)))
  })
  // A folder has no version, and only goes when it is empty.
  route('DELETE', /^\/drives\/([^/]+)\/node$/, async (req, res, [id]) => {
    const ctx = await driven(req)
    sendShared(res, await drives.run(ctx, id, 'write', 'remove', drivePath(req), req.headers['if-match'] === undefined ? 0 : etag(req)))
  })

  /* --- BeanContainer -------------------------------------------------------- */

  const contained = async (req) => {
    const ctx = await required(req)
    if (!ctx.policy.allowContainer) throw new HttpError(403, 'Your account may not use BeanContainer.')
    return ctx
  }

  route('GET', /^\/container$/, async (req, res) => {
    const ctx = await contained(req)
    sendJson(res, 200, await containers.status(ctx.user))
  })

  route('GET', /^\/container\/shells$/, async (req, res) => {
    const ctx = await contained(req)
    sendJson(res, 200, await containers.shells(ctx.user))
  })

  route('POST', /^\/container\/end$/, async (req, res) => {
    const ctx = await contained(req)
    const { shell } = await readJson(req)
    sendJson(res, 200, await containers.end(ctx.user, shell))
  })

  route('POST', /^\/container\/resize$/, async (req, res) => {
    const ctx = await contained(req)
    const { id, cols, rows } = await readJson(req)
    sendJson(res, 200, await containers.resize(ctx.user, { id, cols, rows }))
  })

  route('POST', /^\/container\/keep$/, async (req, res) => {
    const ctx = await contained(req)
    const { minutes } = await readJson(req)
    sendJson(res, 200, await containers.keep(ctx.user, minutes))
  })

  route('POST', /^\/container\/(stop|reset|erase)$/, async (req, res, [what]) => {
    const ctx = await contained(req)
    await containers[what](ctx.user)
    console.log(`[proserver] container ${what}: ${ctx.user.username}`)
    sendJson(res, 200, { ok: true })
  })

  /** The one WebSocket. Everything a route's dispatch checks is checked here again. */
  async function upgrade(req, socket, head) {
    socket.on('error', () => socket.destroy())
    const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    try {
      const url = new URL(req.url, 'http://x')
      if (!containers || url.pathname !== `${BASE}/container/attach`) return refuse('404 Not Found')
      if (req.headers.origin !== config.publicOrigin) return refuse('403 Forbidden')
      // Not a sign of life: a window left open reconnects by itself.
      const ctx = await context(req, { touch: false })
      if (!ctx?.policy.allowContainer) return containers.refuse(req, socket, head, ctx)
      containers.attach(req, socket, head, ctx, url.searchParams, await store.containerLimits(pool))
    } catch (err) {
      console.error('[proserver] container attach:', err)
      refuse('500 Internal Server Error')
    }
  }

  /** Throw away the containers of users who have been deleted. */
  async function removeContainers() {
    if (!containers) return
    for (const user of await store.containerRemovals(pool)) {
      await containers.erase(user)
      await store.containerRemoved(pool, user)
    }
  }

  /* --- Pro apps: the gateway and the organisation's services --------------- */

  const appId = (id) => {
    if (!APP_ID.test(id)) throw new HttpError(400, 'not an app id')
    return id
  }

  /** What every signed-in user may know about a service: enough to decide whether to install. */
  const serviceView = (row, admin) => ({
    id: row.app_id,
    status: row.status,
    version: row.current_spec?.version ?? null,
    desiredVersion: row.desired === 'running' ? (row.desired_spec?.version ?? null) : null,
    previousVersion: row.previous_spec?.version ?? null,
    // A failed job's log lines are for the admin who can act on them.
    ...(admin && row.status_detail ? { detail: row.status_detail } : {}),
  })

  route('GET', /^\/apps$/, async (req, res) => {
    const ctx = await required(req)
    const rows = await store.listAppBackends(pool)
    const apps = rows.map((r) => serviceView(r, ctx.capabilities.has('services.manage')))
    // A service run by hand (development) is up as far as anyone can tell,
    // at a version nobody declared.
    for (const id of config.apps.upstreams.keys()) {
      if (!apps.some((a) => a.id === id)) {
        apps.push({ id, status: 'running', version: 'external', desiredVersion: null, previousVersion: null })
      }
    }
    sendJson(res, 200, { apps })
  })

  /*
   * The gateway. A package's `bw.api` arrives here through the Pro client's
   * transport (src/pro/appApi.ts). Policy is *enforced* here, not presented:
   * hiding an app in the menu is a kiosk's look, but this is the app's data.
   */
  route(/^(GET|HEAD|POST|PUT|PATCH|DELETE)$/, /^\/apps\/([^/]+)(\/.*)?$/, async (req, res, [id]) => {
    const ctx = await required(req)
    appId(id)
    // The service's own path, forwarded as it arrived -- still encoded, so
    // the service decodes it exactly once. No segment may climb out of it.
    const url = new URL(req.url, 'http://x')
    const rest = url.pathname.slice(`${BASE}/apps/`.length).replace(/^[^/]*/, '') || '/'
    for (const seg of rest.split('/')) {
      let decoded
      try {
        decoded = decodeURIComponent(seg)
      } catch {
        throw new HttpError(400, 'not a path on this service')
      }
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
        throw new HttpError(400, 'not a path on this service')
      }
    }
    if (ctx.policy.apps !== '*' && !ctx.policy.apps.includes(id)) {
      throw new HttpError(403, 'your account is not allowed this app')
    }
    // Every app is not meant to be every app's data for whoever finds the page.
    if (ctx.guest && ctx.policy.apps === '*') throw new HttpError(403, 'a guest may only use an app that a policy names')
    let upstream = config.apps.upstreams.get(id)
    let secret = config.apps.upstreamSecret
    if (!upstream) {
      const row = await store.getAppBackend(pool, id)
      if (!row || row.desired !== 'running' || !row.current_spec || row.status === 'stopped') {
        throw new HttpError(503, 'this app\'s service is not running')
      }
      upstream = `http://${config.apps.host}:${row.host_port}`
      secret = row.gateway_secret
    }
    const identity = signIdentity(secret, {
      app: id,
      sub: `${ctx.user.provider}:${ctx.user.subject}`,
      name: ctx.user.username,
      displayName: ctx.user.display_name,
      groups: ctx.groups,
      admin: ctx.capabilities.has('apps.admin'),
      iat: Math.floor(Date.now() / 1000),
    })
    await forward(req, res, { upstream, path: rest + url.search, identity })
  })

  const deployable = async (req) => {
    const ctx = await holder(req, 'services.manage')
    if (!config.apps.deploy) throw new HttpError(501, 'deploying app services is turned off on this server')
    return ctx
  }

  route('PUT', /^\/admin\/apps\/([^/]+)$/, async (req, res, [id]) => {
    const ctx = await deployable(req)
    appId(id)
    const { spec, error } = specFromManifest(readCatalogueManifest(config.apps.catalogueDir, id), {
      imagePrefixes: config.apps.imagePrefixes,
    })
    if (error) throw new HttpError(422, error)
    const result = await store.requestAppDeploy(pool, {
      appId: id,
      slug: slugFor(id),
      spec,
      userId: ctx.user.id,
      portRange: config.apps.portRange,
      secret: newGatewaySecret(),
    })
    if (result.full) throw new HttpError(507, 'no free port is left for another app service')
    console.log(`[proserver] app deploy requested: ${id} ${spec.version} by ${ctx.user.username}`)
    await directory.audit(pool, by(ctx), 'app.deploy', id, { version: spec.version })
    sendJson(res, 202, { status: 'pending', version: spec.version })
  })

  route('POST', /^\/admin\/apps\/([^/]+)\/rollback$/, async (req, res, [id]) => {
    const ctx = await deployable(req)
    if (!(await store.requestAppRollback(pool, { appId: appId(id), userId: ctx.user.id }))) {
      throw new HttpError(409, 'there is no previous version to go back to')
    }
    console.log(`[proserver] app rollback requested: ${id} by ${ctx.user.username}`)
    await directory.audit(pool, by(ctx), 'app.rollback', id)
    sendJson(res, 202, { status: 'pending' })
  })

  route('DELETE', /^\/admin\/apps\/([^/]+)$/, async (req, res, [id]) => {
    const ctx = await deployable(req)
    if (!(await store.requestAppStop(pool, { appId: appId(id), userId: ctx.user.id }))) throw new HttpError(404, 'not found')
    console.log(`[proserver] app stop requested: ${id} by ${ctx.user.username}`)
    await directory.audit(pool, by(ctx), 'app.stop', id)
    sendJson(res, 202, { status: 'pending' })
  })

  /* --- administration ------------------------------------------------------ */

  /** Signed in, with a role that has `need`. directory.mjs asks again, under its lock. */
  async function holder(req, need) {
    const ctx = await required(req)
    if (!ctx.capabilities.has(need)) throw new HttpError(403, 'Your role does not allow that.')
    return ctx
  }
  const by = ({ user }) => ({
    id: user.id,
    name: `${user.provider}:${user.username}`,
    policy: async (c) => (await standing(user, providers.get(user.provider), c)).policy,
    config,
  })

  const numericId = (s) => {
    if (!/^\d{1,18}$/.test(s)) throw new HttpError(400, 'not an id')
    return s
  }
  const text = (v, what, max, { empty = false } = {}) => {
    const out = typeof v === 'string' ? v.trim() : null
    if (out === null || (!out && !empty) || out.length > max || /[\u0000-\u001f\u007f]/.test(out)) {
      throw new HttpError(400, `${what}: expected text of up to ${max} characters`)
    }
    return out
  }

  /** A route that only reads. */
  const view = (pattern, need, answer) =>
    route('GET', pattern, async (req, res, params) => {
      const ctx = await holder(req, need)
      sendLargeJson(req, res, await answer({ ctx, req, params }))
    })
  /** A route that changes something. What it returns is sent, or `{ ok: true }`. */
  const act = (method, pattern, need, run) =>
    route(method, pattern, async (req, res, params) => {
      const ctx = await holder(req, need)
      sendJson(res, 200, (await run({ by: by(ctx), req, params })) ?? { ok: true })
    })

  const localProvider = (id) => {
    const locals = config.providers.filter((p) => p.kind === 'local')
    const p = id === undefined && locals.length === 1 ? locals[0] : locals.find((x) => x.id === id)
    if (!p) throw new HttpError(400, 'provider: expected one that keeps passwords here')
    return p
  }
  const newPassword = async (password, provider) => {
    const problem = passwordProblem(password, provider)
    if (problem) throw new HttpError(400, `${problem[0].toUpperCase()}${problem.slice(1)}.`)
    return hashPassword(password)
  }

  view(/^\/admin\/users$/, 'directory.read', async ({ ctx }) => ({
    self: Number(ctx.user.id),
    users: (await directory.listUsers(pool)).map((u) => {
      const p = config.providers.find((x) => x.id === u.provider)
      const { account, ...rest } = u
      // A provider since taken out of the settings has no limit to be over.
      const locked =
        !!p && !!account && account.failures >= p.maxAttempts && Date.now() - account.lastFailed?.getTime() < p.lockMinutes * 60_000
      return { ...rest, account: account ? { failures: account.failures, locked } : null }
    }),
  }))

  act('POST', /^\/admin\/users$/, 'users.manage', async ({ by, req }) => {
    const body = await readJson(req)
    const provider = localProvider(body.provider)
    const username = normalizeUsername(body.username)
    if (!USERNAME.test(username)) {
      throw new HttpError(400, 'A name is a-z, 0-9, . _ - (up to 64), starting with a letter or digit.')
    }
    const groups = body.groups ?? []
    if (!Array.isArray(groups)) throw new HttpError(400, 'groups: expected a list of ids')
    const id = await directory.createLocalUser(pool, by, {
      provider: provider.id,
      username,
      displayName: body.displayName ? text(body.displayName, 'displayName', 200) : username,
      groups: groups.map((g) => numericId(String(g))),
      passwordHash: await newPassword(body.password, provider),
    })
    return { id }
  })

  act('PATCH', /^\/admin\/users\/([^/]+)$/, 'users.manage', async ({ by, req, params: [id] }) => {
    const { disabled, displayName } = await readJson(req)
    if ((disabled === undefined) === (displayName === undefined)) throw new HttpError(400, 'expected { disabled } or { displayName }')
    if (displayName !== undefined) return void (await directory.renameUser(pool, by, numericId(id), text(displayName, 'displayName', 200)))
    if (typeof disabled !== 'boolean') throw new HttpError(400, 'disabled: expected true or false')
    await directory.setDisabled(pool, by, numericId(id), disabled)
  })

  act('PUT', /^\/admin\/users\/([^/]+)\/password$/, 'users.manage', async ({ by, req, params: [id] }) => {
    const user = await directory.getUser(pool, numericId(id))
    if (!user) throw new HttpError(404, 'That user no longer exists.')
    const provider = config.providers.find((p) => p.id === user.provider && p.kind === 'local')
    if (!provider) throw new HttpError(409, `${user.username} does not have a password kept here.`)
    await directory.setPassword(pool, by, id, await newPassword((await readJson(req)).password, provider))
  })

  act('POST', /^\/admin\/users\/([^/]+)\/unlock$/, 'users.manage', async ({ by, params: [id] }) => {
    await directory.unlockUser(pool, by, numericId(id))
  })

  act('POST', /^\/admin\/users\/([^/]+)\/signout$/, 'users.manage', async ({ by, params: [id] }) => ({
    sessions: await directory.signOutUser(pool, by, numericId(id)),
  }))

  act('DELETE', /^\/admin\/users\/([^/]+)$/, 'users.manage', async ({ by, params: [id] }) => {
    await directory.deleteUser(pool, by, numericId(id))
    // Now if it can be; server.mjs asks again for as long as it cannot.
    void removeContainers().catch((err) => console.error('[proserver] container removal:', err.message))
  })

  /** What it all comes to for one person, and which policy each part is from. */
  view(/^\/admin\/users\/([^/]+)\/effective$/, 'directory.read', async ({ params: [id] }) => {
    const user = await directory.getUser(pool, numericId(id))
    if (!user) throw new HttpError(404, 'That user no longer exists.')
    const { capabilities, policy, everyone, policies } = await standing(user, providers.get(user.provider))
    return {
      policy,
      capabilities: [...capabilities].sort(),
      unrestricted: capabilities.has('desktop.unrestricted'),
      /** Which of their policies there are, and the groups each comes through. */
      policies: policies.map(({ name, groups }) => ({ name, groups })),
      from: explainPolicy({ everyone, policies }),
    }
  })

  view(/^\/admin\/groups$/, 'directory.read', async () => ({ groups: await directory.listGroups(pool) }))

  act('POST', /^\/admin\/groups$/, 'groups.manage', async ({ by, req }) => {
    const { name, description } = await readJson(req)
    if (typeof name !== 'string' || !GROUP_NAME.test(name.trim())) throw new HttpError(400, 'expected { name }')
    const id = await directory.createGroup(pool, by, {
      name: name.trim(),
      description: text(description ?? '', 'description', 500, { empty: true }),
    })
    return { id }
  })

  act('PATCH', /^\/admin\/groups\/([^/]+)$/, 'groups.manage', async ({ by, req, params: [id] }) => {
    const { description } = await readJson(req)
    await directory.describeGroup(pool, by, numericId(id), text(description, 'description', 500, { empty: true }))
  })

  act('DELETE', /^\/admin\/groups\/([^/]+)$/, 'groups.manage', async ({ by, params: [id] }) => {
    await directory.deleteGroup(pool, by, numericId(id))
  })

  act('PUT', /^\/admin\/groups\/([^/]+)\/members\/([^/]+)$/, 'groups.manage', async ({ by, params: [id, userId] }) => {
    await directory.addMember(pool, by, numericId(id), numericId(userId))
  })

  act('DELETE', /^\/admin\/groups\/([^/]+)\/members\/([^/]+)$/, 'groups.manage', async ({ by, params: [id, userId] }) => {
    await directory.removeMember(pool, by, numericId(id), numericId(userId))
  })

  view(/^\/admin\/roles$/, 'directory.read', async () => ({ roles: await directory.listRoles(pool) }))

  act('PUT', /^\/admin\/(user|group)s\/([^/]+)\/roles\/([^/]+)$/, 'roles.manage', async ({ by, params: [what, id, role] }) => {
    await directory.setRole(pool, by, what, numericId(id), role, true)
  })

  act('DELETE', /^\/admin\/(user|group)s\/([^/]+)\/roles\/([^/]+)$/, 'roles.manage', async ({ by, params: [what, id, role] }) => {
    await directory.setRole(pool, by, what, numericId(id), role, false)
  })

  view(/^\/admin\/policies$/, 'directory.read', async () => ({ policies: await directory.listPolicies(pool) }))

  const policyBody = async (req) => {
    const { name, description, settings } = await readJson(req)
    return {
      ...(name === undefined ? {} : { name: text(name, 'name', 100) }),
      ...(description === undefined ? {} : { description: text(description, 'description', 500, { empty: true }) }),
      ...(settings === undefined ? {} : { settings: parseSettings(settings) }),
    }
  }

  act('POST', /^\/admin\/policies$/, 'policies.manage', async ({ by, req }) => {
    const body = await policyBody(req)
    if (!body.name) throw new HttpError(400, 'Give the policy a name.')
    return { id: await directory.createPolicy(pool, by, body) }
  })

  act('PATCH', /^\/admin\/policies\/([^/]+)$/, 'policies.manage', async ({ by, req, params: [id] }) => {
    const body = await policyBody(req)
    if (!Object.keys(body).length) throw new HttpError(400, 'expected { name, description, settings } or some of them')
    await directory.updatePolicy(pool, by, numericId(id), body)
  })

  act('DELETE', /^\/admin\/policies\/([^/]+)$/, 'policies.manage', async ({ by, params: [id] }) => {
    await directory.deletePolicy(pool, by, numericId(id))
  })

  act('PUT', /^\/admin\/groups\/([^/]+)\/policies\/([^/]+)$/, 'policies.manage', async ({ by, params: [id, policy] }) => {
    await directory.setGroupPolicy(pool, by, numericId(id), numericId(policy), true)
  })

  act('DELETE', /^\/admin\/groups\/([^/]+)\/policies\/([^/]+)$/, 'policies.manage', async ({ by, params: [id, policy] }) => {
    await directory.setGroupPolicy(pool, by, numericId(id), numericId(policy), false)
  })

  /* Everyone's BeanContainer. A key is a hash and opens nothing: it is how to name one whose user is gone. */
  const overview = () => {
    if (!containers) throw new HttpError(404, 'This server has no BeanContainer.')
    return containers.overview()
  }
  const owners = async () => {
    const { rows } = await pool.query('SELECT id, provider, subject, username FROM users')
    return new Map(rows.map((u) => [containers.key(u), u]))
  }

  view(/^\/admin\/containers$/, 'directory.read', async () => {
    const [{ running, defaults, ceiling }, set, users] = await Promise.all([overview(), store.containerLimits(pool), owners()])
    return {
      running: running.map((c) => ({ ...c, user: users.has(c.key) ? Number(users.get(c.key).id) : null })),
      limits: { memory: set.memory ?? defaults.memory, running: set.running ?? defaults.running },
      defaults,
      ceiling,
    }
  })

  act('PUT', /^\/admin\/containers\/limits$/, 'containers.manage', async ({ by, req }) => {
    const { defaults, ceiling } = await overview()
    const body = await readJson(req)
    const whole = (v, least, most) => Number.isInteger(v) && v >= least && v <= most
    if (!whole(body.running, 1, 1000)) throw new HttpError(400, 'How many run at once is a whole number from 1 to 1000.')
    if (!whole(body.memory, MIN_CONTAINER_MB, 1024 * 1024)) {
      throw new HttpError(400, `The memory for each is a whole number of MB, and at least ${MIN_CONTAINER_MB}.`)
    }
    // The server's own numbers are always allowed: whoever set them set the rest too.
    const own = body.running === defaults.running && body.memory === defaults.memory
    if (!own && ceiling && body.running * body.memory > ceiling) {
      throw new HttpError(
        400,
        `${body.running} containers of ${body.memory} MB are ${body.running * body.memory} MB, and this server has ${ceiling} MB for all of them. ` +
          'Lower one of the two, or raise SHELLSD_MEMORY on the server.',
      )
    }
    // Not written down when it is the server's own, so that it follows that if it changes.
    const unless = (key) => (body[key] === defaults[key] ? null : body[key])
    await directory.setContainerLimits(pool, by, { memory: unless('memory'), running: unless('running') })
  })

  act('POST', /^\/admin\/containers\/([0-9a-f]{32})\/stop$/, 'containers.manage', async ({ by, params: [key] }) => {
    const { running } = await overview()
    const user = (await owners()).get(key)
    if (user) await directory.mayStopContainer(pool, by, user.id)
    if (!running.some((c) => c.key === key)) throw new HttpError(409, 'That container has already stopped.')
    await containers.stopKey(key)
    await directory.audit(pool, by, 'container.stop', user ? `${user.provider}:${user.username}` : 'a deleted user')
  })

  /* Drives: the organisation's, and that people have their own. Personal ones show no more than where they lead. */
  const withDrives = () => {
    if (!drives) throw new HttpError(404, 'This server has no drives. Whoever runs it can turn them on with DRIVES_KEY.')
    return drives
  }
  view(/^\/admin\/drives$/, 'drives.manage', async () => ({ drives: await withDrives().overview() }))
  const manage = (method, pattern, run) =>
    route(method, pattern, async (req, res, [id]) => {
      const ctx = await holder(req, 'drives.manage')
      sendJson(res, 200, (await run(withDrives(), ctx, req, id)) ?? { ok: true })
    })
  manage('POST', /^\/admin\/drives$/, async (d, ctx, req) => d.saveShared(ctx, by(ctx), await readJson(req, 64 * 1024)))
  manage('POST', /^\/admin\/drives\/test$/, async (d, ctx, req) => d.test(ctx, await readJson(req, 64 * 1024), { organisation: true }))
  manage('PUT', /^\/admin\/drives\/([^/]+)$/, async (d, ctx, req, id) => d.saveShared(ctx, by(ctx), await readJson(req, 64 * 1024), id))
  manage('DELETE', /^\/admin\/drives\/([^/]+)$/, async (d, ctx, req, id) => d.removeAny(by(ctx), id))

  /** How people sign in. Set in the server's configuration; never a secret here. */
  view(/^\/admin\/providers$/, 'directory.read', async () => ({
    containers: !!containers,
    drives: !!drives,
    providers: config.providers.map((p) => ({
      id: p.id,
      kind: p.kind,
      label: p.label,
      domains: p.domains,
      requireGroups: p.requireGroups,
      ...(p.kind === 'oidc' ? { issuer: p.issuer, groupsClaim: p.groupsClaim } : {}),
      ...(p.kind === 'local' ? { minPassword: p.minLength, maxAttempts: p.maxAttempts, lockMinutes: p.lockMinutes } : {}),
      ...(p.kind === 'anonymous' ? { persist: p.persist } : {}),
    })),
  }))

  view(/^\/admin\/audit$/, 'audit.read', async ({ req }) => {
    const before = queryOf(req).get('before')
    return { entries: await directory.readAudit(pool, { before: before === null ? null : numericId(before) }) }
  })

  /* --- dispatch ------------------------------------------------------------ */

  async function handle(req, res) {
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
        if (typeof r.method === 'string' ? r.method !== req.method : !r.method.test(req.method)) continue
        await r.handler(req, res, m.slice(1).map((v) => (v === undefined ? undefined : decodeURIComponent(v))))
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

  const close = () => {
    containers?.close()
    drives?.close()
  }
  return Object.assign(handle, { upgrade, removeContainers, close })
}

/** A failed sign-in goes back to the login screen with a sentence to show. */
function loginError(res, message, setCookie) {
  redirect(res, `/?login_error=${encodeURIComponent(message)}`, setCookie ? { 'Set-Cookie': setCookie } : {})
}

/** `digits` bounds it to the column it is compared with: an integer, or the drive's bigint. */
function ifMatch(req, digits = 9) {
  const raw = String(req.headers['if-match'] ?? '').replace(/^W\//, '').replace(/"/g, '').trim()
  if (!/^\d+$/.test(raw) || raw.length > digits) throw new HttpError(428, 'If-Match: the version last seen is required')
  return Number(raw)
}

/** The version of a file on an S3 drive, which is the storage server's own and only ever handed back to it. */
function etag(req) {
  const raw = req.headers['if-match'] ?? ''
  if (!/^"[\x21\x23-\x7e]{1,200}"$/.test(raw)) throw new HttpError(428, 'If-Match: the version last seen is required')
  return raw
}

/** What a policy decides (policy.mjs). A setting left out, or null, is as in Everyone's. */
function parseSettings(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'settings: expected an object')
  // Not left out quietly: whoever sends it believes they have given somebody a shell.
  if (body.allowContainer) throw new HttpError(400, 'BeanContainer is given by the role "beancontainer", not by a policy.')
  const idsOr = (word) => (v) => v === word || (Array.isArray(v) && v.every((x) => typeof x === 'string' && APP_ID.test(x)))
  const flag = [(v) => typeof v === 'boolean', 'true or false']
  const kinds = {
    apps: [idsOr('*'), '"*" or a list of app ids'],
    allowInstall: flag,
    allowFactoryReset: flag,
    allowShutdown: flag,
    allowOwnDrives: flag,
    sharedDrive: [(v) => SHARED_ACCESS.includes(v), 'none, read or write'],
    startup: [idsOr('own'), '"own" or a list of app ids'],
  }
  const out = {}
  for (const [key, value] of Object.entries(body)) {
    if (!SETTINGS.includes(key)) throw new HttpError(400, `${key}: not a setting`)
    if (value === null) continue
    const [fits, expected] = kinds[key]
    if (!fits(value)) throw new HttpError(400, `${key}: expected ${expected}`)
    out[key] = Array.isArray(value) ? [...new Set(value)] : value
  }
  return out
}

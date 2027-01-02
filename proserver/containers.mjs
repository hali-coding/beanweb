import { createHash } from 'node:crypto'
import { request } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import { signIdentity } from './apps.mjs'
import { BEHIND_FAILED, HttpError } from './http.mjs'
import { CONTAINER_APP } from './policy.mjs'

/**
 * BeanContainer, this server's half. It decides who may have a shell and
 * carries the bytes; the containers are proshell's (proshell/README.md), which
 * trusts the signed header made here and nothing else.
 *
 *  - **A WebSocket is a GET, so the check every write gets does not cover
 *    it**, and SameSite counts another site on the same domain as our own. The
 *    upgrade therefore asks for the exact `Origin` itself.
 *  - **It outlives the request that opened it.** The session and the policy
 *    are looked at again every `RECHECK_MS`, without counting as use: an open
 *    window is not a person. What is typed does count.
 *  - **The shell is a stream**, so none of the gateway's limits fit it. A side
 *    that cannot keep up makes the other one wait.
 */

/** The broker's 4000, 4002 and 4003 pass through; this one is ours. */
export const CLOSE_NOT_ALLOWED = 4001
const NOT_ALLOWED = 'Your account may not use BeanContainer.'
const LOGGED_OUT = 'You have been logged out.'
const RECHECK_MS = 30_000
/** nginx drops a connection with nothing on it for 60 seconds. */
const PING_MS = 25_000
const MAX_MESSAGE = 1024 * 1024
const HIGH_WATER = 1024 * 1024
const MB = 1024 * 1024

/**
 * Whose container, as the broker knows them. The id and the identity both: a
 * database put back from a backup hands out the same ids to other people, and
 * none of them may find someone's files behind it.
 */
export const containerKey = ({ id, provider, subject }) =>
  createHash('sha256').update(JSON.stringify([String(id), provider, subject])).digest('hex').slice(0, 32)

export function createContainers({ config, context, recheckMs = RECHECK_MS }) {
  const { url, secret } = config.containers
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false })
  const headers = (claims) => ({
    'x-beanweb-identity': signIdentity(secret, { app: CONTAINER_APP, ...claims, iat: Math.floor(Date.now() / 1000) }),
  })
  /** About everyone's. The broker takes it for that and for no one container. */
  const EVERYONE = { admin: true }

  /** One request to the broker, about one user's container. */
  const call = (key, method, path, body) => ask({ user: key }, method, path, body)

  function ask(claims, method, path, body) {
    return new Promise((resolve, reject) => {
      const down = () => reject(new HttpError(503, 'BeanContainer is not running on this server right now.'))
      const req = request(new URL(path, url), { method, headers: headers(claims), timeout: 60_000 }, (res) => {
        let text = ''
        res.on('data', (c) => (text += c))
        res.on('error', down)
        res.on('end', () => {
          let answer
          try {
            answer = JSON.parse(text)
          } catch {
            return down()
          }
          if (res.statusCode === 200) resolve(answer)
          else reject(new HttpError(res.statusCode === 400 ? 400 : BEHIND_FAILED, answer.error ?? 'BeanContainer is not working right now.'))
        })
      })
      req.on('timeout', () => req.destroy(new Error('timed out')))
      req.on('error', down)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
  }

  /**
   * `ctx` has been checked: signed in, from our own page, allowed a container.
   * `limits` are an administrator's, and go with every window: the one that
   * starts a container is the one they are for.
   */
  function attach(req, socket, head, ctx, query, limits = {}) {
    const target = new URL('/attach', url)
    target.protocol = 'ws:'
    const claims = {
      user: containerKey(ctx.user),
      name: ctx.user.username,
      limits: { memory: limits.memory ? limits.memory * MB : undefined, running: limits.running ?? undefined },
    }
    for (const name of ['id', 'shell', 'cols', 'rows']) target.searchParams.set(name, query.get(name) ?? '')

    sockets.handleUpgrade(req, socket, head, (browser) => {
      browser.pause() // until there is somewhere for it to go
      const broker = new WebSocket(target, { headers: headers(claims), perMessageDeflate: false })
      let alive = true
      let typed = Date.now()

      const finish = (code, reason) => {
        clearInterval(recheck)
        clearInterval(ping)
        // A paused socket never reads the other side's goodbye.
        browser.resume()
        browser.close(code, reason)
        broker.terminate()
      }

      const recheck = setInterval(async () => {
        const now = await context(req, { touch: false }).catch(() => undefined)
        // A database that did not answer is not a sign-out.
        if (now === undefined || now?.policy.allowContainer) return
        finish(CLOSE_NOT_ALLOWED, now ? NOT_ALLOWED : LOGGED_OUT)
      }, recheckMs)
      const ping = setInterval(() => {
        if (!alive) return browser.terminate()
        alive = false
        browser.ping()
      }, PING_MS)

      broker.on('open', () => browser.resume())
      broker.on('message', (data) => {
        browser.send(data, () => {
          if (browser.bufferedAmount < HIGH_WATER / 2) broker.resume()
        })
        if (browser.bufferedAmount > HIGH_WATER) broker.pause()
      })
      broker.on('close', (code, reason) => {
        if (code >= 4000) finish(code, reason.toString())
        else finish(1011, 'The connection to BeanContainer was lost.')
      })
      broker.on('error', () => finish(1011, 'BeanContainer is not running on this server right now.'))

      browser.on('pong', () => (alive = true))
      browser.on('message', (data) => {
        alive = true
        if (Date.now() - typed > 60_000) {
          typed = Date.now()
          void context(req).catch(() => undefined)
        }
        broker.send(data, () => {
          if (broker.bufferedAmount < HIGH_WATER / 2) browser.resume()
        })
        if (broker.bufferedAmount > HIGH_WATER) browser.pause()
      })
      browser.on('error', () => browser.terminate())
      browser.on('close', () => {
        clearInterval(recheck)
        clearInterval(ping)
        broker.terminate()
      })
    })
  }

  return {
    status: (user) => call(containerKey(user), 'GET', '/status'),
    resize: (user, size) => call(containerKey(user), 'POST', '/resize', size),
    shells: (user) => call(containerKey(user), 'GET', '/shells'),
    end: (user, shell) => call(containerKey(user), 'POST', '/end', { shell }),
    keep: (user, minutes) => call(containerKey(user), 'POST', '/keep', { minutes }),
    stop: (user) => call(containerKey(user), 'POST', '/stop'),
    reset: (user) => call(containerKey(user), 'POST', '/reset'),
    /** The storage too, which a reset keeps. */
    erase: (user) => call(containerKey(user), 'POST', '/erase'),
    attach,
    key: containerKey,
    /** Everyone's that runs, by key, and the broker's own limits. Memory in MB. */
    async overview() {
      const { running, defaults, ceiling } = await ask(EVERYONE, 'GET', '/running')
      const mb = (n) => Math.round(n / MB)
      return {
        running: running.map(({ user, memory, ...rest }) => ({ key: user, memory: mb(memory), ...rest })),
        defaults: { ...defaults, memory: mb(defaults.memory) },
        ceiling: ceiling && mb(ceiling),
      }
    },
    stopKey: (key) => call(key, 'POST', '/stop'),
    /**
     * No shell for this one. Said on an open socket, because a page is not told
     * why a handshake failed: it would look like a lost connection, and be
     * tried again for ever.
     */
    refuse: (req, socket, head, ctx) =>
      sockets.handleUpgrade(req, socket, head, (ws) => {
        ws.on('error', () => ws.terminate())
        ws.close(CLOSE_NOT_ALLOWED, ctx ? NOT_ALLOWED : LOGGED_OUT)
      }),
    /** For a server that is stopping: a socket left open would hold it up. */
    close: () =>
      sockets.clients.forEach((ws) => {
        ws.resume() // as in finish(): a paused one would never let go
        ws.close(1012, 'BeanWeb is restarting.')
      }),
  }
}

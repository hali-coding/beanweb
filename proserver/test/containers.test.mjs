import { test, describe, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createTcp } from 'node:net'
import { createHmac, randomUUID } from 'node:crypto'
import { WebSocket, WebSocketServer } from 'ws'
import { needsDb, signedIn, startApp } from './helpers.mjs'
import * as directory from '../directory.mjs'
import * as store from '../store.mjs'
import { containerKey, createContainers } from '../containers.mjs'
import { OPEN, resolvePolicy } from '../policy.mjs'

/** BeanContainer's gate, against a stand-in for the broker that echoes. */

const SECRET = 's'.repeat(40)

async function startBroker() {
  const seen = [] // [method, path, user]
  const sockets = new WebSocketServer({ noServer: true })
  const state = { seen, down: false, sockets }
  const who = (req) => {
    const [data, mac] = String(req.headers['x-beanweb-identity']).split('.')
    assert.equal(mac, createHmac('sha256', SECRET).update(data).digest('base64url'))
    assert.equal(req.headers.cookie, undefined, 'the session must stop at proserver')
    state.claims = JSON.parse(Buffer.from(data, 'base64url'))
    return state.claims.user
  }
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    seen.push([req.method, req.url, who(req), body])
    res.writeHead(state.down ? 500 : 200)
    if (req.url === '/running' && !state.down) return res.end(JSON.stringify({ ...state.overview, asked: assert.equal(state.claims.admin, true) }))
    res.end(JSON.stringify(state.down ? { error: 'broken' } : { ok: true, state: 'running' }))
  })
  server.on('upgrade', (req, socket, head) => {
    seen.push(['WS', req.url, who(req), JSON.parse(Buffer.from(req.headers['x-beanweb-identity'].split('.')[0], 'base64url')).name])
    sockets.handleUpgrade(req, socket, head, (ws) => {
      ws.send('hello')
      ws.on('message', (d) => (String(d) === 'exit' ? ws.close(4000, 'The shell has ended.') : ws.send(`echo:${d}`)))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return Object.assign(state, {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => (sockets.clients.forEach((c) => c.terminate()), server.closeAllConnections(), new Promise((r) => server.close(r))),
  })
}

test('a container is a permission of its own, never part of "every app"', () => {
  const everyone = { name: 'Everyone', settings: OPEN }
  assert.equal(resolvePolicy({ everyone }).allowContainer, false)
  assert.equal(resolvePolicy({ everyone, unrestricted: true, container: true }).allowContainer, true)
  assert.equal(resolvePolicy({ everyone, unrestricted: true }).allowContainer, false)
  const listed = resolvePolicy({ everyone, policies: [{ name: 'few', settings: { apps: ['tracker'] } }], container: true })
  assert.deepEqual(listed.apps, ['beancontainer', 'tracker'], 'it brings the app with it')
})

test('a container key is a person, not a row number', () => {
  const ada = { id: '7', provider: 'okta', subject: 'ada' }
  assert.match(containerKey(ada), /^[0-9a-f]{32}$/)
  assert.equal(containerKey(ada), containerKey({ ...ada, id: 7 }))
  assert.notEqual(containerKey(ada), containerKey({ ...ada, subject: 'bob' }))
})

describe('BeanContainer', needsDb, () => {
  let app, broker, ada, bob, guest, power

  const person = async (username, groups = []) => {
    const user = await store.upsertUser(app.pool, { provider: 'local', subject: username, username, displayName: username, groups })
    const client = app.client()
    const token = await store.createSession(app.pool, { userId: user.id, provider: 'local', hours: 1 })
    client.jar.set(app.origin, new Map([['beanweb_pro_session', token]]))
    return { user, client, token, key: containerKey(user) }
  }
  const allow = (on) => directory.setRole(app.pool, app.by, 'group', power, 'beancontainer', on)

  /** Open the shell; resolves to the refusal's status, or the live socket. */
  const attach = (cookie, origin = app.origin) =>
    new Promise((resolve) => {
      const headers = { ...(cookie ? { cookie: `beanweb_pro_session=${cookie}` } : {}), ...(origin ? { origin } : {}) }
      const ws = new WebSocket(`${app.origin.replace('http', 'ws')}/api/pro/container/attach?id=${randomUUID()}&shell=tab-0123abcd&cols=90&rows=30`, { headers })
      const got = []
      ws.on('message', (d) => got.push(String(d)))
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode))
      ws.on('error', () => undefined)
      ws.on('open', () =>
        resolve({
          ws,
          got,
          closed: new Promise((r) => ws.on('close', (code, reason) => r([code, String(reason)]))),
          until: async (text) => {
            for (let i = 0; i < 100 && !got.includes(text); i++) await new Promise((r) => setTimeout(r, 20))
            assert.ok(got.includes(text), `never got "${text}", only ${got}`)
          },
        }),
      )
    })

  before(async () => {
    broker = await startBroker()
    app = await startApp(
      { AUTH_PROVIDERS: 'local,kiosk', AUTH_KIOSK_PERSIST: 'true', BEANCONTAINER: 'on', CONTAINER_URL: broker.url, CONTAINER_SECRET: SECRET },
      { recheckMs: 60 },
    )
    ada = await person('ada', ['power'])
    bob = await person('bob')
    power = (await directory.listGroups(app.pool)).find((g) => g.name === 'power').id
    guest = app.client()
    await guest.json('/api/pro/auth/kiosk/login', { method: 'POST' })
  })
  beforeEach(async () => {
    await allow(true)
    broker.seen.length = 0
    broker.down = false
  })
  after(async () => {
    await app?.close()
    await broker?.close()
  })

  test('carries a shell both ways, naming the user', async () => {
    const shell = await attach(ada.token)
    await shell.until('hello')
    shell.ws.send('ls')
    await shell.until('echo:ls')
    assert.equal(broker.seen[0][2], ada.key)
    assert.equal(broker.seen[0][3], 'ada')
    assert.match(broker.seen[0][1], /shell=tab-0123abcd&cols=90&rows=30/)
    shell.ws.send('exit')
    assert.deepEqual(await shell.closed, [4000, 'The shell has ended.'])
  })

  test('refuses everyone else, before the broker hears of it', async () => {
    // Said on the socket, or a page would take it for a lost connection.
    const told = async (cookie) => (await attach(cookie)).closed
    assert.deepEqual(await told(null), [4001, 'You have been logged out.'])
    assert.deepEqual(await told('nonsense'), [4001, 'You have been logged out.'])
    assert.equal(await attach(ada.token, 'https://other.halicode.com'), 403)
    assert.equal(await attach(ada.token, null), 403)
    assert.deepEqual(await told(bob.token), [4001, 'Your account may not use BeanContainer.'])
    // A guest, even one that keeps a desktop and is in an allowed group.
    await directory.addMember(app.pool, app.by, power, (await directory.listUsers(app.pool)).find((u) => u.provider === 'kiosk').id)
    assert.equal((await told(guest.cookies().get('beanweb_pro_session')))[0], 4001)
    assert.equal((await guest.json('/api/pro/container')).status, 403)
    assert.equal((await bob.client.json('/api/pro/container/reset', { method: 'POST' })).status, 403)
    assert.equal((await ada.client.json('/api/pro/container/reset', { method: 'POST', headers: { origin: 'https://evil.example' } })).status, 403)
    assert.deepEqual(broker.seen, [])
  })

  test('cuts off someone whose access is taken away, and someone who logs out', async () => {
    const shell = await attach(ada.token)
    await shell.until('hello')
    await allow(false)
    assert.equal((await shell.closed)[0], 4001)
    await allow(true)
    const other = await person('cy', ['power'])
    const second = await attach(other.token)
    await second.until('hello')
    await other.client.json('/api/pro/logout', { method: 'POST' })
    assert.deepEqual(await second.closed, [4001, 'You have been logged out.'])
  })

  test('an open window does not keep a session from going idle', async () => {
    const shell = await attach(ada.token)
    await shell.until('hello')
    await app.pool.query(`UPDATE sessions SET last_seen = now() - interval '10 minutes'`)
    const again = await attach(ada.token) // as a window left open does when the line drops
    await again.until('hello')
    again.ws.terminate()
    await new Promise((r) => setTimeout(r, 250)) // several rechecks
    const { rows } = await app.pool.query(`SELECT max(last_seen) < now() - interval '9 minutes' AS idle FROM sessions`)
    assert.equal(rows[0].idle, true)
    shell.ws.terminate()
  })

  test('resize, stop, reset and erase are about one\'s own container', async () => {
    const post = (path, body) => ada.client.json(`/api/pro/container/${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) })
    assert.equal((await post('resize', { id: 'x', cols: 80, rows: 24, user: bob.key })).status, 200)
    assert.equal((await post('keep', { minutes: null })).status, 200)
    assert.deepEqual(JSON.parse(broker.seen.pop()[3]), { minutes: null })
    assert.equal((await ada.client.json('/api/pro/container/shells')).status, 200)
    assert.equal((await bob.client.json('/api/pro/container/shells')).status, 403)
    assert.equal((await post('end', { shell: 'main' })).status, 200)
    assert.deepEqual(broker.seen.splice(-2).map((s) => [s[1], s[2], s[3]]), [['/shells', ada.key, ''], ['/end', ada.key, '{"shell":"main"}']])
    assert.equal((await post('stop')).status, 200)
    assert.equal((await post('reset')).status, 200)
    assert.equal((await post('erase')).status, 200)
    assert.deepEqual(broker.seen.map((s) => [s[1], s[2]]), [['/resize', ada.key], ['/stop', ada.key], ['/reset', ada.key], ['/erase', ada.key]])
    assert.equal(broker.seen[0][3].includes('user'), false)
  })

  test('a deleted user\'s container goes, however long that takes', async () => {
    const dee = await person('dee', ['power'])
    broker.down = true
    await app.pool.query('DELETE FROM users WHERE id = $1', [dee.user.id]) // as accounts.mjs does
    await assert.rejects(app.app.removeContainers())
    assert.equal((await store.containerRemovals(app.pool)).length, 1)
    broker.down = false
    await app.app.removeContainers()
    assert.deepEqual(broker.seen.at(-1).slice(1, 3), ['/erase', dee.key], 'the storage as well')
    assert.deepEqual(await store.containerRemovals(app.pool), [])
  })

  const MB = 1024 ** 2
  const one = (user) => ({ user, windows: 1, idleSince: null, keep: 120, started: '2026-01-01T00:00:00Z', memory: 1024 * MB })

  test('an Administrator sees whose run, and stops one', async () => {
    const root = await signedIn(app, 'root', { role: 'administrator' })
    const looker = await signedIn(app, 'looker', { role: 'auditor' })
    const stranger = 'f'.repeat(32)
    broker.overview = { running: [one(ada.key), one(stranger)], defaults: { memory: 1024 * MB, running: 4 }, ceiling: 5120 * MB }
    const seen = (await looker.client.json('/api/pro/admin/containers')).body
    assert.deepEqual(seen.running.map((c) => [c.key, c.user, c.memory, c.keep]), [[ada.key, Number(ada.user.id), 1024, 120], [stranger, null, 1024, 120]])
    assert.deepEqual([seen.limits, seen.ceiling], [{ memory: 1024, running: 4 }, 5120])
    const stop = (who, key) => who.client.json(`/api/pro/admin/containers/${key}/stop`, { method: 'POST' })
    broker.seen.length = 0
    assert.equal((await stop(looker, ada.key)).status, 403)
    assert.equal((await stop(ada, ada.key)).status, 403)
    assert.deepEqual(broker.seen, [])
    assert.equal((await stop(root, ada.key)).status, 200)
    assert.deepEqual(broker.seen.at(-1).slice(0, 3), ['POST', '/stop', ada.key])
    assert.equal((await stop(root, stranger)).status, 200, 'one left behind still takes up room')
    assert.equal((await stop(root, bob.key)).status, 409)
    const { entries } = (await root.client.json('/api/pro/admin/audit')).body
    assert.deepEqual(entries.slice(0, 2).map((e) => [e.action, e.target, e.actor]), [['container.stop', 'a deleted user', 'local:root'], ['container.stop', 'local:ada', 'local:root']])
    broker.down = true
    assert.equal((await stop(root, ada.key)).status, 502)
    assert.equal((await root.client.json('/api/pro/admin/audit')).body.entries.filter((e) => e.action === 'container.stop').length, 2, 'never logged when it was not done')
  })

  test('the limits an Administrator sets go with the next window', async () => {
    const root = await signedIn(app, 'boss', { role: 'administrator' })
    broker.overview = { running: [], defaults: { memory: 1024 * MB, running: 4 }, ceiling: 5120 * MB }
    const set = (running, memory) => root.client.json('/api/pro/admin/containers/limits', { method: 'PUT', body: JSON.stringify({ running, memory }) })
    const sent = async () => {
      const shell = await attach(ada.token)
      await shell.until('hello')
      shell.ws.terminate()
      return broker.claims.limits
    }
    assert.deepEqual(await sent(), {})
    for (const bad of [[0, 512], [1.5, 512], ['2', 512], [2, 100], [2, undefined], [6, 1024]]) assert.equal((await set(...bad)).status, 400, String(bad))
    assert.match((await set(6, 1024)).body.error, /6144 MB.*5120 MB/)
    assert.equal((await set(8, 512)).status, 200)
    assert.deepEqual(await sent(), { memory: 512 * MB, running: 8 })
    assert.deepEqual((await root.client.json('/api/pro/admin/containers')).body.limits, { memory: 512, running: 8 })
    assert.equal((await set(2, 1024)).status, 200)
    assert.deepEqual(await sent(), { running: 2 }, 'the server\'s own number is not written down')
    broker.overview.ceiling = 1024 * MB
    assert.equal((await set(4, 1024)).status, 200, 'and can always be gone back to')
    assert.deepEqual(await sent(), {})
    assert.match((await root.client.json('/api/pro/admin/audit')).body.entries[1].detail['at once'], /^2$/)
  })

  test('the session says so, and it is nothing but a shell', async () => {
    assert.equal((await ada.client.json('/api/pro/session')).body.policy.allowContainer, true)
    assert.equal((await bob.client.json('/api/pro/session')).body.policy.allowContainer, false)
    assert.equal((await ada.client.json('/api/pro/admin/users')).status, 403)
  })
})

test('a shell still being opened does not hold up a server that is stopping', async () => {
  const silent = createTcp((s) => s.on('error', () => undefined)) // a broker that never answers
  await new Promise((r) => silent.listen(0, '127.0.0.1', r))
  const containers = createContainers({
    config: { containers: { url: `http://127.0.0.1:${silent.address().port}`, secret: SECRET } }, context: async () => null,
  })
  const server = createServer()
  server.on('upgrade', (req, socket, head) =>
    containers.attach(req, socket, head, { user: { id: 1, provider: 'local', subject: 'ada', username: 'ada' } }, new URLSearchParams()))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`)
  await new Promise((r) => ws.on('open', r))
  const closed = new Promise((r) => server.close(() => r(true)))
  containers.close()
  try {
    assert.equal(await Promise.race([closed, new Promise((r) => setTimeout(r, 2000, false))]), true)
  } finally {
    ws.terminate()
    silent.close()
  }
})

describe('without BeanContainer', needsDb, () => {
  test('there is nothing to attach to and nobody is told otherwise', async () => {
    const app = await startApp({ AUTH_PROVIDERS: 'local' })
    try {
      const ws = new WebSocket(`${app.origin.replace('http', 'ws')}/api/pro/container/attach`, { origin: app.origin })
      ws.on('error', () => undefined)
      assert.equal(await new Promise((r) => ws.on('unexpected-response', (_q, res) => r(res.statusCode))), 404)
    } finally {
      await app.close()
    }
  })
})

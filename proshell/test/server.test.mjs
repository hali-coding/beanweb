import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { Duplex } from 'node:stream'
import { WebSocket } from 'ws'
import { Refused } from '../containers.mjs'
import { verifyIdentity } from '../identity.mjs'
import { imageTag } from '../image.mjs'
import { createBroker } from '../server.mjs'

const secret = 'k'.repeat(40)
const user = 'a'.repeat(32)
const sign = (claims = {}, key = secret) => {
  const data = Buffer.from(JSON.stringify({ app: 'beancontainer', user, iat: Math.floor(Date.now() / 1000), ...claims })).toString('base64url')
  return `${data}.${createHmac('sha256', key).update(data).digest('base64url')}`
}

let server, base, shell, refuse
const calls = []
before(async () => {
  const containers = {
    status: async (u) => ({ state: 'running', u }),
    resize: async (...a) => (calls.push(['resize', ...a]), true),
    keep: async (...a) => calls.push(['keep', ...a]),
    stop: async (u) => calls.push(['stop', u]),
    reset: async (u) => calls.push(['reset', u]),
    erase: async (u) => calls.push(['erase', u]),
    async open(u, id, cols, rows, name) {
      if (refuse) throw refuse
      shell = { typed: '', left: 0, name }
      shell.stream = new Duplex({ read() {}, write(chunk, _e, done) { shell.typed += chunk; done() } })
      return { stream: shell.stream, leave: () => shell.left++ }
    },
  }
  server = createBroker({ containers, secret })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `127.0.0.1:${server.address().port}`
})
after(() => (server.closeAllConnections(), server.close()))

const attach = (headers = { 'x-beanweb-identity': sign() }, id = randomUUID()) =>
  new Promise((resolve) => {
    const ws = new WebSocket(`ws://${base}/attach?id=${id}`, { headers })
    const out = { ws, text: '', closed: new Promise((r) => ws.on('close', (c, why) => r([c, String(why)]))) }
    ws.on('message', (d) => (out.text += d))
    ws.on('error', () => undefined)
    ws.on('unexpected-response', (_q, res) => resolve(res.statusCode))
    ws.on('open', () => resolve(out))
  })
const soon = () => new Promise((r) => setTimeout(r, 60))

test('only a fresh, correctly signed header is anyone', () => {
  assert.deepEqual(verifyIdentity(sign(), { secret }), { user, name: '' })
  assert.deepEqual(verifyIdentity(sign({ name: 'ada' }), { secret }), { user, name: 'ada' })
  assert.equal(verifyIdentity(sign({ name: { a: 1 } }), { secret }).name, '')
  assert.equal(verifyIdentity(sign({}, 'other'), { secret }), null)
  assert.equal(verifyIdentity(sign({ iat: 1 }), { secret }), null)
  assert.equal(verifyIdentity(sign({ app: 'com.beanweb.crm' }), { secret }), null)
  assert.equal(verifyIdentity(sign({ user: '../etc' }), { secret }), null)
  assert.equal(verifyIdentity(undefined, { secret }), null)
})

test('unsigned requests get nothing', async () => {
  assert.equal((await fetch(`http://${base}/status`)).status, 401)
  assert.equal((await fetch(`http://${base}/reset`, { method: 'POST' })).status, 401)
  assert.equal(await attach({}), 403)
  assert.equal(await attach(undefined, 'not-a-window'), 403)
  assert.deepEqual(calls, [])
})

test('bytes go both ways, and the end of the shell is the end of the socket', async () => {
  const a = await attach({ 'x-beanweb-identity': sign({ name: 'ada' }) })
  await soon()
  assert.equal(shell.name, 'ada')
  a.ws.send('ls\r')
  shell.stream.push('files')
  await soon()
  assert.equal(shell.typed, 'ls\r')
  assert.equal(a.text, 'files')
  shell.stream.push(null)
  assert.equal((await a.closed)[0], 4000)
  assert.ok(shell.left >= 1)
})

test('closing the window leaves the shell', async () => {
  const a = await attach()
  await soon()
  a.ws.close()
  await a.closed
  await soon()
  assert.equal(shell.left, 1)
})

test('a refusal reaches the user as a sentence, promptly', async () => {
  refuse = new Refused('Wait.', { retry: true })
  assert.deepEqual(await (await attach()).closed, [4003, 'Wait.'])
  refuse = new Refused('Full.')
  assert.deepEqual(await (await attach()).closed, [4002, 'Full.'])
  refuse = new Error('secret detail')
  assert.deepEqual(await (await attach()).closed, [4002, 'BeanContainer could not be started.'])
  refuse = null
})

test('resize, stop, reset and erase name the signed user', async () => {
  const post = (path, body = {}) => fetch(`http://${base}${path}`, { method: 'POST', headers: { 'x-beanweb-identity': sign() }, body: JSON.stringify(body) })
  await post('/resize', { id: 'w', cols: 10, rows: 5, user: 'b' })
  await post('/stop')
  await post('/reset')
  await post('/erase')
  assert.deepEqual(calls, [['resize', user, 'w', 10, 5], ['stop', user], ['reset', user], ['erase', user]])
})

test('the image tag follows what is in the folder', () => {
  assert.match(imageTag(), /^beancontainer:[0-9a-f]{16}$/)
  assert.equal(imageTag(), imageTag())
})

test('a time to keep it is checked before it is kept', async () => {
  calls.length = 0
  const keep = (minutes) =>
    fetch(`http://${base}/keep`, { method: 'POST', headers: { 'x-beanweb-identity': sign() }, body: JSON.stringify({ minutes }) }).then((r) => r.status)
  for (const bad of [undefined, 0, -5, 1.5, '30', 1e9]) assert.equal(await keep(bad), 400, String(bad))
  assert.equal(await keep(30), 200)
  assert.equal(await keep(null), 200)
  assert.deepEqual(calls, [['keep', user, 30], ['keep', user, null]])
})

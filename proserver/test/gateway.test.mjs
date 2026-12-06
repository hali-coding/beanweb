import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { forward } from '../gateway.mjs'

function listen(handler) {
  const server = createServer(handler)
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

test('the deadline covers the whole hop, not only an idle socket', async () => {
  // Never idle long enough for a socket timeout, never finished either.
  const timers = new Set()
  const service = await listen((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    const t = setInterval(() => res.write('.'), 20)
    timers.add(t)
    res.on('close', () => clearInterval(t))
  })
  const upstream = `http://127.0.0.1:${service.address().port}`
  const req = { method: 'GET', headers: {} }
  const res = { writeHead() { throw new Error('nothing should be written') }, end() {} }
  const started = Date.now()
  await assert.rejects(
    forward(req, res, { upstream, path: '/slow', identity: 'x', timeoutMs: 150 }),
    (err) => err.status === 504,
  )
  assert.ok(Date.now() - started < 1000, 'gave up at the deadline')
  for (const t of timers) clearInterval(t)
  service.closeAllConnections()
  await new Promise((r) => service.close(r))
})

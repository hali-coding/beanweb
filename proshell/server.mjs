import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import { Refused } from './containers.mjs'
import { IDENTITY_HEADER, verifyIdentity } from './identity.mjs'
import { validKeep } from './keeps.mjs'
import { SHELL } from './plan.mjs'

/**
 * The broker's few routes, all but one of them about the one container the
 * signed header names:
 *
 *   GET  /status                       none, stopped or running, and how long it is kept
 *   GET  /attach?id&shell&cols&rows    (WebSocket) one shell, made if there is none by that name
 *   GET  /shells                       those there are
 *   POST /end {shell}                  end one
 *   POST /resize {id, cols, rows}      a tab changed size
 *   POST /keep {minutes}               how long it runs unattended, null for always
 *   POST /stop, /reset, /erase
 *   GET  /running                      everyone's, and this server's own limits; signed for an administrator
 *
 * The socket carries terminal bytes and nothing else, which is what xterm's
 * attach add-on speaks; that is why a resize is a request of its own. How it
 * ended is in the close code.
 */

export const CLOSE = { ended: 4000, refused: 4002, retry: 4003 }
const WINDOW_ID = /^[0-9a-f-]{36}$/
const MAX_MESSAGE = 1024 * 1024
/** Unsent output past which the container is made to wait. */
const HIGH_WATER = 1024 * 1024

export function createBroker({ containers, secret, log = () => {} }) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false })
  const who = (req) => verifyIdentity(req.headers[IDENTITY_HEADER], { secret })

  const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(body))
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.url === '/health') return send(res, 200, { ok: true })
      const from = who(req)
      if (from?.admin && `${req.method} ${req.url}` === 'GET /running') return send(res, 200, await containers.overview())
      const user = from?.user
      if (!user) return send(res, 401, { error: 'not from the Pro server' })
      switch (`${req.method} ${req.url}`) {
        case 'GET /status':
          return send(res, 200, await containers.status(user))
        case 'GET /shells':
          return send(res, 200, { shells: await containers.shells(user) })
        case 'POST /end': {
          const { shell } = await body(req)
          if (typeof shell !== 'string' || !SHELL.test(shell)) return send(res, 400, { error: 'There is no such shell.' })
          await containers.end(user, shell)
          return send(res, 200, { ok: true })
        }
        case 'POST /resize': {
          const { id, cols, rows } = await body(req)
          return send(res, 200, { ok: await containers.resize(user, String(id), cols, rows) })
        }
        case 'POST /keep': {
          const { minutes } = await body(req)
          if (!validKeep(minutes)) return send(res, 400, { error: 'That is not a time a container can be kept.' })
          await containers.keep(user, minutes)
          return send(res, 200, { ok: true })
        }
        case 'POST /stop':
          await containers.stop(user)
          return send(res, 200, { ok: true })
        case 'POST /reset':
          await containers.reset(user)
          return send(res, 200, { ok: true })
        case 'POST /erase':
          await containers.erase(user)
          return send(res, 200, { ok: true })
        default:
          return send(res, 404, { error: 'not found' })
      }
    } catch (err) {
      log(`[proshell] ${req.method} ${req.url}: ${err.message}`)
      if (!res.headersSent) send(res, 502, { error: 'BeanContainer is not working right now.' })
    }
  })

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    const url = new URL(req.url, 'http://x')
    const from = who(req)
    const id = url.searchParams.get('id') ?? ''
    const shell = url.searchParams.get('shell') || 'main'
    if (!from?.user || url.pathname !== '/attach' || !WINDOW_ID.test(id) || !SHELL.test(shell)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      void attach(ws, from, id, shell, url.searchParams).catch((err) => {
        log(`[proshell] attach: ${err.message}`)
        const refused = err instanceof Refused
        end(ws, refused && err.retry ? CLOSE.retry : CLOSE.refused, refused ? err.message : 'BeanContainer could not be started.')
      })
    })
  })

  /** A paused socket never reads the other side's goodbye, and would hang half closed. */
  const end = (ws, code, reason) => {
    ws.resume()
    ws.close(code, reason)
  }

  async function attach(ws, { user, name, limits }, id, which, query) {
    // What is typed while the container starts waits in the socket.
    ws.pause()
    let shell = null
    let closed = false
    ws.on('error', () => ws.terminate())
    ws.on('close', () => {
      closed = true
      shell?.leave()
    })
    shell = await containers.open(user, id, query.get('cols'), query.get('rows'), name, { shell: which, limits, hasLeft: () => closed })
    if (closed) return shell.leave()

    const { stream } = shell
    stream.on('data', (chunk) => {
      ws.send(chunk, () => {
        if (ws.bufferedAmount < HIGH_WATER / 2) stream.resume()
      })
      if (ws.bufferedAmount > HIGH_WATER) stream.pause()
    })
    const over = () => {
      shell.leave()
      end(ws, CLOSE.ended, 'The shell has ended.')
    }
    stream.on('end', over)
    stream.on('close', over)
    stream.on('error', over)
    stream.on('drain', () => ws.resume())
    ws.on('message', (data) => {
      if (!stream.write(data)) ws.pause()
    })
    ws.resume()
  }

  return server
}

async function body(req) {
  let text = ''
  for await (const chunk of req) {
    text += chunk
    if (text.length > 4096) throw new Error('body too large')
  }
  return JSON.parse(text)
}

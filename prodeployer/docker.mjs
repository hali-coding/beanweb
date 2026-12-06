import { readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'

/**
 * Just enough of the Docker Engine API, over plain `node:http(s)`, so the
 * deployer's image is Node plus `pg` and nothing that could talk to Docker in
 * ways this file does not show.
 *
 * It talks to **appsd**, the Docker-in-Docker daemon beside it, over TLS with
 * the client certificate appsd generated into a shared volume -- never to the
 * host's Docker. `DOCKER_HOST=tcp://appsd:2376` and `DOCKER_CERT_PATH` are
 * the standard variables. A `unix://` host works too, for local development
 * only; deploy/README.md says why it must not be the host's socket on a
 * shared machine.
 *
 * Every method the reconciler uses is here and nothing else: there is no
 * `exec`, no volume or bind mount, and container bodies are built by
 * `plan.mjs` from a fixed template.
 */

export function createDocker({ host = process.env.DOCKER_HOST, certPath = process.env.DOCKER_CERT_PATH } = {}) {
  if (!host) throw new Error('DOCKER_HOST is required, e.g. tcp://appsd:2376')
  const url = new URL(host)
  let base
  if (url.protocol === 'unix:') {
    base = { socketPath: url.pathname, transport: httpRequest }
  } else if (url.protocol === 'tcp:') {
    if (!certPath) throw new Error('DOCKER_CERT_PATH is required for a tcp:// DOCKER_HOST: appsd only speaks TLS')
    base = {
      host: url.hostname,
      port: Number(url.port) || 2376,
      ca: readFileSync(join(certPath, 'ca.pem')),
      cert: readFileSync(join(certPath, 'cert.pem')),
      key: readFileSync(join(certPath, 'key.pem')),
      transport: httpsRequest,
    }
  } else {
    throw new Error(`DOCKER_HOST: "${host}" is neither tcp:// nor unix://`)
  }

  function call(method, path, { body, headers = {}, raw = false, timeoutMs = 120_000 } = {}) {
    const { transport, ...target } = base
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    return new Promise((resolve, reject) => {
      const req = transport(
        {
          ...target,
          method,
          path: `/v1.45${path}`,
          timeout: timeoutMs,
          headers: {
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            const buf = Buffer.concat(chunks)
            if (res.statusCode >= 400) {
              let message = buf.toString('utf8')
              try {
                message = JSON.parse(message).message ?? message
              } catch {
                /* keep the text */
              }
              const err = new Error(`docker ${method} ${path.split('?')[0]}: ${res.statusCode} ${message}`.trim())
              err.status = res.statusCode
              reject(err)
              return
            }
            if (raw) return resolve(buf)
            if (!buf.length) return resolve(null)
            try {
              resolve(JSON.parse(buf.toString('utf8')))
            } catch {
              resolve(buf.toString('utf8'))
            }
          })
          res.on('error', reject)
        },
      )
      req.on('timeout', () => req.destroy(new Error(`docker ${method} ${path}: timed out`)))
      req.on('error', reject)
      req.end(payload)
    })
  }

  const q = (params) => new URLSearchParams(params).toString()

  return {
    ping: () => call('GET', '/_ping'),

    /**
     * Pull by digest. The create endpoint streams progress as JSON lines and
     * reports a failure *inside* a 200, so the last line is checked too.
     */
    async pull(image, auth) {
      const at = image.indexOf('@')
      const out = await call('POST', `/images/create?${q({ fromImage: image.slice(0, at), tag: image.slice(at + 1) })}`, {
        raw: true,
        timeoutMs: 600_000,
        headers: auth ? { 'X-Registry-Auth': auth } : {},
      })
      const lines = out.toString('utf8').trim().split('\n')
      for (const line of lines) {
        try {
          const j = JSON.parse(line)
          if (j.error) throw new Error(`pull ${image}: ${j.error}`)
        } catch (err) {
          if (err.message.startsWith('pull ')) throw err
        }
      }
    },

    listImages: () => call('GET', '/images/json'),
    removeImage: (id) => call('DELETE', `/images/${encodeURIComponent(id)}?noprune=false`),

    inspectNetwork: (name) => call('GET', `/networks/${encodeURIComponent(name)}`).catch((e) => (e.status === 404 ? null : Promise.reject(e))),
    createNetwork: (name) => call('POST', '/networks/create', { body: { Name: name, Driver: 'bridge', CheckDuplicate: true } }),

    listContainers: (label) =>
      call('GET', `/containers/json?${q({ all: 'true', filters: JSON.stringify({ label: [label] }) })}`),
    inspectContainer: (name) =>
      call('GET', `/containers/${encodeURIComponent(name)}/json`).catch((e) => (e.status === 404 ? null : Promise.reject(e))),
    createContainer: (name, body) => call('POST', `/containers/create?${q({ name })}`, { body }),
    startContainer: (name) => call('POST', `/containers/${encodeURIComponent(name)}/start`),
    stopContainer: (name) =>
      call('POST', `/containers/${encodeURIComponent(name)}/stop?t=10`).catch((e) => (e.status === 304 || e.status === 404 ? null : Promise.reject(e))),
    removeContainer: (name) =>
      call('DELETE', `/containers/${encodeURIComponent(name)}?force=true`).catch((e) => (e.status === 404 ? null : Promise.reject(e))),
    waitContainer: (name, timeoutMs) =>
      call('POST', `/containers/${encodeURIComponent(name)}/wait`, { timeoutMs }).then((r) => r?.StatusCode ?? -1),

    /** The last lines of a container's output, both streams, demultiplexed. */
    async logs(name, tail = 30) {
      const buf = await call('GET', `/containers/${encodeURIComponent(name)}/logs?${q({ stdout: 'true', stderr: 'true', tail: String(tail) })}`, { raw: true })
      return demux(buf)
    },
  }
}

/**
 * A container without a TTY sends its logs as frames: one byte of stream id,
 * three of padding, four of big-endian length, then the payload.
 */
export function demux(buf) {
  const framed = (at) =>
    at + 8 <= buf.length && buf[at] <= 2 && buf[at + 1] === 0 && buf[at + 2] === 0 && buf[at + 3] === 0
  if (!framed(0)) return buf.toString('utf8')
  let out = ''
  let i = 0
  while (framed(i)) {
    const size = buf.readUInt32BE(i + 4)
    out += buf.subarray(i + 8, i + 8 + size).toString('utf8')
    i += 8 + size
  }
  return out
}

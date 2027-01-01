/**
 * BeanContainer's broker. The only process that can drive shellsd, the Docker
 * daemon users' containers run in; proserver asks it for things on behalf of
 * a user it has already checked. README.md has the configuration.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import Docker from 'dockerode'
import { createContainers } from './containers.mjs'
import { checkRuntime, ensureImage } from './image.mjs'
import { createKeeps } from './keeps.mjs'
import { bytes } from './plan.mjs'
import { createBroker } from './server.mjs'

const env = process.env
const secret = env.CONTAINER_SECRET ?? ''
if (secret.length < 32) {
  console.error('[proshell] CONTAINER_SECRET: required, at least 32 characters')
  process.exit(1)
}
const number = (name, fallback) => {
  const n = Number(env[name] || fallback)
  if (!(n > 0)) throw new Error(`${name}: expected a number above zero`)
  return n
}
const log = (line) => console.log(line)

// First of all: as PID 1, a signal nothing handles is a signal ignored.
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0))

const url = new URL(env.DOCKER_HOST || 'tcp://shellsd:2376')
const pem = (name) => readFileSync(join(env.DOCKER_CERT_PATH || '/certs/client', name))

/** shellsd writes its certificate on its first start, which may be this one. */
async function connect() {
  for (let attempt = 1; ; attempt++) {
    try {
      const docker = new Docker({
        protocol: 'https', host: url.hostname, port: Number(url.port) || 2376,
        ca: pem('ca.pem'), cert: pem('cert.pem'), key: pem('key.pem'), version: 'v1.45',
      })
      await docker.ping()
      return docker
    } catch (err) {
      if (attempt === 1 || attempt % 10 === 0) log(`[proshell] waiting for shellsd: ${err.message}`)
      await new Promise((r) => setTimeout(r, 3000))
    }
  }
}

const docker = await connect()
let image = null
const limits = {
  memory: bytes(env.CONTAINER_MEMORY || '1g'),
  nanoCpus: Math.round(number('CONTAINER_CPUS', 1) * 1e9),
  pids: number('CONTAINER_PIDS', 512),
  disk: bytes(env.CONTAINER_DISK || '5g'),
  storage: bytes(env.CONTAINER_STORAGE || '5g'),
}
/** What shellsd itself is held to. Written for Docker, which takes more spellings than `bytes`. */
function ceiling() {
  try {
    return bytes(env.SHELLSD_MEMORY || '0') || null
  } catch (err) {
    log(`[proshell] SHELLSD_MEMORY: ${err.message}; limits will not be checked against it`)
    return null
  }
}
const containers = createContainers({
  docker,
  image: () => image,
  limits,
  maxRunning: number('CONTAINER_MAX_RUNNING', 4),
  ceiling: ceiling(),
  keeps: createKeeps({ file: join(env.STATE_DIR || '/state', 'keep.json'), fallback: number('CONTAINER_IDLE_MINUTES', 120), log }),
  log,
})

const server = createBroker({ containers, secret, log })
server.listen(number('PORT', 8096), () => log('[proshell] listening'))

setInterval(() => containers.stopIdle().catch((err) => log(`[proshell] idle: ${err.message}`)), 60_000).unref()

// A network that is down at boot must not leave this without an image for good.
for (let wait = 10_000; !image; wait = Math.min(wait * 2, 600_000)) {
  try {
    const built = await ensureImage(docker, { log })
    await checkRuntime(docker, { image: built, limits })
    image = built
  } catch (err) {
    log(`[proshell] could not make a container ready: ${err.message}`)
    await new Promise((r) => setTimeout(r, wait))
  }
}
log(`[proshell] ready, image ${image}`)

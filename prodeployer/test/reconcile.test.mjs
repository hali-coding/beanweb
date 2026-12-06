import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { reconcileAll, reconcileOne } from '../reconcile.mjs'

/**
 * The deploy sequence against a fake appsd and a fake table: what runs, in
 * which order, and what is written back -- above all, that nothing a failed
 * update does takes down the version that was serving.
 */

const img = (c) => `ghcr.io/acme/beanweb-app-crm@sha256:${c.repeat(64)}`
const V1 = { image: img('1'), version: '1.0.0', port: 8080, database: true, health: '/health' }
const V2 = { image: img('2'), version: '1.1.0', port: 8080, database: true, health: '/health' }

function fakeDocker({ migrateExit = {}, failPull = false } = {}) {
  const calls = []
  const containers = new Map()
  const images = new Set()
  let network = false
  return {
    calls,
    containers,
    images,
    ping: async () => 'OK',
    pull: async (image) => {
      calls.push(`pull ${image.slice(-4)}`)
      if (failPull) throw new Error('manifest unknown')
      images.add(image)
    },
    listImages: async () => [...images].map((d) => ({ Id: d, RepoDigests: [d] })),
    removeImage: async (id) => {
      calls.push(`rmi ${id.slice(-4)}`)
      images.delete(id)
    },
    inspectNetwork: async () => (network ? {} : null),
    createNetwork: async () => {
      network = true
      calls.push('network')
    },
    listContainers: async () =>
      [...containers].map(([name, c]) => ({ Id: name, Names: [`/${name}`], Labels: c.body.Labels, State: c.running ? 'running' : 'exited' })),
    inspectContainer: async (name) => {
      const c = containers.get(name)
      return c ? { State: { Running: c.running }, Config: { Image: c.body.Image } } : null
    },
    createContainer: async (name, body) => {
      calls.push(`create ${name} ${body.Cmd[0]} ${body.Image.slice(-4)}`)
      containers.set(name, { body, running: false })
    },
    startContainer: async (name) => {
      calls.push(`start ${name}`)
      containers.get(name).running = true
    },
    stopContainer: async (name) => {
      if (containers.has(name)) {
        calls.push(`stop ${name}`)
        containers.get(name).running = false
      }
    },
    removeContainer: async (name) => {
      if (containers.delete(name)) calls.push(`rm ${name}`)
    },
    waitContainer: async (name) => {
      const c = containers.get(name)
      c.running = false
      return migrateExit[c.body.Image] ?? 0
    },
    logs: async () => 'migration 003 failed: column "x" already exists',
  }
}

function fakeStore(rows) {
  const writes = []
  return {
    writes,
    rows: async () => rows,
    record: async (row, what) => {
      writes.push({ app: row.app_id, ...what })
      if (what.current !== undefined) row.current_spec = what.current
      if (what.previous !== undefined) row.previous_spec = what.previous
      row.status = what.status
      row.attempted = row.generation
    },
  }
}

const row = (over = {}) => ({
  app_id: 'com.acme.crm',
  slug: 'crm',
  host_port: 18000,
  desired: 'running',
  desired_spec: V1,
  current_spec: null,
  previous_spec: null,
  status: 'pending',
  generation: 1,
  attempted: 0,
  gateway_secret: 'gw',
  ...over,
})

function deps(docker, store, { healthy = () => true } = {}) {
  const log = []
  const provisioned = []
  const snapshots = []
  return {
    docker,
    store,
    log: (l) => log.push(l),
    logLines: log,
    provisioned,
    snapshots,
    secret: 'k'.repeat(40),
    imagePrefixes: ['ghcr.io/acme/beanweb-app-'],
    databaseUrl: 'postgres://beanweb:owner@db:5432/beanweb',
    limits: { memory: 1, nanoCpus: 1, pids: 1 },
    migrateTimeoutMs: 1000,
    provision: async (slug) => void provisioned.push(slug),
    snapshot: async (slug, version) => {
      snapshots.push(`${slug}@${version}`)
      return `/backups/${slug}/x.dump`
    },
    healthy: async (port, path) => healthy(port, path),
  }
}

describe('a first deploy', () => {
  test('provisions, pulls, migrates, then serves -- and records it running', async () => {
    const docker = fakeDocker()
    const r = row()
    const store = fakeStore([r])
    const d = deps(docker, store)
    await reconcileOne(r, d)
    assert.deepEqual(d.provisioned, ['crm'])
    assert.deepEqual(d.snapshots, [], 'nothing to snapshot before the first deploy')
    assert.deepEqual(docker.calls, [
      'network',
      'pull 1111',
      'create app-crm-migrate-1 migrate 1111',
      'start app-crm-migrate-1',
      'rm app-crm-migrate-1',
      'create app-crm serve 1111',
      'start app-crm',
    ])
    assert.deepEqual(store.writes.at(-1), { app: 'com.acme.crm', status: 'running', detail: null, current: V1, previous: null })
  })

  test('is refused for an image the deployer will not run, whatever proserver allowed', async () => {
    const docker = fakeDocker()
    const r = row({ desired_spec: { ...V1, image: `docker.io/evil/x@sha256:${'e'.repeat(64)}` } })
    const store = fakeStore([r])
    await reconcileOne(r, deps(docker, store))
    assert.deepEqual(docker.calls, [])
    assert.equal(store.writes[0].status, 'failed')
    assert.match(store.writes[0].detail, /allowed registry/)
  })

  test('that cannot pull fails without touching anything', async () => {
    const docker = fakeDocker({ failPull: true })
    const r = row()
    const store = fakeStore([r])
    await reconcileOne(r, deps(docker, store))
    assert.equal(store.writes[0].status, 'failed')
    assert.match(store.writes[0].detail, /manifest unknown/)
    assert.equal(docker.containers.size, 0)
  })
})

describe('an update', () => {
  const deployed = (over = {}) => row({ desired_spec: V2, current_spec: V1, status: 'pending', generation: 2, attempted: 1, ...over })

  async function withV1Running(r, opts) {
    const docker = fakeDocker(opts)
    const store = fakeStore([r])
    docker.containers.set('app-crm', { body: { Image: V1.image, Labels: { 'beanweb.pro.app': r.app_id, 'beanweb.pro.role': 'serve' }, Cmd: ['serve'] }, running: true })
    return { docker, store }
  }

  test('snapshots, migrates with the new image while the old one serves, then swaps', async () => {
    const r = deployed()
    const { docker, store } = await withV1Running(r)
    const d = deps(docker, store)
    await reconcileOne(r, d)
    assert.deepEqual(d.snapshots, ['crm@1.0.0'])
    const order = docker.calls.filter((c) => !c.startsWith('network'))
    assert.deepEqual(order, [
      'pull 2222',
      'create app-crm-migrate-2 migrate 2222',
      'start app-crm-migrate-2',
      'rm app-crm-migrate-2',
      'stop app-crm',
      'rm app-crm',
      'create app-crm serve 2222',
      'start app-crm',
    ])
    assert.deepEqual(store.writes.at(-1), { app: r.app_id, status: 'running', detail: null, current: V2, previous: V1 })
  })

  test('whose migration fails leaves the old version serving, untouched', async () => {
    const r = deployed()
    const { docker, store } = await withV1Running(r, { migrateExit: { [V2.image]: 1 } })
    await reconcileOne(r, deps(docker, store))
    assert.equal(docker.containers.get('app-crm').body.Image, V1.image)
    assert.equal(docker.containers.get('app-crm').running, true)
    assert.equal(docker.calls.includes('stop app-crm'), false)
    const w = store.writes.at(-1)
    assert.equal(w.status, 'failed')
    assert.equal(w.current, undefined, 'what is running is still 1.0.0')
    assert.match(w.detail, /migration failed[\s\S]*column "x" already exists/)
  })

  test('that never becomes healthy puts the old version back', async () => {
    const r = deployed()
    const { docker, store } = await withV1Running(r)
    await reconcileOne(r, deps(docker, store, { healthy: () => false }))
    assert.equal(docker.containers.get('app-crm').body.Image, V1.image)
    assert.equal(docker.containers.get('app-crm').running, true)
    assert.match(store.writes.at(-1).detail, /did not start[\s\S]*1\.0\.0 was put back/)
  })

  test('that failed is not retried on every pass, but the old one is kept running', async () => {
    const r = deployed({ status: 'failed', attempted: 2 })
    const { docker, store } = await withV1Running(r)
    docker.containers.get('app-crm').running = false
    await reconcileOne(r, deps(docker, store))
    assert.equal(docker.calls.some((c) => c.includes('2222')), false)
    assert.equal(docker.containers.get('app-crm').body.Image, V1.image)
    assert.equal(docker.containers.get('app-crm').running, true)
    assert.deepEqual(store.writes, [])
  })

  test('refuses to migrate without a snapshot', async () => {
    const r = deployed()
    const { docker, store } = await withV1Running(r)
    const d = deps(docker, store)
    d.snapshot = async () => {
      throw new Error('pg_dump: connection refused')
    }
    await reconcileOne(r, d)
    assert.equal(docker.calls.some((c) => c.includes('migrate')), false)
    assert.match(store.writes.at(-1).detail, /could not snapshot/)
  })
})

describe('a rollback', () => {
  test('is a deploy of the previous spec, and the replaced one becomes the way forward again', async () => {
    const r = row({ desired_spec: V1, current_spec: V2, previous_spec: V1, generation: 3, attempted: 2 })
    const docker = fakeDocker()
    const store = fakeStore([r])
    await reconcileOne(r, deps(docker, store))
    assert.deepEqual(store.writes.at(-1), { app: r.app_id, status: 'running', detail: null, current: V1, previous: V2 })
  })
})

describe('steady state', () => {
  test('recreates a serving container that went missing, and says nothing when all is well', async () => {
    const r = row({ current_spec: V1, status: 'running', generation: 1, attempted: 1 })
    const docker = fakeDocker()
    const store = fakeStore([r])
    await reconcileOne(r, deps(docker, store))
    assert.ok(docker.calls.includes('create app-crm serve 1111'))
    assert.equal(store.writes.length, 1)

    docker.calls.length = 0
    store.writes.length = 0
    await reconcileOne(r, deps(docker, store))
    assert.deepEqual(docker.calls, [])
    assert.deepEqual(store.writes, [])
  })

  test('a stop removes the container and keeps everything else', async () => {
    const r = row({ desired: 'stopped', current_spec: V1, status: 'pending', generation: 4, attempted: 3 })
    const docker = fakeDocker()
    docker.containers.set('app-crm', { body: { Image: V1.image, Labels: {}, Cmd: ['serve'] }, running: true })
    const store = fakeStore([r])
    const d = deps(docker, store)
    await reconcileOne(r, d)
    assert.equal(docker.containers.size, 0)
    assert.deepEqual(store.writes, [{ app: r.app_id, status: 'stopped', detail: null }])
    assert.deepEqual(d.provisioned, [])
  })
})

describe('cleanup', () => {
  test('removes containers and images no row accounts for, keeping current and previous', async () => {
    const r = row({ desired_spec: V2, current_spec: V2, previous_spec: V1, status: 'running', generation: 1, attempted: 1 })
    const docker = fakeDocker()
    docker.images.add(V1.image)
    docker.images.add(V2.image)
    docker.images.add(img('9'))
    docker.containers.set('app-crm', { body: { Image: V2.image, Labels: { 'beanweb.pro.app': r.app_id, 'beanweb.pro.role': 'serve' }, Cmd: ['serve'] }, running: true })
    docker.containers.set('app-gone', { body: { Image: img('9'), Labels: { 'beanweb.pro.app': 'com.acme.gone', 'beanweb.pro.role': 'serve' }, Cmd: ['serve'] }, running: true })
    docker.containers.set('app-crm-migrate-7', { body: { Image: V2.image, Labels: { 'beanweb.pro.app': r.app_id, 'beanweb.pro.role': 'migrate' }, Cmd: ['migrate'] }, running: false })
    const store = fakeStore([r])
    await reconcileAll(deps(docker, store))
    assert.deepEqual([...docker.containers.keys()], ['app-crm'])
    assert.deepEqual([...docker.images].sort(), [V1.image, V2.image].sort())
  })
})

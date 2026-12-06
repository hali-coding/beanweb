import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { appDatabaseUrl, appEnv, containerBody, passwordFor, refuse, sameSpec, tailText } from '../plan.mjs'
import { demux } from '../docker.mjs'

const IMAGE = `ghcr.io/acme/beanweb-app-crm@sha256:${'a'.repeat(64)}`
const spec = { image: IMAGE, version: '1.0.0', port: 8080, database: true, health: '/health' }
const limits = { memory: 1, nanoCpus: 2, pids: 3 }

describe('the container template', () => {
  test('a serving container publishes one port and is locked down', () => {
    const body = containerBody({ appId: 'com.acme.crm', slug: 'crm', spec, hostPort: 18000, env: ['A=1'], role: 'serve', limits })
    assert.deepEqual(body.Cmd, ['serve'])
    assert.deepEqual(body.HostConfig.PortBindings, { '8080/tcp': [{ HostIp: '0.0.0.0', HostPort: '18000' }] })
    assert.equal(body.HostConfig.Privileged, false)
    assert.equal(body.HostConfig.ReadonlyRootfs, true)
    assert.deepEqual(body.HostConfig.CapDrop, ['ALL'])
    assert.deepEqual(body.HostConfig.SecurityOpt, ['no-new-privileges'])
    assert.equal(body.HostConfig.NetworkMode, 'apps')
    assert.equal('Binds' in body.HostConfig, false)
    assert.equal('Mounts' in body.HostConfig, false)
    assert.equal('CapAdd' in body.HostConfig, false)
    assert.equal(body.Labels['beanweb.pro.app'], 'com.acme.crm')
  })

  test('a migrate job publishes nothing and does not restart', () => {
    const body = containerBody({ appId: 'com.acme.crm', slug: 'crm', spec, hostPort: 18000, env: [], role: 'migrate', limits })
    assert.deepEqual(body.Cmd, ['migrate'])
    assert.deepEqual(body.HostConfig.PortBindings, {})
    assert.equal(body.HostConfig.RestartPolicy.Name, 'no')
  })

  test('nothing a spec carries reaches the host config', () => {
    const hostile = { ...spec, Privileged: true, HostConfig: { Binds: ['/:/host'] }, binds: ['/:/host'], network: 'host' }
    const body = containerBody({ appId: 'x.y', slug: 'y', spec: hostile, hostPort: 18000, env: [], role: 'serve', limits })
    const text = JSON.stringify(body)
    assert.doesNotMatch(text, /\/host/)
    assert.equal(body.HostConfig.Privileged, false)
    assert.equal(body.HostConfig.NetworkMode, 'apps')
  })
})

describe('the rules the deployer keeps itself', () => {
  const opts = { imagePrefixes: ['ghcr.io/acme/beanweb-app-'] }

  test('refuses an unpinned, foreign or malformed spec', () => {
    assert.equal(refuse(spec, 'crm', opts), null)
    assert.match(refuse({ ...spec, image: 'ghcr.io/acme/beanweb-app-crm:latest' }, 'crm', opts), /digest/)
    assert.match(refuse({ ...spec, image: `docker.io/evil/x@sha256:${'a'.repeat(64)}` }, 'crm', opts), /allowed registry/)
    assert.match(refuse(spec, 'crm', { imagePrefixes: [] }), /allowed registry/)
    assert.match(refuse({ ...spec, port: 0 }, 'crm', opts), /port/)
    assert.match(refuse({ ...spec, health: 'x' }, 'crm', opts), /health/)
    assert.match(refuse(spec, 'Robert"; DROP', opts), /slug/)
    assert.match(refuse(null, 'crm', opts), /no spec/)
  })

  test('a password is derived, stable, and different per app', () => {
    const s = 'k'.repeat(40)
    assert.equal(passwordFor(s, 'crm'), passwordFor(s, 'crm'))
    assert.notEqual(passwordFor(s, 'crm'), passwordFor(s, 'stock'))
    assert.notEqual(passwordFor(s, 'crm'), passwordFor('j'.repeat(40), 'crm'))
    assert.match(passwordFor(s, 'crm'), /^[A-Za-z0-9_-]+$/)
  })

  test('the environment gives an app its own role and schema and nothing of the owner', () => {
    const env = appEnv({
      appId: 'com.acme.crm',
      slug: 'crm',
      spec,
      gatewaySecret: 'gw',
      database: { url: 'postgres://beanweb:owner-secret@db:5432/beanweb', password: 'pw' },
    })
    assert.ok(env.includes('DATABASE_URL=postgres://app_crm:pw@db:5432/beanweb'))
    assert.ok(env.includes('DATABASE_SCHEMA=app_crm'))
    assert.ok(env.includes('BEANWEB_GATEWAY_SECRET=gw'))
    assert.ok(env.includes('BEANWEB_APP_ID=com.acme.crm'))
    assert.doesNotMatch(env.join('\n'), /owner-secret|beanweb:/)
    const noDb = appEnv({ appId: 'a.b', slug: 'b', spec: { ...spec, database: false }, gatewaySecret: 'gw', database: null })
    assert.equal(noDb.some((e) => e.startsWith('DATABASE_')), false)
  })

  test('two specs are the same when they would run the same thing', () => {
    assert.equal(sameSpec(spec, { ...spec, version: 'renamed' }), true)
    assert.equal(sameSpec(spec, { ...spec, image: IMAGE.replace('aaaa', 'bbbb') }), false)
    assert.equal(sameSpec(spec, null), false)
  })

  test('a long log keeps its end', () => {
    assert.equal(tailText('x'.repeat(10) + 'END', 5), '…xxEND')
    assert.equal(tailText('  short  '), 'short')
  })
})

describe('demux', () => {
  test('joins framed stdout and stderr, and passes plain text through', () => {
    const frame = (stream, text) => {
      const body = Buffer.from(text)
      const head = Buffer.alloc(8)
      head[0] = stream
      head.writeUInt32BE(body.length, 4)
      return Buffer.concat([head, body])
    }
    assert.equal(demux(Buffer.concat([frame(1, 'out\n'), frame(2, 'err\n')])), 'out\nerr\n')
    assert.equal(demux(Buffer.from('plain text')), 'plain text')
  })
})

describe('appDatabaseUrl', () => {
  const owner = 'postgres://beanweb:p%40ss@db:5432/beanweb'

  test('swaps only the host, so apps can resolve it from inside appsd', () => {
    assert.equal(appDatabaseUrl(owner, 'db.apps.internal'), 'postgres://beanweb:p%40ss@db.apps.internal:5432/beanweb')
  })

  test('leaves the URL alone when no host is configured', () => {
    assert.equal(appDatabaseUrl(owner, undefined), owner)
    assert.equal(appDatabaseUrl(owner, ''), owner)
  })
})

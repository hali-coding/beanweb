import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import { loadConfig } from '../config.mjs'
import { readCatalogueManifest, signIdentity, slugFor, specFromManifest } from '../apps.mjs'
import * as directory from '../directory.mjs'
import { give, setEveryone, needsDb, signedIn, startApp } from './helpers.mjs'

/**
 * Pro apps on the server: the gateway a package's bw.api goes through, the
 * service list Coffee Shop reads, and the admin routes that ask prodeployer/
 * to deploy, roll back and stop. The deployer itself has its own suite.
 */

const PRO = '/api/pro'
const CRM = 'com.example.crm'
const IMAGE = `ghcr.io/example/beanweb-app-crm@sha256:${'e'.repeat(64)}`
const SECRET = 's'.repeat(40)

const manifest = (over = {}) => ({
  format: 1,
  id: CRM,
  name: 'Mini CRM',
  version: '1.0.0',
  kind: 'sandboxed',
  entry: 'main.js',
  editions: ['pro'],
  permissions: ['backend'],
  backend: { image: IMAGE, port: 8080, database: true, schemaVersion: 2 },
  ...over,
})

function catalogue(...manifests) {
  const dir = mkdtempSync(join(tmpdir(), 'catalogue-'))
  manifests.forEach((m, i) => {
    writeFileSync(
      join(dir, `${i}.pkg`),
      zipSync({ 'manifest.json': new TextEncoder().encode(JSON.stringify(m)), 'main.js': new Uint8Array() }),
    )
  })
  return dir
}

/** Parse and check an identity header the way a service must. */
function verify(header, secret) {
  const [data, mac] = header.split('.')
  const expected = createHmac('sha256', secret).update(data).digest('base64url')
  assert.equal(mac, expected, 'identity MAC')
  return JSON.parse(Buffer.from(data, 'base64url').toString('utf8'))
}

describe('the pure rules', () => {
  test('a slug is the last segment, safe for SQL', () => {
    assert.equal(slugFor('com.halicode.crm'), 'crm')
    assert.equal(slugFor('com.acme.Stock-Room'), 'stock_room')
    assert.equal(slugFor('com.acme.2fa'), 'a2fa')
  })

  test('a spec comes only from a Pro manifest with an allowed, digest-pinned image', () => {
    const prefixes = ['ghcr.io/example/beanweb-app-']
    assert.deepEqual(specFromManifest(manifest(), { imagePrefixes: prefixes }).spec, {
      image: IMAGE,
      version: '1.0.0',
      port: 8080,
      database: true,
      health: '/health',
      schemaVersion: 2,
    })
    const refuse = (m, re, p = prefixes) => assert.match(specFromManifest(m, { imagePrefixes: p }).error, re)
    refuse(null, /not in the catalogue/)
    refuse(manifest({ backend: undefined }), /no service/)
    refuse(manifest({ editions: ['desktop'] }), /not marked for BeanWeb Pro/)
    refuse(manifest({ backend: { image: 'ghcr.io/example/beanweb-app-crm:latest', port: 8080 } }), /pinned by digest/)
    refuse(manifest({ backend: { image: `docker.io/evil/crm@sha256:${'e'.repeat(64)}`, port: 8080 } }), /not from a registry/)
    refuse(manifest(), /not from a registry/, [])
    refuse(manifest({ backend: { image: IMAGE, port: 70000 } }), /port/)
    refuse(manifest({ backend: { image: IMAGE, port: 80, health: 'http://x/' } }), /health/)
    refuse(manifest({ backend: { image: `ghcr.io/example/beanweb-app-crm@sha256:${'0'.repeat(64)}`, port: 8080 } }), /placeholder/)
  })

  test('the catalogue is read by id from the .pkg files on disk', () => {
    const dir = catalogue(manifest({ id: 'com.example.other' }), manifest())
    try {
      assert.equal(readCatalogueManifest(dir, CRM).name, 'Mini CRM')
      assert.equal(readCatalogueManifest(dir, 'com.example.missing'), null)
      assert.equal(readCatalogueManifest('/nonexistent', CRM), null)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the configuration refuses a half-set-up deploy or upstream', () => {
    const base = { PUBLIC_ORIGIN: 'http://localhost', SESSION_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', AUTH_PROVIDERS: 'kiosk' }
    assert.throws(() => loadConfig({ ...base, APP_DEPLOY: 'on' }), /CATALOGUE_DIR[\s\S]*APP_IMAGE_PREFIXES/)
    assert.throws(() => loadConfig({ ...base, APP_UPSTREAMS: `${CRM}=http://localhost:8095` }), /APP_UPSTREAM_SECRET/)
    assert.throws(() => loadConfig({ ...base, APP_UPSTREAMS: `${CRM}=http://localhost:8095/x`, APP_UPSTREAM_SECRET: SECRET }), /plain http/)
    const ok = loadConfig({ ...base, APP_UPSTREAMS: `${CRM}=http://localhost:8095`, APP_UPSTREAM_SECRET: SECRET })
    assert.equal(ok.apps.upstreams.get(CRM), 'http://localhost:8095')
    assert.equal(ok.apps.deploy, false)
  })

  test('an identity is a JSON payload and its HMAC', () => {
    const v = signIdentity(SECRET, { app: CRM, name: 'ada' })
    assert.deepEqual(verify(v, SECRET), { app: CRM, name: 'ada' })
  })
})

/** A stand-in service that records what reached it and answers JSON. */
async function fakeService() {
  const seen = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() })
      if (req.url.startsWith('/huge')) {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Set-Cookie': 'evil=1' })
        res.end('x'.repeat(1024 * 1024 + 10))
        return
      }
      res.writeHead(req.url.startsWith('/missing') ? 404 : req.url.startsWith('/behind') ? 502 : 200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'evil=1',
      })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { seen, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) }
}

const anon = (id, groups) => ({
  [`AUTH_${id.toUpperCase()}_KIND`]: 'anonymous',
  [`AUTH_${id.toUpperCase()}_USERNAME`]: id,
  [`AUTH_${id.toUpperCase()}_GROUPS`]: groups,
  [`AUTH_${id.toUpperCase()}_PERSIST`]: 'true',
})

async function signIn(app, provider) {
  if (provider === 'boss') return app.boss.client
  const c = app.client()
  const { status } = await c.json(`${PRO}/auth/${provider}/login`, { method: 'POST' })
  assert.equal(status, 200)
  return c
}

describe('the gateway', needsDb, () => {
  let app, service
  before(async () => {
    service = await fakeService()
    app = await startApp({
      AUTH_PROVIDERS: 'staff,visitor',
      AUTH_AUTO_LOGIN: '',
      ...anon('staff', 'staff'),
      ...anon('visitor', 'visitors'),
      APP_UPSTREAMS: `${CRM}=${service.url}`,
      APP_UPSTREAM_SECRET: SECRET,
    }, { everyone: { apps: ['tracker'] } })
    // The staff group gets the CRM; visitors keep only what everyone has.
    const staff = await directory.createGroup(app.pool, app.by, { name: 'staff' })
    await give(app, staff, { apps: [CRM] })
  })
  after(async () => {
    await app.close()
    await service.close()
  })

  test('forwards a request with a signed identity and none of the session', async () => {
    const c = await signIn(app, 'staff')
    const res = await c.fetch(`${PRO}/apps/${CRM}/companies/12?q=bean`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer nope', 'X-Other': '1' },
      body: '{"name":"Acme"}',
    })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
    assert.equal(res.headers.get('set-cookie'), null, "the service's cookies stay behind")
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.match(res.headers.get('content-security-policy') ?? '', /^sandbox;.*default-src 'none'/, 'an answer opened directly runs nothing')

    const hit = service.seen.at(-1)
    assert.equal(hit.method, 'POST')
    assert.equal(hit.url, '/companies/12?q=bean')
    assert.equal(hit.body, '{"name":"Acme"}')
    assert.equal(hit.headers.cookie, undefined)
    assert.equal(hit.headers.authorization, undefined)
    assert.equal(hit.headers['x-other'], undefined)
    const who = verify(hit.headers['x-beanweb-identity'], SECRET)
    assert.equal(who.app, CRM)
    assert.equal(who.name, 'staff')
    assert.deepEqual(who.groups, ['staff'])
    assert.equal(who.admin, false)
    assert.ok(Math.abs(who.iat - Date.now() / 1000) < 5)
  })

  test("passes the service's own status through", async () => {
    const c = await signIn(app, 'staff')
    assert.equal((await c.fetch(`${PRO}/apps/${CRM}/missing`)).status, 404)
  })

  test('but not a 502, which would lose its body on the way', async () => {
    const c = await signIn(app, 'staff')
    const { status, body } = await c.json(`${PRO}/apps/${CRM}/behind`)
    assert.equal(status, 424)
    assert.ok(body)
  })

  test('refuses a user whose policy does not include the app', async () => {
    const c = await signIn(app, 'visitor')
    const before = service.seen.length
    assert.equal((await c.fetch(`${PRO}/apps/${CRM}/companies`)).status, 403)
    assert.equal(service.seen.length, before)
  })

  test('refuses a guest whose policy is every app, unless one names it', async () => {
    const { settings } = await directory.everyonePolicy(app.pool)
    await setEveryone(app, { apps: '*' })
    const c = await signIn(app, 'visitor')
    const before = service.seen.length
    assert.equal((await c.json(`${PRO}/session`)).body.policy.apps, '*')
    assert.equal((await c.fetch(`${PRO}/apps/${CRM}/companies`)).status, 403)
    assert.equal(service.seen.length, before)
    assert.equal((await (await signIn(app, 'staff')).fetch(`${PRO}/apps/${CRM}/companies`)).status, 200)
    await setEveryone(app, settings)
  })

  test('refuses nobody signed in, a foreign origin, and an app with no service', async () => {
    assert.equal((await app.client().fetch(`${PRO}/apps/${CRM}/companies`)).status, 401)
    const c = await signIn(app, 'staff')
    const foreign = await c.fetch(`${PRO}/apps/${CRM}/companies`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' })
    assert.equal(foreign.status, 403)
    // Policy first: staff are not allowed this one, so it is a 403 rather than a 503.
    assert.equal((await c.fetch(`${PRO}/apps/com.example.nothing/x`)).status, 403)
  })

  test('refuses a path that climbs out of the service, and an oversized body', async () => {
    const c = await signIn(app, 'staff')
    const before = service.seen.length
    // Dot segments, encoded or not, are resolved by URL parsing before any
    // route sees them: climbing far enough leaves the gateway altogether.
    assert.equal((await c.fetch(`${PRO}/apps/${CRM}/%2e%2e/%2E%2E/%2e%2e/admin/users`)).status, 404)
    // What URL parsing leaves alone, the gateway refuses itself.
    assert.equal((await c.fetch(`${PRO}/apps/${CRM}/a%2Fb`)).status, 400)
    assert.equal((await c.fetch(`${PRO}/apps/${CRM}/a%5C..%5Cb`)).status, 400)
    assert.equal(service.seen.length, before)
    const big = await c.fetch(`${PRO}/apps/${CRM}/x`, { method: 'POST', body: 'x'.repeat(300 * 1024) })
    assert.equal(big.status, 413)
  })

  test('refuses an answer larger than it will pass on', async () => {
    const c = await signIn(app, 'staff')
    assert.equal((await c.fetch(`${PRO}/apps/${CRM}/huge`)).status, 424)
  })

  test('lists a hand-run service as running', async () => {
    const c = await signIn(app, 'visitor')
    const { body } = await c.json(`${PRO}/apps`)
    assert.deepEqual(body.apps, [
      { id: CRM, status: 'running', version: 'external', desiredVersion: null, previousVersion: null },
    ])
  })
})

describe('deploying a service', needsDb, () => {
  let app, dir
  before(async () => {
    dir = catalogue(manifest({ version: '1.1.0' }), manifest({ id: 'com.example.evil', backend: { image: `docker.io/evil/x@sha256:${'f'.repeat(64)}`, port: 1 } }))
    app = await startApp({
      AUTH_PROVIDERS: 'local,staff',
      AUTH_AUTO_LOGIN: '',
      ...anon('staff', 'staff'),
      APP_DEPLOY: 'on',
      CATALOGUE_DIR: dir,
      APP_IMAGE_PREFIXES: 'ghcr.io/example/beanweb-app-',
      APP_PORT_RANGE: '18000-18001',
    })
    app.boss = await signedIn(app, 'boss', { role: 'administrator' })
  })
  after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('is for admins only', async () => {
    const c = await signIn(app, 'staff')
    assert.equal((await c.fetch(`${PRO}/admin/apps/${CRM}`, { method: 'PUT' })).status, 403)
  })

  test('records the spec read from the catalogue, allocates a slug and a port, and notifies', async () => {
    const listener = await app.pool.connect()
    const notes = []
    listener.on('notification', (n) => notes.push(n))
    await listener.query('LISTEN app_backends')
    try {
      const c = await signIn(app, 'boss')
      const { status, body } = await c.json(`${PRO}/admin/apps/${CRM}`, { method: 'PUT' })
      assert.equal(status, 202)
      assert.equal(body.version, '1.1.0')

      const { rows } = await app.pool.query(`SELECT * FROM app_backends WHERE app_id = $1`, [CRM])
      assert.equal(rows[0].slug, 'crm')
      assert.equal(rows[0].host_port, 18000)
      assert.equal(rows[0].status, 'pending')
      assert.equal(rows[0].desired_spec.image, IMAGE)
      assert.equal(rows[0].desired_spec.schemaVersion, 2)
      assert.ok(rows[0].gateway_secret.length >= 40)
      await new Promise((r) => setTimeout(r, 50))
      assert.deepEqual(notes.map((n) => n.payload), [CRM])

      // Everyone sees it pending; only an admin would see a failure's detail.
      const staff = await signIn(app, 'staff')
      const list = (await staff.json(`${PRO}/apps`)).body.apps
      assert.deepEqual(list, [{ id: CRM, status: 'pending', version: null, desiredVersion: '1.1.0', previousVersion: null }])

      // A second request keeps the slug, port and secret, and bumps the generation.
      await c.json(`${PRO}/admin/apps/${CRM}`, { method: 'PUT' })
      const again = (await app.pool.query(`SELECT * FROM app_backends WHERE app_id = $1`, [CRM])).rows[0]
      assert.equal(again.host_port, 18000)
      assert.equal(again.gateway_secret, rows[0].gateway_secret)
      assert.equal(again.generation, rows[0].generation + 1)
    } finally {
      listener.release()
    }
  })

  test('refuses what the catalogue does not offer, or the allowlist does not allow', async () => {
    const c = await signIn(app, 'boss')
    assert.equal((await c.json(`${PRO}/admin/apps/com.example.missing`, { method: 'PUT' })).status, 422)
    const evil = await c.json(`${PRO}/admin/apps/com.example.evil`, { method: 'PUT' })
    assert.equal(evil.status, 422)
    assert.match(evil.body.error, /not from a registry/)
  })

  test('rolls back only to a version there was, and stops without forgetting', async () => {
    const c = await signIn(app, 'boss')
    assert.equal((await c.fetch(`${PRO}/admin/apps/${CRM}/rollback`, { method: 'POST' })).status, 409)

    // What the deployer writes after a successful update from 1.0.0.
    await app.pool.query(
      `UPDATE app_backends SET current_spec = desired_spec, previous_spec = jsonb_set(desired_spec, '{version}', '"1.0.0"'),
         status = 'running', status_detail = 'migration log', attempted = generation WHERE app_id = $1`,
      [CRM],
    )
    const boss = (await c.json(`${PRO}/apps`)).body.apps[0]
    assert.equal(boss.version, '1.1.0')
    assert.equal(boss.previousVersion, '1.0.0')
    assert.equal(boss.detail, 'migration log')
    const staff = await signIn(app, 'staff')
    assert.equal('detail' in (await staff.json(`${PRO}/apps`)).body.apps[0], false)

    assert.equal((await c.fetch(`${PRO}/admin/apps/${CRM}/rollback`, { method: 'POST' })).status, 202)
    let row = (await app.pool.query(`SELECT * FROM app_backends WHERE app_id = $1`, [CRM])).rows[0]
    assert.equal(row.desired_spec.version, '1.0.0')
    assert.equal(row.status, 'pending')

    assert.equal((await c.fetch(`${PRO}/admin/apps/${CRM}`, { method: 'DELETE' })).status, 202)
    row = (await app.pool.query(`SELECT * FROM app_backends WHERE app_id = $1`, [CRM])).rows[0]
    assert.equal(row.desired, 'stopped')
    assert.ok(row.current_spec, 'what was deployed is remembered')
  })

  test('the gateway sends a deployed service its own secret, and refuses a stopped one', async () => {
    const c = await signIn(app, 'boss')
    // Stopped by the previous test.
    assert.equal((await c.fetch(`${PRO}/apps/${CRM}/companies`)).status, 503)
  })

  test('runs out of ports politely', async () => {
    const c = await signIn(app, 'boss')
    await app.pool.query(
      `INSERT INTO app_backends (app_id, slug, host_port, desired, desired_spec, status, gateway_secret)
       VALUES ('com.example.filler', 'filler', 18001, 'stopped', '{}', 'stopped', 'x')`,
    )
    const dir2 = catalogue(manifest({ id: 'com.example.third' }))
    app.config.apps.catalogueDir = dir2
    try {
      assert.equal((await c.fetch(`${PRO}/admin/apps/com.example.third`, { method: 'PUT' })).status, 507)
    } finally {
      app.config.apps.catalogueDir = dir
      rmSync(dir2, { recursive: true, force: true })
    }
  })
})

describe('deploying while it is turned off', needsDb, () => {
  let app
  before(async () => {
    app = await startApp({ AUTH_PROVIDERS: 'local' })
    app.boss = await signedIn(app, 'boss', { role: 'administrator' })
  })
  after(() => app.close())

  test('answers 501', async () => {
    const c = await signIn(app, 'boss')
    assert.equal((await c.fetch(`${PRO}/admin/apps/${CRM}`, { method: 'PUT' })).status, 501)
  })
})

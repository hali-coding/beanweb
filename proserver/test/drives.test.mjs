import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { CreateBucketCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { DB, give, signedIn, startApp } from './helpers.mjs'
import { createVault } from '../vault.mjs'
import { isPublic, parseEndpoint, publicLookup } from '../outbound.mjs'
import { resealAll } from '../drives.mjs'
import { openBucket } from '../s3.mjs'
import { loadConfig } from '../config.mjs'

/**
 * S3 drives against a real S3 server: RustFS in CI, and MinIO or any other by
 * hand. README.md shows how to start them.
 */
const S3 = process.env.TEST_S3_ENDPOINT
const KEY = process.env.TEST_S3_ACCESS_KEY ?? 'beanweb-test-key'
const SECRET = process.env.TEST_S3_SECRET_KEY ?? 'beanweb-test-secret'
const needsBoth = DB && S3 ? {} : { skip: 'TEST_DATABASE_URL and TEST_S3_ENDPOINT are not both set' }

const newKey = () => randomBytes(32)

describe('the vault', () => {
  const key = newKey()
  const vault = createVault([key])

  test('opens what it sealed, for the same drive and nothing else', () => {
    const sealed = vault.seal('secret', 'drive one')
    assert.equal(vault.open(vault.keyId, sealed, 'drive one'), 'secret')
    assert.ok(!sealed.includes('secret'))
    assert.notDeepEqual(vault.seal('secret', 'drive one'), sealed, 'a nonce of its own each time')
    assert.throws(() => vault.open(vault.keyId, sealed, 'drive two'), /not encrypted with a key/)
    const bent = Buffer.from(sealed)
    bent[14] ^= 1
    assert.throws(() => vault.open(vault.keyId, bent, 'drive one'))
    assert.throws(() => createVault([newKey()]).open(vault.keyId, sealed, 'drive one'))
  })

  test('an older key opens, and the first one seals', () => {
    const sealed = vault.seal('secret', 'x')
    const both = createVault([newKey(), key])
    assert.notEqual(both.keyId, vault.keyId)
    assert.equal(both.open(vault.keyId, sealed, 'x'), 'secret')
  })
})

describe('where a drive may connect', () => {
  test('only public addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.5', '192.168.1.1', '169.254.169.254', '100.100.100.200', '0.0.0.0', '168.63.129.16', '::1', '::', 'fe80::1', 'fd00:ec2::254', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:a00:1::', 'not an ip']) {
      assert.equal(isPublic(ip), false, ip)
    }
    for (const ip of ['1.1.1.1', '52.95.110.1', '2606:4700::1111', '2a05:d018::1']) assert.equal(isPublic(ip), true, ip)
  })

  test('an endpoint is https and nothing but a server', () => {
    assert.equal(parseEndpoint('s3.example.com', []).endpoint, 'https://s3.example.com')
    for (const bad of [
      'http://s3.example.com', 'https://127.0.0.1', 'https://0x7f000001', 'https://2130706433:5432', 'https://[::1]', 'https://[::ffff:169.254.169.254]',
      'https://key:secret@s3.example.com', 'https://s3.example.com/bucket', 'https://s3.example.com?x', 'ftp://s3.example.com', 'file:///etc/passwd', '', undefined, 7,
    ]) assert.throws(() => parseEndpoint(bad, []), undefined, String(bad))
  })

  test('unless it is allowed by name, exactly', () => {
    const allowed = ['http://rustfs:9000']
    assert.equal(parseEndpoint('http://rustfs:9000/', allowed).allowed, true)
    for (const other of ['http://rustfs:9001', 'http://rustfs', 'http://db:5432']) assert.throws(() => parseEndpoint(other, allowed))
    assert.equal(parseEndpoint('https://rustfs:9000', allowed).allowed, false)
  })

  test('the name is checked as it is connected to, whichever address is private', async () => {
    const ask = (found, options = {}) =>
      new Promise((resolve) => publicLookup('x.example', options, (err, ...rest) => resolve(err ?? rest), (_h, _o, cb) => cb(null, found)))
    const pub = { address: '1.1.1.1', family: 4 }
    const inside = { address: '10.0.0.5', family: 4 }
    assert.deepEqual(await ask([pub]), ['1.1.1.1', 4])
    assert.deepEqual(await ask([pub], { all: true }), [[pub]])
    assert.equal((await ask([pub, inside])).name, 'AddressRefused')
    assert.equal((await ask([inside])).name, 'AddressRefused')
    assert.equal((await ask([])).name, 'AddressRefused')
  })
})

test('a wrong setting stops the server, and no key turns drives off', () => {
  const env = { PUBLIC_ORIGIN: 'http://x', SESSION_SECRET: 'x'.repeat(40), DATABASE_URL: 'postgres://x', AUTH_PROVIDERS: 'kiosk' }
  assert.deepEqual(loadConfig(env).drives.keys, [])
  assert.throws(() => loadConfig({ ...env, DRIVES_KEY: 'short' }), /DRIVES_KEY: expected 32 bytes/)
  assert.throws(() => loadConfig({ ...env, DRIVES_KEY_FILE: '/nowhere' }), /DRIVES_KEY: ENOENT/)
  assert.throws(() => loadConfig({ ...env, DRIVES_KEY_PREVIOUS: newKey().toString('base64') }), /DRIVES_KEY: required/)
  assert.throws(() => loadConfig({ ...env, DRIVES_ALLOWED_ENDPOINTS: 'http://x/bucket' }), /DRIVES_ALLOWED_ENDPOINTS/)
})

describe('drives', needsBoth, () => {
  const bucket = `t-${randomUUID()}`
  const key = newKey()
  const env = { AUTH_PROVIDERS: 'local,kiosk', DRIVES_KEY: key.toString('base64') }
  const logged = []
  const real = { log: console.log, error: console.error, warn: console.warn }
  let app, s3, ada, bea, root, guest, strange

  /** Requests as one person, under /drives or /admin/drives. */
  const person = async (name, more) => {
    const { client, id } = await signedIn(app, name, more)
    const call = async (method, path, body, headers = {}) => {
      const raw = typeof body === 'string'
      const out = await client.json(`/api/pro${path}`, { method, headers, ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }) })
      answers.push(JSON.stringify(out.body))
      return out
    }
    const q = (path) => `?path=${encodeURIComponent(path)}`
    return {
      id, client, call,
      add: async (more = {}) => (await call('POST', '/drives', drive(more))),
      on: (d) => ({
        list: (path = '/', token) => call('GET', `/drives/${d}/list${q(path)}${token ? `&token=${encodeURIComponent(token)}` : ''}`),
        read: (path) => call('GET', `/drives/${d}/file${q(path)}`),
        write: (path, text, version) => call('PUT', `/drives/${d}/file${q(path)}`, text, version ? { 'If-Match': version } : { 'If-None-Match': '*' }),
        mkdir: (path) => call('POST', `/drives/${d}/folder`, { path }),
        rename: (path, to) => call('POST', `/drives/${d}/rename`, { path, name: to }),
        remove: (path, version) => call('DELETE', `/drives/${d}/node${q(path)}`, undefined, version ? { 'If-Match': version } : {}),
        download: (path) => client.fetch(`/api/pro/drives/${d}/download${q(path)}`),
      }),
    }
  }
  const answers = []
  const drive = (more = {}) => ({
    name: 'files', endpoint: S3, region: 'us-east-1', bucket, prefix: '', pathStyle: true, readOnly: false,
    accessKeyId: KEY, secretAccessKey: SECRET, ...more,
  })
  const object = (Key, Body, more) => s3.send(new PutObjectCommand({ Bucket: bucket, Key, Body, ...more }))

  before(async () => {
    for (const k of Object.keys(real)) console[k] = (...args) => logged.push(args.map((a) => (a instanceof Error ? `${a.stack} ${JSON.stringify(a)}` : String(a))).join(' '))
    // A server that is not quite S3, for what a real one would never do.
    strange = createServer((req, res) => strange.answer(req, res))
    await new Promise((r) => strange.listen(0, '127.0.0.1', r))
    strange.origin = `http://127.0.0.1:${strange.address().port}`
    app = await startApp({ ...env, DRIVES_ALLOWED_ENDPOINTS: `${S3},${strange.origin}` })
    app.config.drives.testsPerMinute = 500
    s3 = new S3Client({ endpoint: S3, region: 'us-east-1', forcePathStyle: true, credentials: { accessKeyId: KEY, secretAccessKey: SECRET } })
    await s3.send(new CreateBucketCommand({ Bucket: bucket }))
    ada = await person('ada', { groups: ['staff'] })
    bea = await person('bea', { groups: ['press'] })
    root = await person('root', { role: 'administrator' })
    guest = app.client()
    await guest.json('/api/pro/auth/kiosk/login', { method: 'POST' })
  })
  after(async () => {
    Object.assign(console, real)
    strange?.closeAllConnections()
    strange?.close()
    s3?.destroy()
    await app?.close()
  })

  test('a file there and back, renamed and deleted', async () => {
    const { body } = await ada.add({ name: 'round', prefix: '/trip/' })
    assert.equal(body.writes, 'safe')
    const on = ada.on(body.id)
    assert.deepEqual((await on.list()).body, { nodes: [], skipped: 0, next: null }, 'the test cleaned up after itself')

    assert.equal((await on.mkdir('/Ünder')).status, 200)
    const made = await on.write('/Ünder/q3 + 100%.txt', 'Up.')
    assert.equal(made.status, 200)
    const { nodes } = (await on.list('/Ünder')).body
    assert.deepEqual(nodes.map((n) => [n.path, n.kind, n.size, n.version]), [['/Ünder/q3 + 100%.txt', 'text', 3, made.body.node.version]])
    assert.deepEqual((await on.list()).body.nodes.map((n) => [n.path, n.kind]), [['/Ünder', 'dir']])
    const inBucket = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: 'trip/Ünder/q3 + 100%.txt' }))
    assert.equal(await inBucket.Body.transformToString(), 'Up.')

    assert.equal((await on.rename('/Ünder/q3 + 100%.txt', 'q4.txt')).status, 200)
    const moved = (await on.read('/Ünder/q4.txt')).body.node
    assert.equal(moved.content, 'Up.')
    assert.equal((await on.read('/Ünder/q3 + 100%.txt')).status, 404)

    assert.match((await on.rename('/Ünder', 'Over')).body.error, /folder on this kind of drive cannot be renamed/)
    assert.match((await on.remove('/Ünder')).body.error, /Only an empty folder/)
    assert.equal((await on.remove('/Ünder/q4.txt', moved.version)).status, 200)
    assert.equal((await on.remove('/Ünder')).status, 200)
    assert.deepEqual((await on.list()).body.nodes, [])
  })

  test('the second of two people to save is told, and nothing is written over', async () => {
    const on = ada.on((await ada.add({ name: 'both', prefix: 'both' })).body.id)
    const v1 = (await on.write('/a.txt', 'one')).body.node.version
    const v2 = (await on.write('/a.txt', 'two', v1)).body.node.version
    const late = await on.write('/a.txt', 'three', v1)
    assert.deepEqual([late.status, late.body.conflict], [409, { version: v2, by: null, kind: 'text' }])
    assert.equal((await on.write('/a.txt', 'new')).status, 409, 'a new file over one is the same')
    assert.equal((await on.remove('/a.txt', v1)).status, 409)
    assert.equal((await on.remove('/a.txt')).status, 409)
    assert.equal((await on.read('/a.txt')).body.node.content, 'two')

    const race = await Promise.all(['x', 'y', 'z'].map((t) => on.write('/a.txt', t, v2)))
    assert.deepEqual(race.map((r) => r.status).sort(), [200, 409, 409])
    await on.write('/b.txt', 'b')
    assert.equal((await on.rename('/a.txt', 'b.txt')).status, 409)
    assert.equal((await on.read('/b.txt')).body.node.content, 'b')

    await on.mkdir('/dir')
    assert.equal((await on.write('/dir', 'x')).body.conflict.kind, 'dir')
    assert.equal((await on.mkdir('/a.txt')).status, 409)
    assert.deepEqual((await on.write('/gone.txt', 'x', v1)).body.conflict, { version: 0, by: null, kind: null })
  })

  test('saving a file keeps what the bucket says about it', async () => {
    const on = ada.on((await ada.add({ name: 'meta', prefix: 'meta' })).body.id)
    await object('meta/page', 'x', { ContentType: 'text/x-odd', CacheControl: 'max-age=5', Metadata: { who: 'ada' } })
    const { version } = (await on.read('/page')).body.node
    assert.equal((await on.write('/page', 'y', version)).status, 200)
    const now = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: 'meta/page' }))
    assert.deepEqual([now.ContentType, now.CacheControl, now.Metadata], ['text/x-odd', 'max-age=5', { who: 'ada' }])
  })

  test('more than a page is listed, and the prefix holds', async () => {
    const on = ada.on((await ada.add({ name: 'many', prefix: 'many' })).body.id)
    const names = Array.from({ length: 1005 }, (_, i) => `many/f${i}`)
    while (names.length) await Promise.all(names.splice(0, 100).map((k) => object(k, '1')))
    await object('many-more/secret', '1')
    const first = (await on.list()).body
    const rest = (await on.list('/', first.next)).body
    assert.equal(first.nodes.length, 1000)
    assert.equal(rest.next, null)
    assert.equal(new Set([...first.nodes, ...rest.nodes].map((n) => n.path)).size, 1005)
    for (const path of ['/../many-more/secret', '/..', '//x', 'x', '/a/./b', '/a\u0000', '/%2e%2e/many-more']) {
      assert.notEqual((await on.read(path)).status, 200, path)
      assert.notEqual((await on.write(path.replaceAll('%2e%2e', '..'), 'x')).status, 200, path)
    }
  })

  test('what has no name here is counted, and what is not text is only downloaded', async () => {
    const on = ada.on((await ada.add({ name: 'odd', prefix: 'odd' })).body.id)
    await object('odd/ok.txt', 'fine')
    await object('odd/ trailing ', 'x')
    await object('odd/rtl\u202etxt.exe', 'x')
    await object('odd/a & <b> "c"', 'x')
    const { nodes, skipped } = (await on.list()).body
    assert.deepEqual([nodes.map((n) => n.path).sort(), skipped], [['/a & <b> "c"', '/ok.txt'], 2])

    const bytes = randomBytes(3 * 1024 * 1024)
    await object('odd/big.bin', bytes)
    await object('odd/page.html', Buffer.from([0xff, 0xfe, 0]), { ContentType: 'text/html' })
    assert.equal((await on.read('/big.bin')).status, 413)
    assert.equal((await on.read('/page.html')).status, 415)
    const res = await on.download('/big.bin')
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(bytes))
    const page = await on.download('/page.html')
    assert.equal(page.headers.get('content-type'), 'application/octet-stream')
    assert.match(page.headers.get('content-disposition'), /^attachment/)
    assert.match(page.headers.get('content-security-policy'), /sandbox/)
    await page.arrayBuffer()
    assert.equal((await on.download('/nope')).status, 404)
  })

  test('a drive is its owner’s alone', async () => {
    const { id } = (await ada.add({ name: 'mine', prefix: 'mine' })).body
    await ada.on(id).write('/diary.txt', 'dear')
    for (const other of [bea, root]) {
      assert.ok(!(await other.call('GET', '/drives')).body.drives.some((d) => d.id === id))
      for (const attempt of [other.on(id).list(), other.on(id).read('/diary.txt'), other.on(id).write('/x', 'x'), other.on(id).download('/diary.txt'),
        other.call('PUT', `/drives/${id}`, drive()), other.call('DELETE', `/drives/${id}`), other.call('POST', '/drives/test', drive({ id, accessKeyId: '', secretAccessKey: '' }))]) {
        assert.equal((await attempt).status, 404)
      }
    }
    assert.equal((await root.call('PUT', `/admin/drives/${id}`, { ...drive(), everyone: 'write' })).status, 404, 'nor made the organisation’s')
    const listed = (await root.call('GET', '/admin/drives')).body.drives.find((d) => d.id === id)
    assert.deepEqual(listed, { id, owner: ada.id, name: 'mine', endpoint: S3 })
    assert.equal((await bea.call('GET', '/admin/drives')).status, 403)
    assert.equal((await root.call('DELETE', `/admin/drives/${id}`)).status, 200)
    assert.equal((await ada.on(id).list()).status, 404)
  })

  test('a guest has none, and a policy can say no', async () => {
    assert.equal((await guest.json('/api/pro/session')).body.policy.drives, false)
    assert.equal((await guest.json('/api/pro/drives')).status, 404)
    assert.equal((await guest.json('/api/pro/drives', { method: 'POST', body: JSON.stringify(drive()) })).status, 404)
    assert.equal((await app.client().json('/api/pro/drives')).status, 401)

    const { id } = (await bea.add({ name: 'before' })).body
    const { rows } = await app.pool.query("SELECT id FROM groups WHERE name = 'press'")
    await give(app, rows[0].id, { allowOwnDrives: false })
    assert.equal((await bea.add({ name: 'after' })).status, 403)
    assert.equal((await bea.call('POST', '/drives/test', drive())).status, 403)
    assert.equal((await bea.on(id).list()).status, 404)
    assert.deepEqual((await bea.call('GET', '/drives')).body.drives, [])
    assert.equal((await bea.call('DELETE', `/drives/${id}`)).status, 200, 'but may still take the key back')
  })

  test('the organisation’s drives reach who they are given to, as they are given', async () => {
    const { rows } = await app.pool.query("SELECT id, name FROM groups WHERE name IN ('staff', 'press')")
    const group = Object.fromEntries(rows.map((g) => [g.name, Number(g.id)]))
    const org = (more) => ({ ...drive({ name: 'team', prefix: 'team' }), everyone: 'none', groups: [], ...more })
    assert.equal((await ada.call('POST', '/admin/drives', org())).status, 403)
    const { id } = (await root.call('POST', '/admin/drives', org({ groups: [{ id: group.staff, access: 'write' }] }))).body
    assert.equal((await ada.on(id).write('/plan.txt', 'go')).status, 200)
    assert.equal((await bea.on(id).list()).status, 404)
    const seen = (await ada.call('GET', '/drives')).body.drives.find((d) => d.id === id)
    assert.deepEqual(seen, { id, name: 'team', mine: false, writable: true }, 'and nothing of where it is')

    const keep = { accessKeyId: '', secretAccessKey: '' }
    await root.call('PUT', `/admin/drives/${id}`, org({ ...keep, everyone: 'read', groups: [] }))
    assert.equal((await bea.on(id).read('/plan.txt')).body.node.content, 'go')
    for (const attempt of [bea.on(id).write('/x', 'x'), ada.on(id).write('/x', 'x'), ada.on(id).mkdir('/x'), ada.on(id).rename('/plan.txt', 'x'), ada.on(id).remove('/plan.txt', '"x"')]) {
      assert.equal((await attempt).status, 403)
    }
    // Everyone may write, but the drive may not be written to.
    await root.call('PUT', `/admin/drives/${id}`, org({ ...keep, everyone: 'write', readOnly: true }))
    assert.equal((await ada.on(id).write('/x', 'x')).status, 403)
    await root.call('PUT', `/admin/drives/${id}`, org({ ...keep, everyone: 'write' }))
    assert.equal((await ada.on(id).write('/x', 'x')).status, 200)

    assert.equal((await ada.add({ name: 'Team' })).status, 409, 'a name already in the root')
    const own = (await ada.add({ name: 'later', prefix: 'l' })).body.id
    const late = (await root.call('POST', '/admin/drives', org({ name: 'later', everyone: 'read' }))).body.id
    const same = { accessKeyId: '', secretAccessKey: '' }
    assert.equal((await ada.call('PUT', `/drives/${own}`, drive({ ...same, name: 'later', prefix: 'l2' }))).status, 200, 'its own name may stay')
    assert.equal((await ada.call('PUT', `/drives/${own}`, drive({ ...same, name: 'team', prefix: 'l2' }))).status, 409)
    const names = (await ada.call('GET', '/drives')).body.drives
    assert.deepEqual([names.find((d) => d.id === late).name, names.find((d) => d.id === own).name], ['later', 'later 2'])
    assert.equal((await root.call('PUT', `/admin/drives/${late}`, org({ name: 'later', groups: [{ id: 999999, access: 'read' }] }))).status, 404)
  })

  test('a rename over a file made at the same moment is refused', async () => {
    const seen = []
    let made = false
    strange.answer = (req, res) => {
      const { pathname } = new URL(req.url, 'http://x')
      if (req.method === 'PUT') {
        seen.push([pathname, req.headers['if-none-match']])
        made = true
        return res.writeHead(412).end('<Error><Code>PreconditionFailed</Code></Error>')
      }
      if (req.method === 'GET') return res.writeHead(200).end('<ListBucketResult><KeyCount>0</KeyCount></ListBucketResult>')
      if (pathname === '/b/old' || made) return res.writeHead(200, { etag: pathname === '/b/old' ? '"old"' : '"new"' }).end()
      res.writeHead(404).end()
    }
    const settings = { endpoint: strange.origin, region: 'us-east-1', bucket: 'b', prefix: '', pathStyle: false }
    const on = openBucket(settings, { accessKeyId: KEY, secretAccessKey: SECRET }, { allowedEndpoints: [strange.origin] })
    assert.deepEqual(await on.rename('/old', 'new'), { conflict: { version: '"new"', by: null, kind: 'text' } })
    // In the path although the drive says otherwise: `b.127.0.0.1` is not what was allowed.
    assert.deepEqual(seen, [['/b/new', '*']])
  })

  test('a server that takes one write a second to a key, as R2 does, is not read only for it', async () => {
    let held = null
    let last = 0
    let version = 0
    strange.answer = (req, res) => {
      req.resume()
      const no = (status, code) => res.writeHead(status).end(`<Error><Code>${code}</Code></Error>`)
      if (req.method === 'GET') return res.writeHead(200).end('<ListBucketResult></ListBucketResult>')
      if (Date.now() - last < 1000) return no(429, 'TooManyRequests')
      if (req.method === 'PUT' && (req.headers['if-none-match'] ? held : req.headers['if-match'] !== held)) return no(412, 'PreconditionFailed')
      last = Date.now()
      held = req.method === 'PUT' ? `"${++version}"` : null
      res.writeHead(200, { etag: held ?? '' }).end()
    }
    const { status, body } = await ada.add({ name: 'slow', endpoint: strange.origin })
    assert.deepEqual([status, body.writes, held], [200, 'safe', null])
  })

  test('why there is no connection is told, and its code is in the log', async () => {
    const keys = { accessKeyId: KEY, secretAccessKey: SECRET }
    const over = `https://${strange.origin.slice(7)}`
    strange.answer = (_req, res) => res.end()
    for (const [endpoint, said, code] of [[over, /does not answer over https/, /s3 test: Error (EPROTO|ERR_SSL_\w+)/], ['https://nowhere.invalid', /No server of that name/, /s3 test: Error (ENOTFOUND|EAI_AGAIN)/]]) {
      const on = openBucket({ endpoint, region: 'us-east-1', bucket: 'b', prefix: '', pathStyle: true }, keys, { allowedEndpoints: [over] })
      await assert.rejects(on.test({ write: false }), (err) => err.status === 424 && said.test(err.message))
      assert.match(logged.at(-1), code)
    }
  })

  test('a key in the wrong field is not called a wrong address', async () => {
    strange.answer = (_req, res) => res.writeHead(400).end('<Error><Code>InvalidArgument</Code><Message>Credential access key has length 53, should be 32</Message></Error>')
    const { status, body } = await ada.add({ name: 'mixed', endpoint: strange.origin })
    assert.deepEqual([status, body.error], [424, 'The storage server refused the request. Check that each key is whole and in its own field.'])
  })

  test('a test file that could not be deleted is named', async () => {
    let puts = 0
    strange.answer = (req, res) => {
      if (req.method === 'DELETE') return res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>')
      if (req.method === 'PUT') {
        const ok = [1, 4].includes(++puts)
        return res.writeHead(ok ? 200 : 412, { etag: '"1"' }).end(ok ? '' : '<Error><Code>PreconditionFailed</Code></Error>')
      }
      res.writeHead(200).end('<ListBucketResult></ListBucketResult>')
    }
    const { status, body } = await ada.add({ name: 'keeps', endpoint: strange.origin })
    assert.equal(status, 424)
    assert.match(body.error, /"\.beanweb-test-[0-9a-f-]+" could not be deleted/)
  })

  test('a drive is not removed without a record of it', async () => {
    const { id } = (await ada.add({ name: 'recorded' })).body
    await app.pool.query(`ALTER TABLE audit_log ADD CONSTRAINT no_record CHECK (action <> 'drive.delete') NOT VALID`)
    try {
      assert.equal((await ada.call('DELETE', `/drives/${id}`)).status, 500)
      assert.equal((await ada.call('DELETE', '/drives')).status, 500)
    } finally {
      await app.pool.query('ALTER TABLE audit_log DROP CONSTRAINT no_record')
    }
    assert.ok((await ada.call('GET', '/drives')).body.drives.some((d) => d.id === id))
  })

  test('access can be taken away while the storage server is down', async () => {
    strange.answer = (req, res) => res.writeHead(req.method === 'GET' ? 200 : 403).end('<ListBucketResult></ListBucketResult>')
    const org = { ...drive({ name: 'down', endpoint: strange.origin }), everyone: 'read', groups: [] }
    const { id } = (await root.call('POST', '/admin/drives', org)).body
    strange.answer = (req, res) => res.destroy()
    const keep = { accessKeyId: '', secretAccessKey: '' }
    assert.equal((await root.call('PUT', `/admin/drives/${id}`, { ...org, ...keep, everyone: 'none' })).status, 200)
    assert.equal((await root.call('PUT', `/admin/drives/${id}`, { ...org, ...keep, bucket: 'another' })).status, 424)
    assert.equal((await ada.on(id).list()).status, 404)
  })

  test('the keys are encrypted, and bound to their drive and its endpoint', async () => {
    const one = (await ada.add({ name: 'sealed', prefix: 's1' })).body.id
    const two = (await ada.add({ name: 'sealed2', prefix: 's2' })).body.id
    const { rows } = await app.pool.query('SELECT * FROM drives WHERE id = $1', [one])
    for (const field of ['access_key', 'secret_key']) {
      for (const plain of [KEY, SECRET]) {
        assert.ok(!rows[0][field].includes(plain))
        assert.ok(!rows[0][field].toString('latin1').includes(Buffer.from(plain).toString('base64')))
      }
    }
    await app.pool.query('UPDATE drives t SET access_key = s.access_key, secret_key = s.secret_key FROM drives s WHERE t.id = $1 AND s.id = $2', [two, one])
    const moved = await ada.on(two).list()
    assert.deepEqual([moved.status, /enter it again/.test(moved.body.error)], [409, true])
    await app.pool.query('UPDATE drives SET endpoint = $2 WHERE id = $1', [one, strange.origin])
    let asked = 0
    strange.answer = (req, res) => { asked += 1; res.writeHead(200).end() }
    assert.equal((await ada.on(one).list()).status, 409)
    assert.equal(asked, 0)
  })

  test('a stored key is never sent signing to another endpoint', async () => {
    const { id } = (await ada.add({ name: 'pinned' })).body
    const keep = { name: 'pinned', accessKeyId: '', secretAccessKey: '' }
    assert.equal((await ada.call('PUT', `/drives/${id}`, drive({ ...keep, prefix: 'sub' }))).status, 200, 'the same one is fine')
    for (const [method, path, more] of [['PUT', `/drives/${id}`, {}], ['POST', '/drives/test', { id }]]) {
      const { status, body } = await ada.call(method, path, drive({ ...keep, ...more, endpoint: strange.origin }))
      assert.deepEqual([status, body.error], [400, 'For another endpoint, enter the keys again.'])
    }
  })

  test('private addresses are refused, and so is a redirect to one', async () => {
    for (const endpoint of ['http://127.0.0.1:5432', 'https://127.0.0.1', 'https://169.254.169.254', 'https://localhost', 'http://db:5432']) {
      const { status, body } = await ada.add({ name: 'inside', endpoint })
      assert.deepEqual([status, /public https/.test(body.error)], [400, true], endpoint)
    }
    let reached = 0
    const inside = createServer((_req, res) => { reached += 1; res.end('inside') })
    await new Promise((r) => inside.listen(0, '127.0.0.1', r))
    for (const code of [301, 302, 307, 308]) {
      strange.answer = (_req, res) => res.writeHead(code, { location: `http://127.0.0.1:${inside.address().port}/` }).end()
      assert.equal((await ada.add({ name: 'turned', endpoint: strange.origin })).status, 424)
    }
    inside.close()
    assert.equal(reached, 0)
  })

  test('a server’s answer is neither believed nor repeated', async () => {
    const said = []
    const replies = [
      (_req, res) => res.writeHead(200).end('SSH-2.0-OpenSSH_9.9 internal'),
      (_req, res) => res.writeHead(500).end('<Error><Code>internal secret banner</Code><Message>internal</Message></Error>'),
      (_req, res) => res.destroy(),
    ]
    for (const answer of replies) {
      strange.answer = answer
      const { body } = await ada.add({ name: 'x', endpoint: strange.origin })
      said.push(body.error)
    }
    assert.ok(said.slice(1).every((s) => s === said[1]) && !said.join().includes('internal'), said.join())

    const xml = (inner) => `<?xml version="1.0"?><ListBucketResult><KeyCount>2</KeyCount>${inner}</ListBucketResult>`
    strange.answer = (_req, res) =>
      res.writeHead(200, { 'content-type': 'application/xml' }).end(
        xml(['other/x', 'p/../up', 'p/a/b', 'p/ok'].map((k) => `<Contents><Key>${k}</Key><Size>1</Size><ETag>"1"</ETag></Contents>`).join('')),
      )
    const made = await ada.add({ name: 'liar', endpoint: strange.origin, prefix: 'p', readOnly: true })
    const { nodes, skipped } = (await ada.on(made.body.id).list()).body
    assert.deepEqual([nodes.map((n) => n.path), skipped], [['/ok'], 3])
  })

  test('a server that would write over a newer file is only read', async () => {
    strange.answer = (req, res) => {
      req.resume()
      res.writeHead(200, { ETag: '"1"', 'content-type': 'application/xml' }).end(req.method === 'GET' ? '<ListBucketResult></ListBucketResult>' : '')
    }
    const { body } = await ada.add({ name: 'careless', endpoint: strange.origin })
    assert.equal(body.writes, 'unsafe')
    assert.equal((await ada.on(body.id).write('/x', 'x')).status, 403)
    assert.equal((await ada.call('GET', '/drives')).body.drives.find((d) => d.id === body.id).writable, false)
  })

  test('a wrong key and a missing bucket say so, without the key', async () => {
    const wrong = await ada.add({ name: 'x', secretAccessKey: 'wrong-wrong' })
    assert.deepEqual([wrong.status, wrong.body.error], [424, 'The storage server does not accept this key.'])
    assert.equal((await ada.add({ name: 'x', bucket: 'no-such-bucket-here' })).body.error, 'There is no such bucket on that server.')
    for (const bad of [{ name: 'boot' }, { name: 'a/b' }, { name: '' }, { bucket: 'x.evil.com/y' }, { bucket: '../x' }, { prefix: '../x' }, { region: 'a b' }, { secretAccessKey: '' }, { accessKeyId: 'a\r\nHost: x' }]) {
      assert.equal((await ada.add(bad)).status, 400, JSON.stringify(bad))
    }
  })

  test('one person cannot test without end, or ask for everything at once', async () => {
    const dora = await person('dora')
    strange.answer = (_req, res) => setTimeout(() => res.writeHead(200).end('<ListBucketResult></ListBucketResult>'), 300)
    const { id } = (await dora.add({ name: 'hers', endpoint: strange.origin, readOnly: true })).body
    const many = await Promise.all(Array.from({ length: 40 }, () => dora.on(id).list()))
    const statuses = new Set(many.map((r) => r.status))
    assert.deepEqual([...statuses].sort(), [200, 429])
    assert.equal((await dora.on(id).list()).status, 200, 'and it passes')
    app.config.drives.testsPerMinute = 1
    assert.equal((await dora.call('POST', '/drives/test', drive())).status, 429)
    app.config.drives.testsPerMinute = 500
  })

  test('changing the encryption key', async () => {
    const { id } = (await ada.add({ name: 'rotated' })).body
    const next = newKey()
    const { changed, lost } = await resealAll(app.pool, [next, key])
    assert.ok(changed > 1)
    assert.ok(lost.length, 'the one tampered with above')
    const { rows } = await app.pool.query('SELECT key_id FROM drives WHERE id = $1', [id])
    assert.equal(rows[0].key_id, createVault([next]).keyId)
    assert.equal((await ada.on(id).list()).status, 409, 'this server still has only the old one')
    await resealAll(app.pool, [key, next])
    assert.equal((await ada.on(id).list()).status, 200)
  })

  test('a factory reset takes one’s own away and leaves the files; deleting a user does too', async () => {
    const { id } = (await ada.add({ name: 'reset', prefix: 'reset' })).body
    await ada.on(id).write('/kept.txt', 'kept')
    assert.equal((await ada.call('DELETE', '/drives')).status, 200)
    assert.ok((await ada.call('GET', '/drives')).body.drives.every((d) => !d.mine))
    assert.ok(await s3.send(new GetObjectCommand({ Bucket: bucket, Key: 'reset/kept.txt' })))
    const cleo = await person('cleo')
    await cleo.add({ name: 'hers' })
    await root.call('DELETE', `/admin/users/${cleo.id}`)
    assert.equal((await app.pool.query('SELECT 1 FROM drives WHERE owner_id = $1', [cleo.id])).rowCount, 0)
  })

  test('the keys are in no answer, no log and no table', async () => {
    await ada.add({ name: 'last' })
    const mine = (await ada.call('GET', '/drives')).body.drives.find((d) => d.name === 'last')
    assert.equal(mine.settings.keyHint, `…${KEY.slice(-4)}`)
    await root.call('GET', '/admin/drives')
    const audit = (await root.call('GET', '/admin/audit')).body.entries
    assert.ok(audit.some((e) => e.action === 'drive.create' && e.target === 'last' && e.detail.bucket === bucket))
    const tables = await app.pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()")
    const dump = []
    for (const { table_name } of tables.rows) dump.push(JSON.stringify((await app.pool.query(`SELECT t::text FROM ${table_name} t`)).rows))
    for (const [where, text] of [['answers', answers.join('\n')], ['logs', logged.join('\n')], ['tables', dump.join('\n')]]) {
      assert.ok(text.length > 100, where)
      for (const plain of [KEY, SECRET]) {
        for (const form of [plain, Buffer.from(plain).toString('hex'), Buffer.from(plain).toString('base64').replace(/=+$/, '')]) assert.ok(!text.includes(form), where)
      }
    }
  })
})

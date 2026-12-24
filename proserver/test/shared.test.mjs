import { test, describe, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { needsDb, startApp } from './helpers.mjs'
import * as directory from '../directory.mjs'
import * as store from '../store.mjs'

/** The shared drive over HTTP, as two people in one organisation and a guest. */

describe('shared drive', needsDb, () => {
  let app, ada, bea, guest
  const users = {}

  /** Someone signed in, without the password dance local.test.mjs is about. */
  const person = async (username, displayName, groups = []) => {
    const user = await store.upsertUser(app.pool, { provider: 'local', subject: username, username, displayName, groups })
    users[username] = user
    const client = app.client()
    const token = await store.createSession(app.pool, { userId: user.id, provider: 'local', hours: 1 })
    client.jar.set(app.origin, new Map([['beanweb_pro_session', token]]))
    const call = (method, url, body, headers = {}) =>
      client.json(`/api/pro/shared${url}`, { method, headers, ...(body === undefined ? {} : { body }) })
    const at = (path) => `?path=${encodeURIComponent(path)}`
    return {
      client,
      token,
      all: async () => (await call('GET', '')).body,
      since: (n) => call('GET', `?since=${n}`),
      write: (path, text, version = 0) => call('PUT', `/file${at(path)}`, text, { 'If-Match': String(version) }),
      mkdir: (path) => call('POST', '/folder', JSON.stringify({ path })),
      rename: (path, name) => call('POST', '/rename', JSON.stringify({ path, name })),
      remove: (path, seen) => call('DELETE', `/node${at(path)}`, undefined, { 'If-Match': String(seen) }),
    }
  }

  before(async () => {
    app = await startApp({ AUTH_PROVIDERS: 'local,kiosk', SHARED_QUOTA_BYTES: '20000' }, { everyone: { sharedDrive: 'read' } })
    ada = await person('ada', 'Ada', ['writers'])
    const groups = await directory.listGroups(app.pool)
    await directory.setPolicy(app.pool, app.by, groups.find((g) => g.name === 'writers').id, {
      apps: [], allowInstall: false, allowFactoryReset: false, allowShutdown: false, startup: null, priority: 1, sharedDrive: 'write', allowContainer: false,
    })
    bea = await person('bea', 'Bea', ['writers'])
    guest = app.client()
    await guest.json('/api/pro/auth/kiosk/login', { method: 'POST' })
  })
  beforeEach(() => app.pool.query('DELETE FROM shared_nodes'))
  after(() => app?.close())

  test('one person writes, another reads the same file', async () => {
    assert.equal((await ada.mkdir('/Reports')).status, 200)
    const { body } = await ada.write('/Reports/q3 résumé.txt', 'Up.')
    assert.equal(body.node.by, 'Ada')
    const seen = (await bea.all()).nodes
    assert.deepEqual(seen.map((n) => [n.path, n.kind, n.content, n.by]), [
      ['/Reports', 'dir', undefined, 'Ada'],
      ['/Reports/q3 résumé.txt', 'text', 'Up.', 'Ada'],
    ])
  })

  test('a write over a version someone else has moved on from is refused', async () => {
    const v1 = (await ada.write('/a.txt', 'one')).body.node.version
    const v2 = (await bea.write('/a.txt', 'two', v1)).body.node.version
    assert.ok(v2 > v1)
    const late = await ada.write('/a.txt', 'three', v1)
    assert.equal(late.status, 409)
    assert.deepEqual(late.body.conflict, { version: v2, by: 'Bea', kind: 'text' })
    assert.equal((await ada.write('/a.txt', 'new file', 0)).status, 409, 'creating over one is the same')
    assert.equal((await ada.all()).nodes[0].content, 'two')
    assert.equal((await bea.write('/a.txt', 'two', v1)).status, 200, 'the same write sent twice is not a conflict')
  })

  test('a folder in the way says it is one', async () => {
    const { version } = (await bea.mkdir('/taken')).body.node
    for (const based of [0, version]) {
      const { status, body } = await ada.write('/taken', 'x', based)
      assert.deepEqual([status, body.conflict], [409, { version, by: 'Bea', kind: 'dir' }])
    }
  })

  test('only one of two simultaneous writes wins', async () => {
    const v = (await ada.write('/race.txt', 'start')).body.node.version
    const both = await Promise.all([ada.write('/race.txt', 'ada', v), bea.write('/race.txt', 'bea', v)])
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409])
  })

  test('says only what changed since a revision, deletions included', async () => {
    const a = (await ada.write('/a.txt', 'a')).body.node
    await ada.write('/b.txt', 'b')
    const { revision } = await bea.all()
    assert.deepEqual((await bea.since(revision)).body, { revision, complete: false, nodes: [], removed: [], access: 'write' })
    await ada.write('/c.txt', 'c')
    await ada.remove('/a.txt', a.version)
    const { body } = await bea.since(revision)
    assert.deepEqual(body.nodes.map((n) => n.path), ['/c.txt'])
    assert.deepEqual(body.removed.map((n) => n.path), ['/a.txt'])
    assert.ok(body.revision > revision)
    assert.deepEqual((await bea.all()).removed, [], 'a first look has nothing to forget')
  })

  test('deletes a folder whole, unless something in it is newer than was seen', async () => {
    await ada.mkdir('/Old')
    const seen = (await ada.write('/Old/x.txt', 'x')).body.node.version
    await bea.write('/Old/y.txt', 'just added')
    const refused = await ada.remove('/Old', seen)
    assert.equal(refused.status, 409)
    assert.equal(refused.body.conflict.by, 'Bea')
    assert.equal((await ada.all()).nodes.length, 3, 'and nothing has gone')
    assert.equal((await ada.remove('/Old', refused.body.conflict.version)).status, 200)
    assert.deepEqual((await ada.all()).nodes, [])
    assert.equal((await ada.remove('/Old', 0)).status, 200, 'already gone is gone')
  })

  test('deletes only that folder, not one whose name starts the same', async () => {
    for (const d of ['/A', '/AB', '/A%']) await ada.mkdir(d)
    await ada.write('/AB/keep.txt', 'k')
    await ada.remove('/A', 1e9)
    assert.deepEqual((await ada.all()).nodes.map((n) => n.path).sort(), ['/A%', '/AB', '/AB/keep.txt'])
  })

  test('renames a folder and everything in it, keeping whose each file is', async () => {
    await ada.mkdir('/New folder')
    await bea.write('/New folder/x.txt', 'x')
    const { revision } = await bea.all()
    assert.equal((await ada.rename('/New folder', 'Plans')).status, 200)
    const { body } = await bea.since(revision)
    assert.deepEqual(body.nodes.map((n) => [n.path, n.by]), [['/Plans', 'Ada'], ['/Plans/x.txt', 'Bea']])
    assert.deepEqual(body.removed.map((n) => n.path), ['/New folder', '/New folder/x.txt'])
    await ada.mkdir('/Other')
    assert.equal((await ada.rename('/Other', 'Plans')).status, 409)
    assert.equal((await ada.rename('/Gone', 'X')).status, 404)
    assert.equal((await ada.rename('/Plans', '../up')).status, 400)
    // A name once deleted can be used again.
    assert.equal((await ada.rename('/Plans', 'New folder')).status, 200)
  })

  test('a file needs a folder to be in, and a folder is not a file', async () => {
    assert.equal((await ada.write('/Nowhere/x.txt', 'x')).status, 404)
    await ada.write('/f.txt', 'f')
    assert.equal((await ada.write('/f.txt/x.txt', 'x')).status, 404)
    const dir = (await ada.mkdir('/D')).body.node
    assert.equal((await ada.write('/D', 'x', dir.version)).status, 409)
    assert.equal((await ada.mkdir('/D')).status, 409)
  })

  test('refuses a path that is not one, and what is not text', async () => {
    for (const path of ['', 'a.txt', '/', '/a//b', '/../x', '/a/..', '/./a', '/a/', '/a\nb', '/ a', '/a\u202etxt', `/${'x'.repeat(256)}`, '/x'.repeat(40)]) {
      assert.equal((await ada.write(path, 'x')).status, 400, JSON.stringify(path))
      assert.equal((await ada.mkdir(path)).status, 400, JSON.stringify(path))
    }
    assert.equal((await ada.write('/bin', 'a\0b')).status, 400)
    assert.equal((await ada.write('/latin1', Buffer.from([0x63, 0x61, 0x66, 0xe9]))).status, 400)
    assert.equal((await ada.write('/bom.txt', '\ufeffhé')).body.node.content, '\ufeffhé')
    assert.equal((await ada.client.json('/api/pro/shared/file?path=/x', { method: 'PUT', body: 'x' })).status, 428)
  })

  test('is full when it is full, for everyone together', async () => {
    assert.equal((await ada.write('/big.txt', 'x'.repeat(15000))).status, 200)
    assert.equal((await bea.write('/more.txt', 'x'.repeat(6000))).status, 413)
    const v = (await ada.all()).nodes[0].version
    assert.equal((await bea.write('/big.txt', 'x'.repeat(18000), v)).status, 200, 'the old size is given back')
  })

  test('a longer folder name counts for everything in the folder', async () => {
    await ada.mkdir('/F')
    for (let i = 0; i < 30; i++) await ada.write(`/F/${i}`, 'x'.repeat(300))
    assert.equal((await ada.rename('/F', 'L'.repeat(200))).status, 413)
    assert.equal((await ada.all()).nodes.length, 31, 'and nothing has moved')
    assert.equal((await ada.rename('/F', 'Fits')).status, 200)
  })

  test('sends everything to a desktop that missed a deletion since forgotten', async () => {
    const { version } = (await ada.write('/gone.txt', 'x')).body.node
    await ada.write('/kept.txt', 'x')
    const { revision } = await bea.all()
    await ada.remove('/gone.txt', version)
    const after = (await bea.all()).revision
    await app.pool.query(`UPDATE shared_nodes SET modified_at = now() - interval '30 days' WHERE deleted`)
    await store.purgeShared(app.pool, 12)
    const late = (await bea.since(revision)).body
    assert.equal(late.complete, true)
    assert.deepEqual(late.nodes.map((n) => n.path), ['/kept.txt'])
    assert.equal((await bea.since(after)).body.complete, false, 'one that did hear is not')
    assert.equal((await bea.since(after + 1000)).body.complete, true, 'a database put back from a backup')
  })

  test('reading is not writing, and a guest gets neither', async () => {
    const eve = await person('eve', 'Eve')
    assert.equal((await ada.write('/a.txt', 'a')).status, 200)
    assert.equal((await eve.all()).nodes.length, 1)
    for (const r of [eve.write('/b.txt', 'b'), eve.mkdir('/d'), eve.rename('/a.txt', 'b'), eve.remove('/a.txt', 1e9)]) {
      assert.equal((await r).status, 403)
    }
    assert.equal((await guest.json('/api/pro/session')).body.policy.sharedDrive, 'none')
    assert.equal((await guest.json('/api/pro/shared')).status, 403)
    assert.equal((await app.client().json('/api/pro/shared')).status, 401)
  })

  test('a desktop asking on a timer does not keep its session alive', async () => {
    const lastSeen = async () =>
      (await app.pool.query('SELECT last_seen FROM sessions WHERE token_hash = $1', [store.hashToken(ada.token)])).rows[0].last_seen
    await app.pool.query(`UPDATE sessions SET last_seen = now() - interval '10 minutes' WHERE token_hash = $1`, [store.hashToken(ada.token)])
    const before = await lastSeen()
    assert.equal((await ada.since(0)).status, 200)
    assert.deepEqual(await lastSeen(), before)
    await ada.write('/a.txt', 'a')
    assert.ok((await lastSeen()) > before, 'a person saving does')
  })

  test("outlives the person who wrote it, and forgets old deletions", async () => {
    const temp = await person('temp', 'Temp', ['writers'])
    const { version } = (await temp.write('/keep.txt', 'kept')).body.node
    await temp.write('/drop.txt', 'x')
    await temp.remove('/drop.txt', version + 1)
    await directory.deleteUser(app.pool, app.by, users.temp.id)
    assert.deepEqual((await ada.all()).nodes.map((n) => [n.path, n.by]), [['/keep.txt', 'Temp']])
    assert.equal(await store.purgeShared(app.pool, 12), 0, 'not while a desktop may not have heard')
    await app.pool.query(`UPDATE shared_nodes SET modified_at = now() - interval '30 days'`)
    assert.equal(await store.purgeShared(app.pool, 12), 1)
    assert.equal((await ada.all()).nodes.length, 1)
  })
})

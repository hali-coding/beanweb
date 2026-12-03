import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { needsDb, startApp } from './helpers.mjs'

/**
 * The routes, over a real socket against a real Postgres, signed in through
 * the anonymous provider -- the OIDC round trip has its own file. Every
 * describe() starts its own server in its own schema.
 */

const PRO = '/api/pro'

describe('a kiosk with no login', needsDb, () => {
  let app
  before(async () => {
    app = await startApp({ AUTH_PROVIDERS: 'kiosk' })
  })
  after(() => app.close())

  test('signs a visitor in on their first request, with a locked-down cookie', async () => {
    const c = app.client()
    const { status, body } = await c.json(`${PRO}/session`)
    assert.equal(status, 200)
    assert.equal(body.user.name, 'kiosk')
    assert.deepEqual(body.user.groups, ['kiosk'])
    assert.equal(body.policy.persist, false)

    const set = c.setCookies.find((s) => s.startsWith('beanweb_pro_session='))
    assert.match(set, /; Path=\/api\/pro;/)
    assert.match(set, /HttpOnly/)
    assert.match(set, /SameSite=Lax/)
    // http in the tests; PUBLIC_ORIGIN on https turns Secure on (unit tests).
    assert.doesNotMatch(set, /Secure/)

    // And keeps them signed in rather than minting a session per request.
    const again = await c.json(`${PRO}/session`)
    assert.equal(again.status, 200)
    assert.equal(c.setCookies.length, 1)
  })

  test('an ephemeral session can neither keep a desktop nor read one', async () => {
    const c = app.client()
    await c.json(`${PRO}/session`)
    const put = await c.fetch(`${PRO}/state/beanweb.fs.v1`, { method: 'PUT', headers: { 'if-match': '0' }, body: '{}' })
    assert.equal(put.status, 403)
    assert.deepEqual((await c.json(`${PRO}/state`)).body, { state: {} })
  })
})

describe('signed-in user', needsDb, () => {
  let app
  before(async () => {
    app = await startApp({
      AUTH_PROVIDERS: 'guest',
      AUTH_GUEST_KIND: 'anonymous',
      AUTH_GUEST_PERSIST: 'true',
      AUTH_GUEST_GROUPS: 'front-desk',
      AUTH_AUTO_LOGIN: '',
      DEFAULT_APPS: 'tracker,styledit',
      DEFAULT_ALLOW_INSTALL: 'false',
      DEFAULT_ALLOW_SHUTDOWN: 'false',
      STATE_QUOTA_BYTES: '1000',
      ADMIN_GROUPS: 'it',
    })
  })
  after(() => app.close())

  const signIn = async () => {
    const c = app.client()
    const res = await c.json(`${PRO}/auth/guest/login`, { method: 'POST' })
    assert.equal(res.status, 200)
    return c
  }

  test('lists the providers for the login screen, and nobody is signed in yet', async () => {
    const c = app.client()
    assert.deepEqual((await c.json(`${PRO}/auth/providers`)).body, {
      providers: [{ id: 'guest', kind: 'auto', label: 'Continue as Guest' }],
    })
    assert.deepEqual((await c.json(`${PRO}/session`)).body, { user: null })
    assert.equal((await c.json(`${PRO}/state`)).status, 401)
  })

  test('refuses every write that does not come from the public origin', async () => {
    const c = app.client()
    for (const origin of ['https://evil.example', undefined]) {
      const headers = origin ? { origin } : { origin: '' }
      const res = await c.fetch(`${PRO}/auth/guest/login`, { method: 'POST', headers })
      assert.equal(res.status, 403, `origin ${origin}`)
    }
  })

  test('the policy is the defaults until a group widens it', async () => {
    const c = await signIn()
    const { body } = await c.json(`${PRO}/session`)
    assert.deepEqual(body.policy.apps, ['styledit', 'tracker'])
    assert.equal(body.policy.allowInstall, false)
    assert.equal(body.user.admin, false)
  })

  test('state: versioned writes, a conflict for a stale version, and a quota', async () => {
    const c = await signIn()
    const put = (key, body, version) =>
      c.json(`${PRO}/state/${key}`, { method: 'PUT', headers: { 'if-match': String(version) }, body })

    assert.deepEqual((await put('beanweb.fs.v1', 'one', 0)).body, { version: 1 })
    assert.deepEqual((await put('beanweb.fs.v1', 'two', 1)).body, { version: 2 })
    // Another tab still on version 1 loses, and the record is untouched.
    assert.equal((await put('beanweb.fs.v1', 'stale', 1)).status, 409)
    // A create against a record that exists is a conflict too.
    assert.equal((await put('beanweb.fs.v1', 'new', 0)).status, 409)
    assert.deepEqual((await c.json(`${PRO}/state`)).body.state['beanweb.fs.v1'], { value: 'two', version: 2 })

    // The version is required, and keys are only ever ours.
    assert.equal((await c.fetch(`${PRO}/state/beanweb.fs.v1`, { method: 'PUT', body: 'x' })).status, 428)
    assert.equal((await put('other.key', 'x', 0)).status, 400)

    assert.equal((await put('beanweb.big.v1', 'x'.repeat(1000), 0)).status, 413)

    const del = await c.json(`${PRO}/state/beanweb.fs.v1`, { method: 'DELETE', headers: { 'if-match': '1' } })
    assert.equal(del.status, 409)
    const ok = await c.json(`${PRO}/state/beanweb.fs.v1`, { method: 'DELETE', headers: { 'if-match': '2' } })
    assert.deepEqual(ok.body, { version: 0 })
    assert.deepEqual((await c.json(`${PRO}/state`)).body.state, {})
  })

  test('payloads are refused without allowInstall', async () => {
    const c = await signIn()
    const res = await c.fetch(`${PRO}/payloads/com.example.app`, { method: 'PUT', body: new Uint8Array([1, 2, 3]) })
    assert.equal(res.status, 403)
  })

  test('admin routes are for admins, and a group policy reaches its members', async () => {
    const c = await signIn()
    assert.equal((await c.json(`${PRO}/admin/users`)).status, 403)

    // Bootstrap the way README.md describes: by configuration, here a group.
    await app.pool.query(`INSERT INTO groups (name) VALUES ('it') ON CONFLICT DO NOTHING`)
    const { rows } = await app.pool.query(`SELECT id FROM users WHERE username = 'guest'`)
    const userId = rows[0].id
    await app.pool.query(
      `INSERT INTO user_groups (user_id, group_id, source) SELECT $1, id, 'local' FROM groups WHERE name = 'it'`,
      [userId],
    )
    const users = await c.json(`${PRO}/admin/users`)
    assert.equal(users.status, 200)
    assert.deepEqual(users.body.users[0].groups.sort(), ['front-desk', 'it'])

    const groups = (await c.json(`${PRO}/admin/groups`)).body.groups
    const desk = groups.find((g) => g.name === 'front-desk')
    assert.equal(desk.policy, null)
    const set = await c.json(`${PRO}/admin/groups/${desk.id}/policy`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apps: ['draw'], allowInstall: true, startup: ['draw'] }),
    })
    assert.equal(set.status, 200)
    const bad = await c.json(`${PRO}/admin/groups/${desk.id}/policy`, {
      method: 'PUT',
      body: JSON.stringify({ apps: 'everything' }),
    })
    assert.equal(bad.status, 400)

    // Drop the admin membership again; the group policy still applies.
    const it = groups.find((g) => g.name === 'it')
    assert.equal((await c.json(`${PRO}/admin/groups/${it.id}/members/${userId}`, { method: 'DELETE' })).status, 200)
    const { body } = await c.json(`${PRO}/session`)
    assert.equal(body.user.admin, false)
    assert.deepEqual(body.policy.apps, ['draw', 'styledit', 'tracker'])
    assert.equal(body.policy.allowInstall, true)
    assert.deepEqual(body.policy.startup, ['draw'])

    // ...which is what lets this account install now.
    const res = await c.fetch(`${PRO}/payloads/com.example.app`, { method: 'PUT', body: new Uint8Array([1, 2, 3]) })
    assert.equal(res.status, 200)
    const back = await c.fetch(`${PRO}/payloads/com.example.app`)
    assert.deepEqual(new Uint8Array(await back.arrayBuffer()), new Uint8Array([1, 2, 3]))
  })

  test('two users never see each other\'s records', async () => {
    const a = await signIn()
    await a.json(`${PRO}/state/beanweb.mine.v1`, { method: 'PUT', headers: { 'if-match': '0' }, body: 'a' })
    // Same guest user, so make a second identity directly.
    await app.pool.query(
      `INSERT INTO users (provider, subject, username, display_name) VALUES ('guest', 'other', 'other', 'Other')`,
    )
    const { rows } = await app.pool.query(`SELECT id FROM users WHERE subject = 'other'`)
    const { createSession } = await import('../store.mjs')
    const token = await createSession(app.pool, { userId: rows[0].id, provider: 'guest', hours: 1 })
    const b = app.client()
    b.jar.set(app.origin, new Map([['beanweb_pro_session', token]]))
    const state = (await b.json(`${PRO}/state`)).body.state
    assert.equal(state['beanweb.mine.v1'], undefined)
  })

  test('logout ends the session on the server, not only in the browser', async () => {
    const c = await signIn()
    const token = c.cookies().get('beanweb_pro_session')
    assert.equal((await c.json(`${PRO}/logout`, { method: 'POST' })).status, 200)
    assert.equal(c.cookies().get('beanweb_pro_session'), undefined)
    // Replaying the old cookie gets nothing.
    const replay = app.client()
    replay.jar.set(app.origin, new Map([['beanweb_pro_session', token]]))
    assert.deepEqual((await replay.json(`${PRO}/session`)).body, { user: null })
  })

  test('an idle or expired session is gone', async () => {
    const c = await signIn()
    const { hashToken } = await import('../store.mjs')
    const hash = hashToken(c.cookies().get('beanweb_pro_session'))
    await app.pool.query(`UPDATE sessions SET last_seen = now() - interval '1 day' WHERE token_hash = $1`, [hash])
    assert.deepEqual((await c.json(`${PRO}/session`)).body, { user: null })
    const { rows } = await app.pool.query('SELECT 1 FROM sessions WHERE token_hash = $1', [hash])
    assert.equal(rows.length, 0)
  })
})

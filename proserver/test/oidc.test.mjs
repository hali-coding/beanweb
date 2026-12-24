import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { needsDb, startApp } from './helpers.mjs'
import { DEV_CLIENT_ID, DEV_CLIENT_SECRET, startDevIdp } from '../dev/idp.mjs'

/**
 * The whole OpenID Connect round trip, browser-shaped: our login route, the
 * issuer's authorize endpoint, its interaction, back to our callback with a
 * code, and a session at the end. The issuer is `oidc-provider`, a certified
 * implementation, so this is the protocol Okta speaks -- discovery, PKCE,
 * state and nonce all checked by `openid-client` on our side.
 */

const PRO = '/api/pro'

describe('OIDC sign-in', needsDb, () => {
  let idp
  let app
  let who = { username: 'ada', groups: ['staff', 'it'] }

  before(async () => {
    app = await startApp(
      {
        AUTH_PROVIDERS: 'dev',
        AUTH_DEV_KIND: 'oidc',
        AUTH_DEV_LABEL: 'Log in with Dev',
        AUTH_DEV_CLIENT_ID: DEV_CLIENT_ID,
        AUTH_DEV_CLIENT_SECRET: DEV_CLIENT_SECRET,
        AUTH_DEV_SCOPES: 'openid profile email groups',
        AUTH_DEV_ALLOW_INSECURE: 'true',
        AUTH_DEV_REQUIRE_GROUPS: 'staff',
        BOOTSTRAP_ADMIN: 'group:it',
      },
      {
        // The issuer registers our callback, so it starts once our address is known.
        withOrigin: async (origin) => {
          idp = await startDevIdp({
            port: 0,
            redirectUris: [`${origin}${PRO}/auth/dev/callback`],
            autoLogin: () => who,
          })
          return { AUTH_DEV_ISSUER: idp.issuer }
        },
      },
    )
  })
  after(async () => {
    await app?.close()
    await idp?.close()
  })

  /** Follow redirects the way a browser would, stopping back on our origin. */
  async function login(c) {
    let res = await c.fetch(`${PRO}/auth/dev/login?login_hint=${encodeURIComponent(who.username)}`)
    assert.equal(res.status, 302)
    let location = res.headers.get('location')
    assert.ok(location.startsWith(idp.issuer), location)
    const asked = new URL(location)
    assert.equal(asked.searchParams.get('code_challenge_method'), 'S256')
    assert.ok(asked.searchParams.get('state'))
    assert.ok(asked.searchParams.get('nonce'))
    // The name typed on the login screen, so the issuer does not ask again.
    assert.equal(asked.searchParams.get('login_hint'), who.username)

    for (let hops = 0; hops < 10; hops++) {
      res = await c.fetch(location)
      location = res.headers.get('location')
      assert.ok(location, `hop ${hops}: ${res.status} ${await res.text()}`)
      location = new URL(location, res.url).href
      if (location.startsWith(app.origin)) break
    }
    // Back at our callback with a code; it signs in and sends us home.
    return c.fetch(location)
  }

  test('signs in, records the user and their groups, and BOOTSTRAP_ADMIN makes their group Administrators', async () => {
    who = { username: 'ada', groups: ['staff', 'it'] }
    const c = app.client()
    const res = await login(c)
    assert.equal(res.status, 302)
    assert.equal(res.headers.get('location'), '/')
    // The flow cookie is spent.
    assert.equal(c.cookies().get('beanweb_pro_flow'), undefined)

    const { status, body } = await c.json(`${PRO}/session`)
    assert.equal(status, 200)
    assert.equal(body.user.name, 'ada')
    assert.equal(body.user.displayName, 'Ada')
    assert.deepEqual(body.user.groups, ['it', 'staff'])
    assert.equal(body.user.admin, true)
  })

  test('replaces the identity provider\'s groups on the next sign-in, keeping the ones given here', async () => {
    who = { username: 'bob', groups: ['staff', 'sales'] }
    const c = app.client()
    await login(c)
    const { rows } = await app.pool.query(`SELECT id FROM users WHERE username = 'bob'`)
    await app.pool.query(`INSERT INTO groups (name) VALUES ('kiosk-admins') ON CONFLICT DO NOTHING`)
    await app.pool.query(
      `INSERT INTO user_groups (user_id, group_id, source) SELECT $1, id, 'local' FROM groups WHERE name = 'kiosk-admins'`,
      [rows[0].id],
    )

    who = { username: 'bob', groups: ['staff'] }
    await login(app.client())
    const again = app.client()
    await login(again)
    const { body } = await again.json(`${PRO}/session`)
    assert.deepEqual(body.user.groups, ['kiosk-admins', 'staff'])
  })

  test('refuses someone outside the required groups, back on the login screen', async () => {
    who = { username: 'eve', groups: ['contractors'] }
    const c = app.client()
    const res = await login(c)
    assert.equal(res.status, 302)
    const back = new URL(res.headers.get('location'), app.origin)
    assert.equal(back.pathname, '/')
    assert.match(back.searchParams.get('login_error'), /not in a group allowed/)
    assert.equal(c.cookies().get('beanweb_pro_session'), undefined)
    const { rows } = await app.pool.query(`SELECT 1 FROM users WHERE username = 'eve'`)
    assert.equal(rows.length, 0)
  })

  test('refuses a callback whose flow cookie is missing or forged', async () => {
    const c = app.client()
    const res = await c.fetch(`${PRO}/auth/dev/callback?code=x&state=y`)
    assert.equal(res.status, 302)
    assert.match(new URL(res.headers.get('location'), app.origin).searchParams.get('login_error'), /try again/)

    c.jar.set(app.origin, new Map([['beanweb_pro_flow', 'eyJ9.forged']]))
    const forged = await c.fetch(`${PRO}/auth/dev/callback?code=x&state=y`)
    assert.match(forged.headers.get('location'), /login_error/)
  })

  test('a state that does not match is refused by the client library', async () => {
    who = { username: 'ada', groups: ['staff'] }
    const c = app.client()
    let res = await c.fetch(`${PRO}/auth/dev/login`)
    let location = res.headers.get('location')
    for (let hops = 0; hops < 10; hops++) {
      res = await c.fetch(location)
      location = new URL(res.headers.get('location'), res.url).href
      if (location.startsWith(app.origin)) break
    }
    const tampered = new URL(location)
    tampered.searchParams.set('state', 'not-the-state')
    const back = await c.fetch(tampered.href)
    assert.match(back.headers.get('location'), /login_error/)
    assert.equal(c.cookies().get('beanweb_pro_session'), undefined)
  })
})

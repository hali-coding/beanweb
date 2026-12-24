import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadAccountsConfig, loadConfig } from '../config.mjs'
import { explainPolicy, overreach, resolvePolicy } from '../policy.mjs'
import { cookie, parseCookies, sign, unsign } from '../http.mjs'

const base = {
  PUBLIC_ORIGIN: 'https://beanweb-pro.example',
  SESSION_SECRET: 's'.repeat(32),
  DATABASE_URL: 'postgres://x',
  AUTH_PROVIDERS: 'okta,kiosk',
  AUTH_OKTA_KIND: 'oidc',
  AUTH_OKTA_ISSUER: 'https://example.okta.com',
  AUTH_OKTA_CLIENT_ID: 'id',
  AUTH_OKTA_CLIENT_SECRET: 'secret',
}

test('config: reads providers by id and derives what it can', () => {
  const c = loadConfig(base)
  assert.equal(c.publicOrigin, 'https://beanweb-pro.example')
  assert.equal(c.secureCookies, true)
  assert.deepEqual(
    c.providers.map((p) => [p.id, p.kind, p.label]),
    [
      ['okta', 'oidc', 'Log in with Okta'],
      ['kiosk', 'anonymous', 'Continue as Guest'],
    ],
  )
  assert.equal(c.providers[0].groupsClaim, 'groups')
  assert.equal(c.providers[1].persist, false)
  // Two providers: the guest is a button, not an automatic sign-in.
  assert.equal(c.autoLogin, null)
  assert.equal(loadConfig({ ...base, AUTH_PROVIDERS: 'kiosk' }).autoLogin, 'kiosk')
})

test('config: lists every problem at once, by variable name', () => {
  assert.throws(
    () => loadConfig({ AUTH_PROVIDERS: 'okta', AUTH_OKTA_KIND: 'oidc', BEANCONTAINER: 'maybe' }),
    (err) => {
      for (const name of ['PUBLIC_ORIGIN', 'SESSION_SECRET', 'DATABASE_URL', 'AUTH_OKTA_ISSUER', 'AUTH_OKTA_CLIENT_SECRET', 'BEANCONTAINER']) {
        assert.match(err.message, new RegExp(name))
      }
      return true
    },
  )
  assert.throws(() => loadConfig({ ...base, AUTH_PROVIDERS: 'ldap' }), /AUTH_LDAP_KIND/)
  assert.throws(() => loadConfig({ ...base, PUBLIC_ORIGIN: 'https://x.example/path' }), /PUBLIC_ORIGIN/)
})

test('config: the first Administrator is a group or a provider\'s id for someone', () => {
  const first = (v) => loadConfig({ ...base, BOOTSTRAP_ADMIN: v }).bootstrapAdmin
  assert.equal(first(undefined), null)
  assert.deepEqual(first('group:beanweb-admins'), { group: 'beanweb-admins' })
  assert.deepEqual(first('okta:00u1:x'), { provider: 'okta', subject: '00u1:x' })
  for (const bad of ['ada', 'okta:', ':x', 'ldap:1', 'kiosk:guest']) assert.throws(() => first(bad), /BOOTSTRAP_ADMIN/, bad)
})

test('config: a rescue needs the database and the providers, and nothing else to be right', () => {
  const c = loadAccountsConfig({ DATABASE_URL: 'postgres://x', AUTH_PROVIDERS: 'okta,local', AUTH_OKTA_KIND: 'oidc', BOOTSTRAP_ADMIN: 'nonsense' })
  assert.deepEqual(c.providers.map((p) => [p.id, p.kind]), [['okta', 'oidc'], ['local', 'local']])
  assert.throws(() => loadAccountsConfig({}), /DATABASE_URL/)
})

test('policy: groups only ever widen the defaults', () => {
  const defaults = { apps: ['tracker'], allowInstall: false, allowFactoryReset: false, allowShutdown: false, startup: null }
  const p = resolvePolicy({
    defaults,
    groupPolicies: [
      { name: 'b', apps: ['draw'], allowInstall: true, allowFactoryReset: false, allowShutdown: false, startup: ['draw'], priority: 50 },
      { name: 'a', apps: ['basic'], allowInstall: false, allowFactoryReset: false, allowShutdown: true, startup: ['basic'], priority: 50 },
      { name: 'c', apps: ['tetris'], allowInstall: false, allowFactoryReset: false, allowShutdown: false, startup: ['tetris'], priority: 10 },
    ],
  })
  assert.deepEqual(p.apps, ['basic', 'draw', 'tetris', 'tracker'])
  assert.equal(p.allowInstall, true)
  assert.equal(p.allowShutdown, true)
  assert.equal(p.allowFactoryReset, false)
  // Lowest priority wins startup; name breaks ties.
  assert.deepEqual(p.startup, ['tetris'])

  const all = resolvePolicy({ defaults, groupPolicies: [{ name: 'x', apps: null, priority: 1, startup: null }] })
  assert.equal(all.apps, '*')
  assert.equal(resolvePolicy({ defaults, persist: false }).persist, false)
  assert.equal(resolvePolicy({ defaults, unrestricted: true }).apps, '*')
})

test('policy: the shared drive goes to the highest rung anyone grants, and never to a guest', () => {
  const at = (sharedDrive, over = {}) =>
    resolvePolicy({
      defaults: { apps: null, sharedDrive },
      groupPolicies: (over.groups ?? []).map((s, i) => ({ name: `g${i}`, apps: [], startup: null, priority: 1, sharedDrive: s })),
      ...over,
    }).sharedDrive
  assert.equal(at('none'), 'none')
  assert.equal(at('read', { groups: ['none', 'write', 'read'] }), 'write')
  assert.equal(at('write', { groups: ['none'] }), 'write', 'a group takes nothing away')
  assert.equal(at('none', { unrestricted: true }), 'write')
  assert.equal(at('write', { unrestricted: true, shared: false }), 'none')
  assert.equal(at('write', { groups: ['write'], shared: false }), 'none')
})

const nothing = { apps: [], allowInstall: false, allowFactoryReset: false, allowShutdown: false, allowContainer: false, sharedDrive: 'none', startup: null, priority: 100 }

test('policy: a role brings the Organization window with it, whatever is listed', () => {
  assert.deepEqual(resolvePolicy({ defaults: nothing, organization: true }).apps, ['organization'])
  assert.deepEqual(resolvePolicy({ defaults: nothing }).apps, [])
})

test('policy: says who grants what', () => {
  const from = explainPolicy({
    defaults: { ...nothing, apps: ['tracker'] },
    groupPolicies: [
      { ...nothing, name: 'art', apps: ['draw', 'tracker'], allowInstall: true },
      { ...nothing, name: 'it', apps: null, sharedDrive: 'write' },
    ],
  })
  assert.deepEqual(from.apps, { draw: ['art'], tracker: [null, 'art'] })
  assert.deepEqual([from.everyApp, from.allowInstall, from.allowShutdown, from.sharedWrite], [['it'], ['art'], [], ['it']])
})

test('policy: nobody gives more than they have, but may keep what is there', () => {
  const own = { ...nothing, apps: ['tracker', 'draw'], allowInstall: true, sharedDrive: 'read' }
  const at = (next, before = null) => overreach({ ...nothing, ...next }, before && { ...nothing, ...before }, own)
  assert.equal(at({ apps: ['draw'], allowInstall: true, sharedDrive: 'read' }), null)
  assert.equal(at({ apps: ['basic'] }), 'basic')
  assert.equal(at({ apps: ['basic'] }, { apps: ['basic'] }), null)
  assert.equal(at({ apps: null }), 'every app')
  assert.equal(at({ apps: null }, { apps: ['basic'] }), 'every app')
  assert.equal(at({ apps: null }, { apps: null }), null)
  assert.equal(at({ apps: ['basic'] }, { apps: null }), null, 'narrower than it was')
  assert.equal(at({ allowContainer: true }), 'BeanContainer')
  assert.equal(at({ allowContainer: true }, { allowContainer: true }), null)
  assert.equal(at({ sharedDrive: 'write' }), 'the shared drive')
  assert.equal(at({ sharedDrive: 'write' }, { sharedDrive: 'write' }), null)
  assert.equal(overreach({ ...nothing, apps: null }, null, { ...own, apps: '*' }), null)
})

test('http: signed values refuse tampering and expiry', () => {
  const v = sign('k'.repeat(32), { a: 1 }, 60)
  assert.equal(unsign('k'.repeat(32), v).a, 1)
  assert.equal(unsign('j'.repeat(32), v), null)
  assert.equal(unsign('k'.repeat(32), v.replace(/^./, 'x')), null)
  assert.equal(unsign('k'.repeat(32), sign('k'.repeat(32), { a: 1 }, -1)), null)
  assert.equal(unsign('k'.repeat(32), undefined), null)
})

test('http: cookies', () => {
  assert.deepEqual(parseCookies('a=1; b=hello%20there; a=2'), { a: '1', b: 'hello there' })
  const c = cookie('s', 'v', { path: '/api/pro', maxAge: 10, secure: true })
  assert.equal(c, 's=v; Path=/api/pro; HttpOnly; SameSite=Lax; Secure; Max-Age=10')
})

test('config: a local provider, with its lockout and password defaults', () => {
  const config = loadConfig({
    PUBLIC_ORIGIN: 'https://beanweb-pro-test.halicode.com',
    SESSION_SECRET: 'x'.repeat(40),
    DATABASE_URL: 'postgres://x',
    AUTH_PROVIDERS: 'local',
  })
  assert.deepEqual(config.providers[0], {
    id: 'local',
    kind: 'local',
    label: 'Log In',
    requireGroups: [],
    domains: [],
    maxAttempts: 5,
    lockMinutes: 15,
    minPassword: 10,
  })
  assert.equal(config.autoLogin, null)
})

test('login routing: domain, then a local account, then the default', async () => {
  const { chooseProvider } = await import('../auth/index.mjs')
  const providers = new Map([
    ['okta', { id: 'okta', kind: 'redirect' }],
    ['local', { id: 'local', kind: 'credentials', hasAccount: async (n) => n === 'ada' }],
    ['kiosk', { id: 'kiosk', kind: 'auto' }],
  ])
  const config = loadConfig({
    PUBLIC_ORIGIN: 'https://x.example',
    SESSION_SECRET: 'x'.repeat(40),
    DATABASE_URL: 'postgres://x',
    AUTH_PROVIDERS: 'okta,local,kiosk',
    AUTH_OKTA_KIND: 'oidc',
    AUTH_OKTA_ISSUER: 'https://idp.example',
    AUTH_OKTA_CLIENT_ID: 'c',
    AUTH_OKTA_CLIENT_SECRET: 's',
    AUTH_OKTA_DOMAINS: '@Example.com',
  })
  assert.equal(config.defaultProvider, 'local')
  const pick = async (name, c = config) => (await chooseProvider(providers, c, name))?.id
  assert.equal(await pick('ada@EXAMPLE.com'), 'okta')
  assert.equal(await pick('ada'), 'local')
  assert.equal(await pick('grace'), 'local', 'the default')
  assert.equal(await pick('grace', { ...config, defaultProvider: 'okta' }), 'okta')
  assert.equal(await pick('ada', { ...config, defaultProvider: 'okta' }), 'local', 'an account beats the default')
  // One provider that asks: always it, and nothing is looked up.
  const one = new Map([['okta', providers.get('okta')], ['kiosk', providers.get('kiosk')]])
  assert.equal((await chooseProvider(one, config, 'anyone')).id, 'okta')
  assert.throws(
    () => loadConfig({ PUBLIC_ORIGIN: 'https://x.example', SESSION_SECRET: 'x'.repeat(40), DATABASE_URL: 'p', AUTH_PROVIDERS: 'kiosk', AUTH_DEFAULT: 'kiosk' }),
    /AUTH_DEFAULT/,
  )
})

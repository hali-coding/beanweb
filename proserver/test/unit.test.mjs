import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadAccountsConfig, loadConfig } from '../config.mjs'
import { explainPolicy, OPEN, overreach, resolvePolicy } from '../policy.mjs'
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

const NOTHING = { apps: [], allowInstall: false, allowFactoryReset: false, allowShutdown: false, allowOwnDrives: false, sharedDrive: 'none', startup: 'own' }
/** Everyone's settings, then one object for each policy of theirs: a, b, c. */
const given = (settings, ...own) => ({
  everyone: { name: 'Everyone', settings },
  policies: own.map((s, i) => ({ name: 'abc'[i], settings: s })),
})

test('policy: one that is given decides what it sets, both ways, and leaves the rest', () => {
  assert.deepEqual(resolvePolicy(given(OPEN)), { ...OPEN, startup: null, drives: false, allowOwnDrives: false, persist: true, allowContainer: false })
  const kiosk = resolvePolicy(given(OPEN, { apps: ['tracker'], allowInstall: false, startup: ['tracker'] }))
  assert.deepEqual(kiosk.apps, ['tracker'])
  assert.deepEqual([kiosk.allowInstall, kiosk.allowShutdown, kiosk.sharedDrive, kiosk.startup], [false, true, 'write', ['tracker']])
  const more = resolvePolicy(given(NOTHING, { apps: '*', sharedDrive: 'read' }))
  assert.deepEqual([more.apps, more.sharedDrive, more.allowInstall], ['*', 'read', false])
  assert.deepEqual(resolvePolicy(given(OPEN, {})), resolvePolicy(given(OPEN)), 'one that sets nothing does nothing')
  assert.equal(resolvePolicy(given({}, {})).allowInstall, false, 'what nobody decided is off')
})

test('policy: of several that set the same thing, the most generous holds', () => {
  const p = resolvePolicy(given(
    { ...NOTHING, startup: ['pulse'] },
    { apps: ['draw'], allowInstall: true, sharedDrive: 'write', startup: ['draw', 'tracker'] },
    { apps: ['basic'], allowInstall: false, sharedDrive: 'none', startup: ['tracker', 'basic'] },
    { startup: 'own' },
  ))
  assert.deepEqual([p.apps, p.allowInstall, p.sharedDrive, p.startup], [['basic', 'draw'], true, 'write', ['draw', 'tracker', 'basic']])
  assert.equal(resolvePolicy(given({ ...OPEN, startup: ['pulse'] }, { startup: 'own' })).startup, null)
  assert.equal(resolvePolicy(given(NOTHING, { apps: ['draw'] }, { apps: '*' })).apps, '*')
})

test('policy: a role has everything, and a guest never the shared drive', () => {
  const boss = resolvePolicy({ ...given(OPEN, NOTHING), unrestricted: true })
  assert.deepEqual([boss.apps, boss.allowInstall, boss.sharedDrive], ['*', true, 'write'])
  assert.equal(resolvePolicy({ ...given(OPEN, { sharedDrive: 'write' }), shared: false }).sharedDrive, 'none')
  assert.equal(resolvePolicy({ ...given(OPEN), unrestricted: true, shared: false }).sharedDrive, 'none')
  const own = (drives, ...policies) => resolvePolicy({ ...given(...policies), drives }).allowOwnDrives
  assert.deepEqual([own(true, OPEN), own(true, OPEN, { allowOwnDrives: false }), own(false, OPEN)], [true, false, false])
  assert.equal(resolvePolicy({ ...given(OPEN), persist: false }).persist, false)
  assert.deepEqual(resolvePolicy({ ...given(NOTHING), organization: true }).apps, ['organization'])
})

test('policy: says which one each part is from', () => {
  const from = explainPolicy(given({ ...OPEN, apps: ['tracker'] }, { apps: ['draw'], allowInstall: false }, { apps: ['draw', 'basic'], allowInstall: true }))
  assert.deepEqual(from.apps, { basic: ['b'], draw: ['a', 'b'] })
  assert.deepEqual([from.allowInstall, from.allowShutdown, from.sharedDrive, from.startup], [['b'], ['Everyone'], ['Everyone'], ['Everyone']])
  assert.deepEqual(explainPolicy(given(OPEN)).apps, { '*': ['Everyone'] })
})

test('policy: nobody gives more than they have, but may keep what is there', () => {
  const own = { ...NOTHING, apps: ['tracker', 'draw'], allowInstall: true, sharedDrive: 'read' }
  const at = (next, before = {}, everyone = OPEN) => overreach(next, before, everyone, own)
  assert.equal(at({ apps: ['draw'], allowInstall: true, sharedDrive: 'read' }), null)
  assert.equal(at({ apps: ['basic'] }), 'basic')
  assert.equal(at({ apps: ['basic'] }, { apps: ['basic'] }), null)
  assert.equal(at({ apps: '*' }, { apps: ['basic'] }), 'every app')
  assert.equal(at({ apps: '*' }), 'every app', 'not even where it is what everyone has: it may be more than another policy gives')
  assert.equal(at({ apps: ['basic'] }, { apps: '*' }), null, 'narrower than it was')
  assert.equal(at({ sharedDrive: 'write' }), 'the shared drive')
  assert.equal(at({ sharedDrive: 'write' }, { sharedDrive: 'write' }), null)
  assert.equal(at({ allowShutdown: true }), 'shutdown')
  // No longer deciding is giving whatever everyone has.
  assert.equal(at({}, { apps: ['draw'] }), 'every app')
  assert.equal(at({}, { allowShutdown: false }), 'shutdown')
  assert.equal(at({}, { sharedDrive: 'none' }), 'the shared drive')
  assert.equal(at({}, { apps: ['basic'], allowShutdown: true }, { ...NOTHING, apps: ['tracker'] }), null)
  assert.equal(at({}, {}), null)
  assert.equal(overreach({ apps: '*' }, {}, OPEN, { ...own, apps: '*' }), null)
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
    minLength: 10,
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

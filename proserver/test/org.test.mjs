import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { run } from '../accounts.mjs'
import { createPool, migrate } from '../db.mjs'
import * as directory from '../directory.mjs'
import { OPEN } from '../policy.mjs'
import { CAPABILITIES } from '../roles.mjs'
import * as store from '../store.mjs'
import { DB, give, NARROW, needsDb, setEveryone, signedIn, startApp } from './helpers.mjs'

/** The organisation: roles, who may change whom, policies, and the way back in. */

const ADMIN = '/api/pro/admin'
const PASSWORD = 'a perfectly fine password'
const OKTA = { AUTH_OKTA_KIND: 'oidc', AUTH_OKTA_ISSUER: 'http://idp.invalid', AUTH_OKTA_CLIENT_ID: 'c', AUTH_OKTA_CLIENT_SECRET: 'top-secret' }

const send = (who, method, path, body) =>
  who.client.json(`${ADMIN}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
const get = async (who, path) => (await who.client.json(`${ADMIN}${path}`)).body

const login = (app, username, password = PASSWORD) =>
  app.client().json('/api/pro/auth/local/login', { method: 'POST', body: JSON.stringify({ username, password }) })

describe('roles', needsDb, () => {
  let app, root, people, rules, audit, plain, eve, sales, helpers, everyone
  before(async () => {
    app = await startApp({ AUTH_PROVIDERS: 'local,okta,kiosk', ...OKTA, BOOTSTRAP_ADMIN: 'group:founders' }, { everyone: {} })
    everyone = (await directory.everyonePolicy(app.pool)).id
    root = await signedIn(app, 'root', { role: 'administrator' })
    people = await signedIn(app, 'people', { role: 'user-manager' })
    rules = await signedIn(app, 'rules', { role: 'policy-manager' })
    audit = await signedIn(app, 'audit', { role: 'auditor' })
    plain = await signedIn(app, 'plain')
    eve = await signedIn(app, 'eve', { provider: 'okta', groups: ['sales'] })
    sales = (await directory.listGroups(app.pool)).find((g) => g.name === 'sales').id
    helpers = await directory.createGroup(app.pool, app.by, { name: 'helpers' })
    await directory.setRole(app.pool, app.by, 'group', helpers, 'user-manager', true)
  })
  after(() => app?.close())

  test('the built-in ones are made of capabilities the server knows', async () => {
    const roles = await directory.listRoles(app.pool)
    assert.deepEqual(roles.map((r) => r.id), ['administrator', 'user-manager', 'policy-manager', 'auditor', 'beancontainer'])
    assert.deepEqual([...roles[0].capabilities].sort(), [...CAPABILITIES].sort())
    for (const r of roles) for (const cap of r.capabilities) assert.ok(CAPABILITIES.includes(cap), cap)
  })

  test('a long list is squeezed for a browser that can take it, and is the same list', async () => {
    const ask = (encoding) => root.client.fetch(`${ADMIN}/users`, { headers: { 'accept-encoding': encoding } })
    const [small, plainly] = [await ask('gzip'), await ask('identity')]
    assert.equal(small.headers.get('content-encoding'), 'gzip')
    assert.equal(small.headers.get('cache-control'), 'no-store')
    assert.equal(plainly.headers.get('content-encoding'), null)
    assert.deepEqual(await small.json(), await plainly.json())
  })

  test('every route asks for its own capability', async () => {
    const nobody = 999999
    // [method, path, body, who may]. The targets do not exist, so allowed is anything but 403.
    const routes = [
      ['GET', '/users', undefined, [root, people, rules, audit]],
      ['GET', `/users/${eve.id}/effective`, undefined, [root, people, rules, audit]],
      ['GET', '/groups', undefined, [root, people, rules, audit]],
      ['GET', '/roles', undefined, [root, people, rules, audit]],
      ['GET', '/policies', undefined, [root, people, rules, audit]],
      ['GET', '/providers', undefined, [root, people, rules, audit]],
      ['GET', '/audit', undefined, [root, audit]],
      ['POST', '/users', {}, [root, people]],
      ['PATCH', `/users/${nobody}`, { disabled: true }, [root, people]],
      ['PUT', `/users/${nobody}/password`, { password: PASSWORD }, [root, people]],
      ['POST', `/users/${nobody}/unlock`, undefined, [root, people]],
      ['POST', `/users/${nobody}/signout`, undefined, [root, people]],
      ['DELETE', `/users/${nobody}`, undefined, [root, people]],
      ['POST', '/groups', {}, [root, people]],
      ['PATCH', `/groups/${nobody}`, { description: 'x' }, [root, people]],
      ['DELETE', `/groups/${nobody}`, undefined, [root, people]],
      ['PUT', `/groups/${nobody}/members/${nobody}`, undefined, [root, people]],
      ['DELETE', `/groups/${nobody}/members/${nobody}`, undefined, [root, people]],
      ['POST', '/policies', {}, [root, rules]],
      ['PATCH', `/policies/${nobody}`, { settings: {} }, [root, rules]],
      ['DELETE', `/policies/${nobody}`, undefined, [root, rules]],
      ['PUT', `/groups/${nobody}/policies/${nobody}`, undefined, [root, rules]],
      ['DELETE', `/groups/${nobody}/policies/${nobody}`, undefined, [root, rules]],
      ['PUT', `/users/${nobody}/roles/auditor`, undefined, [root]],
      ['DELETE', `/users/${nobody}/roles/auditor`, undefined, [root]],
      ['PUT', `/groups/${nobody}/roles/auditor`, undefined, [root]],
      ['DELETE', `/groups/${nobody}/roles/auditor`, undefined, [root]],
      ['GET', '/containers', undefined, [root, people, rules, audit]],
      ['PUT', '/containers/limits', { running: 1, memory: 512 }, [root]],
      ['POST', `/containers/${'a'.repeat(32)}/stop`, undefined, [root]],
      ['PUT', '/apps/com.example.x', undefined, [root]],
      ['POST', '/apps/com.example.x/rollback', undefined, [root]],
      ['DELETE', '/apps/com.example.x', undefined, [root]],
    ]
    for (const [method, path, body, may] of routes) {
      for (const [name, who] of Object.entries({ root, people, rules, audit, plain, eve })) {
        const { status } = await send(who, method, path, body)
        if (may.includes(who)) assert.ok(status !== 403 && status < 500 || status === 501, `${name} ${method} ${path}: ${status}`)
        else assert.equal(status, 403, `${name} ${method} ${path}`)
      }
      const out = await app.client().json(`${ADMIN}${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) })
      assert.equal(out.status, 401, `nobody ${method} ${path}`)
    }
  })

  test('only an Administrator is one to the desktop and to Pro apps', async () => {
    const session = async (who) => (await who.client.json('/api/pro/session')).body
    const boss = await session(root)
    assert.equal(boss.user.admin, true)
    assert.equal(boss.policy.apps, '*')
    const helper = await session(people)
    assert.equal(helper.user.admin, false)
    assert.deepEqual(helper.user.capabilities, ['directory.read', 'groups.manage', 'users.manage'])
    assert.deepEqual(helper.policy.apps, ['organization', 'preferences', 'styledit', 'terminal', 'tracker'])
    assert.equal((await session(plain)).policy.apps.includes('organization'), false)
  })

  test('a user manager cannot reach upwards', async () => {
    const no = async (method, path, body) => assert.equal((await send(people, method, path, body)).status, 403, `${method} ${path}`)
    // Someone with a role, whichever.
    for (const target of [root, audit]) {
      await no('PUT', `/users/${target.id}/password`, { password: PASSWORD })
      await no('PATCH', `/users/${target.id}`, { disabled: true })
      await no('PATCH', `/users/${target.id}`, { displayName: 'x' })
      await no('POST', `/users/${target.id}/signout`)
      await no('POST', `/users/${target.id}/unlock`)
      await no('DELETE', `/users/${target.id}`)
      await no('PUT', `/groups/${sales}/members/${target.id}`)
    }
    // A group with one, and the group that would become Administrators.
    await no('PUT', `/groups/${helpers}/members/${plain.id}`)
    await no('DELETE', `/groups/${helpers}`)
    await no('PATCH', `/groups/${helpers}`, { description: 'x' })
    await no('POST', '/users', { username: 'mole', password: PASSWORD, groups: [helpers] })
    assert.equal(await directory.findLocalUser(app.pool, 'local', 'mole'), null, 'and it is not half made')
    await no('POST', '/groups', { name: 'founders' })
    const founders = await directory.createGroup(app.pool, app.by, { name: 'founders' })
    await no('PUT', `/groups/${founders}/members/${plain.id}`)
    await directory.deleteGroup(app.pool, app.by, founders)
    // Holding it only through a group is holding it.
    const member = await signedIn(app, 'member', { groups: ['helpers'] })
    await no('PUT', `/users/${member.id}/password`, { password: PASSWORD })
    assert.equal((await member.client.json(`${ADMIN}/users`)).status, 200)
  })

  test('a shell puts nobody out of reach, but only an Administrator hands it out', async () => {
    const devs = await directory.createGroup(app.pool, app.by, { name: 'devs' })
    await directory.setRole(app.pool, app.by, 'group', devs, 'beancontainer', true)
    const dev = await signedIn(app, 'dev', { groups: ['devs'] })
    const status = async (who, ...args) => (await send(who, ...args)).status
    assert.equal(await status(people, 'PATCH', `/users/${dev.id}`, { displayName: 'Dev' }), 200)
    assert.equal(await status(people, 'PUT', `/groups/${sales}/members/${dev.id}`), 200)
    assert.equal(await status(people, 'PATCH', `/groups/${devs}`, { description: 'x' }), 200)
    const few = (await send(rules, 'POST', '/policies', { name: 'Few', settings: { apps: [] } })).body.id
    assert.equal(await status(rules, 'PUT', `/groups/${devs}/policies/${few}`), 200)
    assert.equal(await status(rules, 'DELETE', `/policies/${few}`), 200)

    for (const who of [people, rules]) {
      assert.equal(await status(who, 'PUT', `/users/${plain.id}/roles/beancontainer`), 403)
      assert.equal(await status(who, 'PUT', `/groups/${sales}/roles/beancontainer`), 403)
    }
    assert.equal(await status(people, 'PUT', `/groups/${devs}/members/${plain.id}`), 403)
    assert.equal(await status(people, 'DELETE', `/groups/${devs}`), 403)
    assert.equal(await status(people, 'POST', '/users', { username: 'mole', password: PASSWORD, groups: [devs] }), 403)
    // It was a policy's once. Whoever still sends that is told.
    const old = await send(root, 'POST', '/policies', { name: 'Shells', settings: { allowContainer: true } })
    assert.equal(old.status, 400)
    assert.match(old.body.error, /role/)
    // Beside a role that manages something, it does not hide that one.
    await directory.setRole(app.pool, app.by, 'user', dev.id, 'auditor', true)
    assert.equal(await status(people, 'PATCH', `/users/${dev.id}`, { displayName: 'x' }), 403)
    await directory.deleteUser(app.pool, app.by, dev.id)
    await directory.deleteGroup(app.pool, app.by, devs)
  })

  test('policies have names, and Everyone\'s is not like the others', async () => {
    const made = await send(rules, 'POST', '/policies', { name: ' Kiosk ', description: 'Reception', settings: { apps: ['tracker'], allowInstall: null } })
    const { id } = made.body
    const listed = async () => (await get(audit, '/policies')).policies
    assert.deepEqual((await listed()).map((p) => [p.name, p.everyone]), [['Everyone', true], ['Kiosk', false]])
    assert.deepEqual((await listed())[1], { id, name: 'Kiosk', description: 'Reception', everyone: false, settings: { apps: ['tracker'] }, groups: [] })
    assert.equal((await send(rules, 'POST', '/policies', { name: 'KIOSK' })).status, 409)
    assert.equal((await send(rules, 'POST', '/policies', { name: 'everyone' })).status, 409)
    assert.equal((await send(rules, 'PATCH', `/policies/${id}`, { name: 'kiosk' })).status, 200, 'its own name, spelled otherwise')
    assert.equal((await send(rules, 'PATCH', `/policies/${id}`, { name: 'Everyone' })).status, 409)

    await send(rules, 'PUT', `/groups/${sales}/policies/${id}`)
    assert.equal((await send(rules, 'PUT', `/groups/${sales}/policies/${id}`)).status, 200, 'twice is once')
    assert.deepEqual((await listed())[1].groups, [sales])
    assert.deepEqual((await eve.client.json('/api/pro/session')).body.policy.apps, ['tracker'])
    await send(rules, 'PATCH', `/policies/${id}`, { settings: {} })
    assert.deepEqual((await eve.client.json('/api/pro/session')).body.policy.apps, [...NARROW.apps].sort())

    for (const settings of [{ priority: 1 }, { apps: null, startup: 'mine' }, { apps: 'tracker' }, { allowInstall: 1 }, { sharedDrive: 'all' }, []]) {
      assert.equal((await send(root, 'PATCH', `/policies/${id}`, { settings })).status, 400, JSON.stringify(settings))
    }
    assert.equal((await send(rules, 'DELETE', `/policies/${id}`)).status, 200)

    assert.equal((await send(root, 'DELETE', `/policies/${everyone}`)).status, 409)
    assert.equal((await send(root, 'PATCH', `/policies/${everyone}`, { name: 'All' })).status, 409)
    assert.equal((await send(root, 'PUT', `/groups/${sales}/policies/${everyone}`)).status, 409)
    const half = await send(root, 'PATCH', `/policies/${everyone}`, { settings: { apps: '*' } })
    assert.deepEqual([half.status, /allowInstall/.test(half.body.error)], [400, true])
  })

  test('a policy manager cannot give more than they have', async () => {
    const no = async (method, path, body, about) => {
      const r = await send(rules, method, path, body)
      assert.equal(r.status, 403, `${method} ${path} ${JSON.stringify(body)}`)
      assert.match(r.body.error, about)
    }
    const wide = await directory.createPolicy(app.pool, app.by, { name: 'Wide', settings: { apps: '*', sharedDrive: 'write' } })
    for (const [settings, about] of [[{ apps: '*' }, /every app/], [{ apps: ['basic'] }, /basic/], [{ sharedDrive: 'read' }, /shared drive/]]) {
      await no('POST', '/policies', { name: 'More', settings }, about)
      await no('PATCH', `/policies/${everyone}`, { settings: { ...NARROW, ...settings } }, about)
    }
    // Someone else's may be narrowed, but not handed out: least of all to a group of their own.
    const mine = await directory.createGroup(app.pool, app.by, { name: 'mine' })
    await directory.addMember(app.pool, app.by, mine, rules.id)
    for (const g of [sales, mine]) await no('PUT', `/groups/${g}/policies/${wide}`, undefined, /every app/)
    await directory.setGroupPolicy(app.pool, app.by, sales, wide, true)
    assert.equal((await send(rules, 'PATCH', `/policies/${wide}`, { settings: { apps: '*', sharedDrive: 'read' } })).status, 200)

    // Nor lift what holds them back, whichever way.
    await setEveryone(app, OPEN)
    const tight = await give(app, mine, { apps: ['tracker'], allowInstall: false }, 'Tight')
    await no('DELETE', `/groups/${mine}/policies/${tight}`, undefined, /every app/)
    await no('DELETE', `/policies/${tight}`, undefined, /every app/)
    await no('PATCH', `/policies/${tight}`, { settings: { apps: ['tracker'] } }, /installing/)
    assert.equal((await send(rules, 'PATCH', `/policies/${tight}`, { settings: { apps: [], allowInstall: false } })).status, 200)
    await setEveryone(app, {})

    // A policy of a group they may not change is not theirs to change either.
    await no('PUT', `/groups/${helpers}/policies/${tight}`, undefined, /group that has one/)
    await directory.setGroupPolicy(app.pool, app.by, helpers, tight, true)
    await no('PATCH', `/policies/${tight}`, { description: 'x' }, /group that has one/)
    await no('DELETE', `/policies/${tight}`, undefined, /group that has one/)
    for (const id of [wide, tight]) await directory.deletePolicy(app.pool, app.by, id)
    await directory.deleteGroup(app.pool, app.by, mine)
  })

  test('what they have is looked at when the change is made, not when it was asked for', async () => {
    const lent = await directory.createGroup(app.pool, app.by, { name: 'lent' })
    const loan = await give(app, lent, { apps: ['basic'] }, 'Loan')
    await directory.addMember(app.pool, app.by, lent, rules.id)
    const c = await app.pool.connect()
    let asked
    try {
      // Someone else is halfway through taking it away.
      await c.query('BEGIN')
      await c.query('LOCK TABLE roles IN SHARE ROW EXCLUSIVE MODE')
      const { rows: [me] } = await c.query('SELECT pg_backend_pid() AS pid')
      await c.query('DELETE FROM policies WHERE id = $1', [loan])
      asked = send(rules, 'POST', '/policies', { name: 'Passed on', settings: { apps: ['basic'] } })
      for (let waiting = false, end = Date.now() + 5000; !waiting; ) {
        assert.ok(Date.now() < end, 'the request never came to the lock')
        const { rows } = await app.pool.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))', [me.pid])
        waiting = rows.length > 0
      }
      await c.query('COMMIT')
    } finally {
      c.release()
    }
    const r = await asked
    assert.equal(r.status, 403)
    assert.match(r.body.error, /basic/)
    await directory.deleteGroup(app.pool, app.by, lent)
  })

  test('a user whose provider is gone from the settings is listed all the same', async () => {
    const id = await directory.createLocalUser(app.pool, app.by, { provider: 'gone', username: 'left', displayName: 'Left', passwordHash: '', groupNames: [] })
    await app.pool.query("UPDATE local_accounts SET failed_count = 99, last_failed_at = now() WHERE provider = 'gone'")
    const { status, body } = await root.client.json(`${ADMIN}/users`)
    assert.equal(status, 200)
    assert.deepEqual(body.users.find((u) => u.id === id).account, { failures: 99, locked: false })
    await directory.deleteUser(app.pool, app.by, id)
  })

  test('nobody removes themselves, or the last Administrator', async () => {
    assert.equal((await send(root, 'DELETE', `/users/${root.id}`)).status, 409)
    assert.equal((await send(root, 'PATCH', `/users/${root.id}`, { disabled: true })).status, 409)
    const second = await signedIn(app, 'second', { role: 'administrator' })
    assert.equal((await send(root, 'DELETE', `/users/${root.id}/roles/administrator`)).status, 409, 'not even with another left')
    assert.equal((await send(root, 'DELETE', `/users/${second.id}/roles/administrator`)).status, 200)
    // Both at once: the lock lets one through.
    await send(root, 'PUT', `/users/${second.id}/roles/administrator`)
    const both = await Promise.all([
      send(root, 'PATCH', `/users/${second.id}`, { disabled: true }),
      send(second, 'PATCH', `/users/${root.id}`, { disabled: true }),
    ])
    assert.equal(both.filter((r) => r.status === 200).length, 1, JSON.stringify(both.map((r) => r.status)))
    assert.equal(await directory.countAdministrators(app.pool, app.config), 1)
    await directory.setDisabled(app.pool, app.by, root.id, false)
    root = { ...root, client: (await relogin(root.id)).client }
    await directory.deleteUser(app.pool, app.by, second.id)
    // By way of a group.
    const crew = await directory.createGroup(app.pool, app.by, { name: 'crew' })
    await directory.setRole(app.pool, app.by, 'group', crew, 'administrator', true)
    const third = await signedIn(app, 'third', { groups: ['crew'] })
    assert.equal((await send(third, 'DELETE', `/groups/${crew}`)).status, 409)
    assert.equal((await send(third, 'DELETE', `/groups/${crew}/members/${third.id}`)).status, 409)
    assert.equal((await send(root, 'DELETE', `/groups/${crew}`)).status, 200)
  })

  const relogin = async (id) => {
    const token = await store.createSession(app.pool, { userId: id, provider: 'local', hours: 1 })
    const client = app.client()
    client.jar.set(app.origin, new Map([['beanweb_pro_session', token]]))
    return { client }
  }

  test('a guest never holds a role, not even through a group', async () => {
    const guest = { client: app.client() }
    await guest.client.json('/api/pro/auth/kiosk/login', { method: 'POST' })
    const id = (await directory.listUsers(app.pool)).find((u) => u.provider === 'kiosk').id
    assert.equal((await send(root, 'PUT', `/users/${id}/roles/auditor`)).status, 409)
    assert.equal((await send(root, 'PUT', `/groups/${helpers}/members/${id}`)).status, 200)
    assert.equal((await send(guest, 'GET', '/users')).status, 403)
    const { user } = (await guest.client.json('/api/pro/session')).body
    assert.deepEqual([user.admin, user.capabilities], [false, []])
    await directory.deleteUser(app.pool, app.by, id)
  })

  test('disabling ends the session and keeps them out until it is undone', async () => {
    const { body } = await send(people, 'POST', '/users', { username: 'Finn', displayName: 'Finn F', password: PASSWORD, groups: [sales] })
    assert.equal((await login(app, 'finn')).status, 200)
    const okta = await signedIn(app, 'olga', { provider: 'okta' })
    assert.equal((await send(people, 'PATCH', `/users/${okta.id}`, { disabled: true })).status, 200)
    assert.deepEqual((await okta.client.json('/api/pro/session')).body, { user: null })
    await send(people, 'PATCH', `/users/${body.id}`, { disabled: true })
    const out = await login(app, 'finn')
    assert.equal(out.status, 403)
    assert.match(out.body.error, /turned off/)
    await send(people, 'PATCH', `/users/${body.id}`, { disabled: false })
    assert.equal((await login(app, 'finn')).status, 200)
    assert.deepEqual((await send(people, 'POST', `/users/${body.id}/signout`)).body, { sessions: 1 })
  })

  test('accounts: a password, a lockout, a name, and gone', async () => {
    assert.equal((await send(people, 'POST', '/users', { username: 'gil', password: 'short' })).status, 400)
    assert.equal((await send(people, 'POST', '/users', { username: '-gil', password: PASSWORD })).status, 400)
    const { id } = (await send(people, 'POST', '/users', { username: 'gil', password: PASSWORD })).body
    assert.equal((await send(people, 'POST', '/users', { username: 'gil', password: PASSWORD })).status, 409)
    for (let i = 0; i < 5; i++) await login(app, 'gil', 'wrong')
    assert.equal((await login(app, 'gil')).status, 429)
    const listed = async () => (await get(people, '/users')).users.find((u) => u.id === id)
    assert.deepEqual((await listed()).account, { failures: 5, locked: true })
    assert.equal((await send(people, 'POST', `/users/${id}/unlock`)).status, 200)
    assert.equal((await login(app, 'gil')).status, 200)
    await send(people, 'PUT', `/users/${id}/password`, { password: 'another fine password' })
    assert.equal((await login(app, 'gil')).status, 401)
    await send(people, 'PATCH', `/users/${id}`, { displayName: 'Gil G' })
    assert.equal((await listed()).displayName, 'Gil G')
    assert.equal((await send(people, 'DELETE', `/users/${id}`)).status, 200)
    assert.equal((await login(app, 'gil', 'another fine password')).status, 401)
    assert.equal(await listed(), undefined)
    // Someone else's password is not ours to set.
    assert.equal((await send(people, 'PUT', `/users/${eve.id}/password`, { password: PASSWORD })).status, 409)
    assert.equal((await send(people, 'PATCH', `/users/${eve.id}`, { displayName: 'x' })).status, 409)
  })

  test('a membership says who gave it, and the identity provider\'s is not ours to take', async () => {
    const mine = async () => (await get(people, '/users')).users.find((u) => u.id === eve.id).groups
    assert.deepEqual(await mine(), [{ id: sales, name: 'sales', sources: ['idp'], roles: [] }])
    assert.equal((await send(people, 'DELETE', `/groups/${sales}/members/${eve.id}`)).status, 409)
    await send(people, 'PUT', `/groups/${sales}/members/${eve.id}`)
    assert.deepEqual((await mine())[0].sources, ['idp', 'local'])
    // Okta stops sending it; ours stays.
    await store.upsertUser(app.pool, { provider: 'okta', subject: 'eve', username: 'eve', displayName: 'eve', groups: [] })
    assert.deepEqual((await mine())[0].sources, ['local'])
  })

  test('the effective policy says where each part is from', async () => {
    const art = await give(app, sales, { apps: ['draw'], allowInstall: true }, 'Art')
    const e = await get(audit, `/users/${eve.id}/effective`)
    assert.deepEqual(e.policy.apps, ['draw'])
    assert.deepEqual(e.policies, [{ name: 'Art', groups: ['sales'] }])
    assert.deepEqual([e.from.apps, e.from.allowInstall, e.from.allowShutdown], [{ draw: ['Art'] }, ['Art'], ['Everyone']])
    await directory.deletePolicy(app.pool, app.by, art)
    assert.equal(e.unrestricted, false)
    assert.equal((await get(audit, `/users/${root.id}/effective`)).unrestricted, true)
  })

  test('sign-in is shown without its secrets', async () => {
    const body = await get(audit, '/providers')
    assert.deepEqual(body.providers.map((p) => p.kind), ['local', 'oidc', 'anonymous'])
    assert.doesNotMatch(JSON.stringify(body), /top-secret/)
  })

  test('the log has who did what, never a password, and pages', async () => {
    const { entries } = await get(audit, '/audit')
    const made = entries.find((e) => e.action === 'user.create' && e.target === 'local:gil')
    assert.equal(made.actor, 'local:people')
    assert.ok(entries.some((e) => e.action === 'user.role.add' && e.actor === 'test'))
    assert.doesNotMatch(JSON.stringify(entries), /password"?:|fine password|scrypt/)
    const older = (await get(audit, `/audit?before=${entries[1].id}`)).entries
    assert.equal(older[0].id, entries[2].id)
    // A refusal changed nothing, so it left nothing.
    const n = (await app.pool.query('SELECT count(*)::int AS n FROM audit_log')).rows[0].n
    await send(people, 'DELETE', `/users/${root.id}`)
    assert.equal((await app.pool.query('SELECT count(*)::int AS n FROM audit_log')).rows[0].n, n)
  })
})

describe('the first Administrator', needsDb, () => {
  const roleless = (over) => startApp({ AUTH_PROVIDERS: 'okta,local', ...OKTA, ...over })
  const signIn = async (app, subject, groups = []) => {
    const user = await store.upsertUser(app.pool, { provider: 'okta', subject, username: subject, displayName: subject, groups })
    return directory.bootstrap(app.pool, app.config, user)
  }

  test('is the person named, while there is none', async () => {
    const app = await roleless({ BOOTSTRAP_ADMIN: 'okta:00u1' })
    try {
      assert.equal(await signIn(app, '00u2'), false)
      assert.equal(await signIn(app, '00u1'), true)
      assert.equal(await directory.countAdministrators(app.pool, app.config), 1)
      const other = { ...app.config, bootstrapAdmin: { provider: 'okta', subject: '00u2' } }
      const { rows } = await app.pool.query(`SELECT * FROM users WHERE subject = '00u2'`)
      assert.equal(await directory.bootstrap(app.pool, other, rows[0]), false, 'and not once there is one')
    } finally {
      await app.close()
    }
  })

  test('or the group, which keeps the role', async () => {
    const app = await roleless({ BOOTSTRAP_ADMIN: 'group:it' })
    try {
      assert.equal(await signIn(app, 'ada', ['staff']), false)
      assert.equal(await signIn(app, 'bea', ['it']), true)
      await signIn(app, 'cy', ['it'])
      assert.equal(await directory.countAdministrators(app.pool, app.config), 2)
      assert.equal((await directory.readAudit(app.pool))[0].actor, 'BOOTSTRAP_ADMIN')
    } finally {
      await app.close()
    }
  })
})

describe('the way back in', needsDb, () => {
  let app
  const cli = (...argv) => run(argv, { pool: app.pool, config: app.config, password: async () => PASSWORD })
  const isAdmin = async (username) => {
    const res = await login(app, username)
    assert.equal(res.status, 200)
    const c = app.client()
    await c.json('/api/pro/auth/local/login', { method: 'POST', body: JSON.stringify({ username, password: PASSWORD }) })
    return (await c.json('/api/pro/session')).body.user.admin
  }
  before(async () => {
    app = await startApp({ AUTH_PROVIDERS: 'local,okta,kiosk', ...OKTA, AUTH_LOCAL_REQUIRE_GROUPS: 'staff,it' })
  })
  after(() => app?.close())

  test('makes the account if there is none, in a group it may sign in with', async () => {
    assert.match((await cli('rescue', 'ada'))[0], /made the account ada/)
    assert.equal(await isAdmin('ada'), true)
  })

  test('undoes everything that can be done to someone', async () => {
    const { id } = await directory.findLocalUser(app.pool, 'local', 'ada')
    await assert.rejects(cli('disable', 'ada'), /--force/)
    await assert.rejects(cli('revoke', 'ada', 'administrator'), /--force/)
    await cli('disable', 'ada', '--force')
    await cli('revoke', 'ada', 'administrator', '--force')
    await cli('groups', 'ada', '-')
    await cli('passwd', 'ada')
    await app.pool.query(`UPDATE local_accounts SET failed_count = 99, last_failed_at = now(), password_hash = 'broken'`)
    assert.equal(await directory.countAdministrators(app.pool, app.config), 0)
    await cli('rescue', 'ada')
    assert.equal(await isAdmin('ada'), true)
    assert.equal(String((await directory.findLocalUser(app.pool, 'local', 'ada')).id), String(id), 'the same person, desktop and all')
  })

  test('and an account that was removed is made again', async () => {
    const { id } = await directory.findLocalUser(app.pool, 'local', 'ada')
    await cli('remove', 'ada', '--force')
    assert.equal(await directory.countAdministrators(app.pool, app.config), 0)
    await cli('rescue', 'ada')
    assert.equal(await isAdmin('ada'), true)
    assert.equal(String((await directory.findLocalUser(app.pool, 'local', 'ada')).id), String(id), 'with the desktop it had, not beside it')
  })

  test('works for someone who signs in elsewhere, but not for the guest or a stranger', async () => {
    await signedIn(app, 'olga', { provider: 'okta' })
    await cli('disable', 'okta:olga')
    assert.match((await cli('rescue', 'olga'))[0], /olga is an Administrator and may sign in$/)
    const olga = (await directory.listUsers(app.pool)).find((u) => u.username === 'olga')
    assert.deepEqual([olga.disabled, olga.roles], [false, ['administrator']])
    await store.upsertUser(app.pool, { provider: 'kiosk', subject: 'kiosk', username: 'kiosk', displayName: 'Guest', groups: [] })
    await assert.rejects(cli('rescue', 'kiosk'), /guest/)
    const noLocal = { ...app.config, providers: app.config.providers.filter((p) => p.kind !== 'local') }
    await assert.rejects(run(['rescue', 'zed'], { pool: app.pool, config: noLocal }), /no local provider/)
  })

  test('asks which, when two share a name', async () => {
    await signedIn(app, 'ada', { provider: 'okta' })
    await assert.rejects(cli('rescue', 'ada'), /more than one/)
    assert.match((await cli('signout', 'okta:ada'))[0], /ended 1/)
    await cli('rescue', 'local:ada')
  })

  test('grants to a group, lists, and puts policies back', async () => {
    await directory.createGroup(app.pool, app.by, { name: 'ops' })
    assert.match((await cli('grant', 'group:ops', 'auditor'))[0], /group ops now has/)
    await assert.rejects(cli('grant', 'olga', 'wizard'), /no role "wizard"/)
    assert.match((await cli('users')).join('\n'), /okta:olga .*roles: administrator/)
    assert.equal((await cli('roles')).length, 5)
    await setEveryone(app, { apps: [], startup: ['tetris'] })
    await cli('reset-policy', 'everyone')
    assert.deepEqual((await directory.everyonePolicy(app.pool)).settings, OPEN)
    await directory.createPolicy(app.pool, app.by, { name: 'Kiosk', settings: { apps: [] } })
    assert.match((await cli('assign', 'ops', 'kiosk'))[0], /ops now has the policy Kiosk/)
    assert.match((await cli('policies'))[1], /^Kiosk {2}groups: ops {2}\{"apps":\[\]\}$/)
    assert.match((await cli('unassign', 'ops', 'Kiosk'))[0], /now does not have/)
    assert.match((await cli('unassign', 'ops', 'Kiosk'))[0], /already/)
    await cli('reset-policy', 'Kiosk')
    assert.deepEqual((await directory.listPolicies(app.pool))[1].settings, {})
    await assert.rejects(cli('assign', 'ops', 'nope'), /no policy named nope/)
    await cli('grant', 'olga', 'auditor')
    const last = (await directory.readAudit(app.pool))[0]
    assert.deepEqual([last.actor, last.action, last.target], ['cli', 'user.role.add', 'okta:olga'])
  })
})

test('a group whose policy gave BeanContainer has the role after migrating', needsDb, async () => {
  const schema = `t_${randomBytes(6).toString('hex')}`
  const pool = createPool(DB, { schema })
  const from = fileURLToPath(new URL('../migrations/', import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), 'migrations-'))
  try {
    await pool.query(`CREATE SCHEMA ${schema}`)
    for (const f of readdirSync(from).filter((f) => f < '008')) cpSync(join(from, f), join(dir, f))
    await migrate(pool, dir)
    await pool.query(`INSERT INTO groups (name) VALUES ('devs'), ('staff')`)
    await pool.query(`INSERT INTO policies (group_id, apps, allow_container) SELECT id, '{draw}', name = 'devs' FROM groups`)
    await migrate(pool)
    const groups = await directory.listGroups(pool)
    assert.deepEqual(groups.map((g) => [g.name, g.roles]), [['devs', ['beancontainer']], ['staff', []]])
  } finally {
    rmSync(dir, { recursive: true, force: true })
    await pool.query(`DROP SCHEMA ${schema} CASCADE`)
    await pool.end()
  }
})

test('group policies become named ones that take nothing away', needsDb, async () => {
  const from = fileURLToPath(new URL('../migrations/', import.meta.url))
  // Everyone's as it was made, and as somebody has set it.
  for (const changed of [false, true]) {
    const schema = `t_${randomBytes(6).toString('hex')}`
    const pool = createPool(DB, { schema })
    const dir = mkdtempSync(join(tmpdir(), 'migrations-'))
    try {
      await pool.query(`CREATE SCHEMA ${schema}`)
      for (const f of readdirSync(from).filter((f) => f < '009')) cpSync(join(from, f), join(dir, f))
      await migrate(pool, dir)
      if (changed) await pool.query(`UPDATE policies SET allow_shutdown = true, startup = '{tracker}'`)
      await pool.query(`INSERT INTO groups (name) VALUES ('art'), ('Art'), ('Everyone'), ('it'), ('idle')`)
      const row = (name, apps, install, drive, startup) =>
        pool.query('INSERT INTO policies (group_id, apps, allow_install, shared_drive, startup) SELECT id, $2, $3, $4, $5 FROM groups WHERE name = $1', [
          name, apps, install, drive, startup,
        ])
      await row('art', ['draw'], true, 'read', null)
      await row('Art', [], false, 'none', ['draw'])
      await row('Everyone', [], false, 'write', null)
      await row('it', null, false, 'none', [])
      await row('idle', ['tracker'], false, 'none', null)
      await migrate(pool)

      const { settings } = await directory.everyonePolicy(pool)
      assert.deepEqual(settings, changed ? { ...NARROW, allowShutdown: true, allowOwnDrives: true, startup: ['tracker'] } : OPEN)
      const groups = await directory.listGroups(pool)
      const named = Object.fromEntries((await directory.listPolicies(pool)).filter((p) => !p.everyone).map((p) => {
        assert.equal(p.groups.length, 1)
        const g = groups.find((x) => x.id === p.groups[0])
        assert.equal(p.name, g.name === 'it' ? 'it' : `${g.name} (${g.id})`)
        return [g.name, p.settings]
      }))
      assert.deepEqual(named, {
        art: changed ? { apps: ['draw', 'preferences', 'styledit', 'terminal', 'tracker'], allowInstall: true, sharedDrive: 'read' } : { allowInstall: true },
        Art: { startup: ['draw'] },
        Everyone: { sharedDrive: 'write' },
        it: { apps: '*', startup: [] },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
      await pool.query(`DROP SCHEMA ${schema} CASCADE`)
      await pool.end()
    }
  }
})

test('migrating a filled database keeps people, their desktops and their passwords', needsDb, async () => {
  const schema = `t_${randomBytes(6).toString('hex')}`
  const client = new pg.Client({ connectionString: DB })
  await client.connect()
  await client.query(`CREATE SCHEMA ${schema}`)
  await client.end()
  const from = fileURLToPath(new URL('../migrations/', import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), 'migrations-'))
  const pool = createPool(DB, { schema })
  try {
    for (const f of readdirSync(from).filter((f) => f < '006')) cpSync(join(from, f), join(dir, f))
    await migrate(pool, dir)
    await pool.query(`INSERT INTO users (provider, subject, username, display_name, is_admin) VALUES ('okta', '00u1', 'ada', 'Ada', true)`)
    await pool.query(`INSERT INTO user_state (user_id, key, value, version) SELECT id, 'beanweb.fs.v1', 'files', 3 FROM users`)
    await pool.query(`INSERT INTO groups (name) VALUES ('it')`)
    await pool.query(`INSERT INTO user_groups SELECT u.id, g.id, 'idp' FROM users u, groups g`)
    await pool.query(`INSERT INTO group_policy (group_id) SELECT id FROM groups`)
    await pool.query(`INSERT INTO local_accounts (provider, username, display_name, groups, password_hash) VALUES ('local', 'bob', 'Bob', '{it}', 'hash')`)

    assert.deepEqual(await migrate(pool), ['006_organization.sql', '007_one_name_each.sql', '008_beancontainer_role.sql', '009_named_policies.sql', '010_container_limits.sql', '011_drives.sql'])
    const users = await directory.listUsers(pool)
    assert.deepEqual(users.map((u) => [u.provider, u.username, u.roles, u.groups, !!u.account]), [
      ['okta', 'ada', [], [], false],
      ['local', 'bob', [], [], true],
    ])
    assert.equal(users[1].lastLogin, null)
    assert.equal((await store.readState(pool, users[0].id))['beanweb.fs.v1'].value, 'files')
    assert.equal((await store.findLocalAccount(pool, 'local', 'bob')).password_hash, 'hash')
    assert.deepEqual((await directory.everyonePolicy(pool)).settings, OPEN, 'OPEN is what the migration makes')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    await pool.query(`DROP SCHEMA ${schema} CASCADE`)
    await pool.end()
  }
})

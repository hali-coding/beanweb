import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import * as directory from '../directory.mjs'
import { needsDb, startApp } from './helpers.mjs'
import { checkPassword, hashPassword } from '../auth/local.mjs'
import { run } from '../accounts.mjs'

/**
 * The `local` module: accounts in this database, made with accounts.mjs and
 * signed in to through the login screen's form.
 */

const PRO = '/api/pro'

describe('password hashes', () => {
  test('a hash checks its own password and nothing else', async () => {
    const h = await hashPassword('correct horse battery')
    assert.match(h, /^scrypt\$15\$8\$1\$/)
    assert.equal(await checkPassword('correct horse battery', h), true)
    assert.equal(await checkPassword('correct horse batter', h), false)
    assert.notEqual(await hashPassword('correct horse battery'), h, 'salted')
  })

  test('a malformed or absurd hash is a mismatch, not a crash', async () => {
    for (const bad of [null, '', 'plain', 'scrypt$40$8$1$AAAA$AAAA', 'bcrypt$2b$10$x']) {
      assert.equal(await checkPassword('x', bad), false, String(bad))
    }
  })
})

describe('local sign-in', needsDb, () => {
  let app
  const pw = (value) => async () => value
  const accounts = (argv, value = 'a perfectly fine password') =>
    run(argv, { pool: app.pool, config: app.config, password: pw(value) })

  before(async () => {
    app = await startApp({
      AUTH_PROVIDERS: 'local',
      AUTH_LOCAL_MAX_ATTEMPTS: '3',
    })
    await accounts(['add', 'Ada', '--name', 'Ada Lovelace', '--groups', 'helpers,staff', '--role', 'administrator'])
    await accounts(['add', 'bob'])
  })
  after(() => app.close())

  const login = (c, username, password) =>
    c.json(`${PRO}/auth/local/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })

  test('is offered as a form, and nobody is signed in automatically', async () => {
    const c = app.client()
    assert.deepEqual((await c.json(`${PRO}/auth/providers`)).body.providers, [
      { id: 'local', kind: 'credentials', label: 'Log In' },
    ])
    assert.deepEqual((await c.json(`${PRO}/session`)).body, { user: null })
  })

  test('the first step sends any name to the password form, without looking it up', async () => {
    for (const username of ['ada', 'nobody']) {
      const { status, body } = await app.client().json(`${PRO}/auth/discover`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username }),
      })
      assert.equal(status, 200)
      assert.deepEqual(body, { provider: { id: 'local', kind: 'credentials', label: 'Log In' } })
    }
    const empty = await app.client().json(`${PRO}/auth/discover`, { method: 'POST', body: '{"username":" "}' })
    assert.equal(empty.status, 400)
  })

  test('signs in by name, any case, with the account\'s groups and name', async () => {
    const c = app.client()
    const res = await login(c, ' ADA ', 'a perfectly fine password')
    assert.equal(res.status, 200)
    const { body } = await c.json(`${PRO}/session`)
    assert.equal(body.user.name, 'ada')
    assert.equal(body.user.displayName, 'Ada Lovelace')
    assert.deepEqual(body.user.groups, ['helpers', 'staff'])
    assert.equal(body.user.admin, true)
    assert.equal(body.policy.persist, true)
  })

  test('a wrong password and an unknown name get the same answer', async () => {
    const wrong = await login(app.client(), 'bob', 'not the password')
    const nobody = await login(app.client(), 'nobody', 'not the password')
    assert.equal(wrong.status, 401)
    assert.deepEqual(wrong.body, nobody.body)
    assert.equal(nobody.status, 401)
    assert.equal((await login(app.client(), 'bob', '')).status, 401)
    assert.equal((await login(app.client(), 'bob', 'x'.repeat(5000))).status, 401)
  })

  test('locks an account after too many failures, even against the right password', async () => {
    await accounts(['add', 'carol'])
    for (let i = 0; i < 3; i++) assert.equal((await login(app.client(), 'carol', 'guess ' + i)).status, 401)
    const locked = await login(app.client(), 'carol', 'a perfectly fine password')
    assert.equal(locked.status, 429)
    assert.match(locked.body.error, /Too many failed attempts/)

    assert.deepEqual(await accounts(['unlock', 'carol']), ['unlocked carol'])
    assert.equal((await login(app.client(), 'carol', 'a perfectly fine password')).status, 200)
  })

  test('a success clears the count, so failures must be in a row', async () => {
    await accounts(['add', 'dave'])
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 2; i++) assert.equal((await login(app.client(), 'dave', 'wrong')).status, 401)
      assert.equal((await login(app.client(), 'dave', 'a perfectly fine password')).status, 200)
    }
  })

  test('a new password ends every session the old one opened', async () => {
    const c = app.client()
    await login(c, 'bob', 'a perfectly fine password')
    assert.equal((await c.json(`${PRO}/session`)).body.user.name, 'bob')
    await accounts(['passwd', 'bob'], 'an entirely new password')
    assert.deepEqual((await c.json(`${PRO}/session`)).body, { user: null })
    assert.equal((await login(app.client(), 'bob', 'a perfectly fine password')).status, 401)
    assert.equal((await login(app.client(), 'bob', 'an entirely new password')).status, 200)
  })

  test('groups and the display name change at once', async () => {
    await accounts(['groups', 'bob', 'sales'])
    await accounts(['rename', 'bob', 'Robert'])
    const c = app.client()
    await login(c, 'bob', 'an entirely new password')
    const { body } = await c.json(`${PRO}/session`)
    assert.deepEqual(body.user.groups, ['sales'])
    assert.equal(body.user.displayName, 'Robert')
  })

  test('removing an account ends its sessions and keeps its desktop unless asked', async () => {
    await accounts(['add', 'erin'])
    const c = app.client()
    await login(c, 'erin', 'a perfectly fine password')
    await c.json(`${PRO}/state/beanweb.fs.v1`, { method: 'PUT', headers: { 'if-match': '0' }, body: 'files' })

    assert.deepEqual(await accounts(['remove', 'erin']), ['removed erin; their desktop is kept'])
    assert.deepEqual((await c.json(`${PRO}/session`)).body, { user: null })
    assert.equal((await login(app.client(), 'erin', 'a perfectly fine password')).status, 401)
    const kept = await app.pool.query(`SELECT 1 FROM user_state s JOIN users u ON u.id = s.user_id WHERE u.username = 'erin'`)
    assert.equal(kept.rows.length, 1)
  })

  test('a removed account keeps its name until it is restored or its desktop deleted', async () => {
    const users = async () => (await app.pool.query(`SELECT id, display_name FROM users WHERE username LIKE 'gwen%'`)).rows
    await accounts(['add', 'gwen', '--name', 'Gwen S'])
    const [before] = await users()
    await assert.rejects(accounts(['add', 'gwen', '--restore']), /already exists/)
    await accounts(['remove', 'gwen'])

    await assert.rejects(accounts(['add', 'Gwen']), /left its desktop/)
    const direct = { provider: 'local', username: 'gwen', displayName: 'Other', passwordHash: 'x' }
    await assert.rejects(directory.createLocalUser(app.pool, app.by, direct), { status: 409 })
    assert.deepEqual(await users(), [before])
    assert.ok(!(await accounts(['list'])).some((l) => l.startsWith('gwen')), 'a refusal must leave no account')

    assert.match((await accounts(['add', 'gwen', '--restore']))[0], /desktop that was kept/)
    assert.deepEqual(await users(), [before])
    assert.equal((await login(app.client(), 'gwen', 'a perfectly fine password')).status, 200)

    await accounts(['remove', 'gwen'])
    await accounts(['remove', 'gwen', '--with-desktop'])
    assert.deepEqual(await users(), [])
    await assert.rejects(accounts(['add', 'gwen', '--restore']), /no removed account/)
    await accounts(['add', 'gwen'])
    assert.equal((await users()).length, 1)
  })

  test('two users who already share a name are told apart, and nothing is lost', async () => {
    await accounts(['add', 'hal'])
    const old = await app.pool.query(
      `INSERT INTO users (provider, subject, username, display_name) VALUES ('local', '0', 'hal', 'Hal'), ('local', '00', 'ida', 'Ida'), ('local', '000', 'ida', 'Ida'), ('okta', 'x', 'hal', 'Hal') RETURNING id`,
    )
    await app.pool.query(readFileSync(new URL('../migrations/007_one_name_each.sql', import.meta.url), 'utf8'))
    const { rows } = await app.pool.query(`SELECT provider, username, display_name FROM users WHERE username LIKE 'hal%' ORDER BY id`)
    assert.deepEqual(rows, [
      { provider: 'local', username: 'hal', display_name: 'Hal' },
      { provider: 'local', username: `hal~${old.rows[0].id}`, display_name: 'Hal (removed)' },
      { provider: 'okta', username: 'hal', display_name: 'Hal' },
    ])
    const idas = await app.pool.query(`SELECT username FROM users WHERE username LIKE 'ida%' ORDER BY id`)
    assert.deepEqual(idas.rows.map((r) => r.username), [`ida~${old.rows[1].id}`, 'ida'], 'the newest keeps it')
    await accounts(['remove', `hal~${old.rows[0].id}`, '--with-desktop'])
    assert.equal((await login(app.client(), 'hal', 'a perfectly fine password')).status, 200)
  })

  test('the tool refuses short passwords, bad names and duplicates', async () => {
    await assert.rejects(accounts(['add', 'frank'], 'short'), /at least 10/)
    await assert.rejects(accounts(['add', '-x']), /a name is/)
    await assert.rejects(accounts(['add', 'ada']), /already exists/)
    await assert.rejects(accounts(['passwd', 'nobody']), /no account named nobody/)
    const listed = await accounts(['list'])
    assert.ok(listed.some((l) => l.startsWith('ada ') && l.includes('helpers,staff')), listed.join('\n'))
  })
})

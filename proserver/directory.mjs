import { tx } from './db.mjs'
import { HttpError } from './http.mjs'
import { overreach } from './policy.mjs'
import { ADMINISTRATOR } from './roles.mjs'
import { policyRow } from './store.mjs'

/**
 * The organisation's directory: users, groups, roles, policies and the log of
 * changes to them. The other half of store.mjs, for the Organization window
 * (app.mjs) and the command line (accounts.mjs), which both change things
 * through `change` and nothing else, so its rules hold for both:
 *
 *  - **One change at a time**, under a lock, or two people each removing the
 *    other would leave nobody.
 *  - **Whoever holds a role is out of reach of those who may not hand one
 *    out.** Otherwise resetting an Administrator's password is a promotion.
 *  - Nobody loses access of their own by their own hand, and the last person
 *    who can manage roles cannot be removed.
 *  - The log is written in the same transaction.
 *
 * `by` is who is asking: `{ id, name, policy, config }` for a person, or
 * `{ cli: true, name, config, force }`, which skips the rules about rank --
 * whoever can run it can already reach the database.
 */

const ROLES_OF = `SELECT role_id FROM user_roles WHERE user_id = u.id
  UNION SELECT gr.role_id FROM group_roles gr JOIN user_groups ug ON ug.group_id = gr.group_id WHERE ug.user_id = u.id`

/** Everything a user's roles add up to, their own and their groups'. */
export async function capabilitiesOf(c, userId) {
  const { rows } = await c.query(
    `SELECT DISTINCT unnest(r.capabilities) AS cap FROM users u JOIN roles r ON r.id IN (${ROLES_OF}) WHERE u.id = $1`,
    [userId],
  )
  return new Set(rows.map((r) => r.cap))
}

const kindOf = (config, provider) => config.providers.find((p) => p.id === provider)?.kind ?? null

/** How many people could sign in now and manage roles. */
export async function countAdministrators(c, config) {
  const ids = (test) => config.providers.filter(test).map((p) => p.id)
  const { rows } = await c.query(
    `SELECT count(*)::int AS n FROM users u
     WHERE u.disabled_at IS NULL AND u.provider = ANY($1::text[])
       AND (u.provider <> ALL($2::text[])
            OR EXISTS (SELECT 1 FROM local_accounts a WHERE a.provider = u.provider AND a.id::text = u.subject))
       AND EXISTS (SELECT 1 FROM roles r WHERE r.id IN (${ROLES_OF}) AND 'roles.manage' = ANY(r.capabilities))`,
    [ids((p) => p.kind !== 'anonymous'), ids((p) => p.kind === 'local')],
  )
  return rows[0].n
}

const lock = (c) => c.query('LOCK TABLE roles IN SHARE ROW EXCLUSIVE MODE')

const writeLog = (c, by, action, target, detail) =>
  c.query('INSERT INTO audit_log (actor_id, actor, action, target, detail) VALUES ($1, $2, $3, $4, $5)', [
    by.id ?? null,
    by.name,
    action,
    target,
    detail === undefined ? null : JSON.stringify(detail),
  ])

/** For what is changed elsewhere (an app deploy). */
export const audit = (pool, by, action, target, detail) => writeLog(pool, by, action, target, detail)

const label = (u) => `${u.provider}:${u.username}`

async function change(pool, by, need, fn) {
  return tx(pool, async (c) => {
    await lock(c)
    const caps = by.cli ? { has: () => true } : await capabilitiesOf(c, by.id)
    if (!caps.has(need)) throw new HttpError(403, 'Your role does not allow that.')
    const before = await countAdministrators(c, by.config)

    const one = async (sql, id, what) => {
      const { rows } = await c.query(sql, [id])
      if (!rows[0]) throw new HttpError(404, `That ${what} no longer exists.`)
      return rows[0]
    }
    const out = await fn({
      c,
      caps,
      log: (action, target, detail) => writeLog(c, by, action, target, detail),
      /** The user, if this person may change them. */
      async user(id) {
        const user = await one('SELECT * FROM users WHERE id = $1', id, 'user')
        if (!caps.has('roles.manage') && (await capabilitiesOf(c, id)).size) {
          throw new HttpError(403, 'Only someone who can manage roles may change a person who has one.')
        }
        return user
      },
      /** The same for a group. The one BOOTSTRAP_ADMIN names is as good as an Administrator's. */
      async group(id) {
        const group = await one(
          'SELECT g.*, EXISTS (SELECT 1 FROM group_roles WHERE group_id = g.id) AS has_role FROM groups g WHERE g.id = $1',
          id,
          'group',
        )
        if (!caps.has('roles.manage') && (group.has_role || group.name === by.config.bootstrapAdmin?.group)) {
          throw new HttpError(403, 'Only someone who can manage roles may change a group that has one.')
        }
        return group
      },
    })

    if (!by.cli) {
      const now = await capabilitiesOf(c, by.id)
      if ([...caps].some((cap) => !now.has(cap))) throw new HttpError(409, 'You cannot take away your own role.')
    }
    if (before && !by.force && !(await countAdministrators(c, by.config))) {
      throw new HttpError(409, `That would leave nobody who can manage roles.${by.cli ? ' Use --force to do it anyway.' : ''}`)
    }
    return out
  })
}

const endSessions = (c, userId) => c.query('DELETE FROM sessions WHERE user_id = $1', [userId])

/* --- the first Administrator ---------------------------------------------- */

/**
 * BOOTSTRAP_ADMIN, looked at on a sign-in: while nobody can manage roles, the
 * person or the group it names is made Administrator.
 */
export async function bootstrap(pool, config, user) {
  const first = config.bootstrapAdmin
  if (!first || (await countAdministrators(pool, config))) return false
  return tx(pool, async (c) => {
    await lock(c)
    if (await countAdministrators(c, config)) return false
    const by = { name: 'BOOTSTRAP_ADMIN' }
    if (first.group) {
      const { rows } = await c.query(
        `INSERT INTO group_roles (group_id, role_id)
         SELECT g.id, $3 FROM groups g JOIN user_groups ug ON ug.group_id = g.id WHERE ug.user_id = $1 AND g.name = $2
         ON CONFLICT DO NOTHING RETURNING group_id`,
        [user.id, first.group, ADMINISTRATOR],
      )
      if (rows.length) await writeLog(c, by, 'group.role.add', first.group, { role: ADMINISTRATOR })
      return rows.length > 0
    }
    if (first.provider !== user.provider || first.subject !== user.subject) return false
    await c.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [user.id, ADMINISTRATOR])
    await writeLog(c, by, 'user.role.add', label(user), { role: ADMINISTRATOR })
    return true
  })
}

/* --- reading --------------------------------------------------------------- */

export async function listUsers(pool) {
  const { rows } = await pool.query(
    `SELECT u.*, a.failed_count, a.last_failed_at, (a.id IS NOT NULL) AS has_account,
            (SELECT count(*)::int FROM sessions s WHERE s.user_id = u.id) AS sessions,
            ARRAY(SELECT role_id FROM user_roles WHERE user_id = u.id ORDER BY role_id) AS roles,
            coalesce((SELECT json_agg(m ORDER BY m.name) FROM
              (SELECT g.id::int, g.name, array_agg(ug.source ORDER BY ug.source) AS sources,
                      ARRAY(SELECT role_id FROM group_roles WHERE group_id = g.id ORDER BY role_id) AS roles
               FROM user_groups ug JOIN groups g ON g.id = ug.group_id WHERE ug.user_id = u.id GROUP BY g.id) m), '[]') AS groups
     FROM users u LEFT JOIN local_accounts a ON a.provider = u.provider AND a.id::text = u.subject
     ORDER BY lower(u.username), u.provider`,
  )
  return rows.map((r) => ({
    id: Number(r.id),
    provider: r.provider,
    subject: r.subject,
    username: r.username,
    displayName: r.display_name,
    email: r.email,
    disabled: r.disabled_at !== null,
    createdAt: r.created_at,
    lastLogin: r.last_login,
    sessions: r.sessions,
    /** Held directly. A group's are on the group. */
    roles: r.roles,
    /** `sources` says who put them there: 'idp', 'local' or both. */
    groups: r.groups,
    account: r.has_account ? { failures: r.failed_count, lastFailed: r.last_failed_at } : null,
  }))
}

export async function listGroups(pool) {
  const { rows } = await pool.query(
    `SELECT g.id, g.name, g.description, p.apps, p.allow_install, p.allow_factory_reset, p.allow_shutdown, p.startup,
            p.priority, p.shared_drive, p.allow_container, (p.group_id IS NOT NULL) AS has_policy,
            ARRAY(SELECT role_id FROM group_roles WHERE group_id = g.id ORDER BY role_id) AS roles,
            (SELECT count(DISTINCT user_id)::int FROM user_groups WHERE group_id = g.id) AS members
     FROM groups g LEFT JOIN policies p ON p.group_id = g.id
     ORDER BY lower(g.name)`,
  )
  return rows.map((r) => ({
    id: Number(r.id),
    name: r.name,
    description: r.description,
    members: r.members,
    roles: r.roles,
    policy: r.has_policy ? policyRow(r) : null,
  }))
}

export async function listRoles(pool) {
  const { rows } = await pool.query('SELECT * FROM roles ORDER BY position, name')
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    capabilities: r.capabilities,
    builtIn: r.built_in,
  }))
}

export async function getUser(pool, userId) {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [userId])
  return rows[0] ?? null
}

/** Newest first; `before` is the id the last page ended on. */
export async function readAudit(pool, { before = null, limit = 200 } = {}) {
  const { rows } = await pool.query(
    'SELECT * FROM audit_log WHERE $1::bigint IS NULL OR id < $1 ORDER BY id DESC LIMIT $2',
    [before, limit],
  )
  return rows.map((r) => ({ id: Number(r.id), at: r.at, actor: r.actor, action: r.action, target: r.target, detail: r.detail }))
}

/* --- users ----------------------------------------------------------------- */

/** Off means off now: it ends their sessions, and signing in is refused. */
export const setDisabled = (pool, by, userId, disabled) =>
  change(pool, by, 'users.manage', async (t) => {
    const user = await t.user(userId)
    if (disabled && String(by.id) === String(user.id)) throw new HttpError(409, 'You cannot disable yourself.')
    await t.c.query('UPDATE users SET disabled_at = CASE WHEN $2 THEN coalesce(disabled_at, now()) END WHERE id = $1', [user.id, disabled])
    if (disabled) await endSessions(t.c, user.id)
    await t.log(disabled ? 'user.disable' : 'user.enable', label(user))
  })

export const signOutUser = (pool, by, userId) =>
  change(pool, by, 'users.manage', async (t) => {
    const user = await t.user(userId)
    const { rowCount } = await endSessions(t.c, user.id)
    await t.log('user.signout', label(user), { sessions: rowCount })
    return rowCount
  })

const dropAccount = (c, user) =>
  c.query('DELETE FROM local_accounts WHERE provider = $1 AND id::text = $2', [user.provider, user.subject])

/** The user, their desktop, and their local account if they have one. */
export const deleteUser = (pool, by, userId) =>
  change(pool, by, 'users.manage', async (t) => {
    const user = await t.user(userId)
    if (String(by.id) === String(user.id)) throw new HttpError(409, 'You cannot delete yourself.')
    await dropAccount(t.c, user)
    await t.c.query('DELETE FROM users WHERE id = $1', [user.id])
    await t.log('user.delete', label(user))
  })

/* --- local accounts -------------------------------------------------------- */

/** Its user row, by name: every account has one from the day it is made. */
export async function findLocalUser(pool, provider, username) {
  const { rows } = await pool.query(
    `SELECT u.* FROM local_accounts a JOIN users u ON u.provider = a.provider AND u.subject = a.id::text
     WHERE a.provider = $1 AND a.username = $2`,
    [provider, username],
  )
  return rows[0] ?? null
}

const join = (t, userId, groupId) =>
  t.c.query(`INSERT INTO user_groups (user_id, group_id, source) VALUES ($1, $2, 'local') ON CONFLICT DO NOTHING`, [userId, groupId])

/** Groups by name, made if they are not there. The command line's way. */
async function groupsNamed(c, names) {
  if (!names.length) return []
  await c.query('INSERT INTO groups (name) SELECT unnest($1::text[]) ON CONFLICT (name) DO NOTHING', [names])
  return (await c.query('SELECT id FROM groups WHERE name = ANY($1::text[])', [names])).rows.map((r) => r.id)
}

export const createLocalUser = (pool, by, { provider, username, displayName, passwordHash, groups = [], groupNames = [], roles = [] }) =>
  change(pool, by, 'users.manage', async (t) => {
    const { rows } = await t.c.query(
      `INSERT INTO local_accounts (provider, username, display_name, password_hash)
       VALUES ($1, $2, $3, $4) ON CONFLICT (provider, username) DO NOTHING RETURNING id`,
      [provider, username, displayName, passwordHash],
    )
    if (!rows[0]) throw new HttpError(409, `${username} already exists`)
    const made = await t.c.query(
      'INSERT INTO users (provider, subject, username, display_name) VALUES ($1, $2, $3, $4) RETURNING *',
      [provider, String(rows[0].id), username, displayName],
    )
    const user = made.rows[0]
    const ids = [...groups, ...(await groupsNamed(t.c, groupNames))]
    if (ids.length && !t.caps.has('groups.manage')) throw new HttpError(403, 'Your role does not allow that.')
    if (roles.length && !t.caps.has('roles.manage')) throw new HttpError(403, 'Your role does not allow that.')
    for (const id of ids) {
      await t.group(id)
      await join(t, user.id, id)
    }
    for (const role of roles) await addRole(t, 'user', user.id, role)
    await t.log('user.create', label(user), roles.length ? { roles } : undefined)
    return Number(user.id)
  })

async function localAccount(t, userId) {
  const user = await t.user(userId)
  const { rows } = await t.c.query('SELECT id FROM local_accounts WHERE provider = $1 AND id::text = $2', [user.provider, user.subject])
  if (!rows[0]) throw new HttpError(409, `${user.username} signs in with ${user.provider}, not with a password kept here.`)
  return { user, accountId: rows[0].id }
}

const UNLOCK = 'failed_count = 0, last_failed_at = NULL, updated_at = now()'

/** Ends every session: whoever knew the old password is out. */
export const setPassword = (pool, by, userId, passwordHash) =>
  change(pool, by, 'users.manage', async (t) => {
    const { user, accountId } = await localAccount(t, userId)
    await t.c.query(`UPDATE local_accounts SET password_hash = $2, ${UNLOCK} WHERE id = $1`, [accountId, passwordHash])
    await endSessions(t.c, user.id)
    await t.log('user.password', label(user))
  })

export const unlockUser = (pool, by, userId) =>
  change(pool, by, 'users.manage', async (t) => {
    const { user, accountId } = await localAccount(t, userId)
    await t.c.query(`UPDATE local_accounts SET ${UNLOCK} WHERE id = $1`, [accountId])
    await t.log('user.unlock', label(user))
  })

/** The name on the desktop. Anyone else's comes from their identity provider. */
export const renameUser = (pool, by, userId, displayName) =>
  change(pool, by, 'users.manage', async (t) => {
    const { user, accountId } = await localAccount(t, userId)
    await t.c.query('UPDATE local_accounts SET display_name = $2, updated_at = now() WHERE id = $1', [accountId, displayName])
    await t.c.query('UPDATE users SET display_name = $2 WHERE id = $1', [user.id, displayName])
    await t.log('user.rename', label(user), { from: user.display_name, to: displayName })
  })

/**
 * The account goes and the desktop stays, for the command line. So do not the
 * roles and groups: a user nobody can sign in as must not hold any.
 */
export const removeAccount = (pool, by, userId) =>
  change(pool, by, 'users.manage', async (t) => {
    const { user } = await localAccount(t, userId)
    await dropAccount(t.c, user)
    await endSessions(t.c, user.id)
    await t.c.query('DELETE FROM user_roles WHERE user_id = $1', [user.id])
    await t.c.query('DELETE FROM user_groups WHERE user_id = $1', [user.id])
    await t.log('user.account.remove', label(user))
  })

/** Replace the memberships that are ours to give. */
export const setLocalGroups = (pool, by, userId, names) =>
  change(pool, by, 'groups.manage', async (t) => {
    const user = await t.user(userId)
    await t.c.query(`DELETE FROM user_groups WHERE user_id = $1 AND source = 'local'`, [user.id])
    for (const id of await groupsNamed(t.c, names)) await join(t, user.id, id)
    await t.log('user.groups', label(user), { groups: names })
  })

/* --- groups ---------------------------------------------------------------- */

export const createGroup = (pool, by, { name, description = '' }) =>
  change(pool, by, 'groups.manage', async (t) => {
    if (name === by.config.bootstrapAdmin?.group && !t.caps.has('roles.manage')) {
      throw new HttpError(403, 'Only someone who can manage roles may make that group.')
    }
    const { rows } = await t.c.query(
      'INSERT INTO groups (name, description) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING RETURNING id',
      [name, description],
    )
    if (!rows[0]) throw new HttpError(409, 'a group with that name exists')
    await t.log('group.create', name)
    return Number(rows[0].id)
  })

export const describeGroup = (pool, by, groupId, description) =>
  change(pool, by, 'groups.manage', async (t) => {
    const group = await t.group(groupId)
    await t.c.query('UPDATE groups SET description = $2 WHERE id = $1', [group.id, description])
    await t.log('group.describe', group.name, { description })
  })

export const deleteGroup = (pool, by, groupId) =>
  change(pool, by, 'groups.manage', async (t) => {
    const group = await t.group(groupId)
    await t.c.query('DELETE FROM groups WHERE id = $1', [group.id])
    await t.log('group.delete', group.name)
  })

export const addMember = (pool, by, groupId, userId) =>
  change(pool, by, 'groups.manage', async (t) => {
    const group = await t.group(groupId)
    const user = await t.user(userId)
    const { rowCount } = await join(t, user.id, group.id)
    if (rowCount) await t.log('group.member.add', group.name, { user: label(user) })
  })

/** Ours only; the identity provider's would come back at the next sign-in. */
export const removeMember = (pool, by, groupId, userId) =>
  change(pool, by, 'groups.manage', async (t) => {
    const group = await t.group(groupId)
    const user = await t.user(userId)
    const { rowCount } = await t.c.query(
      `DELETE FROM user_groups WHERE group_id = $1 AND user_id = $2 AND source = 'local'`,
      [group.id, user.id],
    )
    if (!rowCount) throw new HttpError(409, `${user.username} was not added to ${group.name} here.`)
    await t.log('group.member.remove', group.name, { user: label(user) })
  })

/* --- roles ----------------------------------------------------------------- */

async function addRole(t, what, id, role) {
  const known = await t.c.query('SELECT 1 FROM roles WHERE id = $1', [role])
  if (!known.rowCount) throw new HttpError(404, `there is no role "${role}"`)
  const { rowCount } = await t.c.query(
    `INSERT INTO ${what}_roles (${what}_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [id, role],
  )
  return rowCount > 0
}

/** `what` is 'user' or 'group', and never comes from a request. */
export const setRole = (pool, by, what, id, role, on) =>
  change(pool, by, 'roles.manage', async (t) => {
    const target = await t[what](id)
    if (on && what === 'user' && kindOf(by.config, target.provider) === 'anonymous') {
      throw new HttpError(409, 'A guest cannot have a role: anyone may sign in as one.')
    }
    const changed = on
      ? await addRole(t, what, id, role)
      : (await t.c.query(`DELETE FROM ${what}_roles WHERE ${what}_id = $1 AND role_id = $2`, [id, role])).rowCount > 0
    if (changed) await t.log(`${what}.role.${on ? 'add' : 'remove'}`, what === 'user' ? label(target) : target.name, { role })
    return changed
  })

/* --- policies -------------------------------------------------------------- */

const readPolicy = async (c, groupId) => {
  const { rows } = await c.query('SELECT * FROM policies WHERE group_id IS NOT DISTINCT FROM $1', [groupId])
  return rows[0] ? policyRow(rows[0]) : null
}

/** Everyone's as migration 006 makes it. */
export const FIRST_POLICY = {
  apps: ['tracker', 'styledit', 'terminal', 'preferences'],
  allowInstall: false,
  allowFactoryReset: false,
  allowShutdown: false,
  allowContainer: false,
  sharedDrive: 'none',
  startup: null,
  priority: 100,
}

/** What everyone may do before a group widens it. */
export const everyonePolicy = (pool) => readPolicy(pool, null)

/** `groupId` null is everyone's. */
export const setPolicy = (pool, by, groupId, p) =>
  change(pool, by, 'policies.manage', async (t) => {
    const name = groupId === null ? 'Everyone' : (await t.group(groupId)).name
    const before = await readPolicy(t.c, groupId)
    if (!t.caps.has('roles.manage')) {
      const beyond = overreach(p, before, by.policy)
      if (beyond) throw new HttpError(403, `You cannot give more than you have yourself: ${beyond}.`)
    }
    await t.c.query(
      `INSERT INTO policies (group_id, apps, allow_install, allow_factory_reset, allow_shutdown, startup, priority, shared_drive, allow_container)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (group_id) DO UPDATE SET
         apps = EXCLUDED.apps, allow_install = EXCLUDED.allow_install,
         allow_factory_reset = EXCLUDED.allow_factory_reset, allow_shutdown = EXCLUDED.allow_shutdown,
         startup = EXCLUDED.startup, priority = EXCLUDED.priority,
         shared_drive = EXCLUDED.shared_drive, allow_container = EXCLUDED.allow_container, updated_at = now()`,
      [groupId, p.apps, p.allowInstall, p.allowFactoryReset, p.allowShutdown, p.startup, p.priority, p.sharedDrive, p.allowContainer],
    )
    await t.log('policy.set', name, p)
  })

export const deleteGroupPolicy = (pool, by, groupId) =>
  change(pool, by, 'policies.manage', async (t) => {
    const group = await t.group(groupId)
    const { rowCount } = await t.c.query('DELETE FROM policies WHERE group_id = $1', [group.id])
    if (!rowCount) throw new HttpError(404, 'That group has no policy.')
    await t.log('policy.delete', group.name)
  })

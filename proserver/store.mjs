import { createHash, randomBytes } from 'node:crypto'
import { tx } from './db.mjs'
import { parentOf } from './shared.mjs'

/**
 * Every query the server makes, in one place. Route handlers call these and
 * never write SQL of their own, so what the server can do to the database is
 * readable in a single file.
 */

export const hashToken = (token) => createHash('sha256').update(token).digest('hex')

/* --- users and groups ----------------------------------------------------- */

/**
 * Record a sign-in: create or update the user, and replace their identity
 * provider's group memberships with the ones the provider just sent. Local
 * memberships -- an admin's -- are left alone.
 */
export async function upsertUser(pool, identity) {
  return tx(pool, async (c) => {
    const { rows } = await c.query(
      `INSERT INTO users (provider, subject, username, display_name, email)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (provider, subject) DO UPDATE
         SET username = EXCLUDED.username, display_name = EXCLUDED.display_name,
             email = EXCLUDED.email, last_login = now()
       RETURNING *`,
      [identity.provider, identity.subject, identity.username, identity.displayName, identity.email ?? null],
    )
    const user = rows[0]
    await c.query(`DELETE FROM user_groups WHERE user_id = $1 AND source = 'idp'`, [user.id])
    const names = [...new Set(identity.groups)].filter((g) => typeof g === 'string' && g && g.length <= 200)
    if (names.length) {
      await c.query(`INSERT INTO groups (name) SELECT unnest($1::text[]) ON CONFLICT (name) DO NOTHING`, [names])
      await c.query(
        `INSERT INTO user_groups (user_id, group_id, source)
         SELECT $1, id, 'idp' FROM groups WHERE name = ANY($2::text[])
         ON CONFLICT DO NOTHING`,
        [user.id, names],
      )
    }
    return user
  })
}

/* --- local accounts (auth/local.mjs, accounts.mjs) ----------------------- */

export async function findLocalAccount(pool, provider, username) {
  const { rows } = await pool.query(`SELECT * FROM local_accounts WHERE provider = $1 AND username = $2`, [
    provider,
    username,
  ])
  return rows[0] ?? null
}

/** A failure counts toward the lockout only if the last one was recent. */
export async function recordLocalFailure(pool, id, lockMinutes) {
  await pool.query(
    `UPDATE local_accounts
       SET failed_count = CASE WHEN last_failed_at > now() - make_interval(mins => $2) THEN failed_count + 1 ELSE 1 END,
           last_failed_at = now()
     WHERE id = $1`,
    [id, lockMinutes],
  )
}

export async function clearLocalFailures(pool, id) {
  await pool.query(`UPDATE local_accounts SET failed_count = 0, last_failed_at = NULL WHERE id = $1`, [id])
}

export async function listLocalAccounts(pool, provider) {
  const { rows } = await pool.query(
    `SELECT a.id, a.username, a.display_name, a.groups, a.failed_count, a.created_at, u.last_login
     FROM local_accounts a LEFT JOIN users u ON u.provider = a.provider AND u.subject = a.id::text
     WHERE a.provider = $1 ORDER BY a.username`,
    [provider],
  )
  return rows
}

/** Null if the name is taken. */
export async function createLocalAccount(pool, { provider, username, displayName, groups, passwordHash }) {
  const { rows } = await pool.query(
    `INSERT INTO local_accounts (provider, username, display_name, groups, password_hash)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (provider, username) DO NOTHING RETURNING id`,
    [provider, username, displayName, groups, passwordHash],
  )
  return rows[0]?.id ?? null
}

/** Ends every session the account has: whoever knew the old password is out. */
async function endLocalSessions(c, provider, id) {
  await c.query(
    `DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE provider = $1 AND subject = $2::text)`,
    [provider, String(id)],
  )
}

export async function updateLocalAccount(pool, { provider, username, passwordHash, groups, displayName }) {
  return tx(pool, async (c) => {
    const { rows } = await c.query(
      `UPDATE local_accounts
         SET password_hash = coalesce($3, password_hash),
             groups = coalesce($4, groups),
             display_name = coalesce($5, display_name),
             failed_count = CASE WHEN $3::text IS NULL THEN failed_count ELSE 0 END,
             updated_at = now()
       WHERE provider = $1 AND username = $2 RETURNING id`,
      [provider, username, passwordHash ?? null, groups ?? null, displayName ?? null],
    )
    if (!rows.length) return false
    if (passwordHash) await endLocalSessions(c, provider, rows[0].id)
    return true
  })
}

export async function unlockLocalAccount(pool, provider, username) {
  const { rowCount } = await pool.query(
    `UPDATE local_accounts SET failed_count = 0, last_failed_at = NULL WHERE provider = $1 AND username = $2`,
    [provider, username],
  )
  return rowCount > 0
}

/**
 * The account goes and its sessions end at once. The user's desktop stays
 * unless `withDesktop`: deleting someone's files is a separate decision.
 */
export async function deleteLocalAccount(pool, { provider, username, withDesktop }) {
  return tx(pool, async (c) => {
    const { rows } = await c.query(`DELETE FROM local_accounts WHERE provider = $1 AND username = $2 RETURNING id`, [
      provider,
      username,
    ])
    if (!rows.length) return false
    await endLocalSessions(c, provider, rows[0].id)
    if (withDesktop) {
      await c.query(`DELETE FROM users WHERE provider = $1 AND subject = $2::text`, [provider, String(rows[0].id)])
    }
    return true
  })
}

export async function userGroups(pool, userId) {
  const { rows } = await pool.query(
    `SELECT DISTINCT g.name FROM user_groups ug JOIN groups g ON g.id = ug.group_id
     WHERE ug.user_id = $1 ORDER BY g.name`,
    [userId],
  )
  return rows.map((r) => r.name)
}

const policyRow = (r) => ({
  name: r.name,
  apps: r.apps,
  allowInstall: r.allow_install,
  allowFactoryReset: r.allow_factory_reset,
  allowShutdown: r.allow_shutdown,
  startup: r.startup,
  priority: r.priority,
  sharedDrive: r.shared_drive,
  allowContainer: r.allow_container,
})

export async function groupPoliciesFor(pool, userId) {
  const { rows } = await pool.query(
    `SELECT DISTINCT g.name, p.* FROM user_groups ug
     JOIN groups g ON g.id = ug.group_id
     JOIN group_policy p ON p.group_id = g.id
     WHERE ug.user_id = $1`,
    [userId],
  )
  return rows.map(policyRow)
}

/* --- sessions ------------------------------------------------------------- */

/** A new session; returns the token, which is never stored. */
export async function createSession(pool, { userId, provider, hours }) {
  const token = randomBytes(32).toString('base64url')
  await pool.query(
    `INSERT INTO sessions (token_hash, user_id, provider, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(hours => $4))`,
    [hashToken(token), userId, provider, hours],
  )
  return token
}

/**
 * The user behind a token, or null. A session past its absolute expiry, or
 * idle for longer than `idleMinutes`, is deleted on sight. `last_seen` is
 * only written when it is a minute stale, so a busy desktop does not cost a
 * write per request. `touch: false` is for a request no person made -- a
 * desktop asking on a timer whether the shared drive has changed -- which must
 * not keep a session alive that nobody is using.
 */
export async function sessionUser(pool, token, idleMinutes, { touch = true } = {}) {
  if (!token) return null
  const hash = hashToken(token)
  const { rows } = await pool.query(
    `SELECT s.provider AS session_provider, s.last_seen, s.expires_at,
            (s.expires_at < now() OR s.last_seen < now() - make_interval(mins => $2)) AS expired,
            (s.last_seen < now() - interval '1 minute') AS stale,
            u.*
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1`,
    [hash, idleMinutes],
  )
  const row = rows[0]
  if (!row) return null
  if (row.expired) {
    await pool.query('DELETE FROM sessions WHERE token_hash = $1', [hash])
    return null
  }
  if (row.stale && touch) await pool.query('UPDATE sessions SET last_seen = now() WHERE token_hash = $1', [hash])
  return row
}

export async function deleteSession(pool, token) {
  if (token) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)])
}

export async function purgeSessions(pool, idleMinutes) {
  const { rowCount } = await pool.query(
    `DELETE FROM sessions WHERE expires_at < now() OR last_seen < now() - make_interval(mins => $1)`,
    [idleMinutes],
  )
  return rowCount
}

/* --- the user's records --------------------------------------------------- */

export async function readState(pool, userId) {
  const { rows } = await pool.query('SELECT key, value, version FROM user_state WHERE user_id = $1', [userId])
  return Object.fromEntries(rows.map((r) => [r.key, { value: r.value, version: r.version }]))
}

/**
 * Write one record if, and only if, `ifMatch` is the version stored -- 0 for
 * a record that does not exist yet. Returns `{ version }`, `{ conflict }` or
 * `{ overQuota }`. The quota counts every other record plus this one's new
 * size, in bytes.
 */
export async function writeState(pool, { userId, key, value, ifMatch, quota }) {
  return tx(pool, async (c) => {
    const size = Buffer.byteLength(value)
    const { rows: used } = await c.query(
      `SELECT coalesce(sum(octet_length(value)), 0)::bigint AS bytes FROM user_state WHERE user_id = $1 AND key <> $2`,
      [userId, key],
    )
    if (Number(used[0].bytes) + size > quota) return { overQuota: true }

    if (ifMatch === 0) {
      const { rows } = await c.query(
        `INSERT INTO user_state (user_id, key, value, version) VALUES ($1, $2, $3, 1)
         ON CONFLICT (user_id, key) DO NOTHING RETURNING version`,
        [userId, key, value],
      )
      return rows[0] ? { version: rows[0].version } : { conflict: true }
    }
    const { rows } = await c.query(
      `UPDATE user_state SET value = $3, version = version + 1, updated_at = now()
       WHERE user_id = $1 AND key = $2 AND version = $4 RETURNING version`,
      [userId, key, value, ifMatch],
    )
    return rows[0] ? { version: rows[0].version } : { conflict: true }
  })
}

/** Delete one record under the same rule. Deleting what is not there is fine. */
export async function deleteState(pool, { userId, key, ifMatch }) {
  const { rowCount } = await pool.query(
    'DELETE FROM user_state WHERE user_id = $1 AND key = $2 AND version = $3',
    [userId, key, ifMatch],
  )
  if (rowCount) return { version: 0 }
  const { rows } = await pool.query('SELECT 1 FROM user_state WHERE user_id = $1 AND key = $2', [userId, key])
  return rows.length ? { conflict: true } : { version: 0 }
}

/* --- package payloads ----------------------------------------------------- */

export async function readPayload(pool, userId, packageId) {
  const { rows } = await pool.query('SELECT bytes FROM user_payloads WHERE user_id = $1 AND package_id = $2', [
    userId,
    packageId,
  ])
  return rows[0]?.bytes ?? null
}

export async function writePayload(pool, { userId, packageId, bytes, quota }) {
  return tx(pool, async (c) => {
    const { rows: used } = await c.query(
      `SELECT coalesce(sum(octet_length(bytes)), 0)::bigint AS bytes FROM user_payloads
       WHERE user_id = $1 AND package_id <> $2`,
      [userId, packageId],
    )
    if (Number(used[0].bytes) + bytes.length > quota) return { overQuota: true }
    await c.query(
      `INSERT INTO user_payloads (user_id, package_id, bytes) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, package_id) DO UPDATE SET bytes = EXCLUDED.bytes, updated_at = now()`,
      [userId, packageId, bytes],
    )
    return { ok: true }
  })
}

export async function deletePayload(pool, userId, packageId) {
  await pool.query('DELETE FROM user_payloads WHERE user_id = $1 AND package_id = $2', [userId, packageId])
}

/* --- the shared drive ------------------------------------------------------ */

/** What a name costs against the quota, so a million empty files are not free. */
const NODE_OVERHEAD = 256

const sharedNode = (r) => ({
  path: r.path,
  kind: r.kind,
  ...(r.kind === 'text' ? { content: r.content ?? '' } : {}),
  version: Number(r.version),
  by: r.modified_name,
  modified: r.modified_at.getTime(),
})

/**
 * Everything on the drive, or with `since` only what has changed after that
 * revision, deletions included. One statement, so the revision handed out is
 * exactly the one the rows were read at.
 *
 * `complete` says it is everything, which it also is when `since` is from
 * before a deletion that has been purged, or from a database since put back
 * from a backup: what changed since then can no longer be told.
 */
export async function readShared(pool, since = null) {
  const { rows } = await pool.query(
    `SELECT d.revision, d.complete, n.* FROM (
       SELECT revision, $1::bigint IS NULL OR $1 < purged OR $1 > revision AS complete FROM shared_drive
     ) d
     LEFT JOIN shared_nodes n ON CASE WHEN d.complete THEN NOT n.deleted ELSE n.version > $1 END
     ORDER BY n.path`,
    [since],
  )
  const nodes = rows.filter((r) => r.path !== null)
  return {
    revision: Number(rows[0].revision),
    complete: rows[0].complete,
    nodes: nodes.filter((r) => !r.deleted).map(sharedNode),
    removed: nodes.filter((r) => r.deleted).map((r) => ({ path: r.path, version: Number(r.version) })),
  }
}

/** Run one change to the drive with the drive to itself; `fn(client, revision)`. */
function changeShared(pool, fn) {
  return tx(pool, async (c) => {
    const { rows } = await c.query('UPDATE shared_drive SET revision = revision + 1 RETURNING revision')
    return fn(c, rows[0].revision)
  })
}

async function liveShared(c, path) {
  const { rows } = await c.query('SELECT * FROM shared_nodes WHERE path = $1 AND NOT deleted', [path])
  return rows[0] ?? null
}

/** Whether `path` has a folder to be in; the drive's own root always is one. */
async function hasParent(c, path) {
  const parent = parentOf(path)
  return parent === '' || (await liveShared(c, parent))?.kind === 'dir'
}

/** What the drive holds, as counted against the quota, leaving out `except`. */
async function sharedBytes(c, except = '') {
  const { rows } = await c.query(
    `SELECT coalesce(sum(octet_length(path) + $2 + coalesce(octet_length(content), 0)), 0)::bigint AS bytes
       FROM shared_nodes WHERE NOT deleted AND path <> $1`,
    [except, NODE_OVERHEAD],
  )
  return Number(rows[0].bytes)
}

async function fitsShared(c, path, content, quota) {
  return (await sharedBytes(c, path)) + Buffer.byteLength(path) + NODE_OVERHEAD + Buffer.byteLength(content ?? '') <= quota
}

/** What is there instead. `kind` because a folder in the way cannot be written over, whatever its version. */
const conflictWith = (row) => ({
  conflict: { version: row ? Number(row.version) : 0, by: row?.modified_name ?? null, kind: row?.kind ?? null },
})

async function putShared(c, { path, kind, content, revision, user }) {
  const { rows } = await c.query(
    `INSERT INTO shared_nodes (path, kind, content, version, modified_by, modified_name) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (path) DO UPDATE SET kind = EXCLUDED.kind, content = EXCLUDED.content, version = EXCLUDED.version,
       deleted = false, modified_by = EXCLUDED.modified_by, modified_name = EXCLUDED.modified_name, modified_at = now()
     RETURNING *`,
    [path, kind, content, revision, user.id, user.display_name],
  )
  return { node: sharedNode(rows[0]) }
}

/**
 * Write a file if, and only if, `ifMatch` is the version there -- 0 for one
 * that is not. Returns `{ node }`, or why not: `{ conflict }` (version 0 when
 * the file has gone), `{ noParent }` or `{ overQuota }`. A file that already
 * says exactly this is no conflict: it is the same write sent twice, after an
 * answer that never arrived.
 */
export function writeShared(pool, { path, content, ifMatch, user, quota }) {
  return changeShared(pool, async (c, revision) => {
    const row = await liveShared(c, path)
    if (row?.kind === 'text' && row.content === content) return { node: sharedNode(row) }
    if (row?.kind === 'dir' || Number(row?.version ?? 0) !== ifMatch) return conflictWith(row)
    if (!(await hasParent(c, path))) return { noParent: true }
    if (!(await fitsShared(c, path, content, quota))) return { overQuota: true }
    return putShared(c, { path, kind: 'text', content, revision, user })
  })
}

export function mkdirShared(pool, { path, user, quota }) {
  return changeShared(pool, async (c, revision) => {
    const row = await liveShared(c, path)
    if (row) return conflictWith(row)
    if (!(await hasParent(c, path))) return { noParent: true }
    if (!(await fitsShared(c, path, null, quota))) return { overQuota: true }
    return putShared(c, { path, kind: 'dir', content: null, revision, user })
  })
}

const SUBTREE = `(path = $1 OR starts_with(path, $1 || '/')) AND NOT deleted`

/**
 * Delete a file, or a folder and everything in it. `seen` is the newest
 * version the person could see in there: if anything is newer, someone has
 * changed or added something since, and it is not this person's to lose.
 * Deleting what has already gone is fine.
 */
export function removeShared(pool, { path, seen, user }) {
  return changeShared(pool, async (c, revision) => {
    const { rows } = await c.query(`SELECT * FROM shared_nodes WHERE ${SUBTREE} ORDER BY version DESC LIMIT 1`, [path])
    if (rows[0] && Number(rows[0].version) > seen) return conflictWith(rows[0])
    await c.query(
      `UPDATE shared_nodes SET deleted = true, content = NULL, version = $2, modified_by = $3, modified_name = $4,
         modified_at = now() WHERE ${SUBTREE}`,
      [path, revision, user.id, user.display_name],
    )
    return { ok: true }
  })
}

/**
 * Give a file or folder another name in the same place. Who last changed each
 * file, and when, goes with it: a new name is not an edit. Returns `{ ok }`,
 * `{ missing }`, `{ conflict }` when the name is taken, `{ tooLong }`, or
 * `{ overQuota }`: paths count against the quota, and a folder's name is in
 * the path of everything inside it. A shorter name is always allowed.
 */
export function renameShared(pool, { path, name, user, quota }) {
  return changeShared(pool, async (c, revision) => {
    const target = `${parentOf(path)}/${name}`
    if (!(await liveShared(c, path))) return { missing: true }
    if (target === path) return { ok: true }
    const taken = await liveShared(c, target)
    if (taken) return conflictWith(taken)
    const { rows } = await c.query(
      `SELECT max(octet_length(path)) AS longest, count(*)::int AS count FROM shared_nodes WHERE ${SUBTREE}`,
      [path],
    )
    const longer = Buffer.byteLength(target) - Buffer.byteLength(path)
    if (rows[0].longest + longer > 1024) return { tooLong: true }
    if (longer > 0 && (await sharedBytes(c)) + longer * rows[0].count > quota) return { overQuota: true }
    // Copied under the new names, then the old ones marked as gone: both
    // halves have to reach a desktop that is only asking what changed.
    await c.query(
      `INSERT INTO shared_nodes (path, kind, content, version, modified_by, modified_name, modified_at)
       SELECT $2::text || substr(path, length($1) + 1), kind, content, $3, modified_by, modified_name, modified_at
         FROM shared_nodes WHERE ${SUBTREE}
       ON CONFLICT (path) DO UPDATE SET kind = EXCLUDED.kind, content = EXCLUDED.content, version = EXCLUDED.version,
         deleted = false, modified_by = EXCLUDED.modified_by, modified_name = EXCLUDED.modified_name,
         modified_at = EXCLUDED.modified_at`,
      [path, target, revision],
    )
    await c.query(
      `UPDATE shared_nodes SET deleted = true, content = NULL, version = $2, modified_by = $3, modified_name = $4,
         modified_at = now() WHERE ${SUBTREE}`,
      [path, revision, user.id, user.display_name],
    )
    return { ok: true }
  })
}

/**
 * Forget deletions open desktops have long since heard about. One that has not
 * -- a tab left hidden for a week, under a session since renewed in another --
 * is sent everything when it next asks (`purged`, in readShared).
 */
export function purgeShared(pool, hours) {
  return tx(pool, async (c) => {
    await c.query('SELECT 1 FROM shared_drive FOR UPDATE')
    const { rows } = await c.query(
      `DELETE FROM shared_nodes WHERE deleted AND modified_at < now() - make_interval(hours => $1) RETURNING version`,
      [Math.max(hours * 2, 24 * 7)],
    )
    if (rows.length) {
      await c.query('UPDATE shared_drive SET purged = greatest(purged, $1)', [Math.max(...rows.map((r) => Number(r.version)))])
    }
    return rows.length
  })
}

/* --- administration ------------------------------------------------------- */

export async function listUsers(pool) {
  const { rows } = await pool.query(
    `SELECT u.id, u.provider, u.username, u.display_name, u.email, u.is_admin, u.created_at, u.last_login,
            coalesce(array_agg(DISTINCT g.name) FILTER (WHERE g.name IS NOT NULL), '{}') AS groups
     FROM users u
     LEFT JOIN user_groups ug ON ug.user_id = u.id
     LEFT JOIN groups g ON g.id = ug.group_id
     GROUP BY u.id ORDER BY u.username`,
  )
  return rows.map((r) => ({
    id: Number(r.id),
    provider: r.provider,
    username: r.username,
    displayName: r.display_name,
    email: r.email,
    admin: r.is_admin,
    groups: r.groups,
    createdAt: r.created_at,
    lastLogin: r.last_login,
  }))
}

export async function setUserAdmin(pool, userId, admin) {
  const { rowCount } = await pool.query('UPDATE users SET is_admin = $2 WHERE id = $1', [userId, admin])
  return rowCount > 0
}

/** Deleting a user takes their sessions, records and payloads with them. */
export async function deleteUser(pool, userId) {
  const { rowCount } = await pool.query('DELETE FROM users WHERE id = $1', [userId])
  return rowCount > 0
}

export async function listGroups(pool) {
  const { rows } = await pool.query(
    `SELECT g.id, g.name, p.apps, p.allow_install, p.allow_factory_reset, p.allow_shutdown, p.startup, p.priority, p.shared_drive, p.allow_container,
            (p.group_id IS NOT NULL) AS has_policy,
            (SELECT count(DISTINCT user_id) FROM user_groups WHERE group_id = g.id)::int AS members
     FROM groups g LEFT JOIN group_policy p ON p.group_id = g.id
     ORDER BY g.name`,
  )
  return rows.map((r) => ({
    id: Number(r.id),
    name: r.name,
    members: r.members,
    policy: r.has_policy ? policyRow(r) : null,
  }))
}

export async function createGroup(pool, name) {
  const { rows } = await pool.query(
    'INSERT INTO groups (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING id',
    [name],
  )
  return rows[0] ? Number(rows[0].id) : null
}

export async function deleteGroup(pool, groupId) {
  const { rowCount } = await pool.query('DELETE FROM groups WHERE id = $1', [groupId])
  return rowCount > 0
}

export async function addMember(pool, groupId, userId) {
  const { rowCount } = await pool.query(
    `INSERT INTO user_groups (user_id, group_id, source)
     SELECT u.id, g.id, 'local' FROM users u, groups g WHERE u.id = $1 AND g.id = $2
     ON CONFLICT DO NOTHING`,
    [userId, groupId],
  )
  return rowCount > 0
}

/** Removes an admin's membership only; the identity provider's comes back on sign-in anyway. */
export async function removeMember(pool, groupId, userId) {
  const { rowCount } = await pool.query(
    `DELETE FROM user_groups WHERE group_id = $1 AND user_id = $2 AND source = 'local'`,
    [groupId, userId],
  )
  return rowCount > 0
}

export async function setGroupPolicy(pool, groupId, p) {
  const { rowCount } = await pool.query(
    `INSERT INTO group_policy (group_id, apps, allow_install, allow_factory_reset, allow_shutdown, startup, priority, shared_drive, allow_container)
     SELECT id, $2, $3, $4, $5, $6, $7, $8, $9 FROM groups WHERE id = $1
     ON CONFLICT (group_id) DO UPDATE SET
       apps = EXCLUDED.apps, allow_install = EXCLUDED.allow_install,
       allow_factory_reset = EXCLUDED.allow_factory_reset, allow_shutdown = EXCLUDED.allow_shutdown,
       startup = EXCLUDED.startup, priority = EXCLUDED.priority,
       shared_drive = EXCLUDED.shared_drive, allow_container = EXCLUDED.allow_container, updated_at = now()`,
    [groupId, p.apps, p.allowInstall, p.allowFactoryReset, p.allowShutdown, p.startup, p.priority, p.sharedDrive, p.allowContainer ?? false],
  )
  return rowCount > 0
}

export async function deleteGroupPolicy(pool, groupId) {
  const { rowCount } = await pool.query('DELETE FROM group_policy WHERE group_id = $1', [groupId])
  return rowCount > 0
}

/* --- BeanContainer (containers.mjs) --------------------------------------- */

/** The containers of users who are gone, as `{ id, provider, subject }`. */
export async function containerRemovals(pool) {
  const { rows } = await pool.query(
    'SELECT user_id AS id, provider, subject FROM container_removals ORDER BY added_at LIMIT 100',
  )
  return rows
}

export async function containerRemoved(pool, { id, provider, subject }) {
  await pool.query('DELETE FROM container_removals WHERE user_id = $1 AND provider = $2 AND subject = $3', [id, provider, subject])
}

/* --- Pro app services (apps.mjs, prodeployer/) --------------------------- */

const APP_COLUMNS = `app_id, slug, host_port, desired, desired_spec, current_spec, previous_spec,
  status, status_detail, generation, attempted, gateway_secret, updated_at`

export async function listAppBackends(pool) {
  const { rows } = await pool.query(`SELECT ${APP_COLUMNS} FROM app_backends ORDER BY app_id`)
  return rows
}

export async function getAppBackend(pool, appId) {
  const { rows } = await pool.query(`SELECT ${APP_COLUMNS} FROM app_backends WHERE app_id = $1`, [appId])
  return rows[0] ?? null
}

const notifyApps = (c, appId) => c.query(`SELECT pg_notify('app_backends', $1)`, [appId])

/**
 * Ask for `spec` to be running. A first request also allocates the app's
 * slug, its port inside appsd and its gateway secret; those never change
 * afterwards, so the database role and the published port stay put across
 * every update.
 */
export async function requestAppDeploy(pool, { appId, slug, spec, userId, portRange, secret }) {
  return tx(pool, async (c) => {
    // Serialises allocation of slugs and ports between two admins at once.
    await c.query('LOCK TABLE app_backends IN SHARE ROW EXCLUSIVE MODE')
    const existing = await c.query(`SELECT app_id FROM app_backends WHERE app_id = $1`, [appId])
    if (existing.rows.length) {
      await c.query(
        `UPDATE app_backends
           SET desired = 'running', desired_spec = $2, status = 'pending', status_detail = NULL,
               generation = generation + 1, requested_by = $3, updated_at = now()
         WHERE app_id = $1`,
        [appId, spec, userId],
      )
    } else {
      const taken = await c.query(`SELECT slug, host_port FROM app_backends`)
      const slugs = new Set(taken.rows.map((r) => r.slug))
      const ports = new Set(taken.rows.map((r) => r.host_port))
      let unique = slug
      for (let n = 2; slugs.has(unique); n++) unique = `${slug.slice(0, 36)}_${n}`
      let port = portRange[0]
      while (ports.has(port)) port++
      if (port > portRange[1]) return { full: true }
      await c.query(
        `INSERT INTO app_backends (app_id, slug, host_port, desired, desired_spec, status, gateway_secret, requested_by)
         VALUES ($1, $2, $3, 'running', $4, 'pending', $5, $6)`,
        [appId, unique, port, spec, secret, userId],
      )
    }
    await notifyApps(c, appId)
    return { ok: true }
  })
}

/** Ask for the previous version back. False when there is none to go back to. */
export async function requestAppRollback(pool, { appId, userId }) {
  return tx(pool, async (c) => {
    const { rowCount } = await c.query(
      `UPDATE app_backends
         SET desired = 'running', desired_spec = previous_spec, status = 'pending', status_detail = NULL,
             generation = generation + 1, requested_by = $2, updated_at = now()
       WHERE app_id = $1 AND previous_spec IS NOT NULL`,
      [appId, userId],
    )
    if (rowCount) await notifyApps(c, appId)
    return rowCount === 1
  })
}

/** Ask for the service to stop. Its role, schema and data are never touched. */
export async function requestAppStop(pool, { appId, userId }) {
  return tx(pool, async (c) => {
    const { rowCount } = await c.query(
      `UPDATE app_backends
         SET desired = 'stopped', status = 'pending', status_detail = NULL,
             generation = generation + 1, requested_by = $2, updated_at = now()
       WHERE app_id = $1`,
      [appId, userId],
    )
    if (rowCount) await notifyApps(c, appId)
    return rowCount === 1
  })
}

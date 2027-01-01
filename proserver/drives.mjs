import { randomUUID } from 'node:crypto'
import { tx } from './db.mjs'
import * as directory from './directory.mjs'
import { HttpError } from './http.mjs'
import { parseEndpoint } from './outbound.mjs'
import { closeIdle, openBucket } from './s3.mjs'
import { SHARED_ACCESS, sharedName, sharedPath, widest } from './shared.mjs'
import { createVault } from './vault.mjs'

/**
 * S3 drives: whose they are, who may use them, and their keys.
 *
 * A key comes in when it is set and never goes out again: nothing here returns
 * one, and what the desktop wants from a bucket is fetched by this server. The
 * last characters of the key's id are all that is ever shown.
 *
 * A personal drive is its owner's alone. An administrator can see that it is
 * there and remove it, and has no way to open it.
 */

const MAX_OWN = 20
/** At once, for one person. */
const MAX_BUSY = 12

/** Names the root already has, or that would be taken for something else. */
const TAKEN = new Set(['boot', 'shared'])
const WHERE = 'this drive'
const LABELS = { region: 'The region', bucket: 'The bucket', accessKeyId: 'The access key ID', secretAccessKey: 'The secret access key' }

const aboutKey = (drive, field) => JSON.stringify(['beanweb drive', drive.id, drive.owner_id === null ? null : String(drive.owner_id), drive.endpoint, field])

/** What a person typed, checked: everything but the keys. */
export function parseSettings(body, allowedEndpoints) {
  const fail = (message) => {
    throw new HttpError(400, message)
  }
  const text = (key, pattern, hint) => {
    const value = typeof body[key] === 'string' ? body[key].trim() : ''
    return pattern.test(value) ? value : fail(`${LABELS[key]} ${hint}`)
  }
  const flag = (key) => (typeof body[key] === 'boolean' ? body[key] : fail(`${key}: expected true or false`))

  let name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name) fail('Give the drive a name.')
  name = sharedName(name, 'a drive')
  if (name.length > 64) fail('The name can be up to 64 characters.')
  if (TAKEN.has(name.toLowerCase())) fail(`There is already a "${name}" in the root.`)

  let endpoint
  try {
    endpoint = parseEndpoint(body.endpoint, allowedEndpoints).endpoint
  } catch (err) {
    fail(err.message)
  }
  let prefix = typeof body.prefix === 'string' ? body.prefix.trim().replace(/^\/+|\/+$/g, '') : ''
  if (prefix) prefix = `${sharedPath(`/${prefix}`, WHERE).slice(1)}/`
  if (Buffer.byteLength(prefix) > 512) fail('The folder in the bucket has too long a name.')
  return {
    name,
    endpoint,
    region: typeof body.region === 'string' && !body.region.trim() ? 'us-east-1' : text('region', /^[a-z0-9-]{1,64}$/i, 'is a name such as us-east-1.'),
    // Never a `/`, or anything else that could end the host or the path it is put in.
    bucket: text('bucket', /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/i, 'is its name alone: letters, digits, dots and dashes.'),
    prefix,
    pathStyle: flag('pathStyle'),
    readOnly: flag('readOnly'),
  }
}

/** The pair, or null when neither is given: unchanged, for a drive that has them. */
function parseKeys(body) {
  const given = ['accessKeyId', 'secretAccessKey'].map((k) => (typeof body[k] === 'string' ? body[k].trim() : ''))
  if (!given[0] && !given[1]) return null
  for (const [i, k] of ['accessKeyId', 'secretAccessKey'].entries()) {
    if (!given[i]) throw new HttpError(400, `${LABELS[k]} is missing.`)
    if (!/^[\x21-\x7e]{1,256}$/.test(given[i])) throw new HttpError(400, `${LABELS[k]} has characters that no key has.`)
  }
  return { accessKeyId: given[0], secretAccessKey: given[1] }
}

const settingsOf = (row) => ({
  name: row.name, endpoint: row.endpoint, region: row.region, bucket: row.bucket, prefix: row.prefix,
  pathStyle: row.path_style, readOnly: row.read_only,
})

const SEALED = ['id', 'owner_id', 'endpoint', 'key_id', 'access_key', 'secret_key']

/** Every key in the database, encrypted again with the first of the server's. For drive-keys.mjs. */
export async function resealAll(pool, keys) {
  const vault = createVault(keys)
  return tx(pool, async (c) => {
    const { rows } = await c.query(`SELECT name, ${SEALED.join(', ')} FROM drives WHERE key_id <> $1 FOR UPDATE`, [vault.keyId])
    const lost = []
    for (const row of rows) {
      try {
        const [access, secret] = ['access_key', 'secret_key'].map((f) => vault.seal(vault.open(row.key_id, row[f], aboutKey(row, f)), aboutKey(row, f)))
        await c.query('UPDATE drives SET key_id = $2, access_key = $3, secret_key = $4 WHERE id = $1', [row.id, vault.keyId, access, secret])
      } catch (err) {
        if (err.code) throw err
        lost.push(row.name)
      }
    }
    return { changed: rows.length - lost.length, lost }
  })
}

export function createDrives({ config, pool }) {
  const { keys, allowedEndpoints } = config.drives
  const vault = createVault(keys)

  const seal = (drive, pair) => ({
    key_id: vault.keyId,
    access_key: vault.seal(pair.accessKeyId, aboutKey(drive, 'access_key')),
    secret_key: vault.seal(pair.secretAccessKey, aboutKey(drive, 'secret_key')),
  })
  const unseal = (row) => {
    try {
      return {
        accessKeyId: vault.open(row.key_id, row.access_key, aboutKey(row, 'access_key')),
        secretAccessKey: vault.open(row.key_id, row.secret_key, aboutKey(row, 'secret_key')),
      }
    } catch {
      throw new HttpError(409, 'The key for this drive cannot be read any more. Edit the drive and enter it again.')
    }
  }
  const keyHint = (row) => {
    try {
      const id = unseal(row).accessKeyId
      return id.length > 8 ? `…${id.slice(-4)}` : '…'
    } catch {
      return null
    }
  }
  /** For whoever may change it. Never the keys. */
  const details = (row) => ({ ...settingsOf(row), keyHint: keyHint(row) })

  /* --- how much one person may ask for at once ------------------------------ */

  const busy = new Map()
  const tests = new Map()

  /** Run `fn` as one of this person's requests. */
  async function counted(userId, fn) {
    const now = busy.get(userId) ?? 0
    if (now >= MAX_BUSY) throw new HttpError(429, 'Too much is being asked of your drives at once. Try again in a moment.')
    busy.set(userId, now + 1)
    try {
      return await fn()
    } finally {
      const left = busy.get(userId) - 1
      if (left) busy.set(userId, left)
      else busy.delete(userId)
    }
  }

  function countTest(userId) {
    const since = Date.now() - 60_000
    for (const [id, times] of tests) if (times.at(-1) < since) tests.delete(id)
    const recent = (tests.get(userId) ?? []).filter((t) => t > since)
    if (recent.length >= config.drives.testsPerMinute) throw new HttpError(429, 'That is a lot of tests. Wait a minute.')
    tests.set(userId, [...recent, Date.now()])
  }

  /* --- who may use what ------------------------------------------------------- */

  /** The drives this person has, with `access`: none for one they no longer may use. */
  async function rowsFor(ctx, id = null) {
    if (!ctx.policy.drives) return []
    const { rows } = await pool.query(
      `SELECT d.*, ARRAY(SELECT dg.access FROM drive_groups dg
                         WHERE dg.drive_id = d.id AND dg.group_id IN (SELECT group_id FROM user_groups WHERE user_id = $1)) AS given
       FROM drives d WHERE (d.owner_id = $1 OR d.owner_id IS NULL) AND ($2::uuid IS NULL OR d.id = $2)
       ORDER BY d.owner_id NULLS FIRST, lower(d.name)`,
      [ctx.user.id, id],
    )
    return rows
      .map((row) => {
        const access = row.owner_id === null ? [row.everyone, ...row.given].reduce(widest) : ctx.policy.allowOwnDrives ? 'write' : 'none'
        return { ...row, access: access === 'write' && (row.read_only || !row.safe_writes) ? 'read' : access }
      })
      .filter((row) => row.access !== 'none')
  }

  const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
  const gone = () => new HttpError(404, 'You have no such drive.')

  /** A bucket to work with, for someone who may. Somebody else's is not there at all. */
  async function bucketFor(ctx, id, need = 'read') {
    const row = UUID.test(id) ? (await rowsFor(ctx, id))[0] : null
    if (!row) throw gone()
    if (SHARED_ACCESS.indexOf(row.access) < SHARED_ACCESS.indexOf(need)) throw new HttpError(403, 'You can read this drive, but not change it.')
    return openBucket(settingsOf(row), unseal(row), { allowedEndpoints })
  }

  /** Two drives of one name, an organisation's made later: theirs keeps the name and the person's own gives way. */
  function view(rows) {
    const used = new Set()
    return rows.map((row) => {
      let name = row.name
      for (let n = 2; used.has(name.toLowerCase()); n++) name = `${row.name} ${n}`
      used.add(name.toLowerCase())
      const mine = row.owner_id !== null
      return { id: row.id, name, mine, writable: row.access === 'write', ...(mine ? { settings: details(row), safeWrites: row.safe_writes } : {}) }
    })
  }

  /* --- making and changing them ------------------------------------------------ */

  /**
   * The settings and keys in a request, and what the bucket lets one do with
   * them. `row` is the drive being changed.
   */
  async function tried(userId, body, row) {
    const settings = parseSettings(body, allowedEndpoints)
    const given = parseKeys(body)
    if (!given && !row) throw new HttpError(400, 'Enter the access key ID and the secret access key.')
    // Or someone could have a key that they cannot read sent signing for a server of their own.
    if (!given && settings.endpoint !== row.endpoint) throw new HttpError(400, 'For another endpoint, enter the keys again.')
    const pair = given ?? unseal(row)
    // Nothing new to find out, so nothing to ask: a name, or who it is for, can be
    // changed while the storage server is down. Taking it from people must be.
    const was = row && settingsOf(row)
    const same = was && !given && ['endpoint', 'region', 'bucket', 'prefix', 'pathStyle'].every((k) => was[k] === settings[k])
    if (same && (settings.readOnly || !was.readOnly)) return { settings, pair, writes: settings.readOnly ? 'off' : row.safe_writes ? 'safe' : 'unsafe' }
    countTest(userId)
    const { writes } = await counted(userId, () => openBucket(settings, pair, { allowedEndpoints }).test({ write: !settings.readOnly }))
    return { settings, pair, writes: settings.readOnly ? 'off' : writes }
  }

  /** Write one. Everything is encrypted afresh, as the endpoint is part of what is authenticated. */
  async function put(c, { id, ownerId, settings: s, pair, writes, everyone = 'none' }) {
    const drive = { id, owner_id: ownerId, endpoint: s.endpoint }
    const k = seal(drive, pair)
    try {
      await c.query(
        `INSERT INTO drives (id, owner_id, name, endpoint, region, bucket, prefix, path_style, read_only, safe_writes, key_id, access_key, secret_key, everyone)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (id) DO UPDATE SET name = $3, endpoint = $4, region = $5, bucket = $6, prefix = $7, path_style = $8,
           read_only = $9, safe_writes = $10, key_id = $11, access_key = $12, secret_key = $13, everyone = $14, updated_at = now()`,
        [id, ownerId, s.name, s.endpoint, s.region, s.bucket, s.prefix, s.pathStyle, s.readOnly, writes === 'safe', k.key_id, k.access_key, k.secret_key, everyone],
      )
    } catch (err) {
      if (err.code === '23505') throw new HttpError(409, `There is already a drive called "${s.name}".`)
      throw err
    }
  }
  const logged = (s) => ({ endpoint: s.endpoint, bucket: s.prefix ? `${s.bucket}/${s.prefix}` : s.bucket, 'read only': s.readOnly })

  const own = async (ctx, id) => {
    const row = UUID.test(id) ? (await rowsFor(ctx, id)).find((r) => r.owner_id !== null) : null
    if (!row) throw gone()
    return row
  }
  const mayOwn = (ctx) => {
    if (!ctx.policy.allowOwnDrives) throw new HttpError(403, 'Your account may not have drives of its own.')
  }
  const shared = async (c, id) => {
    const { rows } = UUID.test(id) ? await c.query('SELECT * FROM drives WHERE id = $1 AND owner_id IS NULL', [id]) : { rows: [] }
    if (!rows[0]) throw new HttpError(404, 'That drive no longer exists.')
    return rows[0]
  }

  /** Who an organisation's drive is for: `{ everyone, groups: [{ id, access }] }`. */
  const parseSharing = (body) => {
    const groups = body.groups ?? []
    const fits = (g) => g && /^\d{1,18}$/.test(String(g.id)) && ['read', 'write'].includes(g.access)
    if (!SHARED_ACCESS.includes(body.everyone) || !Array.isArray(groups) || !groups.every(fits)) {
      throw new HttpError(400, 'expected { everyone, groups: [{ id, access }] }')
    }
    return { everyone: body.everyone, groups: [...new Map(groups.map((g) => [String(g.id), g.access]))] }
  }
  const setGroups = async (c, id, groups) => {
    await c.query('DELETE FROM drive_groups WHERE drive_id = $1', [id])
    try {
      for (const [group, access] of groups) await c.query('INSERT INTO drive_groups (drive_id, group_id, access) VALUES ($1, $2, $3)', [id, group, access])
    } catch (err) {
      if (err.code === '23503') throw new HttpError(404, 'One of those groups no longer exists.')
      throw err
    }
    if (!groups.length) return []
    const { rows } = await c.query('SELECT id, name FROM groups WHERE id = ANY($1::bigint[]) ORDER BY name', [groups.map(([g]) => g)])
    const access = new Map(groups)
    return rows.map((g) => `${g.name} (${access.get(String(g.id))})`)
  }

  return {
    close: closeIdle,

    async list(ctx) {
      return view(await rowsFor(ctx))
    },

    /** Try settings without keeping them: a new drive's, or changes to `id`. */
    async test(ctx, body, { organisation = false } = {}) {
      if (!organisation) mayOwn(ctx)
      const row = body.id === undefined ? null : organisation ? await shared(pool, body.id) : await own(ctx, body.id)
      return { writes: (await tried(ctx.user.id, body, row)).writes }
    },

    async saveOwn(ctx, by, body, id = null) {
      mayOwn(ctx)
      const row = id === null ? null : await own(ctx, id)
      const { settings, pair, writes } = await tried(ctx.user.id, body, row)
      const others = (await rowsFor(ctx)).filter((r) => r.id !== id)
      // Its own name may stay, though an organisation's drive has taken it since (`view`).
      if (settings.name !== row?.name && others.some((r) => r.name.toLowerCase() === settings.name.toLowerCase())) {
        throw new HttpError(409, `There is already a drive called "${settings.name}".`)
      }
      const drive = id ?? randomUUID()
      await tx(pool, async (c) => {
        // One at a time for each person, or two at once could both be the last allowed.
        await c.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [ctx.user.id])
        const { rows } = await c.query('SELECT id FROM drives WHERE owner_id = $1', [ctx.user.id])
        if (!id && rows.length >= MAX_OWN) throw new HttpError(409, `You can have up to ${MAX_OWN} drives.`)
        // Removed while it was being tested.
        if (id && !rows.some((r) => r.id === id)) throw gone()
        await put(c, { id: drive, ownerId: ctx.user.id, settings, pair, writes })
        await directory.audit(c, by, id ? 'drive.update' : 'drive.create', settings.name, logged(settings))
      })
      return { id: drive, writes }
    },

    async removeOwn(ctx, by, id) {
      // Whatever the policy says now: taking one's keys back is always allowed.
      if (!UUID.test(id)) throw gone()
      await tx(pool, async (c) => {
        const { rows } = await c.query('DELETE FROM drives WHERE id = $1 AND owner_id = $2 RETURNING name', [id, ctx.user.id])
        if (!rows[0]) throw gone()
        await directory.audit(c, by, 'drive.delete', rows[0].name)
      })
    },

    /** All of one's own, for a factory reset. */
    removeAllOwn: (ctx, by) =>
      tx(pool, async (c) => {
        const { rows } = await c.query('DELETE FROM drives WHERE owner_id = $1 RETURNING name', [ctx.user.id])
        for (const { name } of rows) await directory.audit(c, by, 'drive.delete', name)
      }),

    /* --- for those who manage them --------------------------------------------- */

    async overview() {
      const { rows } = await pool.query(
        `SELECT d.*, coalesce((SELECT json_agg(json_build_object('id', dg.group_id, 'access', dg.access) ORDER BY dg.group_id)
                               FROM drive_groups dg WHERE dg.drive_id = d.id), '[]') AS groups
         FROM drives d ORDER BY lower(d.name)`,
      )
      return rows.map((row) =>
        row.owner_id === null
          ? { id: row.id, owner: null, ...details(row), safeWrites: row.safe_writes, everyone: row.everyone, groups: row.groups }
          : { id: row.id, owner: Number(row.owner_id), name: row.name, endpoint: row.endpoint },
      )
    },

    async saveShared(ctx, by, body, id = null) {
      const { everyone, groups } = parseSharing(body)
      const row = id === null ? null : await shared(pool, id)
      const { settings, pair, writes } = await tried(ctx.user.id, body, row)
      const drive = id ?? randomUUID()
      await directory.change(pool, by, 'drives.manage', async ({ c, log }) => {
        if (id) await shared(c, id)
        await put(c, { id: drive, ownerId: null, settings, pair, writes, everyone })
        const names = await setGroups(c, drive, groups)
        await log(id ? 'drive.update' : 'drive.create', `organisation:${settings.name}`, { ...logged(settings), everyone, groups: names })
      })
      return { id: drive, writes }
    },

    /** Any drive there is. What is in the bucket stays. */
    removeAny: (by, id) =>
      directory.change(pool, by, 'drives.manage', async ({ c, user, log }) => {
        const { rows } = UUID.test(id) ? await c.query('SELECT name, owner_id FROM drives WHERE id = $1', [id]) : { rows: [] }
        if (!rows[0]) throw new HttpError(404, 'That drive no longer exists.')
        const owner = rows[0].owner_id === null ? null : await user(rows[0].owner_id)
        await c.query('DELETE FROM drives WHERE id = $1', [id])
        await log('drive.delete', `${owner ? `${owner.provider}:${owner.username}` : 'organisation'}:${rows[0].name}`)
      }),

    /* --- what is in them ---------------------------------------------------------- */

    /** One of openBucket's operations. */
    run: (ctx, id, need, op, ...args) => counted(ctx.user.id, async () => (await bucketFor(ctx, id, need))[op](...args)),

    /** Counts for as long as it takes, not only until it starts. */
    download: (ctx, id, path, signal, send) =>
      counted(ctx.user.id, async () => send(await (await bucketFor(ctx, id)).download(path, signal))),
  }
}

import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { HttpError } from '../http.mjs'
import * as store from '../store.mjs'

/**
 * Names and passwords kept in this server's own database -- for a BeanWeb
 * with no identity provider to lean on. Kind `credentials`: the login screen
 * shows a form and posts it here.
 *
 * Accounts are made and changed in the Organization window, or with
 * `accounts.mjs` on the server; there is no sign-up. An account's groups are
 * ordinary memberships, there from the day it is made.
 *
 * Passwords are hashed with scrypt from `node:crypto` -- memory-hard, and no
 * native dependency to build in the image. The parameters are stored in each
 * hash, so raising them later only affects passwords set afterwards.
 *
 * Guessing is bounded per account: after `maxAttempts` failures in a row the
 * account refuses every attempt, right or wrong, until `lockMinutes` have
 * passed since the last one.
 */

const scrypt = promisify(scryptCallback)

/** 2^15 x 8 x 128 bytes = 32 MiB per hash, ~100 ms. */
const LOG_N = 15
const R = 8
const P = 1
const KEY_BYTES = 32
const maxmem = (logN, r) => 128 * 2 ** logN * r * 2

/** Anything longer is refused before it is hashed: hashing is the expensive part. */
export const MAX_PASSWORD = 1024

export const USERNAME = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const normalizeUsername = (s) => String(s ?? '').trim().toLowerCase()

/** Why a new password will not do, or null. For the window and accounts.mjs both. */
export function passwordProblem(password, provider) {
  const min = provider.minPassword ?? 10
  if (typeof password !== 'string' || password.length < min) return `a password needs at least ${min} characters`
  if (password.length > MAX_PASSWORD) return `a password can have at most ${MAX_PASSWORD} characters`
  return null
}

export async function hashPassword(password) {
  const salt = randomBytes(16)
  const key = await scrypt(password.normalize('NFC'), salt, KEY_BYTES, { N: 2 ** LOG_N, r: R, p: P, maxmem: maxmem(LOG_N, R) })
  return `scrypt$${LOG_N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`
}

export async function checkPassword(password, stored) {
  const m = /^scrypt\$(\d{1,2})\$(\d{1,2})\$(\d{1,2})\$([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+)$/.exec(stored ?? '')
  if (!m) return false
  const [logN, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (logN < 10 || logN > 20 || r < 1 || r > 32 || p < 1 || p > 16) return false
  const expected = Buffer.from(m[5], 'base64')
  const key = await scrypt(password.normalize('NFC'), Buffer.from(m[4], 'base64'), expected.length, {
    N: 2 ** logN,
    r,
    p,
    maxmem: maxmem(logN, r),
  })
  return timingSafeEqual(key, expected)
}

/** Hashed against when the name is unknown, so a miss costs what a hit does. */
let dummy
const dummyHash = () => (dummy ??= hashPassword(randomBytes(16).toString('hex')))

export function createLocalProvider(p, config, { pool } = {}) {
  if (!pool) throw new Error('the local sign-in module needs the database')
  return {
    id: p.id,
    kind: 'credentials',
    label: p.label,
    /** For the login screen's routing (`chooseProvider`): is this name ours? */
    async hasAccount(name) {
      const username = normalizeUsername(name)
      return USERNAME.test(username) && !!(await store.findLocalAccount(pool, p.id, username))
    },
    async verify(fields) {
      const username = normalizeUsername(fields?.username)
      const password = fields?.password
      if (!USERNAME.test(username) || typeof password !== 'string' || !password || password.length > MAX_PASSWORD) {
        return null
      }
      const account = await store.findLocalAccount(pool, p.id, username)
      if (!account) {
        await checkPassword(password, await dummyHash())
        return null
      }
      if (
        account.failed_count >= p.maxAttempts &&
        account.last_failed_at &&
        Date.now() - account.last_failed_at.getTime() < p.lockMinutes * 60_000
      ) {
        throw new HttpError(429, `Too many failed attempts. Try again in ${p.lockMinutes} minutes.`)
      }
      if (!(await checkPassword(password, account.password_hash))) {
        await store.recordLocalFailure(pool, account.id, p.lockMinutes)
        return null
      }
      if (account.failed_count) await store.clearLocalFailures(pool, account.id)
      return {
        provider: p.id,
        subject: String(account.id),
        username: account.username,
        displayName: account.display_name,
        groups: [],
        // Nothing to record; only for AUTH_<ID>_REQUIRE_GROUPS to look at.
        memberOf: await store.groupsBySubject(pool, p.id, String(account.id)),
      }
    },
  }
}

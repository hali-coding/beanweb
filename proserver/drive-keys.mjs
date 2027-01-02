/**
 * Changing the key that the keys of S3 drives are encrypted with:
 *
 *   1. set DRIVES_KEY to a new one and DRIVES_KEY_PREVIOUS to the old, and restart
 *   2. docker compose exec proserver node drive-keys.mjs rotate
 *   3. take DRIVES_KEY_PREVIOUS out again, and restart
 *
 * Nothing it prints is a key.
 */

import { readDriveKeys } from './config.mjs'
import { createPool } from './db.mjs'
import { resealAll } from './drives.mjs'

let pool
try {
  if (process.argv[2] !== 'rotate') throw new Error('usage: node drive-keys.mjs rotate')
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set')
  const keys = readDriveKeys(process.env)
  if (!keys.length) throw new Error('DRIVES_KEY is not set')
  pool = createPool(process.env.DATABASE_URL)
  const { changed, lost } = await resealAll(pool, keys)
  console.log(`${changed} encrypted again with DRIVES_KEY`)
  if (lost.length) {
    console.error(`${lost.length} could not be read with any key given, and have to be entered again: ${lost.join(', ')}`)
    process.exitCode = 1
  }
} catch (err) {
  console.error(err.message || err.code || String(err))
  process.exitCode = 1
} finally {
  await pool?.end()
}

import { readFileSync, renameSync, writeFileSync } from 'node:fs'

/**
 * How long each user wants their container to run with no window open, in
 * minutes, or null for until they stop it.
 *
 * On disk, because the answer is wanted when nobody is there to ask: after a
 * restart of this process, a container kept until stopped looks like any other.
 * Only what differs from the server's default is written.
 */

/** A month. Anything longer is "until I stop it". */
const LONGEST = 30 * 24 * 60

export const validKeep = (v) => v === null || (Number.isInteger(v) && v >= 1 && v <= LONGEST)

export function createKeeps({ file = null, fallback, log = () => {} }) {
  let chosen = new Map()
  if (file) {
    try {
      chosen = new Map(Object.entries(JSON.parse(readFileSync(file, 'utf8'))).filter(([, v]) => validKeep(v)))
    } catch (err) {
      if (err.code !== 'ENOENT') log(`[proshell] ${file}: ${err.message}`)
    }
  }
  function save(next) {
    if (file) {
      // Whole or not at all: half a file would forget everyone.
      writeFileSync(`${file}.new`, JSON.stringify(Object.fromEntries(next)))
      renameSync(`${file}.new`, file)
    }
    chosen = next
  }
  return {
    get: (user) => (chosen.has(user) ? chosen.get(user) : fallback),
    set: (user, minutes) => save(new Map(chosen).set(user, minutes)),
    forget(user) {
      if (!chosen.has(user)) return
      const next = new Map(chosen)
      next.delete(user)
      save(next)
    },
  }
}

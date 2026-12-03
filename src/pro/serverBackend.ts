import type { StorageBackend } from '@/lib/storage'
import type { StoredValue, WriteResult } from './api'

/**
 * The Pro edition's storage backend: the signed-in user's records, held in
 * memory and written back to the server.
 *
 * Hydrated with every record before the first store is imported, so `get` is
 * a map lookup and the stores keep reading synchronously at boot. `set`
 * updates the map at once and queues the record; the queue drains after a
 * short pause, one write per record, oldest first, never two at a time.
 *
 * **Every record carries the version this tab last saw**, and the server
 * refuses a write made against an older one (409). Two tabs -- or two
 * browsers -- each writing the whole disk would otherwise be last-write-wins,
 * and the loser would never find out. On a conflict the record stops being
 * written for the life of the page and `onConflict` tells the user to reload:
 * losing the edits since the last save is bad, silently destroying the other
 * session's is worse.
 *
 * A write the server refuses for good -- the session has ended, the quota is
 * full -- is treated the same way: retrying a 401 every two seconds saves
 * nothing and hides that nothing is being saved. Only a write that failed for
 * a reason that can pass (the network, a 5xx) is kept and retried. `flush`
 * rejects while anything is unsaved, for whatever reason; signing out depends
 * on that, since the session is gone the moment it succeeds.
 */

export interface ServerBackendOptions {
  write: (key: string, value: string | null, version: number) => Promise<WriteResult>
  /** Called once per record that lost a race with another session. */
  onConflict?: (key: string) => void
  /** Called after a write failed for a reason other than a conflict.
   *  `permanent` failures are reported once and not retried. */
  onError?: (key: string, message: string, permanent: boolean) => void
  /** Pause before writing, so a burst of edits becomes one write. */
  delayMs?: number
  /** Pause before retrying a failed write. */
  retryMs?: number
}

export interface ServerBackend extends StorageBackend {
  /** True while anything set has not yet reached the server. */
  dirty(): boolean
}

export function serverBackend(
  initial: Record<string, StoredValue>,
  { write, onConflict, onError, delayMs = 250, retryMs = 2000 }: ServerBackendOptions,
): ServerBackend {
  const values = new Map<string, string>()
  const versions = new Map<string, number>()
  for (const [key, { value, version }] of Object.entries(initial)) {
    values.set(key, value)
    versions.set(key, version)
  }

  /** Records changed since their last successful write, in first-changed order. */
  const pending = new Set<string>()
  const conflicted = new Set<string>()
  /** Records the server refused for good, with the reason. */
  const refused = new Map<string, string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let draining: Promise<void> | null = null
  let failed = false

  const schedule = (ms: number) => {
    clearTimeout(timer)
    timer = setTimeout(() => void drain(), ms)
  }

  async function writeAll(): Promise<void> {
    failed = false
    for (const key of [...pending]) {
      if (conflicted.has(key) || refused.has(key)) {
        pending.delete(key)
        continue
      }
      // Read at send time: an edit made while an earlier write was in flight
      // is in the map already, and this one write carries it too.
      const value = values.has(key) ? (values.get(key) as string) : null
      pending.delete(key)
      const result: WriteResult = await write(key, value, versions.get(key) ?? 0).catch(
        (e: unknown) => ({ ok: false, conflict: false, permanent: false, status: 0, message: String(e) }) as const,
      )
      if (result.ok) {
        versions.set(key, result.version)
      } else if (result.conflict) {
        conflicted.add(key)
        onConflict?.(key)
      } else if (result.permanent) {
        refused.set(key, result.message)
        onError?.(key, result.message, true)
      } else {
        pending.add(key)
        failed = true
        onError?.(key, result.message, false)
      }
    }
  }

  function drain(): Promise<void> {
    clearTimeout(timer)
    // Serialised: a drain started while one runs waits for it, then writes
    // whatever the first left or what arrived meanwhile.
    const next = (draining ?? Promise.resolve()).then(writeAll)
    draining = next
    void next.finally(() => {
      if (draining === next) draining = null
      if (pending.size) schedule(failed ? retryMs : delayMs)
    })
    return next
  }

  const touch = (key: string) => {
    if (conflicted.has(key) || refused.has(key)) return
    pending.add(key)
    schedule(delayMs)
  }

  return {
    get: (key) => values.get(key) ?? null,
    set: (key, value) => {
      if (values.get(key) === value) return
      values.set(key, value)
      touch(key)
    },
    remove: (key) => {
      if (!values.has(key)) return
      values.delete(key)
      touch(key)
    },
    flush: async () => {
      await drain()
      if (conflicted.size) {
        throw new Error('This desktop was changed in another session, so your latest changes were not saved.')
      }
      const reason = refused.values().next()
      if (!reason.done) throw new Error(reason.value)
      if (pending.size) {
        throw new Error('Your latest changes could not be saved to the server. Check your connection and try again.')
      }
    },
    dirty: () => pending.size > 0 || draining !== null,
  }
}

/**
 * The key/value layer every persisted store writes through.
 *
 * The stores (`store/fs.ts`, `store/settings.ts`, `store/packages.ts`,
 * `lib/beanchallenge/progress.ts`) read their record synchronously, at import,
 * and write it back debounced. That shape is kept exactly; only *where* the
 * bytes go is swapped underneath them:
 *
 *  - the desktop edition writes `localStorage`, as it always has;
 *  - the Pro edition installs a backend that holds the signed-in user's
 *    records in memory -- hydrated from the server before a single store is
 *    imported -- and writes each change back to it (`pro/serverBackend.ts`).
 *
 * Synchronous on purpose. The filesystem has a dozen synchronous callers, and
 * making storage async would have made every one of them async with it. The
 * server round trip happens *behind* `set`, never in front of `get`.
 *
 * The default backend resolves `localStorage` on every call rather than
 * capturing it, so `tests/setup.ts`'s `localStorage.clear()` keeps working.
 *
 * Nothing here may import a store: the Pro entry installs its backends from
 * this module *before* any store is evaluated, and a store pulled in through
 * an import would read its record from the wrong place.
 */

import type { PackageFiles } from '@/lib/packages/types'

export interface StorageBackend {
  get(key: string): string | null
  set(key: string, value: string): void
  remove(key: string): void
  /** Resolves once every write accepted so far has reached durable storage. */
  flush(): Promise<void>
}

export const localBackend: StorageBackend = {
  get: (key) => {
    try {
      return localStorage.getItem(key)
    } catch {
      return null
    }
  },
  set: (key, value) => {
    try {
      localStorage.setItem(key, value)
    } catch {
      /* Quota or private-mode failure: the session still works in memory. */
    }
  },
  remove: (key) => {
    try {
      localStorage.removeItem(key)
    } catch {
      /* Private mode: there was nothing stored to forget. */
    }
  },
  flush: async () => undefined,
}

/** Memory only: what a kiosk session that must leave nothing behind gets. */
export function memoryBackend(seed: Record<string, string> = {}): StorageBackend {
  const map = new Map(Object.entries(seed))
  return {
    get: (key) => map.get(key) ?? null,
    set: (key, value) => void map.set(key, value),
    remove: (key) => void map.delete(key),
    flush: async () => undefined,
  }
}

let backend: StorageBackend = localBackend

/** Install a backend. Must happen before any store module is imported. */
export function setStorageBackend(next: StorageBackend) {
  backend = next
}

/*
 * Each store debounces its own writes, so at any moment the newest state may
 * still be sitting in a store's timer rather than in the backend. A store
 * registers a function that runs that pending write now; `flush` calls them
 * all and only then flushes the backend. Logging out depends on it: the
 * session is destroyed straight afterwards, and a write still waiting in a
 * timer would arrive at a server that no longer knows who sent it.
 */
const pendingWriters = new Set<() => void | Promise<void>>()

export function registerPendingWriter(fn: () => void | Promise<void>) {
  pendingWriters.add(fn)
}

/**
 * Hand every store's pending write to the backend now, without waiting for
 * anything. Synchronous in practice -- the fs and packages writers are, and
 * the settings writer only awaits when it has a key to seal, which Pro never
 * does -- so `beforeunload` can call it and then ask the backend whether
 * anything is still unsaved.
 */
export function writePendingNow(): Promise<unknown> {
  return Promise.all([...pendingWriters].map((fn) => fn()))
}

export const kv = {
  get: (key: string) => backend.get(key),
  set: (key: string, value: string) => backend.set(key, value),
  remove: (key: string) => backend.remove(key),
  flush: async () => {
    // Both run whatever the other does: a change the shared drive refused is
    // no reason to leave the user's own disk unsaved.
    const handed = await Promise.allSettled([...pendingWriters].map(async (fn) => fn()))
    await backend.flush()
    const failed = handed.find((r) => r.status === 'rejected')
    if (failed) throw failed.reason
  },
}

/* --- package payloads ----------------------------------------------------- */

/**
 * The payload half of the seam. The desktop keeps package files in this
 * browser's IndexedDB (`store/packages.ts`, used when nothing is installed
 * here); the Pro edition keeps them on the server beside the user's other
 * records, so an app installed at one desk is there at the next. Already
 * asynchronous, so unlike the records it needs no hydrating before boot.
 */
export interface PayloadBackend {
  read(id: string): Promise<PackageFiles | null>
  write(id: string, files: PackageFiles): Promise<boolean>
  delete(id: string): Promise<boolean>
}

let payloadBackend: PayloadBackend | null = null

export function setPayloadBackend(next: PayloadBackend | null) {
  payloadBackend = next
}

export function getPayloadBackend(): PayloadBackend | null {
  return payloadBackend
}

export function memoryPayloadBackend(): PayloadBackend {
  const map = new Map<string, PackageFiles>()
  return {
    read: async (id) => map.get(id) ?? null,
    write: async (id, files) => (map.set(id, files), true),
    delete: async (id) => map.delete(id),
  }
}

import type { SharedDrive, SharedNode, SharedResult } from '@/lib/sharedDrive'
import type { SharedAnswer, SharedChanges } from './api'

/**
 * The shared drive: a copy of what the server holds, kept up to date by asking
 * every few seconds what has changed.
 *
 * The whole drive is held here because the filesystem reads synchronously. It
 * is text, and the server caps it (`SHARED_QUOTA_BYTES`).
 *
 * **One request at a time.** Changes and polls share a queue, so an answer can
 * never be overtaken by an older one. Only a poll moves the cursor: a change's
 * own answer names a later revision, and taking that as the cursor would skip
 * whatever others did in between.
 */

export interface SharedApi {
  /** What changed after `since`; 0 for everything. */
  read(since: number): Promise<SharedAnswer<SharedChanges>>
  write(path: string, content: string, version: number): Promise<SharedAnswer<{ node: SharedNode }>>
  mkdir(path: string): Promise<SharedAnswer<{ node: SharedNode }>>
  rename(path: string, name: string): Promise<SharedAnswer<unknown>>
  remove(path: string, version: number): Promise<SharedAnswer<unknown>>
}

export interface ProSharedDrive extends SharedDrive {
  /** Ask what has changed. Does nothing once the server has said to stop. */
  poll(): Promise<void>
  /** True while a change has not been answered yet. */
  dirty(): boolean
  /** Resolves when every change so far has been made; rejects if one was not. */
  flush(): Promise<void>
}

export function sharedDrive(
  first: SharedChanges,
  { api, onFailure }: { api: SharedApi; onFailure: (message: string) => void },
): ProSharedDrive {
  let held = new Map(first.nodes.map((n) => [n.path, n]))
  let cursor = first.revision
  let trouble: string | null = null
  let mayWrite = first.writable
  /** The session or the permission is gone, and asking again will not help. */
  let over = false
  let pending = 0
  let failures = 0
  let lastFailure = ''
  let queue: Promise<unknown> = Promise.resolve()
  const listeners = new Set<() => void>()
  const emit = () => listeners.forEach((fn) => fn())

  const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn)
    queue = run.catch(() => undefined)
    return run
  }

  const setTrouble = (next: string | null) => {
    if (next === trouble) return false
    trouble = next
    return true
  }

  async function refresh(): Promise<void> {
    if (over) return
    const answer = await api.read(cursor)
    if (!answer.ok) {
      over = answer.status === 401 || answer.status === 403
      // Permission withdrawn: the files go. The mount itself stays, read-only
      // and empty, because an editor may still have one of them open -- its
      // save then offers a copy, where with no mount it would quietly write a
      // `/shared` of the user's own. A session that has merely ended leaves
      // them, as it does the rest of the desktop, until the login screen.
      const withdrawn = answer.status === 403
      if (withdrawn) {
        held = new Map()
        mayWrite = false
      }
      if (setTrouble(over ? answer.message : 'Not connected to the server') || withdrawn) emit()
      return
    }
    const { revision, nodes, removed, complete, writable } = answer.value
    // Everything rather than what changed: the server could not tell us all of
    // that any more, so what it does not name is gone.
    if (complete) held = new Map()
    for (const path of removed) held.delete(path)
    let changed = complete || removed.length > 0 || writable !== mayWrite
    mayWrite = writable
    for (const node of nodes) {
      // Our own writes come back too, and are no news.
      if (held.get(node.path)?.version === node.version) continue
      held.set(node.path, node)
      changed = true
    }
    cursor = revision
    if (setTrouble(null) || changed) emit()
  }

  /** Make a change, then look at what the drive says now, whatever the answer was. */
  async function change(send: () => Promise<SharedAnswer<unknown>>): Promise<SharedResult> {
    pending += 1
    try {
      return await inTurn(async (): Promise<SharedResult> => {
        const answer = await send()
        const node = answer.ok ? (answer.value as { node?: SharedNode }).node : undefined
        if (node) {
          held.set(node.path, node)
          emit()
        }
        await refresh()
        if (answer.ok) return { ok: true, version: node?.version ?? 0 }
        failures += 1
        lastFailure = answer.message
        return answer.conflict ? { ok: false, conflict: answer.conflict } : { ok: false, message: answer.message }
      })
    } finally {
      pending -= 1
    }
  }

  return {
    name: 'the shared drive',
    get writable() {
      return mayWrite
    },
    problem: () => trouble,
    nodes: () => held.values(),
    subscribe: (fn) => {
      listeners.add(fn)
      return () => void listeners.delete(fn)
    },
    write: (path, content, version) => change(() => api.write(path, content, Number(version))),
    mkdir: (path) => change(() => api.mkdir(path)),
    rename: (path, name) => change(() => api.rename(path, name)),
    remove: (path, version) => change(() => api.remove(path, Number(version))),
    report: onFailure,
    poll: () => inTurn(refresh),
    dirty: () => pending > 0,
    flush: async () => {
      if (!pending) return
      const before = failures
      while (pending) await queue
      if (failures > before) throw new Error(`A change to the shared drive was not made. ${lastFailure}`)
    },
  }
}

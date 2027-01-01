import type { Drive, DriveConflict, DriveNode, DriveResult, Opened, Version } from '@/lib/drives'
import type { DriveAnswer, DriveListing } from './api'

/**
 * A bucket as a drive. Only what has been opened is held: a folder's contents
 * from when someone looked at them, and a file's text from when it was opened.
 *
 * **A file's text and its version always belong together.** An editor reads the
 * text here and later names the version it was based on. Were a newer listing to
 * put a newer version beside the older text, that save would overwrite somebody
 * else's work without a question.
 *
 * Nothing is asked on a timer, as buckets are charged for by the request.
 */

export interface S3Api {
  list(path: string, token: string | null): Promise<DriveAnswer<DriveListing>>
  read(path: string): Promise<DriveAnswer<{ node: DriveNode }>>
  /** Where the browser can fetch the file as it is. */
  downloadUrl(path: string): string
  write(path: string, content: string, version: Version): Promise<DriveAnswer<{ node: DriveNode }>>
  mkdir(path: string): Promise<DriveAnswer<{ node: DriveNode }>>
  rename(path: string, name: string): Promise<DriveAnswer<unknown>>
  /** 0 for a folder. */
  remove(path: string, version: Version): Promise<DriveAnswer<unknown>>
}

export interface ProS3Drive extends Drive {
  dirty(): boolean
  flush(): Promise<void>
}

/** In one folder. Past this a listing is too long to find anything in. */
export const MOST_LISTED = 10_000
/** Requests for one folder, as a page may have little or nothing in it. */
const MOST_PAGES = 30

const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/'

export function s3Drive(
  { name, writable, configure }: { name: string; writable: boolean; configure?: () => void },
  { api, onFailure, onGone }: { api: S3Api; onFailure: (message: string) => void; onGone: () => void },
): ProS3Drive {
  const held = new Map<string, DriveNode>()
  const listeners = new Set<() => void>()
  const emit = () => listeners.forEach((fn) => fn())
  let trouble: string | null = null
  /** Counts changes made here, so that a listing begun before one is not taken for what is there after it. */
  let changes = 0
  const pending = new Set<Promise<unknown>>()
  let failures = 0
  let lastFailure = ''
  const opening = new Map<string, Promise<Opened>>()

  const forget = (path: string) => {
    for (const p of [...held.keys()]) if (p === path || p.startsWith(`${path}/`)) held.delete(p)
  }
  const failed = (answer: { status: number; message: string }) => {
    if (answer.status === 404) onGone()
    return answer.message
  }

  async function fetchFolder(path: string): Promise<{ ok: true; nodes: DriveNode[]; note?: string } | { ok: false; message: string }> {
    const nodes = new Map<string, DriveNode>()
    let skipped = 0
    let hidden = 0
    let pages = 0
    let token: string | null = null
    do {
      const answer: DriveAnswer<DriveListing> = await api.list(path, token)
      if (!answer.ok) return { ok: false, message: failed(answer) }
      for (const n of answer.value.nodes) {
        // A bucket can have `a` and `a/b`, and not on the same page. The folder is shown, as it is what a save there finds.
        const was = nodes.get(n.path)
        if (was) hidden += 1
        if (was?.kind !== 'dir') nodes.set(n.path, n)
      }
      skipped += answer.value.skipped
      token = answer.value.next
    } while (token && nodes.size + skipped + hidden < MOST_LISTED && ++pages < MOST_PAGES)
    const notes = [
      token && `only the first ${nodes.size.toLocaleString()} are shown`,
      skipped && `${skipped.toLocaleString()} left out, as their names cannot be shown here`,
      hidden && `${hidden.toLocaleString()} left out, as a folder has the same name`,
    ].filter(Boolean)
    return { ok: true, nodes: [...nodes.values()], ...(notes.length ? { note: notes.join('; ') } : {}) }
  }

  async function openFolder(path: string): Promise<Opened> {
    let answer
    let before
    let tries = 0
    do {
      before = changes
      answer = await fetchFolder(path)
    } while (before !== changes && ++tries < 3)
    if (!answer.ok) {
      trouble = answer.message
      emit()
      return { problem: answer.message }
    }
    trouble = null
    const there = new Set(answer.nodes.map((n) => n.path))
    for (const p of [...held.keys()]) if (parentOf(p) === path && !there.has(p)) forget(p)
    for (const n of answer.nodes) {
      const was = held.get(n.path)
      if (was?.kind === n.kind && was.version === n.version) continue
      if (was && was.kind !== n.kind) forget(n.path)
      // Opened before, and changed since: the old text keeps its old version until it is opened again.
      held.set(n.path, was?.kind === 'text' && was.content !== undefined ? { ...was, size: n.size, modified: n.modified } : n)
    }
    emit()
    return answer.note ? { note: answer.note } : {}
  }

  /** Make a change, then `after`, before anybody is told that it was made. */
  function change(send: () => Promise<DriveAnswer<unknown>>, after: (node: DriveNode | undefined) => void | Promise<unknown>): Promise<DriveResult> {
    const run = (async (): Promise<DriveResult> => {
      const answer = await send()
      if (answer.ok) {
        changes += 1
        const { node } = answer.value as { node?: DriveNode }
        await after(node)
        emit()
        return { ok: true, version: node?.version ?? 0 }
      }
      failures += 1
      lastFailure = answer.message
      const conflict: DriveConflict | undefined = answer.conflict
      return conflict ? { ok: false, conflict } : { ok: false, message: failed(answer) }
    })()
    pending.add(run)
    return run.finally(() => pending.delete(run))
  }

  return {
    name: `the drive "${name}"`,
    writable,
    configure,
    problem: () => trouble,
    nodes: () => held.values(),
    subscribe: (fn) => {
      listeners.add(fn)
      return () => void listeners.delete(fn)
    },
    write: (path, content, version) =>
      change(
        () => api.write(path, content, version),
        (node) => void (node && held.set(path, { ...node, content })),
      ),
    mkdir: (path) =>
      change(
        () => api.mkdir(path),
        (node) => void (node && held.set(path, node)),
      ),
    rename: (path, to) =>
      change(
        () => api.rename(path, to),
        () => {
          forget(path)
          return openFolder(parentOf(path))
        },
      ),
    remove: (path, version) =>
      change(
        () => api.remove(path, held.get(path)?.kind === 'text' ? version : 0),
        () => forget(path),
      ),
    report: onFailure,
    lazy: {
      // Two windows on one folder ask once.
      open: (path) => {
        let run = opening.get(path)
        if (!run) {
          run = openFolder(path).finally(() => opening.delete(path))
          opening.set(path, run)
        }
        return run
      },
      load: async (path) => {
        const before = changes
        const listed = held.has(path)
        const answer = await api.read(path)
        if (answer.ok) {
          // Deleted while it was being read.
          if (listed && !held.has(path)) return { ok: false, message: 'That is no longer on this drive.' }
          // A save that overtook this has the newer text.
          if (before === changes || held.get(path)?.content === undefined) held.set(path, answer.value.node)
          emit()
          return { ok: true }
        }
        return { ok: false, message: answer.message, ...(answer.status === 413 || answer.status === 415 ? { download: true } : {}) }
      },
      download: (path) => {
        const a = document.createElement('a')
        a.href = api.downloadUrl(path)
        a.download = ''
        document.body.appendChild(a)
        a.click()
        a.remove()
      },
    },
    dirty: () => pending.size > 0,
    flush: async () => {
      if (!pending.size) return
      const before = failures
      while (pending.size) await Promise.allSettled(pending)
      if (failures > before) throw new Error(`A change to the drive "${name}" was not made. ${lastFailure}`)
    },
  }
}

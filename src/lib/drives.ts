/**
 * Drives that are on a server and not on the user's disk, as the shared code
 * sees them: folders in the root, each a `Drive`.
 *
 * The desktop edition has no server and never mounts one, so nothing here is
 * on. The Pro edition mounts the organisation's shared drive at `/shared`
 * (`lib/sharedDrive.ts`) and S3 buckets beside it (`pro/s3Drive.ts`), and the
 * filesystem shows what they hold beside the user's own files (`store/fs.ts`).
 *
 * Kept as a seam rather than imported from `pro/` for `lib/session.ts`'s
 * reason. Imports nothing, on purpose: `pro/main.tsx` mounts drives before any
 * store is evaluated.
 *
 * Unlike the user's own disk, a change here is not made until the server has
 * made it: someone else may have got there first. So every change is a promise
 * and nothing is shown early, which leaves nothing to take back.
 */

/**
 * Which version of a file this is: a number on the shared drive, and whatever
 * the storage server calls it in a bucket. 0 is no file at all.
 */
export type Version = number | string

export interface DriveNode {
  /** Within the drive: `/Reports/q3.txt`. */
  path: string
  kind: 'dir' | 'text'
  /** Missing from a file that has only been listed (`Drive.load`). Always the text of `version`. */
  content?: string
  /** In bytes, where the content may be missing. */
  size?: number
  /** Changes with every change. A write names the one it was based on. */
  version: Version
  /** Who last changed it, where that is known. */
  by?: string
  modified: number
}

/** What is there instead of what a change expected; version 0 is nothing. */
export interface DriveConflict {
  version: Version
  by: string | null
  /** A folder cannot be written over, whatever version is named. */
  kind: 'dir' | 'text' | null
}

export type DriveResult =
  | { ok: true; version: Version }
  | { ok: false; conflict: DriveConflict }
  | { ok: false; conflict?: undefined; message: string }

/** A folder that was opened: why it could not be, and what to know about what is shown. */
export interface Opened {
  problem?: string
  note?: string
}

export interface Drive {
  /** In the middle of a sentence: `the shared drive`. */
  name: string
  writable: boolean
  /** Why what is shown may be out of date, or null when it is not. */
  problem(): string | null
  nodes(): Iterable<DriveNode>
  subscribe(fn: () => void): () => void
  /** `version` is the one the new text was based on, 0 for a new file. */
  write(path: string, content: string, version: Version): Promise<DriveResult>
  mkdir(path: string): Promise<DriveResult>
  rename(path: string, name: string): Promise<DriveResult>
  /** `version` is the newest the user could see in there. */
  remove(path: string, version: Version): Promise<DriveResult>
  /** Tell the user about a change nobody was waiting for. */
  report(message: string): void
  /** Open its settings, where they are the user's own. */
  configure?: () => void
  /**
   * Only for a drive too large to hold: what is in a folder is fetched when it
   * is opened, and a file's text when it is. Without this, `nodes` is all of it.
   */
  lazy?: {
    open(path: string): Promise<Opened>
    /** `download` when the reason is that it is not text, or too long to open. */
    load(path: string): Promise<{ ok: true } | { ok: false; message: string; download?: boolean }>
    /** Hand the file to the browser as it is. */
    download(path: string): void
  }
}

/** By root: `/shared`. */
const mounts = new Map<string, { drive: Drive; unsubscribe: () => void }>()
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((fn) => fn())

/** Show a drive at `root`, in place of any there, or with null take it away. */
export function mountDrive(root: string, drive: Drive | null) {
  const was = mounts.get(root)
  if (!was && !drive) return
  was?.unsubscribe()
  if (drive) mounts.set(root, { drive, unsubscribe: drive.subscribe(emit) })
  else mounts.delete(root)
  emit()
}

export const driveRoots = (): string[] => [...mounts.keys()]
export const getDrive = (root: string): Drive | null => mounts.get(root)?.drive ?? null

/** `/files` for anything in the drive there, and for the drive itself; null for what is the user's own. */
export function rootOf(path: string): string | null {
  const end = path.indexOf('/', 1)
  const root = end < 0 ? path : path.slice(0, end)
  return mounts.has(root) ? root : null
}

/** The drive a path is on, and where on it. */
export function driveAt(path: string): { root: string; drive: Drive; inside: string } | null {
  const root = rootOf(path)
  return root === null ? null : { root, drive: mounts.get(root)!.drive, inside: path.slice(root.length) || '/' }
}

export const cannotChange = (drive: Drive) => `You can read ${drive.name}, but not change it.`

/** How a user adds a drive of their own, where they may: Pro's, and null without it. */
let add: (() => void) | null = null
export const addDrive = {
  get: () => add,
  set: (fn: (() => void) | null) => void (add = fn),
}

/** Called when a drive is mounted or changes -- at once, if there already is one. */
export function onDrives(fn: () => void) {
  listeners.add(fn)
  if (mounts.size) fn()
}

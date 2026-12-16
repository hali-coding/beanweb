/**
 * The organisation's shared drive, as the shared code sees it.
 *
 * The desktop edition has no server and never mounts one, so nothing here is
 * on. The Pro edition does at boot (`pro/sharedDrive.ts`, from `pro/main.tsx`)
 * for a user whose policy allows it, and the filesystem shows what it holds
 * under `SHARED_ROOT` beside the user's own files (`store/fs.ts`).
 *
 * Kept as a seam rather than imported from `pro/` for `lib/session.ts`'s
 * reason. Imports nothing, on purpose: `pro/main.tsx` mounts the drive before
 * any store is evaluated.
 *
 * Unlike the user's own disk, a change here is not made until the server has
 * made it: someone else may have got there first. So every change is a promise
 * and nothing is shown early, which leaves nothing to take back.
 */

export const SHARED_ROOT = '/shared'

/** A path on the desktop is on the shared drive. Only means it while one is mounted. */
export const onSharedPath = (path: string) => path === SHARED_ROOT || path.startsWith(`${SHARED_ROOT}/`)

export interface SharedNode {
  /** Within the drive: `/Reports/q3.txt`. */
  path: string
  kind: 'dir' | 'text'
  content?: string
  /** Goes up with every change. A write names the one it was based on. */
  version: number
  /** Who last changed it. */
  by: string
  modified: number
}

/** What is there instead of what a change expected; version 0 is nothing. */
export interface SharedConflict {
  version: number
  by: string | null
  /** A folder cannot be written over, whatever version is named. */
  kind: 'dir' | 'text' | null
}

export type SharedResult =
  | { ok: true; version: number }
  | { ok: false; conflict: SharedConflict }
  | { ok: false; conflict?: undefined; message: string }

export interface SharedDrive {
  writable: boolean
  /** Why what is shown may be out of date, or null when it is not. */
  problem(): string | null
  nodes(): Iterable<SharedNode>
  subscribe(fn: () => void): () => void
  /** `version` is the one the new text was based on, 0 for a new file. */
  write(path: string, content: string, version: number): Promise<SharedResult>
  mkdir(path: string): Promise<SharedResult>
  rename(path: string, name: string): Promise<SharedResult>
  /** `version` is the newest the user could see in there. */
  remove(path: string, version: number): Promise<SharedResult>
  /** Tell the user about a change nobody was waiting for. */
  report(message: string): void
}

let drive: SharedDrive | null = null
let unsubscribe: (() => void) | undefined
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((fn) => fn())

export function setSharedDrive(next: SharedDrive | null) {
  unsubscribe?.()
  drive = next
  unsubscribe = next?.subscribe(emit)
  emit()
}

export function getSharedDrive(): SharedDrive | null {
  return drive
}

/** Called when a drive is mounted or changes -- at once, if one already is. */
export function onSharedDrive(fn: () => void) {
  listeners.add(fn)
  if (drive) fn()
}

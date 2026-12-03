import { kv } from '@/lib/storage'

/**
 * Signing out, as the shell sees it.
 *
 * The desktop edition has no session and never installs a handler, so
 * `canSignOut()` is false and *Log Out* is never offered. The Pro edition
 * installs one at boot (`pro/main.tsx`) that ends the session on the server
 * and reloads the page -- one page load is one user, so a reload is the only
 * honest way to get every store back to empty.
 *
 * Kept as a seam rather than imported from `pro/` so the shell, which both
 * editions share, carries no Pro code into the desktop bundle.
 */
let handler: (() => Promise<void>) | null = null

export function setSignOutHandler(fn: (() => Promise<void>) | null) {
  handler = fn
}

export function canSignOut(): boolean {
  return handler !== null
}

/**
 * Write everything still pending before the session ends. Rejects with the
 * reason when that is not possible -- the network, another session's newer
 * write, a session already over -- and then it is the user's call whether to
 * sign out anyway: the shell asks (`shell/Shutdown.tsx`). Refusing outright
 * would protect nothing once the edits cannot be saved at all, and would leave
 * a session open on a machine someone is walking away from.
 */
export function saveBeforeSignOut(): Promise<void> {
  return kv.flush()
}

/** End the session. Does not return when it works: the page reloads. */
export async function endSession(): Promise<void> {
  await handler?.()
}

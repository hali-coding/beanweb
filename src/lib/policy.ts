/**
 * What the signed-in user may do on this desktop, and who they are.
 *
 * The desktop edition never sets one, so everything here defaults to "all of
 * it" and nobody: a single-user desktop has no one to restrict. The Pro edition
 * installs the policy the server resolved from the user's groups, before any
 * app module is imported (`pro/main.tsx`), and it does not change for the life
 * of the page -- signing out reloads.
 *
 * **This is the user interface of a policy, not its enforcement.** Every app is
 * code already in the browser, and anyone with devtools can launch one the
 * menu does not list. What must hold is held by the server: it serves only the
 * session's own records, refuses a package payload when installs are off, and
 * checks the user's role on every admin call. Hiding an app is for a kiosk that
 * should look like it has three apps on it, not a lock.
 */

import { isPro } from '@/lib/edition'

export interface PolicyUser {
  /** Login name -- what `whoami` prints. */
  name: string
  displayName: string
  groups: string[]
  admin: boolean
  /** What their roles let them do on the server (proserver/roles.mjs). */
  capabilities: string[]
}

export interface Policy {
  user: PolicyUser | null
  /** App ids that may be registered, or `'*'` for every one. */
  apps: '*' | string[]
  /** Never registered, whatever `apps` says. */
  deny: string[]
  /** May install and remove packages in Coffee Shop. */
  allowInstall: boolean
  allowFactoryReset: boolean
  /** May Restart and Shut Down. Logging out is always allowed. */
  allowShutdown: boolean
  /** Replaces the user's own *Launch at Startup* list when set. */
  startup: string[] | null
  /** False: nothing this session writes outlives the page. */
  persist: boolean
  /** The organisation's shared drive. The desktop edition has none. */
  sharedDrive: 'none' | 'read' | 'write'
  /** A Linux container on the server (BeanContainer). The desktop edition has none. */
  allowContainer: boolean
  /** S3 buckets as drives: whether there are any here, and whether the user may add their own. */
  drives: boolean
  allowOwnDrives: boolean
}

export const OPEN_POLICY: Policy = {
  user: null,
  apps: '*',
  deny: [],
  allowInstall: true,
  allowFactoryReset: true,
  allowShutdown: true,
  startup: null,
  persist: true,
  sharedDrive: 'none',
  allowContainer: false,
  drives: false,
  allowOwnDrives: false,
}

let current: Policy = OPEN_POLICY

export function setPolicy(next: Policy) {
  current = next
}

export function getPolicy(): Policy {
  return current
}

/**
 * Whether an app may join the registry at all. Checked once, in `registerApp`,
 * so a refused app simply does not exist: the Be menu, the desktop icons,
 * Tracker, the startup list and `appForFile` all already cope with an id that
 * does not resolve, and none of them needs a check of its own.
 *
 * Hidden apps are helpers launched by id from an app that *was* allowed -- the
 * BASIC screen, About, the package help -- and are never refused, or allowing
 * BASIC would hand out an editor with nowhere to run its programs.
 */
export function appAllowed(id: string, hidden = false): boolean {
  if (current.deny.includes(id)) return false
  if (hidden) return true
  return current.apps === '*' || current.apps.includes(id)
}

/** Whether the user holds a role with this capability. Never in the desktop edition. */
export function can(capability: string): boolean {
  return current.user?.capabilities.includes(capability) ?? false
}

/** Where this session's disk lives, as About and Preferences put it. */
export function volumeLocation(): string {
  if (!current.persist) return 'in memory, not saved'
  return isPro ? 'on the server' : 'in localStorage'
}

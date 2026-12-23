import { widest } from './shared.mjs'

/** BeanContainer's app id. Here, as containers.mjs is not in every build. */
export const CONTAINER_APP = 'beancontainer'

/**
 * What a user may do: the configured defaults, widened by every group they are
 * in. A pure function, so the rule is tested without a database.
 *
 * **Union, never intersection.** An app is allowed if the defaults or any of
 * the user's groups allow it, and a switch is on if any of them turns it on.
 * Adding someone to a group can therefore only ever give them more -- the
 * property that makes groups safe to hand out. The defaults are the floor: a
 * company that wants a three-app kiosk sets `DEFAULT_APPS` to those three and
 * widens it for staff with a group, not the other way round.
 *
 * `startup` is the one field that cannot be unioned -- two groups can each fix
 * a different first screen -- so the group policy with the lowest `priority`
 * that sets one wins, ties broken by group name so the answer is stable.
 *
 * `sharedDrive` is a ladder rather than a switch -- none, read, write -- and
 * the highest rung any of them grants is the one that holds. `shared: false`
 * is a session that never gets it whatever the policies say: a guest button is
 * open to whoever finds the page, and these are the organisation's files.
 *
 * `allowContainer` is a switch like the others, off by default, and brings the
 * app itself with it: `apps` being every app does not turn it on, and a list
 * without it does not hide it. `containers: false` is a server that has none, or
 * a session with nobody behind it to have one.
 *
 * Admins get everything; the client still hides what an admin chooses to.
 */

export function resolvePolicy({ defaults, groupPolicies = [], admin = false, persist = true, shared = true, containers = false }) {
  if (admin) {
    return {
      apps: '*',
      allowInstall: true,
      allowFactoryReset: true,
      allowShutdown: true,
      startup: defaults.startup ?? null,
      persist,
      sharedDrive: shared ? 'write' : 'none',
      allowContainer: containers,
    }
  }

  let apps = defaults.apps === '*' ? '*' : new Set(defaults.apps)
  let { allowInstall, allowFactoryReset, allowShutdown } = defaults
  let allowContainer = defaults.allowContainer ?? false
  let startup = defaults.startup ?? null
  let startupRank = null
  let sharedDrive = defaults.sharedDrive ?? 'none'

  const ordered = [...groupPolicies].sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name))
  for (const p of ordered) {
    if (apps !== '*') {
      if (p.apps === null) apps = '*'
      else for (const id of p.apps) apps.add(id)
    }
    allowInstall ||= p.allowInstall
    allowFactoryReset ||= p.allowFactoryReset
    allowShutdown ||= p.allowShutdown
    allowContainer ||= p.allowContainer ?? false
    sharedDrive = widest(sharedDrive, p.sharedDrive ?? 'none')
    if (p.startup !== null && startupRank === null) {
      startup = p.startup
      startupRank = p.priority
    }
  }

  allowContainer &&= containers
  if (allowContainer && apps !== '*') apps.add(CONTAINER_APP)

  return {
    apps: apps === '*' ? '*' : [...apps].sort(),
    allowInstall,
    allowFactoryReset,
    allowShutdown,
    startup,
    persist,
    sharedDrive: shared ? sharedDrive : 'none',
    allowContainer,
  }
}

/** Whether a user is an admin by configuration or by grant. */
export function isAdmin({ config, user, groups }) {
  if (user.is_admin) return true
  if (config.admin.subjects.includes(`${user.provider}:${user.subject}`)) return true
  return groups.some((g) => config.admin.groups.includes(g))
}

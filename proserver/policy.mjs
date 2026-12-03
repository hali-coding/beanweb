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
 * Admins get everything; the client still hides what an admin chooses to.
 */

export function resolvePolicy({ defaults, groupPolicies = [], admin = false, persist = true }) {
  if (admin) {
    return {
      apps: '*',
      allowInstall: true,
      allowFactoryReset: true,
      allowShutdown: true,
      startup: defaults.startup ?? null,
      persist,
    }
  }

  let apps = defaults.apps === '*' ? '*' : new Set(defaults.apps)
  let { allowInstall, allowFactoryReset, allowShutdown } = defaults
  let startup = defaults.startup ?? null
  let startupRank = null

  const ordered = [...groupPolicies].sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name))
  for (const p of ordered) {
    if (apps !== '*') {
      if (p.apps === null) apps = '*'
      else for (const id of p.apps) apps.add(id)
    }
    allowInstall ||= p.allowInstall
    allowFactoryReset ||= p.allowFactoryReset
    allowShutdown ||= p.allowShutdown
    if (p.startup !== null && startupRank === null) {
      startup = p.startup
      startupRank = p.priority
    }
  }

  return {
    apps: apps === '*' ? '*' : [...apps].sort(),
    allowInstall,
    allowFactoryReset,
    allowShutdown,
    startup,
    persist,
  }
}

/** Whether a user is an admin by configuration or by grant. */
export function isAdmin({ config, user, groups }) {
  if (user.is_admin) return true
  if (config.admin.subjects.includes(`${user.provider}:${user.subject}`)) return true
  return groups.some((g) => config.admin.groups.includes(g))
}

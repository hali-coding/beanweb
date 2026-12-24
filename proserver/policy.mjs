import { widest } from './shared.mjs'

/** BeanContainer's app id. Here, as containers.mjs is not in every build. */
export const CONTAINER_APP = 'beancontainer'
/** The Organization window's. */
export const ORGANIZATION_APP = 'organization'

/**
 * What a user may do: everyone's policy, widened by every group they are in. A pure function, so the rule is tested without a database.
 *
 * **Union, never intersection.** An app is allowed if the defaults or any of
 * the user's groups allow it, and a switch is on if any of them turns it on.
 * Adding someone to a group can therefore only ever give them more -- the
 * property that makes groups safe to hand out. The defaults are the floor: a
 * company that wants a three-app kiosk gives everyone those three and widens it
 * for staff with a group, not the other way round.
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
 * `unrestricted` is a role that gets everything (`desktop.unrestricted`), and
 * `organization` one that has something to do in that window, which its app then
 * comes with: no policy should be able to hide the way to mend a policy.
 */

export function resolvePolicy({ defaults, groupPolicies = [], unrestricted = false, organization = false, persist = true, shared = true, containers = false }) {
  if (unrestricted) {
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

  let apps = defaults.apps === null ? '*' : new Set(defaults.apps)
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
  if (organization && apps !== '*') apps.add(ORGANIZATION_APP)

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

const SWITCHES = ['allowInstall', 'allowFactoryReset', 'allowShutdown', 'allowContainer']

/**
 * Who grants what, for the Organization window: under each permission, the
 * names of the policies that give it, with null for everyone's.
 */
export function explainPolicy({ defaults, groupPolicies = [] }) {
  const all = [{ ...defaults, name: null }, ...groupPolicies]
  const names = (test) => all.filter(test).map((p) => p.name)
  const listed = [...new Set(all.flatMap((p) => p.apps ?? []))].sort()
  return {
    everyApp: names((p) => p.apps === null),
    apps: Object.fromEntries(listed.map((id) => [id, names((p) => p.apps?.includes(id))])),
    ...Object.fromEntries(SWITCHES.map((k) => [k, names((p) => p[k])])),
    sharedRead: names((p) => p.sharedDrive === 'read'),
    sharedWrite: names((p) => p.sharedDrive === 'write'),
    startup: names((p) => p.startup !== null),
  }
}

/**
 * What a new policy would add that `own`, the policy of whoever is setting it,
 * does not have: in words, or null. What `before` gave already may stay.
 */
export function overreach(next, before, own) {
  // A `before` of null is a group with no policy yet; its `apps` of null is every app.
  if (own.apps !== '*' && before?.apps !== null) {
    if (next.apps === null) return 'every app'
    const extra = next.apps.find((id) => !before?.apps.includes(id) && !own.apps.includes(id))
    if (extra) return extra
  }
  const words = { allowInstall: 'installing', allowFactoryReset: 'factory reset', allowShutdown: 'shutdown', allowContainer: 'BeanContainer' }
  for (const k of SWITCHES) if (next[k] && !before?.[k] && !own[k]) return words[k]
  const most = widest(own.sharedDrive, before?.sharedDrive ?? 'none')
  return widest(next.sharedDrive, most) === most ? null : 'the shared drive'
}

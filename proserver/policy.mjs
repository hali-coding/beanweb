import { SHARED_ACCESS, widest } from './shared.mjs'

/** BeanContainer's app id. Here, as containers.mjs is not in every build. */
export const CONTAINER_APP = 'beancontainer'
/** The Organization window's. */
export const ORGANIZATION_APP = 'organization'

/**
 * What a user may do. Pure functions, so the rules are tested without a database.
 *
 * A policy is a name and some of these settings. **Everyone's has all of them
 * and is what a person gets. A policy given to one of their groups decides the
 * settings it has in place of Everyone's, and leaves the rest alone**, so it can
 * take away as well as give. Where several of a person's policies decide the
 * same setting, the most generous one holds: which of them that is does not
 * depend on an order anyone has to look after.
 *
 *   apps               '*', or a list of app ids
 *   allowInstall       packages from Coffee Shop
 *   allowFactoryReset
 *   allowShutdown
 *   allowOwnDrives     add S3 drives of their own
 *   sharedDrive        none, read or write
 *   startup            'own', their own list, or the ids that open at login
 *
 * Two lists of what opens at login are both opened, and either beats 'own'.
 *
 * What comes with a role is in no policy: a shell (`container.use`), and the
 * Organization window, or a policy could hide the way to mend it.
 */
const SWITCHES = ['allowInstall', 'allowFactoryReset', 'allowShutdown', 'allowOwnDrives']
export const SETTINGS = ['apps', ...SWITCHES, 'sharedDrive', 'startup']

/** Everyone's on a new server. Migrations 009 and 011 have it too. */
export const OPEN = { apps: '*', allowInstall: true, allowFactoryReset: true, allowShutdown: true, allowOwnDrives: true, sharedDrive: 'write', startup: 'own' }
/** For a setting Everyone's somehow lacks. */
const CLOSED = { apps: [], allowInstall: false, allowFactoryReset: false, allowShutdown: false, allowOwnDrives: false, sharedDrive: 'none', startup: 'own' }

const union = (lists) => [...new Set(lists.flat())]
const most = {
  apps: (values) => (values.includes('*') ? '*' : union(values).sort()),
  sharedDrive: (values) => values.reduce(widest),
  startup: (values) => (values.some(Array.isArray) ? union(values.filter(Array.isArray)) : 'own'),
  ...Object.fromEntries(SWITCHES.map((k) => [k, (values) => values.includes(true)])),
}

/** The policies that decide `key`, as [name, value]. */
function deciding(key, everyone, policies) {
  const set = policies.filter((p) => p.settings[key] !== undefined).sort((a, b) => a.name.localeCompare(b.name))
  return set.length ? set.map((p) => [p.name, p.settings[key]]) : [[everyone.name, everyone.settings[key] ?? CLOSED[key]]]
}

/**
 * `unrestricted` is a role that gets everything (`desktop.unrestricted`).
 * `shared: false` is a session that never gets the shared drive: a guest button
 * is open to whoever finds the page, and these are the organisation's files.
 * `drives` is whether this session can have S3 drives at all.
 */
export function resolvePolicy({ everyone, policies = [], unrestricted = false, organization = false, persist = true, shared = true, drives = false, container = false }) {
  const decided = Object.fromEntries(
    SETTINGS.map((key) => [key, most[key](deciding(key, everyone, policies).map(([, value]) => value))]),
  )
  const all = unrestricted ? { ...OPEN, startup: everyone.settings.startup ?? 'own' } : decided
  return {
    ...all,
    apps: all.apps === '*' ? '*' : union([all.apps, container ? CONTAINER_APP : [], organization ? ORGANIZATION_APP : []]).sort(),
    startup: all.startup === 'own' ? null : all.startup,
    sharedDrive: shared ? all.sharedDrive : 'none',
    drives,
    allowOwnDrives: drives && all.allowOwnDrives,
    persist,
    allowContainer: container,
  }
}

/** Under each setting, the names of the policies it comes from; for apps, under each app or '*'. */
export function explainPolicy({ everyone, policies = [] }) {
  const from = {}
  for (const key of SETTINGS) {
    const set = deciding(key, everyone, policies)
    const value = most[key](set.map(([, v]) => v))
    const names = (test) => set.filter(([, v]) => test(v)).map(([name]) => name)
    if (key === 'apps') {
      from.apps = Object.fromEntries((value === '*' ? ['*'] : value).map((id) => [id, names((v) => v.includes(id))]))
    } else if (key === 'startup') from.startup = names((v) => Array.isArray(v) === Array.isArray(value))
    else from[key] = names((v) => v === value)
  }
  return from
}

/**
 * What changing a policy's settings from `before` to `next` would give that
 * `own`, the policy of whoever is doing it, does not have: in words, or null.
 * What `before` gave already may stay. A setting no longer decided falls back to
 * Everyone's, so lifting a restriction is giving too; giving a group a policy is
 * from nothing to all of it, and taking it away the reverse.
 */
export function overreach(next, before, everyone, own) {
  const to = (key) => next[key] ?? (before[key] === undefined ? undefined : everyone[key])
  const apps = to('apps')
  if (apps !== undefined && own.apps !== '*' && before.apps !== '*') {
    if (apps === '*') return 'every app'
    const extra = apps.find((id) => !before.apps?.includes(id) && !own.apps.includes(id))
    if (extra) return extra
  }
  const words = { allowInstall: 'installing', allowFactoryReset: 'factory reset', allowShutdown: 'shutdown', allowOwnDrives: 'drives of their own' }
  for (const k of SWITCHES) if (to(k) && !before[k] && !own[k]) return words[k]
  const limit = widest(own.sharedDrive, before.sharedDrive ?? 'none')
  return SHARED_ACCESS.indexOf(to('sharedDrive') ?? 'none') > SHARED_ACCESS.indexOf(limit) ? 'the shared drive' : null
}

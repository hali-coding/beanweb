import { create } from 'zustand'
import { can } from '@/lib/policy'
import { BASE_URL, parseWrites, type DriveForm, type DriveSettings } from './api'

/**
 * The organisation, as the Organization window sees it: the client for
 * `/api/pro/admin`, one copy of the directory for every window open on it, and
 * the few rules they share. No React here.
 *
 * What a person may do is decided by the server (proserver/directory.mjs). The
 * rules below only keep a button from being offered that would be refused.
 *
 * Nothing here is asked on a timer: each request counts as the session being
 * used, and an Administrator's is the last one that should never go idle.
 */

export interface Settings {
  apps: '*' | string[]
  allowInstall: boolean
  allowFactoryReset: boolean
  allowShutdown: boolean
  sharedDrive: 'none' | 'read' | 'write'
  /** May add S3 buckets of their own. */
  allowOwnDrives: boolean
  /** `own` leaves people their own list. */
  startup: 'own' | string[]
}

export interface OrgPolicy {
  id: number
  name: string
  description: string
  /** The one everybody has. It decides every setting, and any other only those it has. */
  everyone: boolean
  settings: Partial<Settings>
  /** Ids of the groups it is given to. */
  groups: number[]
}

export interface Membership {
  id: number
  name: string
  /** `idp` came with the sign-in; `local` was given here. */
  sources: ('idp' | 'local')[]
  roles: string[]
}

export interface OrgUser {
  id: number
  provider: string
  subject: string
  username: string
  displayName: string
  email: string | null
  disabled: boolean
  createdAt: string
  lastLogin: string | null
  sessions: number
  /** Held directly; a group's are on the membership. */
  roles: string[]
  groups: Membership[]
  /** Only for a name and password kept on this server. */
  account: { failures: number; locked: boolean } | null
}

export interface OrgGroup {
  id: number
  name: string
  description: string
  members: number
  roles: string[]
}

export interface OrgRole {
  id: string
  name: string
  description: string
  capabilities: string[]
  builtIn: boolean
}

export interface OrgProvider {
  id: string
  kind: 'oidc' | 'local' | 'anonymous'
  label: string
  domains: string[]
  requireGroups: string[]
  issuer?: string
  groupsClaim?: string
  minPassword?: number
  maxAttempts?: number
  lockMinutes?: number
  persist?: boolean
}

/** A BeanContainer that is running. Memory here is in MB. */
export interface OrgContainer {
  key: string
  /** Null for one left behind by somebody deleted. */
  user: number | null
  windows: number
  /** When the last window on it closed, in milliseconds; null while one is open. */
  idleSince: number | null
  /** Minutes it runs unattended; null until it is stopped. */
  keep: number | null
  started: string
  memory: number
}

export interface ContainerLimits {
  memory: number
  running: number
}

export interface OrgContainers {
  running: OrgContainer[]
  limits: ContainerLimits
  /** The server's own, which hold where nothing else is set. */
  defaults: ContainerLimits
  /** What there is for all of them, if the server knows. */
  ceiling: number | null
}

export type DriveAccess = 'none' | 'read' | 'write'
export interface DriveSharing {
  everyone: DriveAccess
  groups: { id: number; access: 'read' | 'write' }[]
}

/** An organisation's drive, with everything but its keys. */
export interface OrgDrive extends DriveSettings, DriveSharing {
  id: string
  owner: null
  keyHint: string | null
  safeWrites: boolean
}

/** Somebody's own: that it is there, and where it goes. */
export interface PersonalDrive {
  id: string
  owner: number
  name: string
  endpoint: string
}

export interface AuditEntry {
  id: number
  at: string
  actor: string
  action: string
  target: string
  detail: Record<string, unknown> | null
}

export interface Effective {
  policy: Omit<Settings, 'startup'> & { startup: string[] | null; allowContainer: boolean }
  capabilities: string[]
  unrestricted: boolean
  /** Theirs besides Everyone's, and the groups each comes through. */
  policies: { name: string; groups: string[] }[]
  /** Under each setting, the names of the policies that decide it; for apps, under each app or `*`. */
  from: Record<Exclude<keyof Settings, 'apps'>, string[]> & { apps: Record<string, string[]> }
}

/* --- the server ------------------------------------------------------------ */

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${BASE_URL}/admin${path}`, {
      method,
      credentials: 'same-origin',
      headers: { 'X-BeanWeb': '1', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  } catch {
    throw new Error('The BeanWeb server could not be reached.')
  }
  const answer = (await res.json().catch(() => null)) as (T & { error?: unknown }) | null
  if (res.status === 401) throw new Error('Your session has ended. Log in again to keep working.')
  if (!res.ok || !answer) {
    throw new Error(typeof answer?.error === 'string' ? answer.error : `The BeanWeb server said ${res.status}.`)
  }
  return answer
}

const send = async (method: string, path: string, body?: unknown) => void (await call(method, path, body))
export type Holder = 'users' | 'groups'

export const orgApi = {
  createUser: (user: { provider: string; username: string; displayName: string; password: string; groups: number[] }) =>
    call<{ id: number }>('POST', '/users', user),
  setDisabled: (id: number, disabled: boolean) => send('PATCH', `/users/${id}`, { disabled }),
  renameUser: (id: number, displayName: string) => send('PATCH', `/users/${id}`, { displayName }),
  setPassword: (id: number, password: string) => send('PUT', `/users/${id}/password`, { password }),
  unlock: (id: number) => send('POST', `/users/${id}/unlock`),
  signOut: (id: number) => send('POST', `/users/${id}/signout`),
  deleteUser: (id: number) => send('DELETE', `/users/${id}`),
  effective: (id: number) => call<Effective>('GET', `/users/${id}/effective`),
  createGroup: (group: { name: string; description: string }) => call<{ id: number }>('POST', '/groups', group),
  describeGroup: (id: number, description: string) => send('PATCH', `/groups/${id}`, { description }),
  deleteGroup: (id: number) => send('DELETE', `/groups/${id}`),
  setMember: (group: number, user: number, on: boolean) => send(on ? 'PUT' : 'DELETE', `/groups/${group}/members/${user}`),
  setRole: (what: Holder, id: number, role: string, on: boolean) =>
    send(on ? 'PUT' : 'DELETE', `/${what}/${id}/roles/${encodeURIComponent(role)}`),
  createPolicy: (policy: { name: string; description: string }) => call<{ id: number }>('POST', '/policies', policy),
  /** `settings` is all of them: one left out is no longer decided there. */
  updatePolicy: (id: number, changes: Partial<Pick<OrgPolicy, 'name' | 'description' | 'settings'>>) =>
    send('PATCH', `/policies/${id}`, changes),
  deletePolicy: (id: number) => send('DELETE', `/policies/${id}`),
  setGroupPolicy: (group: number, policy: number, on: boolean) => send(on ? 'PUT' : 'DELETE', `/groups/${group}/policies/${policy}`),
  containers: () => call<OrgContainers>('GET', '/containers'),
  stopContainer: (key: string) => send('POST', `/containers/${key}/stop`),
  setContainerLimits: (limits: ContainerLimits) => send('PUT', '/containers/limits', limits),
  drives: async () => (await call<{ drives: (OrgDrive | PersonalDrive)[] }>('GET', '/drives')).drives,
  testDrive: async (drive: DriveForm & DriveSharing, id?: string) => parseWrites(await call('POST', '/drives/test', { ...drive, id })),
  saveDrive: async (drive: DriveForm & DriveSharing, id?: string) => parseWrites(await call(id ? 'PUT' : 'POST', id ? `/drives/${id}` : '/drives', drive)),
  deleteDrive: (id: string) => send('DELETE', `/drives/${id}`),
  audit: async (before?: number) =>
    (await call<{ entries: AuditEntry[] }>('GET', `/audit${before === undefined ? '' : `?before=${before}`}`)).entries,
}

/* --- one copy for every window ---------------------------------------------- */

interface OrgStore {
  loaded: boolean
  error: string | null
  /** Counts loads, for what is asked for separately and depends on all of it. */
  version: number
  /** The signed-in user's own id. */
  self: number
  users: OrgUser[]
  groups: OrgGroup[]
  roles: OrgRole[]
  /** Everyone's first. */
  policies: OrgPolicy[]
  providers: OrgProvider[]
  /** Whether this server has BeanContainer at all. */
  containers: boolean
  /** And S3 drives. */
  drives: boolean
  load: () => Promise<void>
}

const EMPTY = { loaded: false, error: null, version: 0, self: 0, users: [], groups: [], roles: [], policies: [], providers: [], containers: false, drives: false }

let latest = 0

export const useOrg = create<OrgStore>((set, get) => ({
  ...EMPTY,
  load: async () => {
    const mine = ++latest
    try {
      const [users, groups, roles, policies, providers] = await Promise.all([
        call<{ self: number; users: OrgUser[] }>('GET', '/users'),
        call<{ groups: OrgGroup[] }>('GET', '/groups'),
        call<{ roles: OrgRole[] }>('GET', '/roles'),
        call<{ policies: OrgPolicy[] }>('GET', '/policies'),
        call<{ providers: OrgProvider[]; containers: boolean; drives?: boolean }>('GET', '/providers'),
      ])
      // A slower answer to an earlier question is older news.
      if (mine !== latest) return
      set({
        loaded: true,
        error: null,
        version: get().version + 1,
        self: users.self,
        users: users.users,
        groups: groups.groups,
        roles: roles.roles,
        policies: policies.policies,
        providers: providers.providers,
        containers: providers.containers,
        drives: providers.drives === true,
      })
    } catch (e) {
      if (mine === latest) set({ error: (e as Error).message })
    }
  },
}))

/** For the tests: the store is a module singleton. */
export const resetOrg = () => useOrg.setState(EMPTY)

/* --- rules ------------------------------------------------------------------ */

/** A shell of one's own puts nobody above anyone: `PERSONAL` in proserver/roles.mjs. */
const PERSONAL = ['container.use']

/** Whether they manage something here, by a role of their own or a group's. A role not known is taken to. */
export const manages = (target: OrgUser | OrgGroup) => {
  const { roles } = useOrg.getState()
  return ('username' in target ? allRoles(target) : target.roles).some((id) => {
    const role = roles.find((r) => r.id === id)
    return !role || role.capabilities.some((cap) => !PERSONAL.includes(cap))
  })
}

/** Whether someone who `can` may change this person, or this group. */
export const mayChange = (target: OrgUser | OrgGroup, can: (cap: string) => boolean) => can('roles.manage') || !manages(target)

/** Whether they may say who is in it, or delete it: for a group with any role, that is handing one out. */
export const mayFill = (group: OrgGroup, can: (cap: string) => boolean) => can('roles.manage') || !group.roles.length

/** For a Picker: the groups they may put someone in, each with the roles that hands out. */
export const fillable = (groups: OrgGroup[], roles: OrgRole[]) =>
  groups
    .filter((g) => mayFill(g, can))
    .map((g) => ({ id: g.id, name: g.name, detail: g.description, gives: roleNames(g.roles, roles).join(', ') }))

export const roleNames = (ids: string[], roles: OrgRole[]) => ids.map((id) => roles.find((r) => r.id === id)?.name ?? id)

export const allRoles = (u: OrgUser) => [...new Set([...u.roles, ...u.groups.flatMap((g) => g.roles)])]

/** Everyone with a role, whichever way. A guest has none, even in a group that gives it. */
export const holdersOf = (role: string, users: OrgUser[], providers: OrgProvider[]) => {
  const guests = new Set(providers.filter((p) => p.kind === 'anonymous').map((p) => p.id))
  return users.filter((u) => !guests.has(u.provider) && (u.roles.includes(role) || u.groups.some((g) => g.roles.includes(role))))
}

/** Everyone a policy reaches. */
export const reachedBy = (policy: OrgPolicy, users: OrgUser[]) => {
  const given = new Set(policy.groups)
  return policy.everyone ? users : users.filter((u) => u.groups.some((g) => given.has(g.id)))
}

/** Ways of narrowing the list of users, besides searching it. */
export const FILTERS: Record<string, { label: string; test: (u: OrgUser) => boolean }> = {
  all: { label: 'All users', test: () => true },
  role: { label: 'With a role', test: (u) => allRoles(u).length > 0 },
  loose: { label: 'In no group', test: (u) => !u.groups.length },
  now: { label: 'Logged in now', test: (u) => u.sessions > 0 },
  never: { label: 'Never logged in', test: (u) => !u.lastLogin },
  locked: { label: 'Locked', test: (u) => !!u.account?.locked },
  disabled: { label: 'Disabled', test: (u) => u.disabled },
}

export function statusOf(u: OrgUser, providers: OrgProvider[]): string {
  if (u.disabled) return 'Disabled'
  const provider = providers.find((p) => p.id === u.provider)
  if (!provider) return 'Cannot log in'
  if (u.account?.locked) return 'Locked'
  if (provider.kind === 'local' && !u.account) return 'No account'
  return u.sessions ? 'Logged in' : ''
}

/** Whether they may change this policy: it changes each group that has it. */
export const mayEdit = (policy: OrgPolicy, groups: OrgGroup[], can: (cap: string) => boolean) =>
  can('policies.manage') && groups.every((g) => !policy.groups.includes(g.id) || mayChange(g, can))

export const policiesOf = (group: OrgGroup, policies: OrgPolicy[]) => policies.filter((p) => p.groups.includes(group.id))

/** What a policy decides, in words. `brief` counts the apps. */
export function describeSettings(s: Partial<Settings>, brief = false): string {
  const may = (on: boolean | undefined, what: string) => on !== undefined && (on ? what : `no ${what}`)
  return [
    s.apps === '*' && 'every app',
    Array.isArray(s.apps) &&
      (!s.apps.length ? 'no apps' : brief ? `${s.apps.length} app${s.apps.length === 1 ? '' : 's'}` : `apps: ${s.apps.join(', ')}`),
    may(s.allowInstall, 'installing'),
    may(s.allowFactoryReset, 'factory reset'),
    may(s.allowShutdown, 'shutdown'),
    s.sharedDrive && `shared drive: ${s.sharedDrive}`,
    may(s.allowOwnDrives, 'drives of their own'),
    s.startup === 'own' && 'opens their own list',
    Array.isArray(s.startup) && `opens: ${s.startup.join(', ') || 'nothing'}`,
  ]
    .filter(Boolean)
    .join('; ')
}

// One for all: making a formatter is slow, and a list asks for hundreds.
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
export const when = (iso: string | null) => (iso ? dates.format(new Date(iso)) : 'Never')

/** For a list, which has room for the day. */
const days = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })
export const day = (iso: string | null) => (iso ? days.format(new Date(iso)) : 'Never')

/** By name, with team-2 before team-10. */
export const { compare } = new Intl.Collator(undefined, { numeric: true })

/** A few names and how many more. Never all of them: there may be hundreds. */
export const some = (names: string[], few = 3) =>
  names.length > few + 1 ? `${names.slice(0, few).join(', ')} and ${names.length - few} more` : names.join(', ')

export const count = (n: number, what: string, many = `${what}s`) => `${n.toLocaleString()} ${n === 1 ? what : many}`

/** `1.5 GB`, `512 MB`. */
export const megabytes = (mb: number) => (mb >= 1024 ? `${Number((mb / 1024).toFixed(2)).toLocaleString()} GB` : `${mb} MB`)

const ACTIONS: Record<string, string> = {
  'user.create': 'Made account',
  'user.delete': 'Deleted user',
  'user.disable': 'Disabled user',
  'user.enable': 'Enabled user',
  'user.signout': 'Logged out user',
  'user.password': 'Set password',
  'user.unlock': 'Unlocked account',
  'user.rename': 'Renamed user',
  'user.account.remove': 'Removed account',
  'user.groups': 'Set groups',
  'user.role.add': 'Gave role',
  'user.role.remove': 'Took role',
  'group.create': 'Made group',
  'group.describe': 'Described group',
  'group.delete': 'Deleted group',
  'group.member.add': 'Added member',
  'group.member.remove': 'Removed member',
  'group.role.add': 'Gave role',
  'group.role.remove': 'Took role',
  'group.policy.add': 'Gave policy',
  'group.policy.remove': 'Took policy',
  'policy.create': 'Made policy',
  'policy.set': 'Changed policy',
  'policy.delete': 'Deleted policy',
  'app.deploy': 'Deployed service',
  'app.rollback': 'Rolled back service',
  'app.stop': 'Stopped service',
  'drive.create': 'Added drive',
  'drive.update': 'Changed drive',
  'drive.delete': 'Removed drive',
  'container.stop': 'Stopped container',
  'container.limits': 'Set container limits',
}
export const actionName = (action: string) => ACTIONS[action] ?? action

/** The rest of a log line, in words. */
export function describeEntry(e: AuditEntry): string {
  const d = e.detail ?? {}
  // From before policies had names, when null was every app, and people's own list.
  if (e.action === 'policy.set' && 'priority' in d) {
    const old = d as unknown as Settings
    return describeSettings({ ...old, apps: old.apps ?? '*', startup: old.startup ?? 'own' })
  }
  return Object.entries(d)
    .map(([k, v]) =>
      k === 'settings' ? describeSettings(v as Partial<Settings>) || 'decides nothing' : `${k}: ${Array.isArray(v) ? v.join(', ') || 'none' : String(v)}`,
    )
    .join('; ')
}

import { create } from 'zustand'
import { BASE_URL } from './api'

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

export interface OrgPolicy {
  /** Null is every app. */
  apps: string[] | null
  allowInstall: boolean
  allowFactoryReset: boolean
  allowShutdown: boolean
  allowContainer: boolean
  sharedDrive: 'none' | 'read' | 'write'
  /** Null leaves people their own list. */
  startup: string[] | null
  priority: number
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
  policy: OrgPolicy | null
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

export interface AuditEntry {
  id: number
  at: string
  actor: string
  action: string
  target: string
  detail: Record<string, unknown> | null
}

/** Under each permission, the policies that give it; null is everyone's. */
type From = (string | null)[]
export interface Effective {
  policy: Omit<OrgPolicy, 'apps' | 'priority'> & { apps: '*' | string[] }
  capabilities: string[]
  unrestricted: boolean
  from: Record<'everyApp' | 'allowInstall' | 'allowFactoryReset' | 'allowShutdown' | 'allowContainer' | 'sharedRead' | 'sharedWrite' | 'startup', From> & {
    apps: Record<string, From>
  }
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
  /** `group` null is everyone's. */
  setPolicy: (group: number | null, policy: OrgPolicy) => send('PUT', group === null ? '/policy' : `/groups/${group}/policy`, policy),
  deletePolicy: (group: number) => send('DELETE', `/groups/${group}/policy`),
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
  everyone: OrgPolicy | null
  providers: OrgProvider[]
  /** Whether this server has BeanContainer at all. */
  containers: boolean
  load: () => Promise<void>
}

const EMPTY = { loaded: false, error: null, version: 0, self: 0, users: [], groups: [], roles: [], everyone: null, providers: [], containers: false }

let latest = 0

export const useOrg = create<OrgStore>((set, get) => ({
  ...EMPTY,
  load: async () => {
    const mine = ++latest
    try {
      const [users, groups, roles, policy, providers] = await Promise.all([
        call<{ self: number; users: OrgUser[] }>('GET', '/users'),
        call<{ groups: OrgGroup[] }>('GET', '/groups'),
        call<{ roles: OrgRole[] }>('GET', '/roles'),
        call<{ policy: OrgPolicy }>('GET', '/policy'),
        call<{ providers: OrgProvider[]; containers: boolean }>('GET', '/providers'),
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
        everyone: policy.policy,
        providers: providers.providers,
        containers: providers.containers,
      })
    } catch (e) {
      if (mine === latest) set({ error: (e as Error).message })
    }
  },
}))

/** For the tests: the store is a module singleton. */
export const resetOrg = () => useOrg.setState(EMPTY)

/* --- rules ------------------------------------------------------------------ */

export const holdsRole = (u: OrgUser) => u.roles.length > 0 || u.groups.some((g) => g.roles.length > 0)

/** Whether someone who `can` may change this person, or this group. */
export const mayChange = (target: OrgUser | OrgGroup, can: (cap: string) => boolean) =>
  can('roles.manage') || !('username' in target ? holdsRole(target) : target.roles.length > 0)

export const roleNames = (ids: string[], roles: OrgRole[]) => ids.map((id) => roles.find((r) => r.id === id)?.name ?? id)

export const allRoles = (u: OrgUser) => [...new Set([...u.roles, ...u.groups.flatMap((g) => g.roles)])]

export function statusOf(u: OrgUser, providers: OrgProvider[]): string {
  if (u.disabled) return 'Disabled'
  const provider = providers.find((p) => p.id === u.provider)
  if (!provider) return 'Cannot log in'
  if (u.account?.locked) return 'Locked'
  if (provider.kind === 'local' && !u.account) return 'No account'
  return u.sessions ? 'Logged in' : ''
}

/** What a group's policy starts as: adding nothing to everyone's. */
export const NEW_POLICY: OrgPolicy = {
  apps: [],
  allowInstall: false,
  allowFactoryReset: false,
  allowShutdown: false,
  allowContainer: false,
  sharedDrive: 'none',
  startup: null,
  priority: 100,
}

export const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Never'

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
  'policy.set': 'Set policy',
  'policy.delete': 'Removed policy',
  'app.deploy': 'Deployed service',
  'app.rollback': 'Rolled back service',
  'app.stop': 'Stopped service',
}
export const actionName = (action: string) => ACTIONS[action] ?? action

/** The rest of a log line, in words. A policy is spelled out by what it turns on. */
export function describeEntry(e: AuditEntry): string {
  const d = e.detail
  if (!d) return ''
  if (e.action === 'policy.set') {
    const on = [
      Array.isArray(d.apps) ? (d.apps.length ? `apps: ${d.apps.join(', ')}` : 'no apps') : 'every app',
      d.allowInstall && 'installing',
      d.allowFactoryReset && 'factory reset',
      d.allowShutdown && 'shutdown',
      d.allowContainer && 'BeanContainer',
      d.sharedDrive !== 'none' && `shared drive: ${String(d.sharedDrive)}`,
      Array.isArray(d.startup) && `opens: ${d.startup.join(', ') || 'nothing'}`,
    ]
    return on.filter(Boolean).join('; ')
  }
  return Object.entries(d)
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') || 'none' : String(v)}`)
    .join('; ')
}

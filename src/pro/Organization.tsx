import { useCallback, useEffect, useMemo, useState } from 'react'
import type { IconProps } from '@/lib/icons'
import { registerApp } from '@/apps/registry'
import { can } from '@/lib/policy'
import { useDesktop } from '@/store/desktop'
import { Button, TextControl } from '@/widgets/controls'
import { MenuBar, useContextMenu, type MenuDef, type MenuItem } from '@/widgets/Menu'
import { ORGANIZATION, listInApps } from './appListing'
import { containerColumns, LimitsSheet, mayLimit, useContainerActions, useContainers } from './OrgContainers'
import { driveColumns, installOrgDrives, mayDrives, openDrive, useDriveActions, useOrgDrives } from './OrgDrives'
import { OrgProperties } from './OrgProperties'
import { Picker } from './Picker'
import {
  Field,
  PasswordSheet,
  PROPERTIES,
  Sheet,
  Table,
  openProperties,
  useGroupActions,
  usePolicyActions,
  usePasswords,
  useUserActions,
  type Column,
} from './OrgParts'
import {
  actionName,
  allRoles,
  count,
  day,
  describeEntry,
  describeSettings,
  megabytes,
  fillable,
  FILTERS,
  holdersOf,
  orgApi,
  policiesOf,
  reachedBy,
  roleNames,
  some,
  statusOf,
  useOrg,
  when,
  type AuditEntry,
  type OrgContainer,
  type OrgGroup,
  type OrgPolicy,
  type OrgProvider,
  type OrgRole,
  type OrgUser,
} from './org'
import './organization.css'

/**
 * The organisation's directory, in the shape of Active Directory Users and
 * Computers: a tree of what there is, a list of what is in it, and a Properties
 * window for each thing (OrgProperties.tsx).
 *
 * Only for people with a role, and each sees all of it with what theirs does
 * not allow greyed. The server is what refuses.
 */

type Place = 'users' | `users:${string}` | 'groups' | 'policies' | 'roles' | 'containers' | 'drives' | 'signin' | 'log'

function NewUser({ providers, onClose }: { providers: OrgProvider[]; onClose: () => void }) {
  const groups = useOrg((s) => s.groups)
  const roles = useOrg((s) => s.roles)
  const [provider, setProvider] = useState(providers[0].id)
  const [username, setUsername] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [chosen, setChosen] = useState<number[]>([])
  const { password, check, fields } = usePasswords(providers.find((p) => p.id === provider)?.minPassword)
  return (
    <Sheet
      title="New user"
      action="Add User"
      onClose={onClose}
      onSubmit={async () => {
        if (!username.trim()) throw new Error('Give a login name.')
        check()
        const { id } = await orgApi.createUser({ provider, username, displayName, password, groups: chosen })
        onClose()
        await useOrg.getState().load()
        openProperties({ kind: 'user', id }, displayName || username)
      }}
    >
      {providers.length > 1 ? (
        <Field label="Logs in with">
          <select className="b-select" value={provider} onChange={(e) => setProvider(e.target.value)}>
            {providers.map((p) => (
              <option key={p.id} value={p.id}>{p.id}</option>
            ))}
          </select>
        </Field>
      ) : null}
      <Field label="Login name">
        <TextControl autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} />
      </Field>
      <Field label="Full name">
        <TextControl autoComplete="off" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
      </Field>
      {fields}
      {groups.length ? (
        <Picker titled label="Groups" what="group" options={fillable(groups, roles)} chosen={chosen} onChange={setChosen} />
      ) : null}
    </Sheet>
  )
}

function NewGroup({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  return (
    <Sheet
      title="New group"
      action="Add Group"
      onClose={onClose}
      onSubmit={async () => {
        if (!name.trim()) throw new Error('Give the group a name.')
        const { id } = await orgApi.createGroup({ name, description })
        onClose()
        await useOrg.getState().load()
        openProperties({ kind: 'group', id }, name.trim())
      }}
    >
      <Field label="Name">
        <TextControl autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Description">
        <TextControl autoComplete="off" value={description} onChange={(e) => setDescription(e.target.value)} />
      </Field>
      <p className="org-note">
        Named exactly as your identity provider sends it, this is that group, and its members join it when they log in.
      </p>
    </Sheet>
  )
}

function NewPolicy({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  return (
    <Sheet
      title="New policy"
      action="Add Policy"
      onClose={onClose}
      onSubmit={async () => {
        if (!name.trim()) throw new Error('Give the policy a name.')
        const { id } = await orgApi.createPolicy({ name, description })
        onClose()
        await useOrg.getState().load()
        openProperties({ kind: 'policy', id }, name.trim())
      }}
    >
      <Field label="Name">
        <TextControl autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="Description">
        <TextControl autoComplete="off" value={description} onChange={(e) => setDescription(e.target.value)} />
      </Field>
      <p className="org-note">It starts out the same as Everyone’s. Choose what is different, then the groups that get it.</p>
    </Sheet>
  )
}

const KINDS = { oidc: 'Identity provider', local: 'Passwords on this server', anonymous: 'Guest' }

function providerDetails(p: OrgProvider): string {
  return [
    p.issuer,
    p.domains.length && `for ${p.domains.join(', ')}`,
    p.requireGroups.length && `only members of ${p.requireGroups.join(' or ')}`,
    p.kind === 'local' && `passwords of ${p.minPassword} characters or more; locked for ${p.lockMinutes} minutes after ${p.maxAttempts} wrong ones`,
    p.kind === 'anonymous' && (p.persist ? 'everyone shares one saved desktop' : 'keeps nothing'),
  ]
    .filter(Boolean)
    .join('; ')
}

const SIGN_IN: Column<OrgProvider>[] = [
  { title: 'Name', text: (p) => p.id },
  { title: 'Kind', text: (p) => KINDS[p.kind], wrap: true },
  { title: 'On the login screen', text: (p) => p.label },
  { title: 'Details', text: providerDetails, width: 220, wrap: true },
]
const LOG: Column<AuditEntry>[] = [
  { title: 'When', text: (e) => when(e.at), width: 155 },
  { title: 'Who', text: (e) => e.actor, width: 80 },
  { title: 'What', text: (e) => actionName(e.action) },
  { title: 'To', text: (e) => e.target, width: 90 },
  { title: 'Details', text: describeEntry, width: 140, wrap: true },
]

function Log() {
  const version = useOrg((s) => s.version)
  const showAlert = useDesktop((s) => s.showAlert)
  const [entries, setEntries] = useState<AuditEntry[] | null>(null)
  const [more, setMore] = useState(true)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let over = false
    orgApi.audit().then(
      (first) => {
        if (over) return
        setEntries(first)
        setMore(first.length > 0)
      },
      (e: Error) => !over && setError(e.message),
    )
    return () => {
      over = true
    }
  }, [version])
  // Not `useAct`: that looks at everything again, which starts this list over.
  const older = async () => {
    try {
      const last = entries?.at(-1)?.id
      const next = await orgApi.audit(last)
      // Unless it did start over, or was asked twice, while this was on its way.
      setEntries((now) => (now?.at(-1)?.id === last ? [...(now ?? []), ...next] : now))
      setMore(next.length > 0)
    } catch (e) {
      void showAlert('stop', 'Organization', (e as Error).message)
    }
  }
  return (
    <>
      <Table label="Log" columns={LOG} rows={entries ?? []} id={(e) => e.id} unsorted empty={error ?? (entries ? 'Nothing has been changed yet.' : 'Reading the log…')} />
      {entries?.length ? (
        <div className="org-foot">
          <Button disabled={!more} onClick={() => void older()}>Show Older</Button>
        </div>
      ) : null}
    </>
  )
}

export function Organization() {
  const { loaded, error, users, groups, policies, roles, providers, containers, drives, load } = useOrg()
  const [place, setPlace] = useState<Place>('users')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [selected, setSelected] = useState<number | string | null>(null)
  const [sheet, setSheet] = useState<'user' | 'group' | 'policy' | 'limits' | OrgUser | null>(null)
  const menu = useContextMenu()
  useEffect(() => void load(), [load])

  const onPassword = useCallback((user: OrgUser) => setSheet(user), [])
  const userActions = useUserActions(onPassword)
  const groupActions = useGroupActions()
  const policyActions = usePolicyActions()
  const containerActions = useContainerActions()
  const { now: shells, error: noShells } = useContainers(place === 'containers')
  const driveActions = useDriveActions()
  const { now: allDrives, error: noDrives } = useOrgDrives(place === 'drives')
  const locals = useMemo(() => providers.filter((p) => p.kind === 'local'), [providers])

  const go = (to: Place) => {
    setPlace(to)
    setSelected(null)
    // What was typed for one list would leave the next one looking empty.
    if (to.split(':')[0] !== place.split(':')[0]) setQuery('')
  }

  // A provider since taken out of the settings may have left users behind.
  const sources = useMemo(
    () => [...new Set([...providers.map((p) => p.id), ...users.map((u) => u.provider)])],
    [providers, users],
  )
  const tree: { to: Place; label: string; inside?: boolean }[] = [
    { to: 'users', label: 'Users' },
    ...sources.map((id) => ({ to: `users:${id}` as Place, label: id, inside: true })),
    { to: 'groups', label: 'Groups' },
    { to: 'policies', label: 'Policies' },
    { to: 'roles', label: 'Roles' },
    ...(containers ? [{ to: 'containers' as Place, label: 'Containers' }] : []),
    ...(drives && mayDrives() ? [{ to: 'drives' as Place, label: 'Drives' }] : []),
    { to: 'signin', label: 'Sign-in' },
    ...(can('audit.read') ? [{ to: 'log' as Place, label: 'Log' }] : []),
  ]

  const onUsers = place === 'users' || place.startsWith('users:')
  const has = (...texts: (string | null)[]) => texts.some((t) => t?.toLowerCase().includes(query.trim().toLowerCase()))
  const shownUsers = users.filter(
    (u) => FILTERS[filter].test(u) && (place === 'users' || place === `users:${u.provider}`) && has(u.displayName, u.username, u.email, ...u.groups.map((g) => g.name)),
  )
  const shownGroups = groups.filter((g) => has(g.name, g.description))
  const shownPolicies = policies.filter((p) => has(p.name, p.description))

  const user = onUsers ? shownUsers.find((u) => u.id === selected) : undefined
  const group = place === 'groups' ? shownGroups.find((g) => g.id === selected) : undefined
  const policy = place === 'policies' ? shownPolicies.find((p) => p.id === selected) : undefined
  const role = place === 'roles' ? roles.find((r) => r.id === selected) : undefined
  const container = place === 'containers' ? shells?.running.find((c) => c.key === selected) : undefined
  const drive = place === 'drives' ? allDrives?.find((d) => d.id === selected) : undefined
  const userOf = (id: number | null) => users.find((u) => u.id === id)
  const ownerOf = (c: OrgContainer) => users.find((u) => u.id === c.user)
  const openUser = (u: OrgUser) => openProperties({ kind: 'user', id: u.id }, u.displayName)
  const openGroup = (g: OrgGroup) => openProperties({ kind: 'group', id: g.id }, g.name)
  const openPolicy = (p: OrgPolicy) => openProperties({ kind: 'policy', id: p.id }, p.name)
  const openRole = (r: OrgRole) => openProperties({ kind: 'role', id: r.id }, r.name)
  const forUser = (u: OrgUser): MenuItem[] => [{ label: 'Properties…', onSelect: () => openUser(u) }, { separator: true }, ...userActions(u)]
  const forGroup = (g: OrgGroup): MenuItem[] => [{ label: 'Properties…', onSelect: () => openGroup(g) }, { separator: true }, ...groupActions(g)]
  const forPolicy = (p: OrgPolicy): MenuItem[] => [{ label: 'Properties…', onSelect: () => openPolicy(p) }, { separator: true }, ...policyActions(p)]
  const forContainer = (c: OrgContainer): MenuItem[] => {
    const owner = ownerOf(c)
    return [
      { label: 'Properties…', disabled: !owner, onSelect: () => owner && openUser(owner) },
      { separator: true },
      ...containerActions(c, owner),
    ]
  }

  const stop = container && containerActions(container, ownerOf(container))[0]

  const newUser: MenuItem = {
    label: 'New User…',
    disabled: !can('users.manage') || !locals.length,
    onSelect: () => setSheet('user'),
  }
  const newGroup: MenuItem = { label: 'New Group…', disabled: !can('groups.manage'), onSelect: () => setSheet('group') }
  const newPolicy: MenuItem = { label: 'New Policy…', disabled: !can('policies.manage'), onSelect: () => setSheet('policy') }
  const newDrive: MenuItem = { label: 'New Drive…', disabled: !mayDrives(), onSelect: () => openDrive(null) }
  const newHere = onUsers ? newUser : place === 'groups' ? newGroup : newPolicy
  const menus: MenuDef[] = [
    { title: 'Organization', items: [newUser, newGroup, newPolicy, ...(drives ? [newDrive] : []), { separator: true }, { label: 'Refresh', onSelect: () => void load() }] },
    {
      title: user ? 'User' : group ? 'Group' : policy ? 'Policy' : role ? 'Role' : container ? 'Container' : drive ? 'Drive' : 'Selected',
      items: user ? forUser(user) : group ? forGroup(group) : policy ? forPolicy(policy) : role ? [{ label: 'Properties…', onSelect: () => openRole(role) }] : container ? forContainer(container) : drive ? driveActions(drive, userOf(drive.owner)) : [{ label: 'Nothing is selected', disabled: true }],
    },
  ]

  // Never a list of people or groups in a cell: it is a number, and who they are is in Properties.
  const userColumns: Column<OrgUser>[] = [
    { title: 'Name', text: (u) => u.displayName, width: 130 },
    { title: 'Login', text: (u) => u.username },
    { title: 'Logs in with', text: (u) => u.provider, width: 90 },
    { title: 'Roles', text: (u) => some(roleNames(allRoles(u), roles), 2) },
    { title: 'Last login', text: (u) => day(u.lastLogin), by: (u) => (u.lastLogin ? Date.parse(u.lastLogin) : 0), width: 90 },
    { title: 'Status', text: (u) => statusOf(u, providers), width: 70 },
  ]
  const groupColumns: Column<OrgGroup>[] = [
    { title: 'Name', text: (g) => g.name, width: 130 },
    { title: 'Description', text: (g) => g.description, width: 160 },
    { title: 'Members', text: (g) => g.members.toLocaleString(), by: (g) => g.members, width: 65 },
    { title: 'Policies', text: (g) => some(policiesOf(g, policies).map((p) => p.name), 2) },
    { title: 'Roles', text: (g) => some(roleNames(g.roles, roles), 2) },
  ]
  const policyColumns: Column<OrgPolicy>[] = [
    { title: 'Name', text: (p) => p.name },
    { title: 'Description', text: (p) => p.description, width: 140 },
    { title: 'Groups', text: (p) => (p.everyone ? 'All' : p.groups.length.toLocaleString()), width: 60 },
    { title: 'People', text: (p) => reachedBy(p, users).length.toLocaleString(), width: 60 },
    { title: 'What it decides', text: (p) => describeSettings(p.settings, true) || 'Nothing yet', width: 210 },
  ]
  const roleColumns: Column<OrgRole>[] = [
    { title: 'Role', text: (r) => r.name },
    { title: 'What it is for', text: (r) => r.description, width: 260, wrap: true },
    { title: 'Groups', text: (r) => groups.filter((g) => g.roles.includes(r.id)).length.toLocaleString(), width: 60 },
    { title: 'People', text: (r) => holdersOf(r.id, users, providers).length.toLocaleString(), width: 60 },
  ]

  const shown = (n: number, of: number, what: string, many?: string) => (n === of ? count(of, what, many) : `${n.toLocaleString()} of ${count(of, what, many)}`)
  const status = error
    ? error
    : !loaded
      ? 'Asking the server…'
      : onUsers
        ? shown(shownUsers.length, users.length, 'user')
        : place === 'groups'
          ? shown(shownGroups.length, groups.length, 'group')
          : place === 'policies'
            ? shown(shownPolicies.length, policies.length, 'policy', 'policies')
          : place === 'roles'
            ? 'Open a role to see who holds it, and to give it to others.'
            : place === 'containers'
              ? shells
                ? `${shells.running.length} of ${shells.limits.running} running. Each gets ${megabytes(shells.limits.memory)} of memory when it starts.`
                : ''
            : place === 'drives'
              ? 'What is in a personal drive is its owner’s alone.'
            : place === 'signin'
              ? 'Set on the server, in its .env file.'
              : 'Newest first.'

  return (
    <div className="org">
      <MenuBar menus={menus} />
      <div className="org-body">
        <nav className="org-tree b-scroll" aria-label="Organization">
          {tree.map((t) => (
            <button
              key={t.to}
              type="button"
              className="org-node"
              data-inside={t.inside}
              data-selected={place === t.to}
              aria-current={place === t.to ? 'page' : undefined}
              onClick={() => go(t.to)}
            >
              {t.label}
            </button>
          ))}
        </nav>
        <section className="org-main">
          {onUsers || place === 'groups' || place === 'policies' ? (
            <div className="b-toolbar">
              {onUsers ? (
                <select className="b-select" aria-label="Show" value={filter} onChange={(e) => setFilter(e.target.value)}>
                  {Object.entries(FILTERS).map(([id, f]) => (
                    <option key={id} value={id}>{f.label}</option>
                  ))}
                </select>
              ) : null}
              <TextControl
                type="search"
                className="org-search"
                aria-label="Search"
                placeholder={onUsers ? 'Name, login, email or group' : 'Name or description'}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <Button disabled={newHere.disabled} onClick={newHere.onSelect}>
                {newHere.label}
              </Button>
            </div>
          ) : null}
          {place === 'containers' ? (
            <div className="b-toolbar">
              <Button disabled={!stop || stop.disabled} onClick={stop?.onSelect}>Stop…</Button>
              <Button disabled={!shells || !mayLimit()} onClick={() => setSheet('limits')}>Limits…</Button>
            </div>
          ) : null}
          {place === 'drives' ? (
            <div className="b-toolbar">
              <Button disabled={newDrive.disabled} onClick={newDrive.onSelect}>New Drive…</Button>
            </div>
          ) : null}
          {onUsers ? (
            <Table
              label="Users"
              columns={userColumns}
              rows={shownUsers}
              id={(u) => u.id}
              selected={selected}
              onSelect={(u) => setSelected(u.id)}
              onOpen={openUser}
              onMenu={(e, u) => {
                setSelected(u.id)
                menu.open(e, forUser(u))
              }}
              empty={!loaded ? '' : query || filter !== 'all' ? 'Nobody matches.' : 'Nobody here has logged in yet.'}
            />
          ) : place === 'groups' ? (
            <Table
              label="Groups"
              columns={groupColumns}
              rows={shownGroups}
              id={(g) => g.id}
              selected={selected}
              onSelect={(g) => setSelected(g.id)}
              onOpen={openGroup}
              onMenu={(e, g) => {
                setSelected(g.id)
                menu.open(e, forGroup(g))
              }}
              empty={!loaded ? '' : query ? 'No group matches.' : 'There are no groups yet.'}
            />
          ) : place === 'policies' ? (
            <Table
              label="Policies"
              columns={policyColumns}
              rows={shownPolicies}
              id={(p) => p.id}
              // Everyone's first, as it is what the others are read against.
              unsorted
              selected={selected}
              onSelect={(p) => setSelected(p.id)}
              onOpen={openPolicy}
              onMenu={(e, p) => {
                setSelected(p.id)
                menu.open(e, forPolicy(p))
              }}
              empty={loaded ? 'No policy matches.' : ''}
            />
          ) : place === 'roles' ? (
            <Table
              label="Roles"
              columns={roleColumns}
              rows={roles}
              id={(r) => r.id}
              unsorted
              selected={selected}
              onSelect={(r) => setSelected(r.id)}
              onOpen={openRole}
              onMenu={(e, r) => {
                setSelected(r.id)
                menu.open(e, [{ label: 'Properties…', onSelect: () => openRole(r) }])
              }}
              empty=""
            />
          ) : place === 'containers' ? (
            <Table
              label="Containers"
              columns={containerColumns(ownerOf)}
              rows={shells?.running ?? []}
              id={(c) => c.key}
              selected={selected}
              onSelect={(c) => setSelected(c.key)}
              onOpen={(c) => {
                const owner = ownerOf(c)
                if (owner) openUser(owner)
              }}
              onMenu={(e, c) => {
                setSelected(c.key)
                menu.open(e, forContainer(c))
              }}
              empty={noShells ?? (shells ? 'No container is running.' : 'Asking the server…')}
            />
          ) : place === 'drives' ? (
            <Table
              label="Drives"
              columns={driveColumns(userOf)}
              rows={allDrives ?? []}
              id={(d) => d.id}
              selected={selected}
              onSelect={(d) => setSelected(d.id)}
              onOpen={(d) => d.owner === null && openDrive(d)}
              onMenu={(e, d) => {
                setSelected(d.id)
                menu.open(e, driveActions(d, userOf(d.owner)))
              }}
              empty={noDrives ?? (allDrives ? 'There are no drives yet.' : 'Asking the server…')}
            />
          ) : place === 'signin' ? (
            <Table label="Sign-in" columns={SIGN_IN} rows={providers} id={(p) => p.id} unsorted empty="" />
          ) : (
            <Log />
          )}
        </section>
      </div>
      <div className="b-statusline" role="status">{status}</div>
      {menu.menu}
      {sheet === 'user' ? (
        <NewUser providers={locals} onClose={() => setSheet(null)} />
      ) : sheet === 'group' ? (
        <NewGroup onClose={() => setSheet(null)} />
      ) : sheet === 'policy' ? (
        <NewPolicy onClose={() => setSheet(null)} />
      ) : sheet === 'limits' ? (
        shells && <LimitsSheet now={shells} onClose={() => setSheet(null)} />
      ) : sheet ? (
        <PasswordSheet user={sheet} onClose={() => setSheet(null)} />
      ) : null}
    </div>
  )
}

/** Three people on a chart. Original artwork, 32-unit grid. */
function OrganizationIcon({ size = 32, className }: IconProps) {
  const person = (x: number, y: number, shirt: string) => (
    <g stroke="#2f3d57" strokeWidth="1.4" strokeLinejoin="round">
      <path d={`M${x - 5} ${y + 11}c0-4 2-6 5-6s5 2 5 6z`} fill={shirt} />
      <circle cx={x} cy={y + 2.5} r="3" fill="#f3d3ae" />
    </g>
  )
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" className={className} aria-hidden="true">
      <path d="M16 13v4M7.5 19v-2h17v2" fill="none" stroke="#2f3d57" strokeWidth="1.5" />
      {person(16, 2, '#ffc900')}
      {person(7.5, 18, '#8fa4c8')}
      {person(24.5, 18, '#8fa4c8')}
    </svg>
  )
}

/** Called by `pro/main.tsx` before the desktop's first render, for people with a role. */
export function installOrganization() {
  installOrgDrives()
  listInApps(ORGANIZATION, true)
  registerApp({
    id: ORGANIZATION.id,
    name: 'Organization',
    component: Organization,
    icon: OrganizationIcon,
    category: 'system',
    defaultW: 820,
    defaultH: 440,
    minW: 420,
    minH: 260,
    singleton: true,
  })
  registerApp({
    id: PROPERTIES,
    name: 'Properties',
    component: OrgProperties,
    icon: OrganizationIcon,
    hidden: true,
    defaultW: 460,
    defaultH: 440,
    minW: 340,
    minH: 300,
  })
}

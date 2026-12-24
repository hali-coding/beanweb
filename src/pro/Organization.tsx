import { useCallback, useEffect, useMemo, useState } from 'react'
import type { IconProps } from '@/lib/icons'
import { registerApp } from '@/apps/registry'
import { can } from '@/lib/policy'
import { useDesktop } from '@/store/desktop'
import { Button, CheckBox, TextControl } from '@/widgets/controls'
import { MenuBar, useContextMenu, type MenuDef, type MenuItem } from '@/widgets/Menu'
import { ORGANIZATION, listInApps } from './appListing'
import { OrgProperties } from './OrgProperties'
import {
  Field,
  PasswordSheet,
  PROPERTIES,
  Sheet,
  Table,
  openProperties,
  useGroupActions,
  usePasswords,
  useUserActions,
  type Column,
} from './OrgParts'
import {
  actionName,
  allRoles,
  describeEntry,
  mayChange,
  orgApi,
  roleNames,
  statusOf,
  useOrg,
  when,
  type AuditEntry,
  type OrgGroup,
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

type Place = 'users' | `users:${string}` | 'groups' | 'roles' | 'everyone' | 'signin' | 'log'

function NewUser({ providers, onClose }: { providers: OrgProvider[]; onClose: () => void }) {
  const groups = useOrg((s) => s.groups)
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
        <div className="b-field" role="group" aria-label="Groups">
          <span>Groups</span>
          <div className="org-checks b-scroll">
            {groups.map((g) => (
              <CheckBox
                key={g.id}
                label={g.name}
                disabled={!mayChange(g, can)}
                checked={chosen.includes(g.id)}
                onChange={(e) => setChosen(e.target.checked ? [...chosen, g.id] : chosen.filter((x) => x !== g.id))}
              />
            ))}
          </div>
        </div>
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
  { title: 'Kind', text: (p) => KINDS[p.kind] },
  { title: 'On the login screen', text: (p) => p.label },
  { title: 'Details', text: providerDetails },
]
const LOG: Column<AuditEntry>[] = [
  { title: 'When', text: (e) => when(e.at) },
  { title: 'Who', text: (e) => e.actor },
  { title: 'What', text: (e) => actionName(e.action) },
  { title: 'To', text: (e) => e.target },
  { title: 'Details', text: describeEntry },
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
  const { loaded, error, users, groups, roles, providers, load } = useOrg()
  const [place, setPlace] = useState<Place>('users')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<number | null>(null)
  const [sheet, setSheet] = useState<'user' | 'group' | OrgUser | null>(null)
  const menu = useContextMenu()
  useEffect(() => void load(), [load])

  const onPassword = useCallback((user: OrgUser) => setSheet(user), [])
  const userActions = useUserActions(onPassword)
  const groupActions = useGroupActions()
  const locals = useMemo(() => providers.filter((p) => p.kind === 'local'), [providers])

  const go = (to: Place) => {
    // Everyone's policy is the whole of what there is to see there.
    if (to === 'everyone') return openProperties({ kind: 'everyone' }, 'Everyone')
    setPlace(to)
    setSelected(null)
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
    { to: 'roles', label: 'Roles' },
    { to: 'everyone', label: 'Everyone’s Policy…' },
    { to: 'signin', label: 'Sign-in' },
    ...(can('audit.read') ? [{ to: 'log' as Place, label: 'Log' }] : []),
  ]

  const onUsers = place === 'users' || place.startsWith('users:')
  const has = (...texts: (string | null)[]) => texts.some((t) => t?.toLowerCase().includes(query.trim().toLowerCase()))
  const shownUsers = users.filter(
    (u) => (place === 'users' || place === `users:${u.provider}`) && has(u.displayName, u.username, u.email, ...u.groups.map((g) => g.name)),
  )
  const shownGroups = groups.filter((g) => has(g.name, g.description))

  const user = onUsers ? shownUsers.find((u) => u.id === selected) : undefined
  const group = place === 'groups' ? shownGroups.find((g) => g.id === selected) : undefined
  const openUser = (u: OrgUser) => openProperties({ kind: 'user', id: u.id }, u.displayName)
  const openGroup = (g: OrgGroup) => openProperties({ kind: 'group', id: g.id }, g.name)
  const forUser = (u: OrgUser): MenuItem[] => [{ label: 'Properties…', onSelect: () => openUser(u) }, { separator: true }, ...userActions(u)]
  const forGroup = (g: OrgGroup): MenuItem[] => [{ label: 'Properties…', onSelect: () => openGroup(g) }, { separator: true }, ...groupActions(g)]

  const newUser: MenuItem = {
    label: 'New User…',
    disabled: !can('users.manage') || !locals.length,
    onSelect: () => setSheet('user'),
  }
  const newGroup: MenuItem = { label: 'New Group…', disabled: !can('groups.manage'), onSelect: () => setSheet('group') }
  const menus: MenuDef[] = [
    { title: 'Organization', items: [newUser, newGroup, { separator: true }, { label: 'Refresh', onSelect: () => void load() }] },
    {
      title: user ? 'User' : group ? 'Group' : 'Selected',
      items: user ? forUser(user) : group ? forGroup(group) : [{ label: 'Nothing is selected', disabled: true }],
    },
  ]

  const userColumns: Column<OrgUser>[] = [
    { title: 'Name', text: (u) => u.displayName },
    { title: 'Login', text: (u) => u.username },
    { title: 'Logs in with', text: (u) => u.provider },
    { title: 'Roles', text: (u) => roleNames(allRoles(u), roles).join(', ') },
    { title: 'Last login', text: (u) => when(u.lastLogin), by: (u) => (u.lastLogin ? Date.parse(u.lastLogin) : 0) },
    { title: 'Status', text: (u) => statusOf(u, providers) },
  ]
  const groupColumns: Column<OrgGroup>[] = [
    { title: 'Name', text: (g) => g.name },
    { title: 'Description', text: (g) => g.description },
    { title: 'Members', text: (g) => String(g.members), by: (g) => g.members },
    { title: 'Policy', text: (g) => (g.policy ? 'Yes' : '') },
    { title: 'Roles', text: (g) => roleNames(g.roles, roles).join(', ') },
  ]
  const roleColumns: Column<OrgRole>[] = [
    { title: 'Role', text: (r) => r.name },
    { title: 'What it is for', text: (r) => r.description },
    {
      title: 'Held by',
      text: (r) =>
        [
          ...users.filter((u) => u.roles.includes(r.id)).map((u) => u.displayName),
          ...groups.filter((g) => g.roles.includes(r.id)).map((g) => `everyone in ${g.name}`),
        ].join(', ') || 'Nobody',
    },
  ]

  const count = (n: number, of: number, what: string) =>
    `${n === of ? n : `${n} of ${of}`} ${what}${of === 1 ? '' : 's'}`
  const status = error
    ? error
    : !loaded
      ? 'Asking the server…'
      : onUsers
        ? count(shownUsers.length, users.length, 'user')
        : place === 'groups'
          ? count(shownGroups.length, groups.length, 'group')
          : place === 'roles'
            ? 'Give a role from a user’s or a group’s Properties.'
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
          {onUsers || place === 'groups' ? (
            <div className="b-toolbar">
              <TextControl
                type="search"
                className="org-search"
                aria-label="Search"
                placeholder={onUsers ? 'Name, login, email or group' : 'Name or description'}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <Button disabled={(onUsers ? newUser : newGroup).disabled} onClick={(onUsers ? newUser : newGroup).onSelect}>
                {(onUsers ? newUser : newGroup).label}
              </Button>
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
              empty={!loaded ? '' : query ? 'Nobody matches.' : 'Nobody here has logged in yet.'}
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
          ) : place === 'roles' ? (
            <Table label="Roles" columns={roleColumns} rows={roles} id={(r) => r.id} unsorted empty="" />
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
  listInApps(ORGANIZATION, true)
  registerApp({
    id: ORGANIZATION.id,
    name: 'Organization',
    component: Organization,
    icon: OrganizationIcon,
    category: 'system',
    defaultW: 760,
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

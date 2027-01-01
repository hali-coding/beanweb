import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { builtInApps, type AppProps } from '@/apps/registry'
import { useCloseGuard } from '@/lib/closeGuards'
import { can } from '@/lib/policy'
import { useDesktop } from '@/store/desktop'
import { Box, Button, TextControl } from '@/widgets/controls'
import { BEANCONTAINER, ORGANIZATION } from './appListing'
import { openProperties, PasswordSheet, Table, useAct, useUserActions, type Column } from './OrgParts'
import { Adder, Picker, type Option } from './Picker'
import {
  compare,
  count,
  describeSettings,
  fillable,
  holdersOf,
  manages,
  mayChange,
  mayEdit,
  mayFill,
  orgApi,
  policiesOf,
  reachedBy,
  roleNames,
  some,
  statusOf,
  useOrg,
  when,
  type Effective,
  type Holder,
  type Membership,
  type OrgGroup,
  type OrgPolicy,
  type OrgRole,
  type OrgUser,
  type Settings,
} from './org'

/**
 * One user, one group, one policy or one role.
 *
 * Memberships, roles and who has a policy are lists to add to and remove from,
 * and each change applies at once.
 * A name, a description and what a policy decides are written down and then
 * saved together, as half a policy is one nobody meant anyone to have.
 */

/** Whatever order the settings are in: the database keeps its own. */
const text = (v: unknown) =>
  JSON.stringify(v, (_key, x: unknown) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x))
const same = (a: unknown, b: unknown) => text(a) === text(b)

/* --- tabs --------------------------------------------------------------------- */

/** The last column of such a list. A row that is not theirs to remove has no button. */
const removal = <T,>(name: (row: T) => string, state: (row: T) => 'may' | 'greyed' | 'none', onRemove: (row: T) => void): Column<T> => ({
  title: '',
  width: 75,
  text: () => '',
  cell: (row) =>
    state(row) === 'none' ? null : (
      <Button disabled={state(row) !== 'may'} aria-label={`Remove ${name(row)}`} onClick={() => onRemove(row)}>
        Remove
      </Button>
    ),
})

/** How someone comes to have a role. */
const way = (direct: boolean, groups: string[]) =>
  [direct && 'To them', groups.length && `Through ${some(groups, 2)}`].filter(Boolean).join('; ')

function Roles({ what, id, held, through = [], disabled }: { what: Holder; id: number; held: string[]; through?: Membership[]; disabled?: string }) {
  const roles = useOrg((s) => s.roles)
  const containers = useOrg((s) => s.containers)
  const act = useAct()
  const may = can('roles.manage') && !disabled
  const groupsOf = (r: OrgRole) => through.filter((g) => g.roles.includes(r.id)).map((g) => g.name)
  const about = (r: OrgRole) => r.description + (!containers && r.id === BEANCONTAINER.id ? ' This server has none.' : '')
  const columns: Column<OrgRole>[] = [
    { title: 'Role', text: (r) => r.name },
    { title: 'What it is for', text: about, width: 170, wrap: true },
    ...(what === 'users'
      ? [{ title: 'Given', text: (r: OrgRole) => way(held.includes(r.id), groupsOf(r)), wrap: true }]
      : []),
    removal<OrgRole>((r) => r.name, (r) => (!held.includes(r.id) ? 'none' : may ? 'may' : 'greyed'), (r) => void act(() => orgApi.setRole(what, id, r.id, false))),
  ]
  return (
    <div className="org-pane">
      <p className="org-note">
        {disabled ??
          (what === 'users'
            ? 'What this person may do beyond their policy. A change applies at once.'
            : 'Everyone in this group holds its roles, and joins or leaves them with it. A change applies at once.')}
      </p>
      <Adder
        label="Add a role"
        what="role"
        disabled={!may}
        options={roles.filter((r) => !held.includes(r.id)).map((r) => ({ id: r.id, name: r.name, detail: about(r) }))}
        onAdd={(role) => void act(() => orgApi.setRole(what, id, role, true))}
      />
      <Table
        label="Roles"
        columns={columns}
        rows={roles.filter((r) => held.includes(r.id) || groupsOf(r).length)}
        id={(r) => r.id}
        unsorted
        empty={what === 'users' ? 'They have no role.' : 'This group has no role.'}
      />
    </div>
  )
}

function MemberOf({ user }: { user: OrgUser }) {
  const groups = useOrg((s) => s.groups)
  const roles = useOrg((s) => s.roles)
  const act = useAct()
  const in_ = new Map(user.groups.map((g) => [g.id, g]))
  const may = can('groups.manage') && mayChange(user, can)
  const columns: Column<OrgGroup>[] = [
    { title: 'Group', text: (g) => g.name },
    { title: 'Description', text: (g) => g.description },
    { title: 'Given by', text: (g) => source(in_.get(g.id), user.provider) },
    removal<OrgGroup>(
      (g) => g.name,
      // What the provider gave is not ours to take away: it would be back at the next login.
      (g) => (!in_.get(g.id)?.sources.includes('local') ? 'none' : may && mayFill(g, can) ? 'may' : 'greyed'),
      (g) => void act(() => orgApi.setMember(g.id, user.id, false)),
    ),
  ]
  return (
    <div className="org-pane">
      <p className="org-note">A change applies at once. What {user.provider} says is read again each time they log in.</p>
      <Adder
        label="Add to a group"
        what="group"
        disabled={!may}
        options={fillable(groups, roles).filter((g) => !in_.has(g.id))}
        onAdd={(g) => void act(() => orgApi.setMember(g, user.id, true))}
      />
      <Table
        label="Member of"
        columns={columns}
        rows={groups.filter((g) => in_.has(g.id))}
        id={(g) => g.id}
        onOpen={(g) => openProperties({ kind: 'group', id: g.id }, g.name)}
        find="group"
        empty="They are in no group."
      />
    </div>
  )
}

const source = (m: Membership | undefined, provider: string) =>
  m ? m.sources.map((s) => (s === 'idp' ? provider : 'BeanWeb')).join(' and ') : ''

const asOptions = (users: OrgUser[]) =>
  users
    .map((u) => ({ id: u.id, name: u.displayName, detail: [u.username, u.email, u.provider].filter(Boolean).join(', ') }))
    .sort((a, b) => compare(a.name, b.name))

function Members({ group }: { group: OrgGroup }) {
  const users = useOrg((s) => s.users)
  const act = useAct()
  const may = can('groups.manage') && mayFill(group, can)
  const membership = (u: OrgUser) => u.groups.find((g) => g.id === group.id)
  const inside = users.filter(membership)
  const outside = users.filter((u) => !membership(u) && mayChange(u, can))
  const columns: Column<OrgUser>[] = [
    { title: 'Name', text: (u) => u.displayName },
    { title: 'Login', text: (u) => u.username },
    { title: 'Given by', text: (u) => source(membership(u), u.provider) },
    removal<OrgUser>(
      (u) => u.displayName,
      (u) => (!membership(u)?.sources.includes('local') ? 'none' : may && mayChange(u, can) ? 'may' : 'greyed'),
      (u) => void act(() => orgApi.setMember(group.id, u.id, false)),
    ),
  ]
  return (
    <div className="org-pane">
      <Adder
        label="Add a user"
        what="user"
        disabled={!may}
        options={asOptions(outside)}
        onAdd={(id) => void act(() => orgApi.setMember(group.id, id, true))}
      />
      <Table
        label="Members"
        columns={columns}
        rows={inside}
        id={(u) => u.id}
        onOpen={(u) => openProperties({ kind: 'user', id: u.id }, u.displayName)}
        find="member"
        empty="Nobody is in this group."
      />
    </div>
  )
}

function GivenPolicies({ group }: { group: OrgGroup }) {
  const policies = useOrg((s) => s.policies)
  const act = useAct()
  const may = can('policies.manage') && mayChange(group, can)
  const others = policies.filter((p) => !p.everyone)
  const has = (p: OrgPolicy) => p.groups.includes(group.id)
  const columns: Column<OrgPolicy>[] = [
    { title: 'Policy', text: (p) => p.name },
    { title: 'What it decides', text: (p) => describeSettings(p.settings, true) || 'Nothing yet', width: 170, wrap: true },
    removal<OrgPolicy>((p) => p.name, () => (may ? 'may' : 'greyed'), (p) => void act(() => orgApi.setGroupPolicy(group.id, p.id, false))),
  ]
  return (
    <div className="org-pane">
      <p className="org-note">
        Members get Everyone’s policy, except for what these decide. Where two decide the same thing, the more generous one holds. Members see a
        change when they next log in or reload.
      </p>
      <Adder
        label="Add a policy"
        what="policy"
        disabled={!may}
        options={others.filter((p) => !has(p)).map((p) => ({ id: p.id, name: p.name, detail: p.description || describeSettings(p.settings, true) }))}
        onAdd={(id) => void act(() => orgApi.setGroupPolicy(group.id, id, true))}
      />
      <Table
        label="Policies"
        columns={columns}
        rows={others.filter(has)}
        id={(p) => p.id}
        onOpen={(p) => openProperties({ kind: 'policy', id: p.id }, p.name)}
        empty="Nothing besides Everyone’s."
      />
    </div>
  )
}

function GivenTo({ policy }: { policy: OrgPolicy }) {
  const groups = useOrg((s) => s.groups)
  const act = useAct()
  const may = can('policies.manage')
  const has = (g: OrgGroup) => policy.groups.includes(g.id)
  const columns: Column<OrgGroup>[] = [
    { title: 'Group', text: (g) => g.name },
    { title: 'Description', text: (g) => g.description },
    { title: 'Members', text: (g) => g.members.toLocaleString(), by: (g) => g.members, width: 65 },
    removal<OrgGroup>((g) => g.name, (g) => (may && mayChange(g, can) ? 'may' : 'greyed'), (g) => void act(() => orgApi.setGroupPolicy(g.id, policy.id, false))),
  ]
  return (
    <div className="org-pane">
      <p className="org-note">Everyone in these groups gets this policy. Members see a change when they next log in or reload.</p>
      <Adder
        label="Add a group"
        what="group"
        disabled={!may}
        options={groups.filter((g) => !has(g) && mayChange(g, can)).map((g) => ({ id: g.id, name: g.name, detail: g.description }))}
        onAdd={(id) => void act(() => orgApi.setGroupPolicy(id, policy.id, true))}
      />
      <Table
        label="Groups"
        columns={columns}
        rows={groups.filter(has)}
        id={(g) => g.id}
        onOpen={(g) => openProperties({ kind: 'group', id: g.id }, g.name)}
        find="group"
        empty="No group has it yet."
      />
    </div>
  )
}

/** A role from its own side: who holds it, and how. */
function HeldBy({ role }: { role: OrgRole }) {
  const users = useOrg((s) => s.users)
  const providers = useOrg((s) => s.providers)
  const act = useAct()
  const may = can('roles.manage')
  const direct = (u: OrgUser) => u.roles.includes(role.id)
  const guest = (u: OrgUser) => providers.find((p) => p.id === u.provider)?.kind === 'anonymous'
  const columns: Column<OrgUser>[] = [
    { title: 'Name', text: (u) => u.displayName },
    { title: 'Login', text: (u) => u.username },
    { title: 'Given', text: (u) => way(direct(u), u.groups.filter((g) => g.roles.includes(role.id)).map((g) => g.name)) },
    removal<OrgUser>((u) => u.displayName, (u) => (!direct(u) ? 'none' : may ? 'may' : 'greyed'), (u) => void act(() => orgApi.setRole('users', u.id, role.id, false))),
  ]
  return (
    <div className="org-pane">
      <p className="org-note">{role.description} A change applies at once.</p>
      <Adder
        label="Add a user"
        what="user"
        disabled={!may}
        options={asOptions(users.filter((u) => !direct(u) && !guest(u)))}
        onAdd={(id) => void act(() => orgApi.setRole('users', id, role.id, true))}
      />
      <Table
        label="Held by"
        columns={columns}
        rows={holdersOf(role.id, users, providers)}
        id={(u) => u.id}
        onOpen={(u) => openProperties({ kind: 'user', id: u.id }, u.displayName)}
        find="holder"
        empty="Nobody has this role."
      />
    </div>
  )
}

function HeldByGroups({ role }: { role: OrgRole }) {
  const groups = useOrg((s) => s.groups)
  const act = useAct()
  const may = can('roles.manage')
  const has = (g: OrgGroup) => g.roles.includes(role.id)
  const columns: Column<OrgGroup>[] = [
    { title: 'Group', text: (g) => g.name },
    { title: 'Description', text: (g) => g.description },
    { title: 'Members', text: (g) => g.members.toLocaleString(), by: (g) => g.members, width: 65 },
    removal<OrgGroup>((g) => g.name, () => (may ? 'may' : 'greyed'), (g) => void act(() => orgApi.setRole('groups', g.id, role.id, false))),
  ]
  return (
    <div className="org-pane">
      <p className="org-note">Everyone in these groups holds it. A change applies at once.</p>
      <Adder
        label="Add a group"
        what="group"
        disabled={!may}
        options={groups.filter((g) => !has(g)).map((g) => ({ id: g.id, name: g.name, detail: [count(g.members, 'member'), g.description].filter(Boolean).join(', ') }))}
        onAdd={(id) => void act(() => orgApi.setRole('groups', id, role.id, true))}
      />
      <Table
        label="Groups"
        columns={columns}
        rows={groups.filter(has)}
        id={(g) => g.id}
        onOpen={(g) => openProperties({ kind: 'group', id: g.id }, g.name)}
        find="group"
        empty="No group gives this role."
      />
    </div>
  )
}

const SWITCHES = [
  ['allowInstall', 'Install packages from Coffee Shop'],
  ['allowFactoryReset', 'Reset their desktop'],
  ['allowShutdown', 'Restart and shut down'],
  ['allowOwnDrives', 'Add S3 buckets as drives of their own'],
] as const
const SHARED = { none: 'No access', read: 'Read only', write: 'Read and change' }

/** The apps a policy can name. BeanContainer and Organization come with a role. */
const listable = () => builtInApps().filter((a) => a.id !== BEANCONTAINER.id && a.id !== ORGANIZATION.id)

/** A package is not among the desktop's own apps, so it is added by its identifier. */
const aPackage = (typed: string): Option<string> | null =>
  /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/.test(typed) && typed.length <= 128 ? { id: typed, name: typed, detail: 'An installed package' } : null

interface ChoiceProps {
  label: string
  /** Undefined is not decided here. */
  value: string | undefined
  options: Record<string, string>
  /** What Everyone's has, or null in Everyone's own, which has to choose. */
  inherited: string | null
  onChange: (value: string | undefined) => void
}

function Choice({ label, value, options, inherited, onChange }: ChoiceProps) {
  return (
    <select className="b-select" aria-label={label} value={value ?? ''} onChange={(e) => onChange(e.target.value || undefined)}>
      {inherited === null ? null : <option value="">{`Same as Everyone (${inherited.toLowerCase()})`}</option>}
      {Object.entries(options).map(([id, name]) => (
        <option key={id} value={id}>{name}</option>
      ))}
    </select>
  )
}

const YES_NO = { yes: 'Yes', no: 'No' }
const APPS = { all: 'Every app', list: 'Only these' }
const OPENS = { own: 'Their own list', list: 'These' }

interface EditorProps {
  settings: Partial<Settings>
  /** Everyone's, for what is not decided here; null when these are Everyone's. */
  base: Partial<Settings> | null
  disabled: boolean
  onChange: (settings: Partial<Settings>) => void
}

function PolicyEditor({ settings, base, disabled, onChange }: EditorProps) {
  const containers = useOrg((s) => s.containers)
  const known = useMemo(listable, [])
  const set = (patch: Partial<Settings>) => {
    const next = { ...settings, ...patch }
    for (const key of Object.keys(next) as (keyof Settings)[]) if (next[key] === undefined) delete next[key]
    onChange(next)
  }
  const inherited = (say: (base: Partial<Settings>) => string) => (base ? say(base) : null)
  const yes = (on: boolean | undefined) => (on ? YES_NO.yes : YES_NO.no)

  const { apps, startup } = settings
  const listed = Array.isArray(apps) ? apps : null
  const opens = Array.isArray(startup) ? startup : null
  const openable = [...known, ...(containers ? [{ id: BEANCONTAINER.id, name: 'BeanContainer' }] : [])]

  return (
    <fieldset className="org-policy" disabled={disabled}>
      <p className="org-note">
        {base
          ? 'What is the same as Everyone follows that policy as it changes. The rest is decided here, for the groups that have this one.'
          : 'What everyone gets. A policy given to a group can decide any of it differently.'}
      </p>
      <Box label="Apps">
        <Choice
          label="Apps"
          value={apps === undefined ? undefined : listed ? 'list' : 'all'}
          options={APPS}
          inherited={inherited((b) => (Array.isArray(b.apps) ? `${b.apps.length} app${b.apps.length === 1 ? '' : 's'}` : APPS.all))}
          // A list starts as what they have now, so that nothing goes before it is removed.
          onChange={(v) => set({ apps: v === 'list' ? (Array.isArray(base?.apps) ? base.apps : known.map((a) => a.id)) : v ? '*' : undefined })}
        />
        {listed ? (
          <Picker label="Add an app" what="app" options={known} other={aPackage} disabled={disabled} all chosen={listed} onChange={(ids) => set({ apps: ids })} />
        ) : null}
      </Box>
      <Box label="They may">
        <div className="org-choices">
          {SWITCHES.map(([key, label]) => (
            <label key={key}>
              <span>{label}</span>
              <Choice
                label={label}
                value={settings[key] === undefined ? undefined : settings[key] ? 'yes' : 'no'}
                options={YES_NO}
                inherited={inherited((b) => yes(b[key]))}
                onChange={(v) => set({ [key]: v ? v === 'yes' : undefined })}
              />
            </label>
          ))}
        </div>
      </Box>
      <Box label="Shared drive">
        <Choice
          label="Shared drive"
          value={settings.sharedDrive}
          options={SHARED}
          inherited={inherited((b) => SHARED[b.sharedDrive ?? 'none'])}
          onChange={(v) => set({ sharedDrive: v as Settings['sharedDrive'] | undefined })}
        />
      </Box>
      <Box label="Opens at login">
        <Choice
          label="Opens at login"
          value={startup === undefined ? undefined : opens ? 'list' : 'own'}
          options={OPENS}
          inherited={inherited((b) => (Array.isArray(b.startup) ? b.startup.join(', ') || 'nothing' : OPENS.own))}
          onChange={(v) => set({ startup: v === 'list' ? (Array.isArray(base?.startup) ? base.startup : []) : v ? 'own' : undefined })}
        />
        {opens ? (
          <Picker label="Add what opens" what="app" options={openable} other={aPackage} disabled={disabled} chosen={opens} onChange={(ids) => set({ startup: ids })} />
        ) : null}
      </Box>
    </fieldset>
  )
}

function EffectivePolicy({ user }: { user: OrgUser }) {
  const version = useOrg((s) => s.version)
  const [answer, setAnswer] = useState<Effective | string | null>(null)
  const names = useMemo(() => new Map(builtInApps().map((a) => [a.id, a.name])), [])
  useEffect(() => {
    let over = false
    orgApi.effective(user.id).then(
      (e) => !over && setAnswer(e),
      (e: Error) => !over && setAnswer(e.message),
    )
    return () => {
      over = true
    }
  }, [user.id, version])

  if (typeof answer === 'string' || !answer) return <p className="org-empty">{answer ?? 'Asking the server…'}</p>
  const { policy, policies, from, unrestricted } = answer
  const role = 'Their role'
  const by = (list: string[] | undefined) => (unrestricted ? role : (list ?? []).join(', '))
  const yes = (on: boolean) => (on ? 'Yes' : 'No')
  const rows: [string, string, string][] = [
    ...(policy.apps === '*'
      ? [['Apps', 'Every app', by(from.apps['*'])] as [string, string, string]]
      : policy.apps
          // It has a line of its own below.
          .filter((id) => id !== BEANCONTAINER.id)
          .map((id): [string, string, string] => [names.get(id) ?? id, 'Yes', id === ORGANIZATION.id ? role : by(from.apps[id])])),
    ['BeanContainer', yes(policy.allowContainer), policy.allowContainer ? role : ''],
    ...SWITCHES.map(([key, label]): [string, string, string] => [label, yes(policy[key]), by(from[key])]),
    ['Shared drive', SHARED[policy.sharedDrive], by(from.sharedDrive)],
    [
      'Opens at login',
      policy.startup ? policy.startup.map((id) => names.get(id) ?? id).join(', ') || 'Nothing' : 'Their own list',
      // A role that gives everything leaves this to Everyone's.
      unrestricted ? 'Everyone' : by(from.startup),
    ],
  ]
  return (
    <div className="org-pane">
      {user.disabled ? <p className="org-note">They are disabled, so none of this reaches them.</p> : null}
      <p className="org-note">
        {unrestricted
          ? 'Their role gives them everything, whatever the policies say.'
          : ['Everyone', ...policies.map((p) => `${p.name} (through ${some(p.groups, 2)})`)].join(', then ') + '.'}
      </p>
      <Table
        label="Effective policy"
        columns={[
          { title: 'What', text: (r) => r[0], width: 150, wrap: true },
          { title: 'Allowed', text: (r) => r[1], wrap: true },
          { title: 'Decided by', text: (r) => r[2], wrap: true },
        ]}
        rows={rows}
        id={(r) => r[0]}
        unsorted
        empty=""
      />
    </div>
  )
}

/* --- the window ------------------------------------------------------------------ */

const TABS = {
  user: ['General', 'Member Of', 'Roles', 'Effective Policy'],
  group: ['General', 'Members', 'Policies', 'Roles'],
  policy: ['General', 'Settings', 'Groups'],
  role: ['Users', 'Groups'],
} as const
type Tab = (typeof TABS)[keyof typeof TABS][number]

/** What can be written down here. A user has a name, and a group a description. */
type Fields = Partial<Pick<OrgPolicy, 'name' | 'description' | 'settings'>>
const keys = (f: Fields) => Object.keys(f) as (keyof Fields)[]

/** What has been changed, and what each of those was when that began. */
interface Draft {
  base: Fields
  value: Fields
}

export function OrgProperties({ windowId, args }: AppProps) {
  const { loaded, error, users, groups, policies, roles, providers, load } = useOrg()
  const kind = args?.kind
  const id = Number(args?.id)
  const user = kind === 'user' ? users.find((u) => u.id === id) : undefined
  const group = kind === 'group' ? groups.find((g) => g.id === id) : undefined
  const policy = kind === 'policy' ? policies.find((p) => p.id === id) : undefined
  const role = kind === 'role' ? roles.find((r) => r.id === args?.id) : undefined

  const showAlert = useDesktop((s) => s.showAlert)
  const requestClose = useDesktop((s) => s.requestClose)
  const setTitle = useDesktop((s) => s.setTitle)
  const act = useAct()
  const [tab, setTab] = useState<Tab>(kind === 'policy' ? 'Settings' : kind === 'role' ? 'Users' : 'General')
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)
  const [password, setPassword] = useState(false)
  const userActions = useUserActions(useCallback(() => setPassword(true), []))

  // Restored with the desktop, or opened first: nobody has asked yet.
  useEffect(() => {
    if (!loaded) void load()
  }, [loaded, load])

  const fieldsOf = (u?: OrgUser, g?: OrgGroup, p?: OrgPolicy): Fields =>
    u ? { name: u.displayName } : g ? { description: g.description } : p ? { name: p.name, description: p.description, settings: p.settings } : {}
  const saved = fieldsOf(user, group, policy)
  const now: Fields = { ...saved, ...draft?.value }
  const dirty = !!draft && keys(draft.value).some((k) => !same(draft.value[k], saved[k]))

  const name = user?.displayName ?? group?.name ?? policy?.name ?? role?.name ?? 'Properties'
  useEffect(() => setTitle(windowId, dirty ? `${name} *` : name), [dirty, name, setTitle, windowId])

  const edit = (value: Fields) =>
    setDraft((d) => ({
      base: { ...Object.fromEntries(keys(value).map((k) => [k, saved[k]])), ...d?.base },
      value: { ...d?.value, ...value },
    }))
  const revert = () => setDraft(null)

  const save = async (): Promise<boolean> => {
    if (saving || !draft) return false
    setSaving(true)
    try {
      // Someone else may have saved since this was opened.
      await load()
      const s = useOrg.getState()
      if (s.error) {
        void showAlert('stop', name, s.error)
        return false
      }
      const byId = <T extends { id: number }>(list: T[]) => list.find((x) => x.id === id)
      const theirs = fieldsOf(user && byId(s.users), group && byId(s.groups), policy && byId(s.policies))
      const { base, value } = draft
      if (keys(value).some((k) => !same(theirs[k], base[k]) && !same(theirs[k], value[k]))) {
        const answer = await showAlert(
          'warn',
          name,
          'Someone else has changed this since you began. Saving yours replaces theirs.',
          ['Cancel', 'Save Mine'],
          0,
        )
        if (answer !== 1) return false
      }
      const changes: Fields = Object.fromEntries(
        keys(value)
          .filter((k) => !same(value[k], theirs[k]))
          .map((k) => [k, k === 'settings' ? value[k] : (value[k] as string).trim()]),
      )
      const ok = await act(async () => {
        if (!keys(changes).length) return
        if (user) await orgApi.renameUser(id, changes.name!)
        else if (group) await orgApi.describeGroup(id, changes.description!)
        else await orgApi.updatePolicy(id, changes)
      })
      if (ok) revert()
      return ok
    } finally {
      setSaving(false)
    }
  }

  useCloseGuard(windowId, async () => {
    if (!dirty) return true
    const answer = await showAlert('warn', name, `Save changes to “${name}” before closing?`, ['Cancel', "Don't save", 'Save'], 2)
    return answer === 1 || (answer === 2 && (await save()))
  })

  if (!user && !group && !policy && !role) {
    return (
      <div className="org">
        <p className="org-empty">{error ?? (loaded ? 'This has been deleted.' : 'Asking the server…')}</p>
      </div>
    )
  }

  const provider = user && providers.find((p) => p.id === user.provider)
  const mayPolicy = !!policy && mayEdit(policy, groups, can)
  const mayText = user
    ? can('users.manage') && mayChange(user, can) && !!user.account
    : group
      ? can('groups.manage') && mayChange(group, can)
      : mayPolicy
  const fact = (label: string, value: ReactNode) => (
    <>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </>
  )
  const list = (names: string[]) => names.join(', ') || 'None'
  const field = (key: 'name' | 'description', label: string) => (
    <label className="b-field">
      <span>{label}</span>
      <TextControl value={now[key] ?? ''} readOnly={!mayText} onChange={(e) => edit({ [key]: e.target.value })} />
    </label>
  )

  return (
    <div
      className="org"
      onKeyDown={(e) => {
        if (!e.altKey || e.key.toLowerCase() !== 's') return
        e.preventDefault()
        if (dirty) void save()
      }}
    >
      {policy?.everyone ? null : (
        <div className="b-tabs" role="tablist">
          {TABS[kind as keyof typeof TABS].map((t) => (
            <button key={t} type="button" role="tab" className="b-tab" aria-selected={tab === t} onClick={() => setTab(t)}>
              {t}
            </button>
          ))}
        </div>
      )}

      {role ? (
        tab === 'Groups' ? <HeldByGroups role={role} /> : <HeldBy role={role} />
      ) : policy && tab === 'Settings' ? (
        <div className="org-pane b-scroll">
          {can('policies.manage') && !mayPolicy ? (
            <p className="org-note">A group that manages something here has this policy, so only an Administrator can change it.</p>
          ) : null}
          <PolicyEditor
            settings={now.settings ?? {}}
            base={policy.everyone ? null : (policies.find((p) => p.everyone)?.settings ?? {})}
            disabled={!mayPolicy}
            onChange={(settings) => edit({ settings })}
          />
        </div>
      ) : policy && tab === 'Groups' ? (
        <GivenTo policy={policy} />
      ) : policy ? (
        <div className="org-pane b-scroll">
          {field('name', 'Name')}
          {field('description', 'Description')}
          <dl className="org-facts">
            {fact('Given to', `${count(policy.groups.length, 'group')}, ${count(reachedBy(policy, users).length, 'person', 'people')}`)}
            {fact('Decides', describeSettings(policy.settings) || 'Nothing yet')}
          </dl>
        </div>
      ) : tab === 'Member Of' && user ? (
        <MemberOf user={user} />
      ) : tab === 'Members' && group ? (
        <Members group={group} />
      ) : tab === 'Policies' && group ? (
        <GivenPolicies group={group} />
      ) : tab === 'Effective Policy' && user ? (
        <EffectivePolicy user={user} />
      ) : tab === 'Roles' && user ? (
        <Roles
          what="users"
          id={id}
          held={user.roles}
          through={user.groups}
          disabled={provider?.kind === 'anonymous' ? 'A guest cannot have a role: anyone may log in as one.' : undefined}
        />
      ) : tab === 'Roles' && group ? (
        <Roles what="groups" id={id} held={group.roles} />
      ) : (
        <div className="org-pane b-scroll">
          {user ? field('name', 'Full name') : field('description', 'Description')}
          {user && !user.account ? <p className="org-note">Their name comes from {user.provider} when they log in.</p> : null}
          {user ? (
            <>
              <dl className="org-facts">
                {fact('Login', user.username)}
                {user.email ? fact('Email', user.email) : null}
                {fact('Logs in with', user.provider)}
                {fact('Identifier', <span className="b-fixed">{user.subject}</span>)}
                {fact('Status', statusOf(user, providers) || 'Not logged in')}
                {fact('Sessions', user.sessions)}
                {fact('Last login', when(user.lastLogin))}
                {fact('Added', when(user.createdAt))}
              </dl>
              <div className="org-actions">
                {userActions(user).map((a) => (
                  <Button key={a.label} disabled={a.disabled} onClick={a.onSelect}>{a.label}</Button>
                ))}
              </div>
              {manages(user) && !can('roles.manage') ? (
                <p className="org-note">They manage something here, so only an Administrator can change them.</p>
              ) : null}
            </>
          ) : group ? (
            <>
              <dl className="org-facts">
                {fact('Name', group.name)}
                {fact('Members', group.members.toLocaleString())}
                {fact('Policies', list(policiesOf(group, policies).map((p) => p.name)))}
                {fact('Roles', list(roleNames(group.roles, roles)))}
              </dl>
              {!mayFill(group, can) ? (
                <p className="org-note">This group gives a role, so only an Administrator can say who is in it.</p>
              ) : null}
            </>
          ) : null}
        </div>
      )}

      <div className="org-foot">
        {role ? null : <Button disabled={!dirty || saving} onClick={revert}>Revert</Button>}
        <span className="b-spacer" />
        <Button onClick={() => void requestClose(windowId)}>Close</Button>
        {role ? null : <Button isDefault disabled={!dirty || saving} onClick={() => void save()}>Save</Button>}
      </div>
      {password && user ? <PasswordSheet user={user} onClose={() => setPassword(false)} /> : null}
    </div>
  )
}

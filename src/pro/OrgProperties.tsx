import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { builtInApps, type AppProps } from '@/apps/registry'
import { useCloseGuard } from '@/lib/closeGuards'
import { can } from '@/lib/policy'
import { useDesktop } from '@/store/desktop'
import { Box, Button, CheckBox, TextControl } from '@/widgets/controls'
import { BEANCONTAINER, ORGANIZATION } from './appListing'
import { openProperties, PasswordSheet, Table, useAct, useUserActions, type Column } from './OrgParts'
import {
  holdsRole,
  mayChange,
  NEW_POLICY,
  orgApi,
  roleNames,
  statusOf,
  useOrg,
  when,
  type Effective,
  type Holder,
  type Membership,
  type OrgGroup,
  type OrgPolicy,
  type OrgUser,
} from './org'

/**
 * One user, one group or everyone's policy.
 *
 * Memberships and roles are ticks, and each applies at once. A name, a
 * description and a policy are written down and then saved together, as half a
 * policy is one nobody meant anyone to have.
 */

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/* --- tabs --------------------------------------------------------------------- */

function Roles({ what, id, held, disabled }: { what: Holder; id: number; held: string[]; disabled?: string }) {
  const roles = useOrg((s) => s.roles)
  const act = useAct()
  return (
    <div className="org-pane b-scroll">
      <p className="org-note">
        {disabled ??
          (what === 'users'
            ? 'A role lets someone manage this organization. A change applies at once.'
            : 'Everyone in this group holds its roles, and joins or leaves them with it. A change applies at once.')}
      </p>
      {roles.map((r) => (
        <div key={r.id} className="org-role">
          <CheckBox
            label={r.name}
            checked={held.includes(r.id)}
            disabled={!can('roles.manage') || !!disabled}
            onChange={(e) => {
              const on = e.target.checked
              void act(() => orgApi.setRole(what, id, r.id, on))
            }}
          />
          <p className="org-note">{r.description}</p>
        </div>
      ))}
    </div>
  )
}

function MemberOf({ user }: { user: OrgUser }) {
  const groups = useOrg((s) => s.groups)
  const act = useAct()
  const in_ = new Map(user.groups.map((g) => [g.id, g]))
  const may = can('groups.manage') && mayChange(user, can)
  const columns: Column<OrgGroup>[] = [
    {
      title: 'Group',
      text: (g) => g.name,
      cell: (g) => {
        const m = in_.get(g.id)
        // Not ours to take away: it would be back at the next login.
        const locked = m?.sources.includes('idp') && !m.sources.includes('local')
        return (
          <CheckBox
            label={g.name}
            checked={!!m}
            disabled={!may || !mayChange(g, can) || locked}
            onChange={(e) => {
              const on = e.target.checked
              void act(() => orgApi.setMember(g.id, user.id, on))
            }}
          />
        )
      },
    },
    { title: 'Description', text: (g) => g.description },
    { title: 'Given by', text: (g) => source(in_.get(g.id), user.provider) },
  ]
  return (
    <div className="org-pane">
      <p className="org-note">A change applies at once. What {user.provider} says is read again each time they log in.</p>
      <Table label="Member of" columns={columns} rows={groups} id={(g) => g.id} empty="There are no groups yet." />
    </div>
  )
}

const source = (m: Membership | undefined, provider: string) =>
  m ? m.sources.map((s) => (s === 'idp' ? provider : 'BeanWeb')).join(' and ') : ''

function Members({ group }: { group: OrgGroup }) {
  const users = useOrg((s) => s.users)
  const act = useAct()
  const [adding, setAdding] = useState('')
  const may = can('groups.manage') && mayChange(group, can)
  const inside = users.filter((u) => u.groups.some((g) => g.id === group.id))
  const outside = users
    .filter((u) => !inside.includes(u) && mayChange(u, can))
    .sort((a, b) => a.displayName.localeCompare(b.displayName))
  const membership = (u: OrgUser) => u.groups.find((g) => g.id === group.id)
  const columns: Column<OrgUser>[] = [
    { title: 'Name', text: (u) => u.displayName },
    { title: 'Login', text: (u) => u.username },
    { title: 'Given by', text: (u) => source(membership(u), u.provider) },
    {
      title: '',
      text: () => '',
      cell: (u) =>
        membership(u)?.sources.includes('local') ? (
          <Button
            disabled={!may || !mayChange(u, can)}
            aria-label={`Remove ${u.displayName}`}
            onClick={() => void act(() => orgApi.setMember(group.id, u.id, false))}
          >
            Remove
          </Button>
        ) : null,
    },
  ]
  return (
    <div className="org-pane">
      <div className="org-add">
        <select className="b-select" aria-label="User to add" value={adding} disabled={!may} onChange={(e) => setAdding(e.target.value)}>
          <option value="">Choose a user…</option>
          {outside.map((u) => (
            <option key={u.id} value={u.id}>{`${u.displayName} (${u.username}, ${u.provider})`}</option>
          ))}
        </select>
        <Button
          disabled={!may || !adding}
          onClick={() => {
            setAdding('')
            void act(() => orgApi.setMember(group.id, Number(adding), true))
          }}
        >
          Add
        </Button>
      </div>
      <Table
        label="Members"
        columns={columns}
        rows={inside}
        id={(u) => u.id}
        onOpen={(u) => openProperties({ kind: 'user', id: u.id }, u.displayName)}
        empty="Nobody is in this group."
      />
    </div>
  )
}

const SWITCHES = [
  ['allowInstall', 'Install packages from Coffee Shop'],
  ['allowFactoryReset', 'Reset their desktop to how it began'],
  ['allowShutdown', 'Restart and shut down'],
] as const
const SHARED = { none: 'No access', read: 'Read only', write: 'Read and change' }

/** The apps a policy can name. BeanContainer is a switch, and Organization comes with a role. */
const listable = () => builtInApps().filter((a) => a.id !== BEANCONTAINER.id && a.id !== ORGANIZATION.id)

function OtherApps({ ids, disabled, onChange }: { ids: string[]; disabled: boolean; onChange: (ids: string[]) => void }) {
  // As typed: read back out of the policy, a comma would go as soon as it came.
  const [text, setText] = useState(ids.join(', '))
  return (
    <label className="b-field">
      <span>Installed packages, by identifier, with commas between</span>
      <TextControl
        value={text}
        disabled={disabled}
        spellCheck={false}
        placeholder="com.example.crm"
        onChange={(e) => {
          setText(e.target.value)
          onChange([...new Set(e.target.value.split(/[\s,]+/).filter(Boolean))])
        }}
      />
    </label>
  )
}

interface PolicyProps {
  policy: OrgPolicy
  everyone: boolean
  disabled: boolean
  onChange: (policy: OrgPolicy) => void
}

function PolicyEditor({ policy, everyone, disabled, onChange }: PolicyProps) {
  const containers = useOrg((s) => s.containers)
  const known = useMemo(listable, [])
  const isKnown = (id: string) => known.some((a) => a.id === id)
  const set = (patch: Partial<OrgPolicy>) => onChange({ ...policy, ...patch })
  const toggle = (list: string[], id: string, on: boolean) => (on ? [...list, id] : list.filter((x) => x !== id))

  const others = (policy.apps ?? []).filter((id) => !isKnown(id))
  const nameless = [...new Set([...others, ...(policy.startup ?? []).filter((id) => !isKnown(id) && id !== BEANCONTAINER.id)])]
  const openable = [
    ...known,
    ...(containers ? [{ id: BEANCONTAINER.id, name: 'BeanContainer' }] : []),
    ...nameless.map((id) => ({ id, name: id })),
  ]

  return (
    <fieldset className="org-policy" disabled={disabled}>
      <p className="org-note">
        {everyone
          ? 'What everyone may do. A group can only add to it.'
          : 'Added to what everyone may do. A group never takes anything away.'}{' '}
        People see a change when they next log in or reload.
      </p>
      <Box label="Apps">
        <CheckBox label="Every app" checked={policy.apps === null} disabled={disabled} onChange={(e) => set({ apps: e.target.checked ? null : [] })} />
        {policy.apps === null ? null : (
          <>
            <div className="org-apps" role="group" aria-label="Apps">
              {known.map((a) => (
                <CheckBox
                  key={a.id}
                  label={a.name}
                  disabled={disabled}
                  checked={policy.apps!.includes(a.id)}
                  onChange={(e) => set({ apps: toggle(policy.apps!, a.id, e.target.checked) })}
                />
              ))}
            </div>
            <OtherApps ids={others} disabled={disabled} onChange={(ids) => set({ apps: [...policy.apps!.filter(isKnown), ...ids] })} />
          </>
        )}
      </Box>
      <Box label="They may">
        <div className="org-stack">
          <CheckBox
            label={containers ? 'Use BeanContainer, a Linux shell of their own' : 'Use BeanContainer (this server has none)'}
            checked={policy.allowContainer}
            disabled={disabled || (!containers && !policy.allowContainer)}
            onChange={(e) => set({ allowContainer: e.target.checked })}
          />
          {SWITCHES.map(([key, label]) => (
            <CheckBox key={key} label={label} checked={policy[key]} disabled={disabled} onChange={(e) => set({ [key]: e.target.checked })} />
          ))}
        </div>
      </Box>
      <Box label="Shared drive">
        <select
          className="b-select"
          aria-label="Shared drive"
          value={policy.sharedDrive}
          onChange={(e) => set({ sharedDrive: e.target.value as OrgPolicy['sharedDrive'] })}
        >
          {Object.entries(SHARED).map(([value, label]) => (
            <option key={value} value={value}>{label}</option>
          ))}
        </select>
      </Box>
      <Box label="Opens at login">
        <CheckBox
          label="Choose what opens, in place of their own list"
          checked={policy.startup !== null}
          disabled={disabled}
          onChange={(e) => set({ startup: e.target.checked ? [] : null })}
        />
        {policy.startup === null ? null : (
          <div className="org-apps" role="group" aria-label="Opens at login">
            {openable.map((a) => (
              <CheckBox
                key={a.id}
                label={a.name}
                disabled={disabled}
                checked={policy.startup!.includes(a.id)}
                onChange={(e) => set({ startup: toggle(policy.startup!, a.id, e.target.checked) })}
              />
            ))}
          </div>
        )}
        {everyone || policy.startup === null ? null : (
          <label className="org-priority">
            <span>Priority</span>
            <TextControl
              type="number"
              min={0}
              max={10000}
              value={policy.priority}
              onChange={(e) => set({ priority: Math.max(0, Math.min(10000, Math.round(Number(e.target.value)))) })}
            />
            <span className="org-note">In several groups that choose, the lowest number wins.</span>
          </label>
        )}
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
  const { policy, from, unrestricted } = answer
  const role = 'Their role'
  const by = (list: (string | null)[] | undefined) =>
    unrestricted ? role : (list ?? []).map((n) => n ?? 'Everyone').join(', ')
  const yes = (on: boolean) => (on ? 'Yes' : 'No')
  const rows: [string, string, string][] = [
    ...(policy.apps === '*'
      ? [['Apps', 'Every app', by(from.everyApp)] as [string, string, string]]
      : policy.apps
          // It has a line of its own below.
          .filter((id) => id !== BEANCONTAINER.id)
          .map((id): [string, string, string] => [names.get(id) ?? id, 'Yes', id === ORGANIZATION.id ? role : by(from.apps[id])])),
    ['BeanContainer', yes(policy.allowContainer), policy.allowContainer ? by(from.allowContainer) : ''],
    ...SWITCHES.map(([key, label]): [string, string, string] => [label, yes(policy[key]), policy[key] ? by(from[key]) : '']),
    [
      'Shared drive',
      SHARED[policy.sharedDrive],
      policy.sharedDrive === 'none' ? '' : by(policy.sharedDrive === 'write' ? from.sharedWrite : from.sharedRead),
    ],
    [
      'Opens at login',
      policy.startup ? policy.startup.map((id) => names.get(id) ?? id).join(', ') || 'Nothing' : 'Their own list',
      // Only one is in force, and which is a matter of priority.
      policy.startup ? from.startup.map((n) => n ?? 'Everyone').join(', ') : '',
    ],
  ]
  return (
    <div className="org-pane">
      {user.disabled ? <p className="org-note">They are disabled, so none of this reaches them.</p> : null}
      <Table
        label="Effective policy"
        columns={[
          { title: 'What', text: (r) => r[0] },
          { title: 'Allowed', text: (r) => r[1] },
          { title: 'Given by', text: (r) => r[2] },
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

const USER_TABS = ['General', 'Member Of', 'Roles', 'Effective Policy'] as const
const GROUP_TABS = ['General', 'Members', 'Policy', 'Roles'] as const
type Tab = (typeof USER_TABS)[number] | (typeof GROUP_TABS)[number]

/** What it was when editing began, and what it is to be. */
interface Draft<T> {
  base: T
  value: T
}

export function OrgProperties({ windowId, args }: AppProps) {
  const { loaded, error, users, groups, roles, providers, everyone, load } = useOrg()
  const kind = args?.kind
  const id = Number(args?.id)
  const user = kind === 'user' ? users.find((u) => u.id === id) : undefined
  const group = kind === 'group' ? groups.find((g) => g.id === id) : undefined
  const isEveryone = kind === 'everyone'

  const showAlert = useDesktop((s) => s.showAlert)
  const requestClose = useDesktop((s) => s.requestClose)
  const setTitle = useDesktop((s) => s.setTitle)
  const act = useAct()
  const [tab, setTab] = useState<Tab>(isEveryone ? 'Policy' : 'General')
  const [text, setText] = useState<Draft<string> | null>(null)
  const [policy, setPolicy] = useState<Draft<OrgPolicy | null> | null>(null)
  /** Counts what throws a draft away. The editor starts over then, and when the saved policy changes: one field keeps its own text. */
  const [edition, setEdition] = useState(0)
  const [saving, setSaving] = useState(false)
  const [password, setPassword] = useState(false)
  const userActions = useUserActions(useCallback(() => setPassword(true), []))

  // Restored with the desktop, or opened first: nobody has asked yet.
  useEffect(() => {
    if (!loaded) void load()
  }, [loaded, load])

  const savedText = user?.displayName ?? group?.description ?? ''
  const savedPolicy = isEveryone ? everyone : (group?.policy ?? null)
  const nowText = text?.value ?? savedText
  const nowPolicy = policy ? policy.value : savedPolicy
  const textDirty = !!text && text.value !== savedText
  const policyDirty = !!policy && !same(policy.value, savedPolicy)
  const dirty = textDirty || policyDirty

  const name = user?.displayName ?? group?.name ?? (isEveryone ? 'Everyone' : 'Properties')
  useEffect(() => setTitle(windowId, dirty ? `${name} *` : name), [dirty, name, setTitle, windowId])

  const editText = (value: string) => setText({ base: text?.base ?? savedText, value })
  const editPolicy = (value: OrgPolicy | null) => setPolicy({ base: policy ? policy.base : savedPolicy, value })
  const revert = () => {
    setText(null)
    setPolicy(null)
    setEdition((n) => n + 1)
  }

  const save = async (): Promise<boolean> => {
    if (saving) return false
    setSaving(true)
    try {
      // Someone else may have saved since this was opened.
      await load()
      const s = useOrg.getState()
      if (s.error) {
        void showAlert('stop', name, s.error)
        return false
      }
      const theirs = isEveryone ? s.everyone : (s.groups.find((g) => g.id === id)?.policy ?? null)
      if (policyDirty && !same(theirs, policy.base) && !same(theirs, policy.value)) {
        const answer = await showAlert(
          'warn',
          name,
          'Someone else has changed this policy since you began. Saving yours replaces theirs.',
          ['Cancel', 'Save Mine'],
          0,
        )
        if (answer !== 1) return false
      }
      const ok = await act(async () => {
        if (textDirty) {
          await (user ? orgApi.renameUser(id, text.value.trim()) : orgApi.describeGroup(id, text.value.trim()))
          setText(null)
        }
        if (policyDirty) {
          if (policy.value) await orgApi.setPolicy(isEveryone ? null : id, policy.value)
          else await orgApi.deletePolicy(id)
        }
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

  const missing = isEveryone ? !everyone : !user && !group
  if (missing) {
    return (
      <div className="org">
        <p className="org-empty">{error ?? (loaded ? 'This has been deleted.' : 'Asking the server…')}</p>
      </div>
    )
  }

  const target = user ?? group
  const provider = user && providers.find((p) => p.id === user.provider)
  const mayText = !!target && mayChange(target, can) && (user ? can('users.manage') && !!user.account : can('groups.manage'))
  const mayPolicy = can('policies.manage') && (isEveryone || (!!group && mayChange(group, can)))
  const fact = (label: string, value: ReactNode) => (
    <>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </>
  )
  const list = (ids: string[]) => roleNames(ids, roles).join(', ') || 'None'

  return (
    <div
      className="org"
      onKeyDown={(e) => {
        if (!e.altKey || e.key.toLowerCase() !== 's') return
        e.preventDefault()
        if (dirty) void save()
      }}
    >
      {isEveryone ? null : (
        <div className="b-tabs" role="tablist">
          {(user ? USER_TABS : GROUP_TABS).map((t) => (
            <button key={t} type="button" role="tab" className="b-tab" aria-selected={tab === t} onClick={() => setTab(t)}>
              {t}
            </button>
          ))}
        </div>
      )}

      {tab === 'General' ? (
        <div className="org-pane b-scroll">
          <label className="b-field">
            <span>{user ? 'Full name' : 'Description'}</span>
            <TextControl value={nowText} readOnly={!mayText} onChange={(e) => editText(e.target.value)} />
          </label>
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
              {holdsRole(user) && !can('roles.manage') ? (
                <p className="org-note">They hold a role, so only an Administrator can change them.</p>
              ) : null}
            </>
          ) : group ? (
            <>
              <dl className="org-facts">
                {fact('Name', group.name)}
                {fact('Members', group.members)}
                {fact('Roles', list(group.roles))}
              </dl>
              {!mayChange(group, can) ? (
                <p className="org-note">This group holds a role, so only an Administrator can change it.</p>
              ) : null}
            </>
          ) : null}
        </div>
      ) : tab === 'Member Of' && user ? (
        <MemberOf user={user} />
      ) : tab === 'Members' && group ? (
        <Members group={group} />
      ) : tab === 'Effective Policy' && user ? (
        <EffectivePolicy user={user} />
      ) : tab === 'Roles' && user ? (
        <Roles
          what="users"
          id={id}
          held={user.roles}
          disabled={provider?.kind === 'anonymous' ? 'A guest cannot have a role: anyone may log in as one.' : undefined}
        />
      ) : tab === 'Roles' && group ? (
        <Roles what="groups" id={id} held={group.roles} />
      ) : (
        <div className="org-pane b-scroll">
          {nowPolicy ? (
            <>
              <PolicyEditor
                key={`${edition} ${JSON.stringify(savedPolicy)}`}
                policy={nowPolicy}
                everyone={isEveryone}
                disabled={!mayPolicy}
                onChange={editPolicy}
              />
              {isEveryone ? null : (
                <div className="org-actions">
                  <Button disabled={!mayPolicy} onClick={() => editPolicy(null)}>Remove Policy</Button>
                </div>
              )}
            </>
          ) : (
            <>
              <p className="org-note">This group has no policy, so its members get what everyone gets.</p>
              <div className="org-actions">
                <Button
                  disabled={!mayPolicy}
                  onClick={() => {
                    editPolicy(NEW_POLICY)
                    setEdition((n) => n + 1)
                  }}
                >
                  Add a Policy
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      <div className="org-foot">
        <Button disabled={!dirty || saving} onClick={revert}>Revert</Button>
        <span className="b-spacer" />
        <Button onClick={() => void requestClose(windowId)}>Close</Button>
        <Button isDefault disabled={!dirty || saving} onClick={() => void save()}>Save</Button>
      </div>
      {password && user ? <PasswordSheet user={user} onClose={() => setPassword(false)} /> : null}
    </div>
  )
}

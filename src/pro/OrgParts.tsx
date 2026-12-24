import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { can } from '@/lib/policy'
import { useDesktop } from '@/store/desktop'
import { Button, TextControl } from '@/widgets/controls'
import type { MenuItem } from '@/widgets/Menu'
import { launchApp } from '@/apps/registry'
import { compare, count, mayChange, mayEdit, mayFill, orgApi, some, useOrg, type OrgGroup, type OrgPolicy, type OrgUser } from './org'

/** What the Organization window and its Properties windows are both made of. */

export const PROPERTIES = 'orgproperties'
export type Subject = { kind: 'user' | 'group' | 'policy'; id: number } | { kind: 'role'; id: string }

export function openProperties(subject: Subject, title: string) {
  const id = String(subject.id)
  // One window per subject: a second would be a second set of unsaved edits.
  const { windows, focusWindow, minimizeWindow } = useDesktop.getState()
  const open = Object.values(windows).find((w) => w.appId === PROPERTIES && w.args?.kind === subject.kind && w.args?.id === id)
  if (!open) return void launchApp(PROPERTIES, { kind: subject.kind, id }, title)
  minimizeWindow(open.id, false)
  focusWindow(open.id)
}

/** Do something on the server, then look again. A refusal is shown, and false. */
export function useAct() {
  const showAlert = useDesktop((s) => s.showAlert)
  return useCallback(
    async (what: () => Promise<unknown>): Promise<boolean> => {
      let ok = true
      try {
        await what()
      } catch (e) {
        ok = false
        void showAlert('stop', 'Organization', (e as Error).message)
      }
      // After a refusal too: it is often because someone else got there first.
      await useOrg.getState().load()
      return ok
    },
    [showAlert],
  )
}

/* --- a table ----------------------------------------------------------------- */

export interface Column<T> {
  title: string
  text: (row: T) => string
  /** What it sorts by, where that is not the text. */
  by?: (row: T) => string | number
  /** Its share of the width, and the least it shrinks to, in pixels. */
  width?: number
  /** Shown whole, on as many lines as it takes. For short lists only. */
  wrap?: boolean
  /** Drawn in place of the text. */
  cell?: (row: T) => ReactNode
}

interface TableProps<T> {
  label: string
  columns: Column<T>[]
  rows: T[]
  id: (row: T) => string | number
  selected?: string | number | null
  onSelect?: (row: T) => void
  onOpen?: (row: T) => void
  onMenu?: (e: React.MouseEvent, row: T) => void
  empty: string
  /** Leaves the order it came in, and the headings plain. */
  unsorted?: boolean
  /** Offers to search it once it is long, saying what it is a list of. */
  find?: string
}

/** Rows drawn at first, and with each scroll to the end. All of a thousand would be slow at every key typed. */
const STEP = 150
const LONG = 20
const WIDTH = 110

export function Table<T>({ label, columns, rows, id, selected, onSelect, onOpen, onMenu, empty, unsorted, find }: TableProps<T>) {
  const [sort, setSort] = useState({ column: 0, down: false })
  const [query, setQuery] = useState('')
  const [drawn, setDrawn] = useState(STEP)
  const long = !!find && rows.length > LONG
  const wanted = long ? query.trim().toLowerCase() : ''
  const found = useMemo(
    () => (wanted ? rows.filter((row) => columns.some((c) => c.text(row).toLowerCase().includes(wanted))) : rows),
    [columns, rows, wanted],
  )
  const sorted = useMemo(() => {
    if (unsorted) return found
    const { text, by = (row: T) => text(row).toLowerCase() } = columns[sort.column] ?? columns[0]
    const order = found
      .map((row) => ({ row, by: by(row) }))
      .sort(({ by: x }, { by: y }) => (typeof x === 'number' && typeof y === 'number' ? x - y : compare(String(x), String(y))))
      .map(({ row }) => row)
    return sort.down ? order.reverse() : order
  }, [columns, found, sort, unsorted])
  const total = columns.reduce((n, c) => n + (c.width ?? WIDTH), 0)

  return (
    <>
    {long ? (
      <div className="org-find">
        <TextControl type="search" aria-label={`Find in ${label}`} placeholder="Find in this list" value={query} onChange={(e) => setQuery(e.target.value)} />
        <span role="status">{wanted ? `${found.length.toLocaleString()} of ${count(rows.length, find)}` : count(rows.length, find)}</span>
      </div>
    ) : null}
    <div
      className="org-table b-scroll"
      onScroll={(e) => {
        const { scrollTop, clientHeight, scrollHeight } = e.currentTarget
        if (drawn < sorted.length && scrollTop + clientHeight > scrollHeight - 600) setDrawn(drawn + STEP)
      }}
    >
      <table className="b-table" aria-label={label} aria-rowcount={sorted.length + 1} style={{ minWidth: total }}>
        <colgroup>
          {columns.map((c) => (
            <col key={c.title} style={{ width: `${((c.width ?? WIDTH) / total) * 100}%` }} />
          ))}
        </colgroup>
        <thead>
          <tr>
            {columns.map((c, i) => (
              <th key={c.title} aria-sort={unsorted || sort.column !== i ? undefined : sort.down ? 'descending' : 'ascending'}>
                {unsorted ? (
                  c.title
                ) : (
                  <button type="button" className="org-sort" onClick={() => setSort({ column: i, down: sort.column === i && !sort.down })}>
                    {c.title}
                    {sort.column === i ? <span aria-hidden>{sort.down ? ' ▾' : ' ▴'}</span> : null}
                  </button>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.slice(0, drawn).map((row) => (
            <tr
              key={id(row)}
              data-selected={selected === id(row)}
              tabIndex={onSelect ? 0 : undefined}
              onClick={() => onSelect?.(row)}
              onDoubleClick={() => onOpen?.(row)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.target !== e.currentTarget) return
                onSelect?.(row)
                onOpen?.(row)
              }}
              onContextMenu={(e) => onMenu?.(e, row)}
            >
              {columns.map((c) => (
                <td key={c.title} data-wrap={c.wrap} title={c.cell || c.wrap ? undefined : c.text(row)}>
                  {c.cell ? c.cell(row) : c.text(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {found.length === 0 ? <p className="org-empty">{rows.length ? 'Nothing matches.' : empty}</p> : null}
    </div>
    </>
  )
}

/* --- a window's own dialog ------------------------------------------------------ */

interface SheetProps {
  title: string
  action: string
  children: ReactNode
  /** Throws what is wrong, to be shown here with everything typed still in place. */
  onSubmit: () => Promise<void>
  onClose: () => void
}

export function Sheet({ title, action, children, onSubmit, onClose }: SheetProps) {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const heading = useId()
  const form = useRef<HTMLFormElement>(null)
  useEffect(() => form.current?.querySelector<HTMLInputElement>('input, select')?.focus(), [])
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    try {
      await onSubmit()
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }
  return (
    <div className="b-sheet-scrim">
      <form
        ref={form}
        className="b-sheet"
        role="dialog"
        aria-labelledby={heading}
        onSubmit={(e) => void submit(e)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose()
        }}
      >
        <h2 id={heading} className="b-sheet-title">{title}</h2>
        <div className="b-sheet-body">
          {children}
          {error ? <p className="b-sheet-error" role="alert">{error}</p> : null}
        </div>
        <div className="b-sheet-buttons">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" isDefault disabled={busy}>{action}</Button>
        </div>
      </form>
    </div>
  )
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="b-field">
      <span>{label}</span>
      {children}
    </label>
  )
}

/** A new password, twice. */
export function usePasswords(min = 10) {
  const [first, setFirst] = useState('')
  const [second, setSecond] = useState('')
  return {
    password: first,
    check() {
      if (first.length < min) throw new Error(`A password needs at least ${min} characters.`)
      if (first !== second) throw new Error('The two passwords are not the same.')
    },
    fields: (
      <>
        <Field label={`Password (at least ${min} characters)`}>
          <TextControl type="password" autoComplete="new-password" value={first} onChange={(e) => setFirst(e.target.value)} />
        </Field>
        <Field label="Password again">
          <TextControl type="password" autoComplete="new-password" value={second} onChange={(e) => setSecond(e.target.value)} />
        </Field>
      </>
    ),
  }
}

export function PasswordSheet({ user, onClose }: { user: OrgUser; onClose: () => void }) {
  const provider = useOrg((s) => s.providers.find((p) => p.id === user.provider))
  const { password, check, fields } = usePasswords(provider?.minPassword)
  return (
    <Sheet
      title={`Set a password for ${user.displayName}`}
      action="Set Password"
      onClose={onClose}
      onSubmit={async () => {
        check()
        await orgApi.setPassword(user.id, password)
        onClose()
        await useOrg.getState().load()
      }}
    >
      <p className="org-note">This logs them out everywhere, and unlocks the account.</p>
      {fields}
    </Sheet>
  )
}

/* --- what can be done to someone -------------------------------------------------- */

export function useUserActions(onPassword: (user: OrgUser) => void) {
  const act = useAct()
  const showAlert = useDesktop((s) => s.showAlert)
  const self = useOrg((s) => s.self)
  return useCallback(
    (user: OrgUser): MenuItem[] => {
      const may = can('users.manage') && mayChange(user, can)
      const other = may && user.id !== self
      const ask = async (title: string, text: string, yes: string, what: () => Promise<unknown>) => {
        if ((await showAlert('warn', title, text, ['Cancel', yes], 0)) === 1) await act(what)
      }
      return [
        ...(user.account
          ? [
              { label: 'Set Password…', disabled: !may, onSelect: () => onPassword(user) },
              { label: 'Unlock', disabled: !may || !user.account.locked, onSelect: () => void act(() => orgApi.unlock(user.id)) },
            ]
          : []),
        { label: 'Log Out Everywhere', disabled: !may || !user.sessions, onSelect: () => void act(() => orgApi.signOut(user.id)) },
        user.disabled
          ? { label: 'Enable', disabled: !other, onSelect: () => void act(() => orgApi.setDisabled(user.id, false)) }
          : {
              label: 'Disable…',
              disabled: !other,
              onSelect: () =>
                void ask(
                  'Disable User',
                  `This logs ${user.displayName} out, and they cannot log in until you enable them again. Their desktop is kept, but anything they have not saved is lost.`,
                  'Disable',
                  () => orgApi.setDisabled(user.id, true),
                ),
            },
        {
          label: 'Delete…',
          disabled: !other,
          onSelect: () =>
            void ask(
              'Delete User',
              `This deletes ${user.displayName} and everything on their desktop. It cannot be undone.` +
                (user.account
                  ? ''
                  : `\n\nIt does not keep them out: they can log in with ${user.provider} again, to an empty desktop. To keep them out, disable them instead.`),
              'Delete',
              () => orgApi.deleteUser(user.id),
            ),
        },
      ]
    },
    [act, onPassword, self, showAlert],
  )
}

export function useGroupActions() {
  const act = useAct()
  const showAlert = useDesktop((s) => s.showAlert)
  return useCallback(
    (group: OrgGroup): MenuItem[] => [
      {
        label: 'Delete…',
        disabled: !can('groups.manage') || !mayFill(group, can),
        onSelect: () =>
          void (async () => {
            const text =
              `Its ${group.members === 1 ? 'one member loses' : `${group.members.toLocaleString()} members lose`} whatever only this group gave them.` +
              '\n\nIf your identity provider sends this group, it is back the next time a member logs in, without its policies or roles.'
            if ((await showAlert('warn', `Delete ${group.name}?`, text, ['Cancel', 'Delete'], 0)) === 1) {
              await act(() => orgApi.deleteGroup(group.id))
            }
          })(),
      },
    ],
    [act, showAlert],
  )
}

export function usePolicyActions() {
  const act = useAct()
  const showAlert = useDesktop((s) => s.showAlert)
  const groups = useOrg((s) => s.groups)
  return useCallback(
    (policy: OrgPolicy): MenuItem[] => [
      {
        label: 'Delete…',
        disabled: policy.everyone || !mayEdit(policy, groups, can),
        onSelect: () =>
          void (async () => {
            const names = groups.filter((g) => policy.groups.includes(g.id)).map((g) => g.name)
            const text = names.length
              ? `${some(names)} ${names.length === 1 ? 'has' : 'have'} it. Their members go back to what Everyone gets, unless another of their policies says otherwise.`
              : 'No group has it.'
            if ((await showAlert('warn', `Delete ${policy.name}?`, text, ['Cancel', 'Delete'], 0)) === 1) {
              await act(() => orgApi.deletePolicy(policy.id))
            }
          })(),
      },
    ],
    [act, groups, showAlert],
  )
}

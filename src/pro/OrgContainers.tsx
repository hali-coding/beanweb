import { useCallback, useEffect, useState } from 'react'
import { can } from '@/lib/policy'
import { useDesktop } from '@/store/desktop'
import { Button, TextControl } from '@/widgets/controls'
import type { MenuItem } from '@/widgets/Menu'
import { keepLabel } from './container'
import { Field, Sheet, useAct, type Column } from './OrgParts'
import { count, mayChange, megabytes, orgApi, useOrg, type OrgContainer, type OrgContainers, type OrgUser } from './org'

/** The Organization window's *Containers*: everyone's BeanContainer that is running, and what they may all use. */

/**
 * Asked for when the place is opened and on *Refresh*, like the log, and not
 * with the directory: it is another server's to answer, and that one may be down.
 */
export function useContainers(wanted: boolean) {
  const version = useOrg((s) => s.version)
  const [state, setState] = useState<{ now: OrgContainers | null; error: string | null }>({ now: null, error: null })
  useEffect(() => {
    if (!wanted) return
    let over = false
    orgApi.containers().then(
      (now) => !over && setState({ now, error: null }),
      (e: Error) => !over && setState({ now: null, error: e.message }),
    )
    return () => {
      over = true
    }
  }, [wanted, version])
  return state
}

export const mayLimit = () => can('containers.manage')

/** How long since, to the nearest that matters: a date would not fit the column. */
function since(ms: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() - ms) / 60_000))
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? count(hours, 'hour') : count(Math.floor(hours / 24), 'day')
}

const nameOf = (user: OrgUser | undefined) => user?.displayName ?? 'A deleted user'

export const containerColumns = (userOf: (c: OrgContainer) => OrgUser | undefined): Column<OrgContainer>[] => [
  { title: 'Name', text: (c) => nameOf(userOf(c)), width: 130 },
  { title: 'Login', text: (c) => userOf(c)?.username ?? '', width: 90 },
  {
    title: 'Windows',
    text: (c) => (c.idleSince === null ? `${c.windows} open` : `None for ${since(c.idleSince)}`),
    by: (c) => c.idleSince ?? Infinity,
    width: 125,
  },
  { title: 'Running for', text: (c) => since(Date.parse(c.started)), by: (c) => -Date.parse(c.started), width: 90 },
  { title: 'Keeps running', text: (c) => keepLabel(c.keep), by: (c) => c.keep ?? Infinity, width: 105 },
  { title: 'Memory', text: (c) => megabytes(c.memory), by: (c) => c.memory, width: 65 },
]

export function useContainerActions() {
  const act = useAct()
  const showAlert = useDesktop((s) => s.showAlert)
  return useCallback(
    (c: OrgContainer, user: OrgUser | undefined): MenuItem[] => [
      {
        label: 'Stop…',
        disabled: !can('containers.manage') || (!!user && !mayChange(user, can)),
        onSelect: () =>
          void (async () => {
            const text = user
              ? `Whatever is running in ${user.displayName}’s container ends, unsaved work included. Their files are kept.` +
                '\n\nIt does not keep them out: opening BeanContainer starts it again. For that, take the BeanContainer role from them.'
              : 'Whatever is running in this container ends. It belonged to a deleted user. Its files are kept.'
            if ((await showAlert('warn', 'Stop Container', text, ['Cancel', 'Stop'], 0)) === 1) await act(() => orgApi.stopContainer(c.key))
          })(),
      },
    ],
    [act, showAlert],
  )
}

export function LimitsSheet({ now, onClose }: { now: OrgContainers; onClose: () => void }) {
  const { limits, defaults, ceiling } = now
  const [running, setRunning] = useState(String(limits.running))
  const [memory, setMemory] = useState(String(limits.memory))
  const whole = (text: string) => (/^\d{1,7}$/.test(text.trim()) ? Number(text) : 0)
  const all = whole(running) * whole(memory)
  return (
    <Sheet
      title="Container limits"
      action="Save"
      onClose={onClose}
      onSubmit={async () => {
        if (!whole(running) || !whole(memory)) throw new Error('Both are whole numbers above zero.')
        await orgApi.setContainerLimits({ running: whole(running), memory: whole(memory) })
        onClose()
        await useOrg.getState().load()
      }}
    >
      <Field label="Running at once">
        <TextControl inputMode="numeric" autoComplete="off" value={running} onChange={(e) => setRunning(e.target.value)} />
      </Field>
      <Field label="Memory for each, in MB">
        <TextControl inputMode="numeric" autoComplete="off" value={memory} onChange={(e) => setMemory(e.target.value)} />
      </Field>
      <p className="org-note" role="status">
        {all ? `Up to ${megabytes(all)} together${ceiling ? `, of the ${megabytes(ceiling)} this server has for them` : ''}.` : ''}
      </p>
      <p className="org-note">
        Nobody’s container is stopped by this. A lower number only holds back the next one to start, and a container gets its
        new memory the next time it starts. One that runs out of memory stops, and everything running in it ends.
      </p>
      <div>
        <Button
          disabled={whole(running) === defaults.running && whole(memory) === defaults.memory}
          onClick={() => {
            setRunning(String(defaults.running))
            setMemory(String(defaults.memory))
          }}
        >
          Use Server Defaults
        </Button>
      </div>
    </Sheet>
  )
}

import { useCallback, useEffect, useState } from 'react'
import { launchApp, registerApp, type AppProps } from '@/apps/registry'
import { DriveIcon } from '@/lib/icons'
import { can, getPolicy } from '@/lib/policy'
import { useDesktop } from '@/store/desktop'
import { Box, Button } from '@/widgets/controls'
import type { MenuItem } from '@/widgets/Menu'
import { DriveForm } from './DriveForm'
import { useDrives } from './drives'
import { useAct, type Column } from './OrgParts'
import { Adder } from './Picker'
import { count, orgApi, useOrg, type DriveAccess, type DriveSharing, type OrgDrive, type OrgUser, type PersonalDrive } from './org'

/** The Organization window's *Drives*: the S3 buckets it gives its people, and which of them have their own. */

type AnyDrive = OrgDrive | PersonalDrive
const WINDOW = 'orgdrive'

/** Asked for when it is wanted and after a change, as the containers are. */
export function useOrgDrives(wanted: boolean) {
  const version = useOrg((s) => s.version)
  const [state, setState] = useState<{ now: AnyDrive[] | null; error: string | null }>({ now: null, error: null })
  useEffect(() => {
    if (!wanted) return
    let over = false
    orgApi.drives().then(
      (now) => !over && setState({ now, error: null }),
      (e: Error) => !over && setState({ now: null, error: e.message }),
    )
    return () => {
      over = true
    }
  }, [wanted, version])
  return state
}

export const mayDrives = () => can('drives.manage')

/** What the administrator has in the root themselves may just have changed. */
const mine = async () => {
  if (getPolicy().drives) await useDrives.getState().refresh().catch(() => undefined)
}

export function openDrive(drive: OrgDrive | null) {
  const { windows, focusWindow, minimizeWindow } = useDesktop.getState()
  const open = Object.values(windows).find((w) => w.appId === WINDOW && (w.args?.id ?? null) === (drive?.id ?? null))
  if (!open) return void launchApp(WINDOW, drive ? { id: drive.id } : undefined, drive?.name ?? 'New drive')
  minimizeWindow(open.id, false)
  focusWindow(open.id)
}

const ACCESS: Record<DriveAccess, string> = { none: 'No access', read: 'Read only', write: 'Read and change' }

function whoHas(d: AnyDrive): string {
  if (d.owner !== null) return 'Only them'
  const groups = d.groups.length ? count(d.groups.length, 'group') : ''
  if (d.everyone === 'none') return groups || 'Nobody yet'
  return `Everyone${d.everyone === 'read' ? ' (read only)' : ''}${groups && `, ${groups}`}`
}

const host = (endpoint: string) => endpoint.replace(/^https?:\/\//, '')

export const driveColumns = (userOf: (id: number) => OrgUser | undefined): Column<AnyDrive>[] => [
  { title: 'Name', text: (d) => d.name, width: 90 },
  { title: 'Belongs to', text: (d) => (d.owner === null ? 'The organisation' : (userOf(d.owner)?.displayName ?? 'Somebody')), width: 105 },
  { title: 'Who has it', text: whoHas, width: 115 },
  { title: 'Bucket', text: (d) => (d.owner === null ? [d.bucket, d.prefix].filter(Boolean).join('/') : ''), width: 90 },
  { title: 'Server', text: (d) => host(d.endpoint), width: 125 },
  {
    title: 'Status',
    text: (d) => (d.owner !== null ? '' : d.keyHint === null ? 'Needs its keys again' : d.readOnly || !d.safeWrites ? 'Read only' : ''),
    width: 80,
  },
]

export function useDriveActions() {
  const act = useAct()
  const showAlert = useDesktop((s) => s.showAlert)
  return useCallback(
    (d: AnyDrive, owner: OrgUser | undefined): MenuItem[] => [
      // Somebody's own can be taken away, and not looked into.
      { label: 'Properties…', disabled: d.owner !== null, onSelect: () => d.owner === null && openDrive(d) },
      { separator: true },
      {
        label: 'Remove…',
        disabled: !mayDrives(),
        onSelect: () =>
          void (async () => {
            const text =
              (d.owner === null ? 'Everyone who has it loses it at once. ' : `${owner?.displayName ?? 'Its owner'} loses it at once, and can add it again if their policy allows. `) +
              'BeanWeb forgets its keys. What is in the bucket stays there.'
            if ((await showAlert('warn', `Remove ${d.name}?`, text, ['Cancel', 'Remove'], 0)) !== 1) return
            await act(() => orgApi.deleteDrive(d.id))
            await mine()
          })(),
      },
    ],
    [act, showAlert],
  )
}

function Access({ label, value, none, onChange }: { label: string; value: DriveAccess; none?: boolean; onChange: (to: DriveAccess) => void }) {
  return (
    <select className="b-select" aria-label={label} value={value} onChange={(e) => onChange(e.target.value as DriveAccess)}>
      {(Object.keys(ACCESS) as DriveAccess[]).filter((a) => none || a !== 'none').map((a) => (
        <option key={a} value={a}>{ACCESS[a]}</option>
      ))}
    </select>
  )
}

function Properties({ windowId, drive }: { windowId: string; drive: OrgDrive | null }) {
  const groups = useOrg((s) => s.groups)
  const [start] = useState<DriveSharing>(() => ({ everyone: drive?.everyone ?? 'none', groups: drive?.groups.map((g) => ({ ...g, id: Number(g.id) })) ?? [] }))
  const [sharing, setSharing] = useState(start)
  const given = new Map(sharing.groups.map((g) => [g.id, g.access]))
  const setGroup = (id: number, access: 'read' | 'write' | null) =>
    setSharing({
      ...sharing,
      groups: access
        ? given.has(id)
          ? sharing.groups.map((g) => (g.id === id ? { id, access } : g))
          : [...sharing.groups, { id, access }]
        : sharing.groups.filter((g) => g.id !== id),
    })
  return (
    <DriveForm
      windowId={windowId}
      saved={drive}
      changed={JSON.stringify(sharing) !== JSON.stringify(start)}
      test={(form) => orgApi.testDrive({ ...form, ...sharing }, drive?.id)}
      save={async (form) => {
        const writes = await orgApi.saveDrive({ ...form, ...sharing }, drive?.id)
        await useOrg.getState().load()
        await mine()
        return writes
      }}
    >
      <Box label="Who has it">
        <div className="drive-who">
          <label>
            <span>Everyone</span>
            <Access none label="Everyone" value={sharing.everyone} onChange={(everyone) => setSharing({ ...sharing, everyone })} />
          </label>
          {sharing.groups.map((g) => {
            const name = groups.find((x) => x.id === g.id)?.name ?? 'A deleted group'
            return (
              <label key={g.id}>
                <span>{name}</span>
                <div>
                  <Access label={name} value={g.access} onChange={(to) => setGroup(g.id, to as 'read' | 'write')} />
                  <Button aria-label={`Remove ${name}`} onClick={() => setGroup(g.id, null)}>Remove</Button>
                </div>
              </label>
            )
          })}
        </div>
        <Adder
          label="Add a group"
          what="group"
          options={groups.filter((g) => !given.has(g.id)).map((g) => ({ id: g.id, name: g.name, detail: g.description }))}
          onAdd={(id) => setGroup(id, 'read')}
        />
        <p className="drive-note">Someone in several groups has the most that any of them gives. They get a new drive the next time they log in.</p>
      </Box>
    </DriveForm>
  )
}

function OrgDriveWindow({ windowId, args }: AppProps) {
  const load = useOrg((s) => s.load)
  const loaded = useOrg((s) => s.loaded)
  const { now, error } = useOrgDrives(true)
  useEffect(() => {
    if (!loaded) void load()
  }, [load, loaded])
  // Kept as it was when the window opened: what is typed is a change to that.
  const [drive, setDrive] = useState<OrgDrive | null>(null)
  const found = now?.find((d): d is OrgDrive => d.id === args?.id && d.owner === null)
  useEffect(() => {
    if (found) setDrive((was) => was ?? found)
  }, [found])
  if (args?.id && !drive) return <p className="org-empty">{error ?? (now ? 'This drive is not here any more.' : 'Asking the server…')}</p>
  return <Properties windowId={windowId} drive={drive} />
}

export function installOrgDrives() {
  registerApp({
    id: WINDOW,
    name: 'Drive',
    component: OrgDriveWindow,
    icon: DriveIcon,
    hidden: true,
    defaultW: 440,
    defaultH: 600,
    minW: 320,
    minH: 280,
  })
}

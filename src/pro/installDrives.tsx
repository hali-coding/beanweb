import type { AppProps } from '@/apps/registry'
import { launchApp, registerApp } from '@/apps/registry'
import { DriveIcon } from '@/lib/icons'
import { setOwnDrives } from '@/lib/ownDrives'
import { getPolicy } from '@/lib/policy'
import { useDesktop } from '@/store/desktop'
import { useFs } from '@/store/fs'
import { Box, Button } from '@/widgets/controls'
import { drivesApi, type DriveInfo } from './api'
import { DriveForm } from './DriveForm'
import { desktop, removeOwnDrives, useDrives } from './drives'
import './drives.css'

/** The user's own S3 drives: the window for one's settings, and the box in Preferences that lists them. */

const SETTINGS = 'drivesettings'

/** One window for each drive: two would be two sets of unsaved edits. */
function openSettings(id: string | null) {
  const { windows, focusWindow, minimizeWindow } = useDesktop.getState()
  const open = Object.values(windows).find((w) => w.appId === SETTINGS && (w.args?.id ?? null) === id)
  if (open) {
    minimizeWindow(open.id, false)
    focusWindow(open.id)
  } else {
    launchApp(SETTINGS, id ? { id } : undefined, useDrives.getState().drives.find((d) => d.id === id)?.name ?? 'New drive')
  }
}

function DriveSettings({ windowId, args }: AppProps) {
  const drive = useDrives((s) => s.drives.find((d) => d.id === args?.id))
  if (args?.id && !drive?.settings) return <p className="drive drive-body">This drive is not here any more.</p>
  return (
    <DriveForm
      windowId={windowId}
      saved={drive?.settings ?? null}
      test={(form) => drivesApi.test(form, drive?.id)}
      save={async (form) => {
        const writes = await drivesApi.save(form, drive?.id)
        await useDrives.getState().refresh()
        return writes
      }}
      refuse={(form) => {
        const name = form.name.trim()
        // Their own folder would have to make way for it. The server knows about the other drives.
        const taken = name !== drive?.name && name !== drive?.settings?.name && useFs.getState().nodes[`/${name}`]
        return name && taken ? `There is already a "${name}" in the root.` : null
      }}
    />
  )
}

async function remove(drive: DriveInfo) {
  const { showAlert } = useDesktop.getState()
  const text = `BeanWeb forgets "${drive.name}" and its keys. What is in the bucket stays there.`
  if ((await showAlert('warn', 'Remove Drive', text, ['Cancel', 'Remove'], 0)) !== 1) return
  try {
    await drivesApi.remove(drive.id)
    await useDrives.getState().refresh()
  } catch (e) {
    void showAlert('stop', 'Remove Drive', (e as Error).message)
  }
}

function DrivesBox() {
  const drives = useDrives((s) => s.drives)
  const own = drives.filter((d) => d.mine)
  return (
    <Box label="Drives">
      {own.length ? (
        <ul className="drive-list" aria-label="Your drives">
          {own.map((d) => (
            <li key={d.id}>
              <DriveIcon size={16} />
              <span title={d.settings?.endpoint}>
                {d.name} <small>{[d.settings?.bucket, !d.writable && 'read only', d.settings?.keyHint === null && 'needs its keys again'].filter(Boolean).join(', ')}</small>
              </span>
              <Button aria-label={`Edit ${d.name}`} onClick={() => openSettings(d.id)}>Edit…</Button>
              <Button aria-label={`Remove ${d.name}`} onClick={() => void remove(d)}>Remove…</Button>
            </li>
          ))}
        </ul>
      ) : null}
      <Button onClick={() => openSettings(null)}>Add Drive…</Button>
      <p className="prefs-note">An S3 bucket of yours, shown in the root beside the disk. Only you can open it.</p>
    </Box>
  )
}

/** Called by `pro/main.tsx` before the desktop's first render, for people who have drives at all. */
export function installDrives() {
  desktop.alert = (title, text) => void useDesktop.getState().showAlert('stop', title, text)
  desktop.settings = openSettings
  setOwnDrives({ Box: getPolicy().allowOwnDrives ? DrivesBox : null, disconnect: removeOwnDrives })
  registerApp({
    id: SETTINGS,
    name: 'Drive',
    component: DriveSettings,
    icon: DriveIcon,
    hidden: true,
    defaultW: 420,
    defaultH: 540,
    minW: 300,
    minH: 260,
  })
}

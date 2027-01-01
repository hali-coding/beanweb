import { create } from 'zustand'
import { addDrive, mountDrive } from '@/lib/drives'
import { driveApi, drivesApi, ProError, type DriveInfo } from './api'
import { s3Drive, type ProS3Drive } from './s3Drive'

/**
 * The S3 drives this person has: the list the server gives, and each of them
 * mounted in the root. Asked for at boot and after a change made here, and not
 * on a timer.
 *
 * Imported before any store that reads a record (`pro/main.tsx`), so it may not
 * import one.
 */

interface DrivesStore {
  drives: DriveInfo[]
  /** Look again, and show what there is now. Rejects when the server cannot be asked. */
  refresh: () => Promise<void>
}

const mounted = new Map<string, { info: string; root: string; drive: ProS3Drive }>()

/** Set by `pro/main.tsx`, which is where the desktop is loaded from. */
export const desktop = {
  alert: (_title: string, _text: string): void => undefined,
  /** Open the window for one drive's settings; null for a new one. */
  settings: (_id: string | null): void => undefined,
}

/** Another list, or a drive the server says is gone: not twice at once. */
let latest = 0

export const useDrives = create<DrivesStore>((set, get) => ({
  drives: [],
  refresh: async () => {
    const mine = ++latest
    const drives = await drivesApi.list()
    if (mine !== latest) return
    const now = new Map(drives.map((d) => [d.id, d]))
    const say = (d: DriveInfo) => JSON.stringify(d)
    // All that go before any that come: two drives may have exchanged names.
    for (const [id, was] of mounted) {
      const info = now.get(id)
      if (info && say(info) === was.info) continue
      mountDrive(was.root, null)
      mounted.delete(id)
    }
    for (const d of drives) {
      if (mounted.has(d.id)) continue
      const drive = s3Drive(
        { name: d.name, writable: d.writable, configure: d.mine ? () => desktop.settings(d.id) : undefined },
        {
          api: driveApi(d.id),
          onFailure: (message) => desktop.alert(d.name, message),
          // Deleted or taken away while this desktop was open.
          onGone: () => void get().refresh().catch(() => undefined),
        },
      )
      mounted.set(d.id, { info: say(d), root: `/${d.name}`, drive })
      mountDrive(`/${d.name}`, drive)
    }
    set({ drives })
  },
}))

export const drivesDirty = () => [...mounted.values()].some((m) => m.drive.dirty())
export const flushDrives = async () => {
  for (const { drive } of [...mounted.values()]) await drive.flush()
}

/** Disconnect every drive of one's own. What is in the buckets stays. */
export async function removeOwnDrives() {
  await drivesApi.removeAll()
  await useDrives.getState().refresh()
}

/** Mount what there is. A server that cannot say is no reason not to boot. */
export async function startDrives({ own }: { own: boolean }) {
  if (own) addDrive.set(() => desktop.settings(null))
  await useDrives.getState().refresh().catch((e: unknown) => {
    if (e instanceof ProError && e.status === 404) return
    console.warn('Your drives could not be loaded.', e)
  })
}

/** For the tests: this is a module singleton. */
export function resetDrives() {
  latest += 1
  for (const { root } of mounted.values()) mountDrive(root, null)
  mounted.clear()
  addDrive.set(null)
  useDrives.setState({ drives: [] })
}

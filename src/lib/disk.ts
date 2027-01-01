import { useDesktop } from '@/store/desktop'
import { useFs } from '@/store/fs'
import { usePackages } from '@/store/packages'
import { useSettings } from '@/store/settings'
import { clearProgress } from '@/lib/beanchallenge/progress'
import { getContainer } from '@/lib/container'
import { getOwnDrives } from '@/lib/ownDrives'
import { cancelInstalls, removePackage } from '@/lib/packages/install'

/**
 * Factory reset: confirm, quit every application, then restore everything a
 * first boot would find.
 *
 * Lives here rather than in either caller because About and Preferences both
 * offer it, and a destructive action's wording must not be able to drift
 * between the two places that offer it.
 *
 * It is the Restart sequence with a wipe at the bottom, not a wipe followed by
 * a restart. Quitting first is the whole point: a window with unsaved work can
 * refuse, and then nothing has been touched -- where wiping first would leave
 * StyledEdit pointing at a file that no longer exists and a package's window
 * running with no code behind it. `beginShutdown('reset')` raises the one
 * confirmation; `shell/Shutdown.tsx` calls `factoryReset` once every window
 * has gone, then boots.
 *
 * Resolves true if the sequence was started.
 */
export function confirmFactoryReset(): Promise<boolean> {
  return useDesktop.getState().beginShutdown('reset')
}

/**
 * The wipe. Every piece of state that outlives a reload is listed here, and a
 * new one has to be added -- the same rule as `tests/setup.ts`'s reset literal.
 *
 * - the disk (`beanweb.fs.v1`), which also takes `/boot/home/packages`
 * - every setting (`beanweb.settings.v1`), the sealed API key included; the
 *   keystore's own CryptoKey is left, since with nothing sealed it opens nothing
 * - every installed package: index, payload and registration, including one
 *   still being installed (`cancelInstalls`)
 * - Bean Challenge's progress
 * - a Pro user's Linux container and its storage, which are on the server
 * - the S3 drives they added, and the keys to them; what is in the buckets stays
 *
 * Not `localStorage.clear()` plus a reload: a debounced write still pending
 * would land after the clear, and the packages store's open IndexedDB
 * connection would block a `deleteDatabase` indefinitely.
 *
 * Resolves to what could not be wiped, in words, or null. Only what is
 * somewhere else can fail: the container, and the drives.
 */
export async function factoryReset(): Promise<string | null> {
  // First, or an approved install still writing its payload is in no list
  // below and registers itself on the reset desktop once it finishes.
  await cancelInstalls()
  useFs.getState().reset()
  useSettings.getState().reset()
  // A snapshot: removePackage drops each from the list being walked.
  const installed = usePackages.getState().installed.map((p) => p.manifest.id)
  for (const id of installed) await removePackage(id)
  clearProgress()
  const left: string[] = []
  try {
    await getOwnDrives()?.disconnect()
  } catch (e) {
    left.push(`Your drives could not be disconnected. Remove them in Preferences.\n\n${(e as Error).message}`)
  }
  try {
    await getContainer()?.erase()
  } catch (e) {
    left.push(`Your BeanContainer could not be reset, and still has everything that was in it.\n\n${(e as Error).message}`)
  }
  return left.join('\n\n') || null
}

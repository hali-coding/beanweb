import { getApp, launchApp } from '@/apps/registry'
import { useSettings } from '@/store/settings'
import { getPolicy } from '@/lib/policy'
import type { MenuItem } from '@/widgets/Menu'

/**
 * The applications that open when the desktop boots.
 *
 * The list is `startup` in `store/settings.ts`, so it outlives the session the
 * way the pins do, and this module is to it what `lib/pins.ts` is to them: the
 * one rule for what may be on it and what the menus say, because Tracker, the
 * Deskbar, a desktop icon and Preferences all offer it.
 */

/**
 * Whether `appId` can be launched at startup. Any application a user can reach
 * from the Be menu may -- unlike pinning, the desktop's own Terminal and Coffee
 * Shop icons are no reason to refuse, since opening one is not drawing it twice.
 */
export function canStartup(appId: string): boolean {
  const app = getApp(appId)
  return Boolean(app && !app.hidden)
}

/**
 * The single menu item that adds `appId` to the startup list or takes it off,
 * or `null` where it does not apply. A checked item rather than two labels: it
 * is a setting, and the mark says which way it is set. Reads the store when the
 * menu is built rather than subscribing, as `pinMenuItem` does.
 */
export function startupMenuItem(appId: string): MenuItem | null {
  if (!canStartup(appId)) return null
  const { startup, setStartup } = useSettings.getState()
  const on = startup.includes(appId)
  return { label: 'Launch at Startup', checked: on, onSelect: () => setStartup(appId, !on) }
}

/**
 * Open every startup application, in list order, so the last one ends up in
 * front. Called by the first mount of the desktop and by every reboot, the
 * factory reset's included -- which is why it reads the store at call time:
 * after a reset that is the default list, not the one the user had.
 *
 * Tracker opens on home, the same window a boot always opened. An id that does
 * not resolve -- a package since removed -- is skipped and kept, so
 * reinstalling it puts it back, the way a pin behaves.
 */
export function launchStartupApps(): void {
  // A Pro policy can fix the list for everyone in a group -- a kiosk that
  // always comes up on the one app it exists for.
  const list = getPolicy().startup ?? useSettings.getState().startup
  for (const id of list) {
    if (!canStartup(id)) continue
    if (id === 'tracker') launchApp('tracker', { path: '/boot/home' }, 'home')
    else launchApp(id)
  }
}

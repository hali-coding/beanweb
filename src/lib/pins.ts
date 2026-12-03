import { getApp } from '@/apps/registry'
import { useSettings } from '@/store/settings'
import type { MenuItem } from '@/widgets/Menu'

/**
 * Pinning an application to the desktop.
 *
 * The pins themselves are a list of app ids in `store/settings.ts`, so they
 * outlive the session the way the theme does. This module is the one answer to
 * "may this app be pinned, and what does the menu say", because three places
 * offer it -- a Tracker item, a Deskbar entry and the pinned icon itself -- and
 * a rule restated in each is how they would come to disagree.
 */

/**
 * Apps the desktop column already carries as one of its fixed icons. Pinning
 * one would draw it twice, so they are never offered. Tracker is not here: the
 * disk and home icons open *a folder* in it, not the app.
 */
export const FIXED_DESKTOP_APPS: ReadonlySet<string> = new Set(['terminal', 'coffeeshop'])

/** Whether `appId` can sit on the desktop as a pin at all. */
export function canPin(appId: string): boolean {
  const app = getApp(appId)
  return Boolean(app && !app.hidden && !FIXED_DESKTOP_APPS.has(appId))
}

/**
 * The single menu item that pins or unpins `appId`, or `null` where pinning
 * does not apply. Reads the store when the menu is built rather than
 * subscribing: a menu is rebuilt every time it opens, so it is never stale.
 */
export function pinMenuItem(appId: string): MenuItem | null {
  if (!canPin(appId)) return null
  const { pinned, pinApp, unpinApp } = useSettings.getState()
  return pinned.includes(appId)
    ? { label: 'Remove from Desktop', onSelect: () => unpinApp(appId) }
    : { label: 'Pin to Desktop', onSelect: () => pinApp(appId) }
}

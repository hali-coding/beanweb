import { useMemo } from 'react'

import type { MenuItem } from '@/widgets/Menu'
import { launchApp, useApps, type AppCategory } from '@/apps/registry'
import { useDesktop } from '@/store/desktop'

/**
 * The Be menu's sections, top to bottom, each set off by a separator rather
 * than a caption -- R5's menu had none either. Within each, apps keep
 * registration order: `apps/index.ts` for the built-ins, install order for
 * packages. `system` is not here: it joins *About BeanWeb…* further down.
 */
const SECTIONS: AppCategory[] = ['native', 'game', 'package']

/**
 * The Be menu: every visible app by section, then About and the desktop's own
 * settings, then the two power items.
 *
 * Lives apart from the Deskbar because it has two callers. R5 put this same
 * menu under a right-click on the desktop, and duplicating the list is how the
 * two would come to disagree about what is installed -- `useApps()` is
 * subscribed for exactly that reason, since a package registers an app after
 * either menu has mounted.
 */
export function useAppMenuItems(): MenuItem[] {
  const apps = useApps()
  const beginShutdown = useDesktop((s) => s.beginShutdown)

  return useMemo(() => {
    const visible = apps.filter((app) => !app.hidden)
    const itemsOf = (category: AppCategory): MenuItem[] =>
      visible
        .filter((app) => (app.category ?? 'native') === category)
        .map((app) => ({ label: app.name, onSelect: () => launchApp(app.id) }))

    // An empty section is left out entirely, or a desktop with nothing
    // installed would show two separators back to back.
    const sections = SECTIONS.map(itemsOf).filter((items) => items.length > 0)

    return [
      ...sections.flatMap((items, i) => [...(i > 0 ? [{ separator: true }] : []), ...items]),
      { separator: true },
      { label: 'About BeanWeb…', onSelect: () => launchApp('about') },
      ...itemsOf('system'),
      { separator: true },
      // R5 spelled these without an ellipsis even though both can stop to ask.
      { label: 'Restart', onSelect: () => void beginShutdown('restart') },
      { label: 'Shut Down', onSelect: () => void beginShutdown('shutdown') },
    ]
  }, [apps, beginShutdown])
}

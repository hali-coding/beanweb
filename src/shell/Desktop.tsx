import { useEffect, useRef } from 'react'
import { WindowLayer } from '@/wm/WindowLayer'
import { launchStartupApps } from '@/lib/startup'
import { useDesktop } from '@/store/desktop'
import { useContextMenu } from '@/widgets/Menu'
import { useAppMenuItems } from './appMenu'
import { Deskbar } from './Deskbar'
import { DesktopIcons } from './DesktopIcons'
import { Alerts } from './Alerts'
import { SavePanel } from './SavePanel'
import { KeyPanel } from './KeyPanel'
import { Shutdown } from './Shutdown'
import { ThemeCurtain } from './ThemeCurtain'
import { useShortcuts } from './useShortcuts'

export function Desktop() {
  useShortcuts()
  const booted = useRef(false)
  const context = useContextMenu()
  const appItems = useAppMenuItems()
  // Remounts the icons on every reboot, so a dragged icon goes back to the
  // column as it would after a reload -- and pins removed by a factory reset
  // take their dragged positions with them.
  const boots = useDesktop((s) => s.boots)

  // Open the startup applications the first time the desktop mounts -- a
  // Tracker on home unless the user has said otherwise. The ref survives
  // StrictMode's double effect in development, which would otherwise open
  // every one of them twice.
  useEffect(() => {
    if (booted.current) return
    booted.current = true
    launchStartupApps()
  }, [])

  // A file dropped anywhere the desktop does not handle is navigated to by the
  // browser, which unloads the tab and takes the whole session with it. These
  // two listeners sit on the window so they run after any app's own handler
  // has had its turn, and only cancel the default.
  useEffect(() => {
    const swallow = (e: DragEvent) => e.preventDefault()
    window.addEventListener('dragover', swallow)
    window.addEventListener('drop', swallow)
    return () => {
      window.removeEventListener('dragover', swallow)
      window.removeEventListener('drop', swallow)
    }
  }, [])

  return (
    <div className="b-desktop">
      <div
        className="b-workspace"
        // R5 put the Be menu under a right-click on the desktop, and this is
        // that. Only when the workspace itself is the target: the icon layer
        // above it is `pointer-events: none`, so empty desktop lands here,
        // while a window, an icon or a text field has already handled its own
        // and stopped the event.
        onContextMenu={(e) => {
          if (e.target === e.currentTarget) context.open(e, appItems)
        }}
      >
        <DesktopIcons key={boots} />
        <WindowLayer />
      </div>
      {context.menu}
      <Deskbar />
      <SavePanel />
      <KeyPanel />
      <Shutdown />
      <Alerts />
      {/* Renders nothing until the theme changes, and portals to document.body
          when it does -- position in this list is immaterial. */}
      <ThemeCurtain />
    </div>
  )
}

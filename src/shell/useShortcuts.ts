import { useEffect } from 'react'
import { useDesktop } from '@/store/desktop'

/**
 * Desktop-wide keys. R5 used Alt where most systems use Control, so these
 * deliberately bind Alt and leave Ctrl alone for the browser.
 *
 * Returns whether the key did something. A function of its own because a key
 * pressed inside a package's frame never reaches this page: `SandboxHost` is
 * told about it and calls this, so the two cannot come to disagree.
 */
export function desktopShortcut(key: string, shift: boolean): boolean {
  const state = useDesktop.getState()

  if (key.toLowerCase() === 'w') {
    if (!state.activeId) return false
    void state.requestClose(state.activeId)
    return true
  }

  if (key.toLowerCase() === 'tab') {
    const live = state.order
      .map((id) => state.windows[id])
      .filter((w) => w && !w.minimized)
      .sort((a, b) => a.z - b.z)
    if (live.length < 2) return false
    // Front-most is last; Alt+Tab sends it back and raises the next one.
    const next = shift ? live[live.length - 2] : live[0]
    state.focusWindow(next.id)
    return true
  }
  return false
}

export function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && desktopShortcut(e.key, e.shiftKey)) e.preventDefault()
    }

    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

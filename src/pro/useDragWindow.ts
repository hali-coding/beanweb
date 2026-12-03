import { useEffect, type RefObject } from 'react'

/**
 * Move a replica window by its tab or its border, the way every managed
 * window moves -- for the login window, which is shown before there is a
 * window manager and must not import the desktop store to borrow one.
 *
 * Same rule as `wm/useWindowGesture`: a live drag performs no React render.
 * The offset lives in a closure, `pointermove` writes `transform` straight
 * onto the node inside a `requestAnimationFrame`, and nothing is committed
 * anywhere -- a reload puts the window back in the middle, as a reboot does.
 *
 * The window is kept reachable by its *tab*: the tab never leaves the top of
 * the screen, and at least `KEEP` pixels of it stay on screen sideways, so the
 * window cannot be thrown somewhere it cannot be grabbed back from. (Keeping
 * some of the window on screen is not enough -- the tab sits at its left, and
 * a window pushed off the left edge kept its border and lost its handle.)
 * Below 768px windows do not move at all (wm.css), and neither does this one.
 */
const KEEP = 40

export function useDragWindow(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const narrow = window.matchMedia('(max-width: 767px)')

    let x = 0
    let y = 0
    // What is actually on the node: `x`/`y` run a frame ahead of it, and the
    // window's resting place is measured from what is drawn.
    let shownX = 0
    let shownY = 0
    let frame = 0
    let drag: { id: number; startX: number; startY: number; fromX: number; fromY: number } | null = null

    const write = () => {
      frame = 0
      shownX = x
      shownY = y
      el.style.transform = x || y ? `translate3d(${x}px, ${y}px, 0px)` : ''
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(write)
    }

    /** Clamp an offset so the window stays where it can be grabbed. */
    const clamp = (nx: number, ny: number) => {
      const tab = el.querySelector('.b-window-tab')?.getBoundingClientRect()
      if (!tab) return [nx, ny] as const
      // Where the tab would be with no offset at all.
      const left = tab.left - shownX
      const top = tab.top - shownY
      const keep = Math.min(KEEP, tab.width)
      return [
        Math.min(Math.max(nx, keep - left - tab.width), window.innerWidth - keep - left),
        Math.min(Math.max(ny, -top), window.innerHeight - tab.height - top),
      ] as const
    }

    const down = (e: PointerEvent) => {
      if (e.button !== 0 || narrow.matches) return
      const target = e.target as HTMLElement
      // The tab, or the bare frame around the content -- never the content.
      const grip = target.closest('.b-window-tab') ?? (target.classList.contains('b-window-frame') ? target : null)
      if (!grip || !el.contains(grip)) return
      e.preventDefault() // no text selection, no focus theft from the field
      drag = { id: e.pointerId, startX: e.clientX, startY: e.clientY, fromX: x, fromY: y }
      el.setPointerCapture?.(e.pointerId)
      el.classList.add('pro-login-window--dragging')
    }
    const move = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return
      ;[x, y] = clamp(drag.fromX + e.clientX - drag.startX, drag.fromY + e.clientY - drag.startY)
      schedule()
    }
    const up = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return
      drag = null
      el.releasePointerCapture?.(e.pointerId)
      el.classList.remove('pro-login-window--dragging')
    }
    const resize = () => {
      if (narrow.matches) [x, y] = [0, 0]
      else [x, y] = clamp(x, y)
      schedule()
    }

    el.addEventListener('pointerdown', down)
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
    window.addEventListener('resize', resize)
    return () => {
      cancelAnimationFrame(frame)
      el.removeEventListener('pointerdown', down)
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      window.removeEventListener('resize', resize)
    }
  }, [ref])
}

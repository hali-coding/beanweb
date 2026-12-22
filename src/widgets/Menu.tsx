import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useDesktop } from '@/store/desktop'

export interface MenuItem {
  label?: string
  shortcut?: string
  disabled?: boolean
  checked?: boolean
  separator?: boolean
  onSelect?: () => void
}

export interface MenuDef {
  title: string
  items: MenuItem[]
}

interface MenuPanelProps {
  items: MenuItem[]
  anchor: DOMRect
  onClose: () => void
  /** Align the panel under the anchor (menu bar) or to its left edge (Deskbar). */
  align?: 'below' | 'left-of'
  /** What opened it, which answers a press on itself. */
  opener?: React.RefObject<HTMLElement | null>
}

/**
 * The dropdown itself. Rendered into document.body so it is never clipped by a
 * window's `overflow: hidden` content box.
 */
export function MenuPanel({ items, anchor, onClose, align = 'below', opener }: MenuPanelProps) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number }>({
    left: align === 'below' ? anchor.left : anchor.left,
    top: align === 'below' ? anchor.bottom : anchor.top,
  })

  // Measure once mounted, then nudge back on-screen if the panel overflows.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const { width, height } = el.getBoundingClientRect()
    let left = align === 'below' ? anchor.left : anchor.left - width
    let top = align === 'below' ? anchor.bottom : anchor.top

    if (left + width > window.innerWidth - 4) left = window.innerWidth - width - 4
    if (left < 4) left = 4
    if (top + height > window.innerHeight - 4) {
      top = align === 'below' ? anchor.top - height : window.innerHeight - height - 4
    }
    if (top < 4) top = 4
    setPos({ left, top })
  }, [anchor, align])

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const at = e.target as Node
      // Closed here, the menu bar would take the same press as one to open it.
      if (!ref.current?.contains(at) && !opener?.current?.contains(at)) onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    // Capture phase: close before the click can land on whatever is underneath.
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey)
    // Alt+Tab: a menu belongs to the window that was in front when it opened.
    const unsubscribe = useDesktop.subscribe((s, before) => {
      if (s.activeId !== before.activeId) onClose()
    })
    return () => {
      unsubscribe()
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose, opener])

  return createPortal(
    <div ref={ref} className="b-menu" style={{ left: pos.left, top: pos.top }} role="menu">
      {items.map((item, i) =>
        item.separator ? (
          <div key={i} className="b-menu-separator" role="separator" />
        ) : (
          <button
            key={i}
            type="button"
            role="menuitem"
            className="b-menu-item"
            disabled={item.disabled}
            onClick={() => {
              onClose()
              item.onSelect?.()
            }}
          >
            <span className="b-menu-item-mark">{item.checked ? '•' : ''}</span>
            <span>{item.label}</span>
            {item.shortcut ? (
              <span className="b-menu-item-shortcut">{item.shortcut}</span>
            ) : null}
          </button>
        ),
      )}
    </div>,
    document.body,
  )
}

/**
 * A menu opened by the pointer instead of by a menu bar.
 *
 * `open(event, items)` cancels the browser's own menu and puts ours at the
 * pointer, as a zero-size anchor -- `MenuPanel` already measures itself and
 * nudges back on screen, so a right-click in the bottom corner needs nothing
 * extra here. It also stops propagation, so a nested target (a file in
 * Tracker) wins over the container behind it (the folder's empty space)
 * without either having to know about the other.
 *
 * Only override the native menu where there is something better to offer.
 * Text inputs deliberately keep theirs: ours cannot paste -- the clipboard is
 * the browser's to give -- so replacing it there would take away the one item
 * the user wanted.
 */
export function useContextMenu() {
  const [state, setState] = useState<{ items: MenuItem[]; anchor: DOMRect } | null>(null)

  const open = useCallback((e: React.MouseEvent, items: MenuItem[]) => {
    if (items.length === 0) return
    e.preventDefault()
    e.stopPropagation()
    setState({ items, anchor: new DOMRect(e.clientX, e.clientY, 0, 0) })
  }, [])

  /** The same menu at a point, for an opener that is not a right-click. */
  const openAt = useCallback((x: number, y: number, items: MenuItem[]) => {
    if (items.length === 0) return
    setState({ items, anchor: new DOMRect(x, y, 0, 0) })
  }, [])

  const close = useCallback(() => setState(null), [])

  const menu = state ? (
    <MenuPanel items={state.items} anchor={state.anchor} onClose={close} />
  ) : null

  return { open, openAt, close, menu }
}

/** A window's menu bar. Once open, hovering a sibling title switches menus. */
export function MenuBar({ menus, onClose }: { menus: MenuDef[]; onClose?: () => void }) {
  const [open, setOpen] = useState<number | null>(null)
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  const barRef = useRef<HTMLDivElement>(null)

  const openAt = useCallback((index: number, el: HTMLElement) => {
    setAnchor(el.getBoundingClientRect())
    setOpen(index)
  }, [])

  const close = useCallback(() => {
    setOpen(null)
    setAnchor(null)
    onClose?.()
  }, [onClose])

  // A package can replace its menus while one is open. With fewer, the open
  // one closes like any other, and does not come back with the next set.
  const gone = open !== null && !menus[open]
  useEffect(() => {
    if (gone) close()
  }, [gone, close])

  return (
    <div className="b-menubar" ref={barRef} role="menubar">
      {menus.map((menu, i) => (
        <button
          key={i}
          type="button"
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={open === i}
          className="b-menubar-item"
          data-open={open === i}
          onPointerDown={(e) => {
            e.preventDefault()
            if (open === i) close()
            else openAt(i, e.currentTarget)
          }}
          onPointerEnter={(e) => {
            if (open !== null && open !== i) openAt(i, e.currentTarget)
          }}
        >
          {menu.title}
        </button>
      ))}
      {open !== null && anchor && menus[open] ? (
        <MenuPanel items={menus[open].items} anchor={anchor} onClose={close} opener={barRef} />
      ) : null}
    </div>
  )
}

import { useCallback, useMemo, useRef, useState, type ComponentType } from 'react'
import { useContextMenu, type MenuItem } from '@/widgets/Menu'
import { CoffeeShopIcon, DiskIcon, FolderIcon, TerminalIcon, TrashIcon } from '@/lib/icons'
import type { IconProps } from '@/lib/icons'
import { canPin } from '@/lib/pins'
import { launchApp, useApps } from '@/apps/registry'
import { useDesktop } from '@/store/desktop'
import { useSettings } from '@/store/settings'
import { useViewport } from '@/wm/useViewport'

interface DeskIcon {
  id: string
  label: string
  Icon: ComponentType<IconProps>
  open: () => void | Promise<void>
  /** A folder icon offers a shell in it; the others have nothing to add. */
  cwd?: string
  /** Set on an icon the user pinned; it is what "Remove from Desktop" removes. */
  pinnedApp?: string
}

interface Point {
  x: number
  y: number
}

const openTrash = () =>
  useDesktop
    .getState()
    .showAlert('info', 'Trash', 'The Trash is empty.\n\nNothing you delete here is recoverable anyway.')

/** Everything above Trash that is always there, in column order. */
const FIXED: DeskIcon[] = [
  {
    id: 'disk',
    label: 'beanweb',
    Icon: DiskIcon,
    open: () => void launchApp('tracker', { path: '/' }, 'beanweb'),
    cwd: '/',
  },
  {
    id: 'home',
    label: 'home',
    Icon: FolderIcon,
    open: () => void launchApp('tracker', { path: '/boot/home' }, 'home'),
    cwd: '/boot/home',
  },
  {
    id: 'terminal',
    label: 'Terminal',
    Icon: TerminalIcon,
    open: () => void launchApp('terminal'),
  },
  {
    id: 'coffeeshop',
    label: 'Coffee Shop',
    Icon: CoffeeShopIcon,
    open: () => void launchApp('coffeeshop'),
  },
]

const TRASH: DeskIcon = { id: 'trash', label: 'Trash', Icon: TrashIcon, open: () => void openTrash() }

/** The column's metrics: a 16px margin and a fixed 76px pitch. */
const MARGIN = 16
const PITCH = 76
/** Room left under the column for the dock a narrow viewport puts at the foot. */
const FOOT = 46
/** The fixed icons plus Trash never wrap, however short the window. */
const MIN_ROWS = FIXED.length + 1

const at = (col: number, row: number): Point => ({
  x: MARGIN + col * (PITCH + 4),
  y: MARGIN + row * PITCH,
})

/**
 * Where each icon sits when nobody has dragged it: `count` icons, then Trash.
 * Pins push Trash down. Once the column would run off the foot of the screen,
 * Trash stays at the foot of the *first* column -- it keeps the foot, wherever
 * the stack grows to -- and the rest carries on at the top of the next one.
 */
function layout(count: number, rows: number): { icons: Point[]; trash: Point } {
  if (count < rows) {
    return { icons: Array.from({ length: count }, (_, n) => at(0, n)), trash: at(0, count) }
  }
  const icons = Array.from({ length: count }, (_, n) =>
    n < rows - 1 ? at(0, n) : at(1 + Math.floor((n - rows + 1) / rows), (n - rows + 1) % rows),
  )
  return { icons, trash: at(0, rows - 1) }
}

/** True when the primary input has no hover, i.e. a touchscreen. */
const coarse = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches

type Placed = DeskIcon & Point

export function DesktopIcons() {
  // Positions the user has dragged an icon to. Everything else is derived, so
  // a pin added or removed reflows the column without disturbing a dragged one.
  const [moved, setMoved] = useState<Record<string, Point>>({})
  const [selected, setSelected] = useState<string | null>(null)
  const context = useContextMenu()

  // Raw slices, derived below -- never mapped inside a selector (see Deskbar).
  // `useApps()` is subscribed so a pinned package that is uninstalled leaves
  // the desktop with it, and comes back if it is installed again.
  const pinned = useSettings((s) => s.pinned)
  const unpinApp = useSettings((s) => s.unpinApp)
  const apps = useApps()
  const { h } = useViewport()

  const icons: Placed[] = useMemo(() => {
    const pins: DeskIcon[] = pinned.flatMap((appId) => {
      const app = apps.find((a) => a.id === appId)
      if (!app || !canPin(appId)) return []
      return [
        {
          // Prefixed so a pin can never collide with a fixed icon's id.
          id: `app:${appId}`,
          label: app.name,
          Icon: app.icon,
          open: () => void launchApp(appId),
          pinnedApp: appId,
        },
      ]
    })
    const rows = Math.max(MIN_ROWS, Math.floor((h - MARGIN - FOOT) / PITCH))
    // Pins sit between the fixed icons and Trash, which keeps the foot.
    const stack = [...FIXED, ...pins]
    const slots = layout(stack.length, rows)
    return [
      ...stack.map((icon, n) => ({ ...icon, ...(moved[icon.id] ?? slots.icons[n]) })),
      { ...TRASH, ...(moved[TRASH.id] ?? slots.trash) },
    ]
  }, [apps, h, moved, pinned])

  const menuFor = useCallback(
    (icon: DeskIcon): MenuItem[] => {
      const { cwd, pinnedApp } = icon
      return [
        { label: 'Open', onSelect: () => void icon.open() },
        ...(cwd
          ? [
              { separator: true },
              { label: 'Open Terminal here', onSelect: () => void launchApp('terminal', { cwd }) },
            ]
          : []),
        ...(pinnedApp
          ? [{ separator: true }, { label: 'Remove from Desktop', onSelect: () => unpinApp(pinnedApp) }]
          : []),
      ]
    },
    [unpinApp],
  )

  // Same approach as windows: the DOM leads during the drag, state trails.
  const drag = useRef({ id: '', startX: 0, startY: 0, baseX: 0, baseY: 0, x: 0, y: 0, moved: false })

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>, icon: Placed) => {
      if (e.button !== 0) return
      setSelected(icon.id)
      const el = e.currentTarget
      const d = drag.current
      Object.assign(d, {
        id: icon.id,
        startX: e.clientX,
        startY: e.clientY,
        baseX: icon.x,
        baseY: icon.y,
        x: icon.x,
        y: icon.y,
        moved: false,
      })

      const move = (ev: PointerEvent) => {
        const dx = ev.clientX - d.startX
        const dy = ev.clientY - d.startY
        if (!d.moved && Math.abs(dx) + Math.abs(dy) < 4) return
        d.moved = true
        d.x = Math.max(0, d.baseX + dx)
        d.y = Math.max(0, d.baseY + dy)
        el.style.transform = `translate3d(${d.x}px, ${d.y}px, 0)`
      }

      const up = () => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        window.removeEventListener('pointercancel', up)
        if (d.moved) {
          setMoved((prev) => ({ ...prev, [d.id]: { x: d.x, y: d.y } }))
        } else if (coarse) {
          // A tap is an open on touch; there is no double-click to wait for.
          void icon.open()
        }
      }

      window.addEventListener('pointermove', move, { passive: true })
      window.addEventListener('pointerup', up)
      window.addEventListener('pointercancel', up)
    },
    [],
  )

  return (
    <div className="b-desktop-icons" onPointerDown={() => setSelected(null)}>
      {icons.map((icon) => (
        <button
          key={icon.id}
          type="button"
          className="b-desktop-icon"
          data-selected={selected === icon.id}
          style={{ transform: `translate3d(${icon.x}px, ${icon.y}px, 0)` }}
          onPointerDown={(e) => {
            e.stopPropagation()
            onPointerDown(e, icon)
          }}
          onDoubleClick={() => void icon.open()}
          onContextMenu={(e) => {
            setSelected(icon.id)
            context.open(e, menuFor(icon))
          }}
        >
          <icon.Icon size={32} className="b-desktop-icon-glyph" />
          <span className="b-desktop-icon-label">{icon.label}</span>
        </button>
      ))}
      {context.menu}
    </div>
  )
}

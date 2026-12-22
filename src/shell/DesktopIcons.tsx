import { useCallback, useMemo, useRef, useState, type ComponentType } from 'react'
import { useContextMenu, type MenuItem } from '@/widgets/Menu'
import { CoffeeShopIcon, DiskIcon, FolderIcon, SharedDriveIcon, TerminalIcon, TrashIcon } from '@/lib/icons'
import type { IconProps } from '@/lib/icons'
import { canPin } from '@/lib/pins'
import { startupMenuItem } from '@/lib/startup'
import { launchApp, useApps } from '@/apps/registry'
import { SHARED_ROOT } from '@/lib/sharedDrive'
import { useDesktop } from '@/store/desktop'
import { useFs } from '@/store/fs'
import { useSettings } from '@/store/settings'
import { useViewport } from '@/wm/useViewport'
import { setDragging } from '@/wm/dragging'

interface DeskIcon {
  id: string
  label: string
  Icon: ComponentType<IconProps>
  open: () => void | Promise<void>
  /** A folder icon offers a shell in it; the others have nothing to add. */
  cwd?: string
  /** Set on an icon that opens an application rather than a folder, so its
   *  menu can offer *Launch at Startup*. */
  appId?: string
  /** Set on an icon the user pinned; it is what "Remove from Desktop" removes. */
  pinnedApp?: string
  /** Set on the overflow icon: the pins with no room left on the desktop. */
  more?: DeskIcon[]
  /** The app this icon opens. Left off the desktop when it is not registered,
   *  which is what a Pro policy that leaves the app out amounts to. */
  requires?: string
  /** Only there while the organisation's shared drive is mounted (Pro). */
  needsShared?: boolean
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
    requires: 'tracker',
  },
  {
    id: 'home',
    label: 'home',
    Icon: FolderIcon,
    open: () => void launchApp('tracker', { path: '/boot/home' }, 'home'),
    cwd: '/boot/home',
    requires: 'tracker',
  },
  {
    id: 'terminal',
    label: 'Terminal',
    Icon: TerminalIcon,
    open: () => void launchApp('terminal'),
    appId: 'terminal',
    requires: 'terminal',
  },
  {
    id: 'coffeeshop',
    label: 'Coffee Shop',
    Icon: CoffeeShopIcon,
    open: () => void launchApp('coffeeshop'),
    appId: 'coffeeshop',
    requires: 'coffeeshop',
  },
  {
    id: 'shared',
    label: 'shared',
    Icon: SharedDriveIcon,
    open: () => void launchApp('tracker', { path: SHARED_ROOT }, 'shared'),
    cwd: SHARED_ROOT,
    requires: 'tracker',
    needsShared: true,
  },
]

const TRASH: DeskIcon = { id: 'trash', label: 'Trash', Icon: TrashIcon, open: () => void openTrash() }

/** The column's metrics: a 16px margin and a fixed 76px pitch. */
const MARGIN = 16
const PITCH = 76
/** Columns sit 80px apart, and an icon is 72px wide. */
const COL_PITCH = PITCH + 4
const ICON_W = 72
/** Room left under the column for the dock a narrow viewport puts at the foot. */
const FOOT = 46
const at = (col: number, row: number): Point => ({
  x: MARGIN + col * COL_PITCH,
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

/**
 * How many whole columns fit across `w`. An unmeasured viewport reports 0;
 * that is no reason to fold every pin away, so it counts as unlimited.
 */
function columnsIn(w: number): number {
  if (w <= 0) return Infinity
  return Math.max(1, Math.floor((w - MARGIN - ICON_W) / COL_PITCH) + 1)
}

/**
 * When the pins outgrow the screen, the last free slot becomes one icon
 * holding the rest -- opening it lists them. Scrolling the desktop is not an
 * option: the icon layer is `pointer-events: none` so the desktop under it
 * gets its clicks, and `.b-desktop` clips. The fixed icons never fold away,
 * even on a screen too narrow to hold them.
 */
function foldOverflow(stack: DeskIcon[], fixed: number, room: number): DeskIcon[] {
  if (stack.length <= room) return stack
  const keep = Math.max(fixed, room - 1)
  const rest = stack.slice(keep)
  return [
    ...stack.slice(0, keep),
    { id: 'more', label: `${rest.length} more`, Icon: FolderIcon, open: () => {}, more: rest },
  ]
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
  const hasShared = useFs((s) => s.shared !== null)
  const { w, h } = useViewport()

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
          appId,
          pinnedApp: appId,
        },
      ]
    })
    const fixed = FIXED.filter(
      (icon) => (!icon.requires || apps.some((a) => a.id === icon.requires)) && (!icon.needsShared || hasShared),
    )
    // The fixed icons plus Trash never wrap, however short the window.
    const rows = Math.max(fixed.length + 1, Math.floor((h - MARGIN - FOOT) / PITCH))
    // Pins sit between the fixed icons and Trash, which keeps the foot. What
    // does not fit across the screen either is folded into one icon.
    const stack = foldOverflow([...fixed, ...pins], fixed.length, columnsIn(w) * rows - 1)
    const slots = layout(stack.length, rows)
    return [
      ...stack.map((icon, n) => ({ ...icon, ...(moved[icon.id] ?? slots.icons[n]) })),
      { ...TRASH, ...(moved[TRASH.id] ?? slots.trash) },
    ]
  }, [apps, h, hasShared, moved, pinned, w])

  const menuFor = useCallback(
    (icon: DeskIcon): MenuItem[] => {
      const { cwd, appId, pinnedApp, more } = icon
      // The overflow icon's menu is what it holds: opening it and right-clicking
      // it are the same act.
      if (more) return more.map((m) => ({ label: m.label, onSelect: () => void m.open() }))
      // An application's own settings: whether it opens at boot, and -- for a
      // pin -- the way back off the desktop. Folders have neither.
      const boot = appId ? startupMenuItem(appId) : null
      const own: MenuItem[] = [
        ...(boot ? [boot] : []),
        ...(pinnedApp ? [{ label: 'Remove from Desktop', onSelect: () => unpinApp(pinnedApp) }] : []),
      ]
      return [
        { label: 'Open', onSelect: () => void icon.open() },
        ...(cwd
          ? [
              { separator: true },
              { label: 'Open Terminal here', onSelect: () => void launchApp('terminal', { cwd }) },
            ]
          : []),
        ...(own.length ? [{ separator: true }, ...own] : []),
      ]
    },
    [unpinApp],
  )

  /** A double-click or a tap: launch, or list what the overflow icon holds. */
  const { openAt } = context
  const activate = useCallback(
    (icon: DeskIcon, x: number, y: number) => {
      if (icon.more) openAt(x, y, menuFor(icon))
      else void icon.open()
    },
    [menuFor, openAt],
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
        if (!d.moved) {
          if (Math.abs(dx) + Math.abs(dy) < 4) return
          d.moved = true
        }
        d.x = Math.max(0, d.baseX + dx)
        d.y = Math.max(0, d.baseY + dy)
        el.style.transform = `translate3d(${d.x}px, ${d.y}px, 0)`
      }

      const up = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        window.removeEventListener('pointercancel', up)
        setDragging(false)
        if (d.moved) {
          setMoved((prev) => ({ ...prev, [d.id]: { x: d.x, y: d.y } }))
        } else if (coarse) {
          // A tap is an open on touch; there is no double-click to wait for.
          activate(icon, ev.clientX, ev.clientY)
        }
      }

      // From the press: the first move of a quick drag can already be in a frame.
      setDragging(true)
      window.addEventListener('pointermove', move, { passive: true })
      window.addEventListener('pointerup', up)
      window.addEventListener('pointercancel', up)
    },
    [activate],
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
          onDoubleClick={(e) => activate(icon, e.clientX, e.clientY)}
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

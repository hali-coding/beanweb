import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { buildDocument, buildErrorDocument, usesKit } from '@/lib/packages/document'
import { createBridge, isGuestMessage, packageRoot, type BridgeHost } from '@/lib/packages/bridge'
import type { GuestMenu, GuestMenuItem } from '@/lib/packages/menus'
import { createSaveRequests } from '@/lib/packages/saveRequest'
import type { PackageManifest } from '@/lib/packages/types'
import { getAppTransport } from '@/lib/packages/transport'
import { THEME_ATTR, type Theme } from '@/lib/theme'
import { hasType } from '@/lib/fileTypes'
import { dirname, useFs } from '@/store/fs'
import { packagesReady, readPayload, usePackages } from '@/store/packages'
import type { Version } from '@/lib/drives'
import { useDesktop } from '@/store/desktop'
import { useCloseGuard } from '@/lib/closeGuards'
import { saveDocument, versionOf } from '@/lib/documents'
import { desktopShortcut } from '@/shell/useShortcuts'
import { MenuBar, MenuPanel, type MenuDef, type MenuItem } from '@/widgets/Menu'
import type { AppProps } from './registry'
import './sandboxhost.css'

/** The theme on screen, which the curtain changes a beat after the setting. */
const paintedTheme = (): Theme =>
  document.documentElement.getAttribute(THEME_ATTR) === 'dark' ? 'dark' : 'light'

/** How long a window waits for its package to drop its draft before it goes. */
const DISCARD_MS = 500

/** A window title without the package's own mark for unsaved work. */
const plainTitle = (title: string) => title.replace(/^\*\s*|\s*\*$/g, '')

/**
 * Run `then` once the frame has the focus, giving up after a few frames.
 *
 * A press in a frame focuses it, but the frame may be another process: its
 * message and its focus arrive separately, and not always in that order. What
 * the desktop does on a package's word it does only for the frame the user is
 * actually in, so the check cannot simply be skipped.
 */
function whenFocused(frame: HTMLIFrameElement | null, then: () => void): Promise<void> {
  return new Promise((resolve) => {
    let tries = 0
    const look = () => {
      if (!frame?.isConnected) return resolve()
      if (document.activeElement === frame) {
        then()
        return resolve()
      }
      if (++tries > 10) return resolve()
      requestAnimationFrame(look)
    }
    look()
  })
}

/**
 * The window an installed package runs in.
 *
 * One iframe, and the rule that makes the whole feature safe to ship:
 * **`allow-scripts` without `allow-same-origin`**. The two together are
 * documented as defeating the sandbox entirely -- the guest would reach this
 * origin and everything in it, including the sealed Anthropic key that
 * `lib/keystore.ts` is honest about not being able to hide from a script on the
 * page. `allow-scripts` alone puts the guest on an *opaque* origin: its
 * `localStorage` and IndexedDB are not ours, `parent.localStorage` throws, and
 * `beanweb.settings.v1` is unreachable. Do not add `allow-same-origin` here for
 * any reason; if a package seems to need it, the bridge needs a verb instead.
 *
 * The guest also carries its own CSP (see `lib/packages/document.ts`), which is
 * what stops it sending anywhere what the `fs` permission lets it read.
 */
export function SandboxHost({ windowId, args, pkgId }: AppProps & { pkgId: string }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const [doc, setDoc] = useState<string | null>(null)
  const [menus, setMenus] = useState<GuestMenu[]>([])
  const [popup, setPopup] = useState<Popup | null>(null)
  const work = useRef({ dirty: false, canSave: false, title: '' })
  /** Files the user has picked for this window. Nothing else adds to it. */
  const granted = useRef(new Set<string>())
  /** Told when the package has dropped its draft, on the way out. */
  const discarded = useRef<() => void>(() => {})
  /** Where the next file panel opens. */
  const folder = useRef<string | null>(null)

  const pkg = usePackages((s) => s.installed.find((p) => p.manifest.id === pkgId))
  const installed: PackageManifest | undefined = pkg?.manifest
  /** The version in the frame, which an update may have left behind. */
  const [running, setRunning] = useState<PackageManifest | null>(null)
  const manifest = installed && (running ?? installed)

  /* Load the payload. Deliberately awaits `packagesReady` first, so "no code
     stored" is never reported while IndexedDB simply has not answered yet. */
  useEffect(() => {
    let cancelled = false
    void (async () => {
      if (!installed) return
      await packagesReady
      const files = await readPayload(pkgId)
      if (cancelled) return
      // Updated under an open window: the frame starts again with the new
      // version. One with unsaved work keeps the old, and what the old was
      // allowed, until it is closed: restarting it at some later save would
      // be a surprise of its own.
      if (work.current.dirty) return
      setMenus([])
      work.current = { dirty: false, canSave: false, title: '' }
      granted.current.clear()
      setRunning(installed)
      setDoc(
        files
          ? buildDocument(installed, files, paintedTheme())
          : buildErrorDocument('This package’s files are missing. Reinstall it to run it again.'),
      )
    })()
    return () => {
      cancelled = true
    }
  }, [pkgId, installed])

  /* The package's own folder, created lazily so a package that never writes
     does not leave an empty directory behind. */
  useEffect(() => {
    if (!manifest?.permissions.includes('fs')) return
    const fs = useFs.getState()
    const root = packageRoot(pkgId)
    if (!fs.exists(root)) {
      fs.mkdir('/boot/home/packages')
      fs.mkdir(root)
    }
  }, [pkgId, manifest])

  const post = useCallback((message: object) => {
    frame.current?.contentWindow?.postMessage(message, '*')
  }, [])

  /*
   * The theme, sent when the desktop repaints rather than when the setting
   * changes: the curtain is down by then, and the frame changes under it.
   */
  const themed = manifest ? usesKit(manifest) : false
  const sendTheme = useCallback(() => {
    if (themed) post({ event: 'theme', theme: paintedTheme() })
  }, [post, themed])
  useEffect(() => {
    if (!themed) return
    const watch = new MutationObserver(sendTheme)
    watch.observe(document.documentElement, { attributes: true, attributeFilter: [THEME_ATTR] })
    return () => watch.disconnect()
  }, [sendTheme, themed])

  const saves = useMemo(
    () =>
      createSaveRequests(
        (token) => post({ event: 'save', token }),
        () => {
          const s = useDesktop.getState()
          return s.alerts.length + s.savePanels.length > 0
        },
      ),
    [post],
  )
  useEffect(() => () => saves.dispose(), [saves])

  /*
   * The keyboard follows the front window, as it does for every other app.
   *
   * A frame has the keyboard only while it holds the page's focus, and it
   * loses that to anything clicked in the desktop -- this window's own tab or
   * menu included. So it is handed back whenever the window is in front and
   * nothing else is using it, and taken away when the window is not: without
   * that, Alt+Tab would raise another window and leave the typing in here.
   */
  const active = useDesktop((s) => s.activeId === windowId)
  const modal = useDesktop((s) => s.alerts.length + s.savePanels.length + s.keyPrompts.length > 0)

  const claimFocus = useCallback(
    (answered = false) => {
      const el = frame.current
      const s = useDesktop.getState()
      if (!el || s.activeId !== windowId) return
      if (s.alerts.length || s.savePanels.length || s.keyPrompts.length) return
      // One that has just been answered is still on the page as it closes.
      if (!answered && document.querySelector('.b-menu')) return
      const held = document.activeElement
      const free =
        answered ||
        !held ||
        held === document.body ||
        held.tagName === 'IFRAME' ||
        // This window's own chrome, or a field left behind in another window.
        !!held.closest('.b-window')
      if (free && held !== el) el.focus()
    },
    [windowId],
  )

  useEffect(() => {
    if (!active) {
      if (root.current?.contains(document.activeElement)) {
        // By way of this page: `blur()` on a frame alone does not reliably
        // bring the keyboard back out of it.
        root.current?.focus()
        root.current?.blur()
      }
      return
    }
    // After the click that raised it, whose own default moves the focus.
    const later = () => setTimeout(claimFocus, 0)
    const timer = later()
    window.addEventListener('pointerup', later)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('pointerup', later)
    }
  }, [active, modal, doc, claimFocus])

  /** The window's title, marked as every other editor marks unsaved work. */
  const showTitle = useCallback(() => {
    const { dirty, title } = work.current
    const name = title || manifest?.name || ''
    useDesktop.getState().setTitle(windowId, dirty ? `${plainTitle(name)} *` : name)
  }, [manifest?.name, windowId])

  /*
   * Closing a window with unsaved work in it asks, in the words StyledEdit
   * uses, on every route that closes one. The question is the desktop's own
   * and *Don't save* waits half a second at most for the package to drop its
   * draft, so one that has hung cannot keep its window open or stop Shut Down.
   */
  useCloseGuard(windowId, async () => {
    const { dirty, canSave, title } = work.current
    if (!dirty || !manifest) return true
    const { showAlert } = useDesktop.getState()
    const text = `Save changes to "${plainTitle(title || manifest.name)}" before closing?`
    const answer = canSave
      ? await showAlert('warn', manifest.name, text, ['Cancel', "Don't save", 'Save'], 2)
      : await showAlert('warn', manifest.name, `${plainTitle(title || manifest.name)} has unsaved changes. Close it anyway?`, ['Cancel', "Don't save"], 0)
    if (answer === 1) {
      await new Promise<void>((resolve) => {
        discarded.current = resolve
        setTimeout(resolve, DISCARD_MS)
        post({ event: 'discard' })
      })
      return true
    }
    if (answer !== 2) return false

    // Its save may want something of the user, which it can only ask for in
    // front, and a window can be closed from behind.
    useDesktop.getState().focusWindow(windowId)
    claimFocus(true)
    const outcome = await saves.request()
    if (outcome === 'saved') return true
    if (outcome === 'refused') return false
    return (
      (await showAlert(
        'stop',
        manifest.name,
        `${manifest.name} is not answering, so its changes may not have been saved.`,
        ['Cancel', 'Close anyway'],
        0,
      )) === 1
    )
  })

  /*
   * The bridge, and the one identity check that matters.
   *
   * An opaque origin posts `event.origin === "null"`, so checking the origin
   * proves nothing at all -- every sandboxed frame on the page looks alike.
   * What is checkable is *which window* sent it, so the source is compared
   * against this frame's own `contentWindow` and anything else is dropped.
   * Replying goes out with `'*'`, which is unavoidable for an opaque origin and
   * costs nothing, because the frame being posted to is one we built.
   *
   * A layout effect, so it is listening before the frame can say anything.
   */
  useLayoutEffect(() => {
    if (!manifest) return
    const desktop = useDesktop.getState()

    // The opened document may be on a drive: its version is the one
    // the package last read or wrote, not the one there by now.
    // Writes go one after another, or the second would name it too early.
    // One picked in a panel starts from what was there when it was picked,
    // which is what the user agreed to open, or to replace.
    const versions = new Map<string, Version>()
    if (args?.path) versions.set(args.path, versionOf(args.path))
    const isDocument = (path: string) => path === args?.path || granted.current.has(path)
    let writing: Promise<unknown> = Promise.resolve()

    // A press still waiting for the focus: a menu it opens has to come after.
    let pressing: Promise<void> = Promise.resolve()

    /*
     * A file panel for the package, in the desktop's words. Only from the
     * window the user is in: a panel that came up out of nowhere is one they
     * might answer for the application they thought they were using.
     */
    const filePanel = async (types: readonly string[], show: (directory: string) => Promise<string | null>) => {
      const s = useDesktop.getState()
      if (s.activeId !== windowId || document.activeElement !== frame.current) {
        throw new Error('A file panel can only be opened from the window in front.')
      }
      if (s.savePanels.length || s.alerts.length) throw new Error('The desktop is already asking something.')
      const fs = useFs.getState()
      const own = packageRoot(pkgId)
      const start =
        folder.current ??
        (args?.path ? dirname(args.path) : null) ??
        (fs.list(own).some((n) => hasType(n.name, types)) ? own : '/boot/home/documents')
      const path = await show(fs.exists(start) ? start : '/boot/home')
      claimFocus(true)
      if (path) {
        folder.current = dirname(path)
        versions.set(path, versionOf(path))
      }
      return path
    }

    const host: BridgeHost = {
      setTitle: (title) => {
        work.current.title = title
        showTitle()
      },
      close: () => void desktop.requestClose(windowId),
      alert: async (kind, text, buttons) => {
        const answer = await desktop.showAlert(kind, manifest.name, text, buttons)
        claimFocus(true)
        return answer
      },
      openPanel: (types, refuse) =>
        filePanel(types, (directory) =>
          desktop.showOpenPanel(`${manifest.name}: open a file`, directory, { types, refuse }),
        ),
      savePanel: (types, refuse, name) =>
        filePanel(types, (directory) =>
          desktop.showSavePanel(`${manifest.name}: save a file`, directory, name, { types, refuse }),
        ),
      setMenus,
      popupMenu: async (items, x, y) => {
        await pressing
        const el = frame.current
        if (!el || document.activeElement !== el) return null
        const box = el.getBoundingClientRect()
        // Kept inside the frame: a menu over somebody else's window would
        // read as that window's.
        const anchor = new DOMRect(
          box.left + Math.max(0, Math.min(x, box.width)),
          box.top + Math.max(0, Math.min(y, box.height)),
          0,
          0,
        )
        // Esc has to reach the menu, and it is not in the frame.
        root.current?.focus()
        return new Promise<string | null>((resolve) => {
          setPopup((open) => {
            open?.resolve(null)
            return { items, anchor, resolve }
          })
        })
      },
      pressed: () => {
        // Played again on the frame itself, where the desktop's own listeners
        // are: it raises the window and closes an open menu, like any press.
        pressing = whenFocused(frame.current, () => {
          frame.current?.dispatchEvent(new Event('pointerdown', { bubbles: true }))
        })
      },
      key: (key, shift) => {
        if (document.activeElement !== frame.current) return
        if (useDesktop.getState().activeId !== windowId) return
        desktopShortcut(key, shift)
      },
      setDirty: (dirty, canSave) => {
        work.current.dirty = dirty
        work.current.canSave = canSave
        showTitle()
      },
      saving: saves.heard,
      saved: saves.finished,
      discarded: () => discarded.current(),
      readFile: (path) => {
        if (isDocument(path)) versions.set(path, versionOf(path))
        return useFs.getState().read(path)
      },
      writeFile: (path, content) => {
        const run = writing.then(async () => {
          const saved = await saveDocument(manifest.name, path, content, versions.get(path) ?? versionOf(path), { copies: false })
          if (!saved) throw new Error('The file was not saved.')
          versions.set(path, saved.version)
        })
        writing = run.catch(() => undefined)
        return run
      },
      listDir: (path) => useFs.getState().list(path).map((n) => n.name),
      removeFile: (path) => useFs.getState().remove(path),
    }
    // Only the Pro edition installs a transport; without one the bridge
    // answers that this app needs BeanWeb Pro.
    const transport = getAppTransport()
    if (transport) host.apiRequest = transport

    const handle = createBridge(
      { pkgId, permissions: manifest.permissions, openPath: args?.path, documents: manifest.documents, granted: granted.current },
      host,
    )

    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return
      if (!isGuestMessage(event.data)) return
      void handle(event.data).then(post)
    }

    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [pkgId, manifest, windowId, args?.path, claimFocus, post, saves, showTitle])

  // Whoever asked for the menu is still waiting when the window goes.
  const popupRef = useRef(popup)
  popupRef.current = popup
  useEffect(() => () => popupRef.current?.resolve(null), [])

  const closePopup = useCallback(() => {
    const open = popupRef.current
    setPopup(null)
    claimFocus(true)
    // MenuPanel closes before it reports the pick; this must lose to that.
    setTimeout(() => open?.resolve(null), 0)
  }, [claimFocus])

  const menuDefs = useMemo<MenuDef[]>(
    () =>
      menus.map((menu) => ({
        title: menu.title,
        items: toItems(menu.items, (item) => post({ event: 'menu', item })),
      })),
    [menus, post],
  )
  const popupItems = useMemo(
    () => (popup ? toItems(popup.items, (id) => popup.resolve(id)) : []),
    [popup],
  )
  // At once: the next key may be for what the menu's item opened.
  const menuClosed = useCallback(() => claimFocus(true), [claimFocus])
  // Taken away with one open, the bar is not there to say it closed.
  const hasMenus = menus.length > 0
  useEffect(() => {
    if (!hasMenus && root.current === document.activeElement) menuClosed()
  }, [hasMenus, menuClosed])

  if (!manifest) {
    return <div className="sandbox sandbox--empty">This package is no longer installed.</div>
  }

  return (
    <div className="sandbox" ref={root} tabIndex={-1}>
      {menuDefs.length ? (
        // Esc closes a menu only if this page hears it, not the frame.
        <div onPointerDownCapture={() => root.current?.focus()}>
          <MenuBar menus={menuDefs} onClose={menuClosed} />
        </div>
      ) : null}
      {popup ? <MenuPanel items={popupItems} anchor={popup.anchor} onClose={closePopup} /> : null}
      {doc === null ? (
        <div className="sandbox--empty">Loading {manifest.name}…</div>
      ) : (
        <iframe
          ref={frame}
          className={themed ? 'sandbox-frame sandbox-frame--themed' : 'sandbox-frame'}
          // NEVER add allow-same-origin: see the note above.
          sandbox="allow-scripts"
          srcDoc={doc}
          onLoad={() => {
            // Focus given to the empty page that was here first went with it.
            if (document.activeElement === frame.current) root.current?.focus()
            claimFocus()
            // It may have changed since the page was put together.
            sendTheme()
          }}
          title={manifest.name}
        />
      )}
    </div>
  )
}

interface Popup {
  items: GuestMenuItem[]
  anchor: DOMRect
  resolve: (id: string | null) => void
}

function toItems(items: GuestMenuItem[], pick: (id: string) => void): MenuItem[] {
  return items.map((item) =>
    item.separator
      ? { separator: true }
      : {
          label: item.label,
          shortcut: item.shortcut,
          disabled: item.disabled,
          checked: item.checked,
          onSelect: () => pick(item.id!),
        },
  )
}

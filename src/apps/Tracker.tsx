import { useCallback, useMemo, useRef, useState } from 'react'
import { MenuBar, useContextMenu } from '@/widgets/Menu'
import type { MenuDef, MenuItem } from '@/widgets/Menu'
import { ScrollView } from '@/widgets/controls'
import { FolderIcon, TextFileIcon, AppIcon, TrackerIcon } from '@/lib/icons'
import type { FsNode } from '@/store/fs'
import { basename, dirname, joinPath, useFs } from '@/store/fs'
import { useDesktop } from '@/store/desktop'
import { useSettings } from '@/store/settings'
import { exportNode, importFiles, importFromHost } from '@/lib/transfer'
import { pinMenuItem } from '@/lib/pins'
import { startupMenuItem } from '@/lib/startup'
import { appForFile, getApp, launchApp, registerApp, useApps } from './registry'
import type { AppProps } from './registry'
import './tracker.css'

function iconFor(node: FsNode, size: number) {
  if (node.kind === 'dir') return <FolderIcon size={size} />
  if (node.kind === 'app') {
    const Icon = (node.appId && getApp(node.appId)?.icon) || AppIcon
    return <Icon size={size} />
  }
  return <TextFileIcon size={size} />
}

function formatDate(ms: number) {
  return new Date(ms).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function sizeOf(node: FsNode) {
  if (node.kind === 'dir') return '--'
  const bytes = node.content?.length ?? 0
  return bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1)} KiB`
}

export function Tracker({ windowId, args }: AppProps) {
  const [path, setPath] = useState(args?.path ?? '/boot/home')
  // A view over the setting, never a copy of it: the choice outlives the
  // window and the session, and every open Tracker follows it together.
  const mode = useSettings((s) => s.trackerView)
  const setMode = useSettings((s) => s.setTrackerView)
  const [selected, setSelected] = useState<string | null>(null)
  const [dropping, setDropping] = useState(false)
  const context = useContextMenu()

  // `dragleave` fires every time the pointer crosses into a child, so a plain
  // boolean flickers off mid-drag. Count enters against leaves instead.
  const dragDepth = useRef(0)

  const setTitle = useDesktop((s) => s.setTitle)
  const showAlert = useDesktop((s) => s.showAlert)
  const requestClose = useDesktop((s) => s.requestClose)

  // Subscribing to `nodes` keeps the listing live when another app writes a file.
  const nodes = useFs((s) => s.nodes)
  const mkdir = useFs((s) => s.mkdir)
  const remove = useFs((s) => s.remove)
  const listOf = useFs((s) => s.list)

  // An application stub whose app is not registered is left out of the
  // listing: under a Pro policy that leaves the app out, /boot/apps should not
  // offer an icon that opens nothing.
  const apps = useApps()
  const entries = useMemo(() => {
    void nodes
    return listOf(path).filter((n) => n.kind !== 'app' || !n.appId || apps.some((a) => a.id === n.appId))
  }, [nodes, listOf, path, apps])

  const navigate = useCallback(
    (next: string) => {
      setPath(next)
      setSelected(null)
      setTitle(windowId, basename(next) === '/' ? 'Disk' : basename(next))
    },
    [setTitle, windowId],
  )

  const openNode = useCallback(
    (node: FsNode) => {
      if (node.kind === 'dir') {
        navigate(node.path)
      } else if (node.kind === 'app' && node.appId) {
        launchApp(node.appId)
      } else {
        // Whichever app claims the extension -- `.bas` the interpreter, `.svg`
        // Draw, and whatever an installed package registered. Anything
        // unclaimed is text, and opens in the editor.
        const app = appForFile(node.name)
        launchApp(app?.id ?? 'styledit', { path: node.path }, node.name)
      }
    },
    [navigate],
  )

  const newFolder = useCallback(() => {
    let name = 'New folder'
    let n = 1
    while (nodes[joinPath(path, name)]) name = `New folder ${++n}`
    mkdir(joinPath(path, name))
  }, [mkdir, nodes, path])

  /**
   * Takes the path rather than reading `selected`.
   *
   * A right-click selects the item under the pointer and opens the menu in the
   * same handler, so a menu item closed over `selected` would still be holding
   * the *previous* selection when it ran -- the state has not committed yet.
   * Passing the path is what makes both routes act on the same file.
   */
  const trashNode = useCallback(
    async (target: string) => {
      const node = nodes[target]
      if (!node) return
      const answer = await showAlert(
        'warn',
        'Tracker',
        `Delete "${node.name}"?\nThis cannot be undone.`,
        ['Cancel', 'Delete'],
        1,
      )
      if (answer === 1) {
        remove(target)
        setSelected((current) => (current === target ? null : current))
      }
    },
    [nodes, remove, showAlert],
  )

  const onDragEnter = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    dragDepth.current += 1
    setDropping(true)
  }, [])

  const onDragOver = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return
    // Both of these are required, or the drop never fires at all.
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }, [])

  const onDragLeave = useCallback(() => {
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setDropping(false)
  }, [])

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      if (!e.dataTransfer.types.includes('Files')) return
      e.preventDefault()
      dragDepth.current = 0
      setDropping(false)
      void importFiles([...e.dataTransfer.files], path)
    },
    [path],
  )

  const atRoot = path === '/'
  const exportable = Boolean(selected && nodes[selected]?.kind === 'text')

  // Right-click menus. Both are built from the same callbacks the menu bar
  // uses, so an action cannot behave differently depending on how it was
  // reached -- the reason `lib/disk.ts` owns its own confirmation too.
  const menuForNode = useCallback(
    (node: FsNode): MenuItem[] => {
      // An application can be pinned to the desktop -- R5's "make a link on
      // the desktop", minus the link file.
      const pin = node.kind === 'app' && node.appId ? pinMenuItem(node.appId) : null
      const boot = node.kind === 'app' && node.appId ? startupMenuItem(node.appId) : null
      return [
        { label: 'Open', onSelect: () => openNode(node) },
        ...(pin ? [pin] : []),
        ...(boot ? [boot] : []),
        ...(node.kind === 'dir'
          ? [
              {
                label: 'Open Terminal here',
                onSelect: () => launchApp('terminal', { cwd: node.path }),
              },
            ]
          : []),
        ...(node.kind === 'text'
          ? [{ label: 'Export…', onSelect: () => exportNode(node.path) }]
          : []),
        { separator: true },
        { label: 'Move to Trash', onSelect: () => void trashNode(node.path) },
      ]
    },
    [openNode, trashNode],
  )

  const backgroundMenu: MenuItem[] = useMemo(
    () => [
      { label: 'New folder', shortcut: 'Alt+N', onSelect: newFolder },
      { label: 'Import…', onSelect: () => void importFromHost(path) },
      { separator: true },
      { label: 'Open Terminal here', onSelect: () => launchApp('terminal', { cwd: path }) },
      { label: 'Parent folder', disabled: atRoot, onSelect: () => navigate(dirname(path)) },
      { separator: true },
      { label: 'Icon view', checked: mode === 'icon', onSelect: () => setMode('icon') },
      { label: 'List view', checked: mode === 'list', onSelect: () => setMode('list') },
    ],
    [atRoot, mode, navigate, newFolder, path, setMode],
  )

  // Right-clicking an item selects it first: every item action reads
  // `selected`, and a menu acting on a different file than the one under the
  // pointer is the worst thing a file manager can do.
  const onItemContext = useCallback(
    (e: React.MouseEvent, node: FsNode) => {
      setSelected(node.path)
      context.open(e, menuForNode(node))
    },
    [context, menuForNode],
  )

  const menus: MenuDef[] = useMemo(
    () => [
      {
        title: 'File',
        items: [
          { label: 'New folder', shortcut: 'Alt+N', onSelect: newFolder },
          { separator: true },
          {
            label: 'Open',
            disabled: !selected,
            onSelect: () => selected && nodes[selected] && openNode(nodes[selected]),
          },
          {
            label: 'Move to Trash',
            disabled: !selected,
            onSelect: () => selected && void trashNode(selected),
          },
          { separator: true },
          { label: 'Import…', onSelect: () => void importFromHost(path) },
          {
            label: 'Export…',
            disabled: !exportable,
            onSelect: () => selected && exportNode(selected),
          },
          { separator: true },
          { label: 'Close', shortcut: 'Alt+W', onSelect: () => void requestClose(windowId) },
        ],
      },
      {
        title: 'Window',
        items: [
          { label: 'Parent folder', shortcut: 'Alt+Up', disabled: atRoot, onSelect: () => navigate(dirname(path)) },
          { label: 'Home', onSelect: () => navigate('/boot/home') },
          { separator: true },
          {
            label: 'Open Terminal here',
            onSelect: () => launchApp('terminal', { cwd: path }),
          },
        ],
      },
      {
        title: 'View',
        items: [
          { label: 'Icon view', checked: mode === 'icon', onSelect: () => setMode('icon') },
          { label: 'List view', checked: mode === 'list', onSelect: () => setMode('list') },
        ],
      },
    ],
    [atRoot, requestClose, trashNode, exportable, mode, navigate, newFolder, nodes, openNode, path, selected, setMode, windowId],
  )

  return (
    <div
      className="tracker"
      data-drop={dropping}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <MenuBar menus={menus} />

      <div className="tracker-locbar">
        <button
          type="button"
          className="b-button tracker-up"
          disabled={atRoot}
          onClick={() => navigate(dirname(path))}
          aria-label="Parent folder"
        >
          ▲
        </button>
        <span className="tracker-path b-fixed">{path}</span>
      </div>

      <ScrollView
        className={`tracker-view tracker-view--${mode}`}
        onContextMenu={(e) => context.open(e, backgroundMenu)}
      >
        {entries.length === 0 ? (
          <p className="tracker-empty">This folder is empty.</p>
        ) : mode === 'icon' ? (
          entries.map((node) => (
            <button
              key={node.path}
              type="button"
              className="tracker-icon"
              data-selected={selected === node.path}
              onClick={() => setSelected(node.path)}
              onDoubleClick={() => openNode(node)}
              onContextMenu={(e) => onItemContext(e, node)}
            >
              {iconFor(node, 32)}
              <span className="tracker-icon-label">{node.name}</span>
            </button>
          ))
        ) : (
          <table className="tracker-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Size</th>
                <th>Modified</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((node) => (
                <tr
                  key={node.path}
                  data-selected={selected === node.path}
                  onClick={() => setSelected(node.path)}
                  onDoubleClick={() => openNode(node)}
                  onContextMenu={(e) => onItemContext(e, node)}
                >
                  <td>
                    <span className="tracker-cell-name">
                      {iconFor(node, 16)}
                      {node.name}
                    </span>
                  </td>
                  <td>{sizeOf(node)}</td>
                  <td>{formatDate(node.modified)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </ScrollView>

      {context.menu}

      <div className="tracker-status b-fixed">
        {entries.length} item{entries.length === 1 ? '' : 's'}
        {selected ? ` — ${basename(selected)}` : ''}
      </div>
    </div>
  )
}

registerApp({
  id: 'tracker',
  name: 'Tracker',
  component: Tracker,
  icon: TrackerIcon,
  defaultW: 520,
  defaultH: 360,
  minW: 300,
  minH: 200,
})

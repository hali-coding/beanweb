import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MenuBar, useContextMenu } from '@/widgets/Menu'
import type { MenuDef, MenuItem } from '@/widgets/Menu'
import { ScrollView } from '@/widgets/controls'
import { FolderIcon, TextFileIcon, AppIcon, DriveIcon, SharedDriveIcon, TrackerIcon } from '@/lib/icons'
import type { FsNode } from '@/store/fs'
import { seenAt, basename, dirname, joinPath, useFs } from '@/store/fs'
import { useDesktop } from '@/store/desktop'
import { useSettings } from '@/store/settings'
import { copyNode, exportNode, importFiles, importFromHost } from '@/lib/transfer'
import { SHARED_ROOT } from '@/lib/sharedDrive'
import { addDrive, driveAt, getDrive, rootOf } from '@/lib/drives'
import { fetchDocument } from '@/lib/documents'
import { useFolder } from '@/lib/useFolder'
import { pinMenuItem } from '@/lib/pins'
import { startupMenuItem } from '@/lib/startup'
import { appForFile, getApp, launchApp, registerApp, useApps } from './registry'
import type { AppProps } from './registry'
import './tracker.css'

function iconFor(node: FsNode, size: number) {
  if (node.path === SHARED_ROOT && useFs.getState().shared) return <SharedDriveIcon size={size} />
  if (rootOf(node.path) === node.path) return <DriveIcon size={size} />
  if (node.kind === 'dir') return <FolderIcon size={size} />
  if (node.kind === 'app') {
    const Icon = (node.appId && getApp(node.appId)?.icon) || AppIcon
    return <Icon size={size} />
  }
  return <TextFileIcon size={size} />
}

const DOCUMENTS = '/boot/home/documents'

function formatDate(ms: number) {
  // A folder in a bucket is only a name, and has no date.
  if (!ms) return ''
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
  const bytes = node.size ?? node.content?.length ?? 0
  if (bytes < 1024) return `${bytes} bytes`
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

/** One icon. Not a button while its name is a text field: a button's Space and Return would take the keys. */
function TrackerIconItem({ renaming, ...props }: { renaming: boolean } & React.HTMLAttributes<HTMLElement>) {
  return renaming ? <div className="tracker-icon" {...props} /> : <button type="button" className="tracker-icon" {...props} />
}

/**
 * A name being changed, in the place the name was. The text starts selected up
 * to the extension, so typing replaces the name and keeps the type. Return or
 * clicking away takes it; Escape does not.
 */
function RenameField({ name, onDone }: { name: string; onDone: (name: string | null) => void }) {
  const ref = useRef<HTMLInputElement>(null)
  // Taking the field away blurs it, which must not answer a second time.
  const done = useRef(false)
  const finish = (value: string | null) => {
    if (done.current) return
    done.current = true
    onDone(value)
  }
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    const dot = name.lastIndexOf('.')
    el.setSelectionRange(0, dot > 0 ? dot : name.length)
  }, [name])
  return (
    <input
      ref={ref}
      className="tracker-rename"
      defaultValue={name}
      spellCheck={false}
      autoComplete="off"
      aria-label="New name"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Enter') finish(e.currentTarget.value)
        if (e.key === 'Escape') finish(null)
      }}
      onBlur={(e) => finish(e.currentTarget.value)}
    />
  )
}

export function Tracker({ windowId, args }: AppProps) {
  const [path, setPath] = useState(args?.path ?? '/boot/home')
  // A view over the setting, never a copy of it: the choice outlives the
  // window and the session, and every open Tracker follows it together.
  const mode = useSettings((s) => s.trackerView)
  const setMode = useSettings((s) => s.setTrackerView)
  const [selected, setSelected] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  // What the last copy did, since it lands somewhere this window does not show.
  const [copied, setCopied] = useState<string | null>(null)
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
  const rename = useFs((s) => s.rename)
  // The drives there are, the one this is on, and what may be done here.
  const drives = useFs((s) => s.drives)
  const here = rootOf(path)
  const folder = useFolder(path)
  const { refresh } = folder
  const canWrite = useFs((s) => s.writable(path))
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
      setCopied(null)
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
        const open = () => launchApp(appForFile(node.name)?.id ?? 'styledit', { path: node.path }, node.name)
        const fetched = fetchDocument('Tracker', node.path)
        if (!fetched) open()
        else void fetched.then((ok) => ok && open())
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
  // A drive itself is a fixture: what is in it can go, or be renamed.
  const changeable = useCallback((target: string) => target !== '/' && rootOf(target) !== target && useFs.getState().writable(target), [])
  /** A folder in a bucket is the start of each name in it, so renaming one would be copying everything. */
  const renamable = useCallback(
    (target: string) => changeable(target) && !(nodes[target]?.kind === 'dir' && driveAt(target)?.drive.lazy),
    [changeable, nodes],
  )

  const finishRename = useCallback(
    async (target: string, name: string | null) => {
      setRenaming(null)
      const next = name?.trim()
      if (!next || next === basename(target)) return
      if (next === '.' || next === '..' || next.includes('/')) {
        await showAlert('stop', 'Tracker', `"${next}" cannot be used as a name.`)
      } else if (rename(target, next)) {
        setSelected(joinPath(dirname(target), next))
      } else {
        await showAlert('stop', 'Tracker', `There is already a "${next}" here.`)
      }
    },
    [rename, showAlert],
  )

  /** Copy to the top of a drive, or back home. */
  const copyAcross = useCallback(
    async (target: string, to: string) => {
      if (to === DOCUMENTS && !useFs.getState().exists(DOCUMENTS)) mkdir(DOCUMENTS)
      const copy = await copyNode(target, to)
      setCopied(copy && `copied to ${copy}`)
    },
    [mkdir],
  )
  const copyItems = useCallback(
    (node: FsNode | undefined): MenuItem[] => {
      if (!node || node.kind === 'app' || node.path === '/' || rootOf(node.path) === node.path) return []
      const from = rootOf(node.path)
      return [
        ...(from ? [{ label: 'Copy to My Documents', onSelect: () => void copyAcross(node.path, DOCUMENTS) }] : []),
        ...Object.entries(drives)
          .filter(([root, drive]) => root !== from && drive.writable)
          .map(([root]) => ({
            label: root === SHARED_ROOT ? 'Copy to Shared Drive' : `Copy to ${basename(root)}`,
            onSelect: () => void copyAcross(node.path, root),
          })),
      ]
    },
    [copyAcross, drives],
  )

  const trashNode = useCallback(
    async (target: string) => {
      const node = nodes[target]
      if (!node) return
      // Before asking: what is agreed to is what was there when the question was put.
      const seen = seenAt(target)
      const answer = await showAlert(
        'warn',
        'Tracker',
        driveAt(target)
          ? `Delete "${node.name}" for everyone?\nIt is on ${driveAt(target)!.drive.name}. This cannot be undone.`
          : `Delete "${node.name}"?\nThis cannot be undone.`,
        ['Cancel', 'Delete'],
        1,
      )
      if (answer === 1) {
        remove(target, seen)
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
  // Someone else may delete or rename the folder this window is looking at.
  const gone = !nodes[path]
  const readOnly = !canWrite || gone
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
        ...copyItems(node),
        ...(getDrive(node.path)?.configure ? [{ label: 'Drive Settings…', onSelect: () => getDrive(node.path)?.configure?.() }] : []),
        { separator: true },
        { label: 'Rename…', disabled: !renamable(node.path), onSelect: () => setRenaming(node.path) },
        { label: 'Move to Trash', disabled: !changeable(node.path), onSelect: () => void trashNode(node.path) },
      ]
    },
    [changeable, copyItems, openNode, renamable, trashNode],
  )

  // What is only here on a drive that is fetched as it is looked at, or where the drives are.
  const driveItems: MenuItem[] = useMemo(() => {
    const configure = driveAt(path)?.drive.configure
    const add = addDrive.get()
    return [
      ...(folder.lazy ? [{ label: 'Refresh', onSelect: refresh }] : []),
      ...(configure ? [{ label: 'Drive Settings…', onSelect: configure }] : []),
      ...(atRoot && add ? [{ label: 'Add Drive…', onSelect: add }] : []),
    ]
    // `drives`: settings that were changed are a new drive under the same name.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [atRoot, drives, folder.lazy, path, refresh])

  const backgroundMenu: MenuItem[] = useMemo(
    () => [
      { label: 'New folder', shortcut: 'Alt+N', disabled: readOnly, onSelect: newFolder },
      { label: 'Import…', disabled: readOnly, onSelect: () => void importFromHost(path) },
      ...driveItems,
      { separator: true },
      { label: 'Open Terminal here', onSelect: () => launchApp('terminal', { cwd: path }) },
      { label: 'Parent folder', disabled: atRoot, onSelect: () => navigate(dirname(path)) },
      { separator: true },
      { label: 'Icon view', checked: mode === 'icon', onSelect: () => setMode('icon') },
      { label: 'List view', checked: mode === 'list', onSelect: () => setMode('list') },
    ],
    [atRoot, driveItems, mode, navigate, newFolder, path, readOnly, setMode],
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
          { label: 'New folder', shortcut: 'Alt+N', disabled: readOnly, onSelect: newFolder },
          { separator: true },
          {
            label: 'Open',
            disabled: !selected,
            onSelect: () => selected && nodes[selected] && openNode(nodes[selected]),
          },
          {
            label: 'Rename…',
            disabled: !selected || !nodes[selected] || !renamable(selected),
            onSelect: () => selected && setRenaming(selected),
          },
          {
            label: 'Move to Trash',
            disabled: !selected || !nodes[selected] || !changeable(selected),
            onSelect: () => selected && void trashNode(selected),
          },
          { separator: true },
          { label: 'Import…', disabled: readOnly, onSelect: () => void importFromHost(path) },
          {
            label: 'Export…',
            disabled: !exportable,
            onSelect: () => selected && exportNode(selected),
          },
          ...(selected ? copyItems(nodes[selected]) : []),
          ...(driveItems.length ? [{ separator: true }, ...driveItems] : []),
          { separator: true },
          { label: 'Close', shortcut: 'Alt+W', onSelect: () => void requestClose(windowId) },
        ],
      },
      {
        title: 'Window',
        items: [
          { label: 'Parent folder', shortcut: 'Alt+Up', disabled: atRoot, onSelect: () => navigate(dirname(path)) },
          { label: 'Home', onSelect: () => navigate('/boot/home') },
          ...Object.keys(drives).map((root) => ({
            label: root === SHARED_ROOT ? 'Shared drive' : basename(root),
            onSelect: () => navigate(root),
          })),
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
    [atRoot, changeable, copyItems, driveItems, drives, readOnly, renamable, requestClose, trashNode, exportable, mode, navigate, newFolder, nodes, openNode, path, selected, setMode, windowId],
  )

  const label = (node: FsNode) =>
    renaming === node.path ? (
      <RenameField name={node.name} onDone={(name) => void finishRename(node.path, name)} />
    ) : (
      node.name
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
          <p className="tracker-empty">{folder.reading ? 'Reading…' : (folder.problem ?? (gone ? 'This folder is no longer here.' : 'This folder is empty.'))}</p>
        ) : mode === 'icon' ? (
          entries.map((node) => (
            <TrackerIconItem
              key={node.path}
              renaming={renaming === node.path}
              data-selected={selected === node.path}
              onClick={() => setSelected(node.path)}
              onDoubleClick={() => openNode(node)}
              onContextMenu={(e) => onItemContext(e, node)}
            >
              {iconFor(node, 32)}
              {renaming === node.path ? label(node) : <span className="tracker-icon-label">{node.name}</span>}
            </TrackerIconItem>
          ))
        ) : (
          <table className="tracker-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Size</th>
                <th>Modified</th>
                {here === SHARED_ROOT ? <th>Changed by</th> : null}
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
                      {label(node)}
                    </span>
                  </td>
                  <td>{sizeOf(node)}</td>
                  <td>{formatDate(node.modified)}</td>
                  {here === SHARED_ROOT ? <td>{node.by}</td> : null}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </ScrollView>

      {context.menu}

      <div className="tracker-status b-fixed">
        {entries.length} item{entries.length === 1 ? '' : 's'}
        {selected && nodes[selected] ? ` — ${basename(selected)}` : ''}
        {copied ? ` — ${copied}` : ''}
        {folder.refreshing && !folder.reading ? ' — reading…' : ''}
        {folder.note ? ` — ${folder.note}` : ''}
        {here && drives[here]?.problem && !(folder.problem && !entries.length) ? ` — ${drives[here].problem}` : ''}
        {here && !canWrite ? ' — read only' : ''}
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

import { create } from 'zustand'
import { kv, registerPendingWriter } from '@/lib/storage'
import { cannotChange, driveAt, driveRoots, getDrive, onDrives, rootOf, type DriveNode, type DriveResult, type Opened, type Version } from '@/lib/drives'
import { SHARED_ROOT } from '@/lib/sharedDrive'

/**
 * A small in-memory filesystem, persisted to localStorage.
 *
 * Nodes are stored flat and keyed by path rather than by id: paths are what
 * Tracker, Terminal and StyledEdit all address files by, so keying on them
 * keeps every lookup O(1) and avoids a parallel id->path index.
 *
 * Under Pro there are drives on a server mounted in the root (`lib/drives.ts`):
 * the organisation's at `/shared`, and S3 buckets. Their nodes sit in the same
 * map, so every reader works on them unchanged, but they are the server's: they
 * are never persisted with the user's disk, and every change to one goes to the
 * drive and shows up here once the server has made it.
 *
 * A bucket is not held whole. Its folders are filled in by `openFolder`, and a
 * file there has no `content` until `load` has fetched it.
 */

export type NodeKind = 'dir' | 'text' | 'app'

export interface FsNode {
  path: string
  name: string
  kind: NodeKind
  /** Text payload for `text` nodes. */
  content?: string
  /** Which app a `app` node launches. */
  appId?: string
  modified: number
  /** On a drive only: what a write there has to name, and who made it. */
  version?: Version
  /** In bytes, for a file whose content may not have been fetched. */
  size?: number
  by?: string
}

const STORAGE_KEY = 'beanweb.fs.v1'

export const dirname = (path: string): string => {
  if (path === '/') return '/'
  const i = path.lastIndexOf('/')
  return i <= 0 ? '/' : path.slice(0, i)
}

export const basename = (path: string): string => {
  if (path === '/') return '/'
  return path.slice(path.lastIndexOf('/') + 1)
}

export const joinPath = (dir: string, name: string): string =>
  dir === '/' ? `/${name}` : `${dir}/${name}`

/** Resolve `.` and `..` against a working directory. */
export function resolvePath(cwd: string, input: string): string {
  const raw = input.startsWith('/') ? input : `${cwd}/${input}`
  const out: string[] = []
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return `/${out.join('/')}`.replace(/\/+$/, '') || '/'
}

function dir(path: string): FsNode {
  return { path, name: basename(path), kind: 'dir', modified: Date.now() }
}

function file(path: string, content: string): FsNode {
  return { path, name: basename(path), kind: 'text', content, modified: Date.now() }
}

function app(path: string, appId: string): FsNode {
  return { path, name: basename(path), kind: 'app', appId, modified: Date.now() }
}

const README = `Welcome to BeanWeb.

This is a browser-resident tribute to the BeOS R5 desktop: the yellow
window tabs, the grey bevels, the Deskbar in the top-right corner.

Things worth trying:

  * Drag a window by its yellow tab.
  * Drag a tab sideways -- R5 lets tabs slide along the window's top edge.
  * Grab the hatched corner at the bottom right to resize.
  * Open a Terminal and run 'help'.
  * Everything you save here survives a reload; it lives in localStorage.

The filesystem, the shell and the clock all run in your tab -- there is
no backend. The one exception is the Claude app, which calls the Anthropic
API using a key you supply. That key is stored in this browser only.
`

const HAIKU = `The Web site you seek
cannot be located, but
countless more exist.

        -- NetPositive, on a 404
`

const TIPS = `Keyboard
--------
  Alt+W          close the active window
  Alt+Tab        cycle windows
  Escape         dismiss an open menu or alert

Terminal
--------
  ls, cd, cat, pwd, mkdir, touch, rm, echo, edit,
  open, clear, date, uname, help
`

const HELLO_BAS = `10 REM The traditional first program
20 PRINT "HELLO, WORLD"
30 FOR I = 1 TO 5
40 PRINT I; "SQUARED IS"; I * I
50 NEXT I
60 END
`

const GUESS_BAS = `10 REM Higher or lower. Press Stop to give up.
20 LET N = 42
30 LET T = 0
40 INPUT "GUESS 1 TO 100"; G
50 LET T = T + 1
60 IF G < N THEN PRINT "HIGHER" : GOTO 40
70 IF G > N THEN PRINT "LOWER" : GOTO 40
80 PRINT "GOT IT IN"; T; "TRIES"
90 END
`

const STARS_BAS = `' A starfield, to show the screen window off.
' Graphics open a window of their own; press a key to stop.
SCREEN 13
RANDOMIZE TIMER

CONST COUNT = 120
DIM x(COUNT), y(COUNT), speed(COUNT)

FOR i = 1 TO COUNT
  x(i) = RND * 319
  y(i) = RND * 199
  speed(i) = 1 + INT(RND * 3)
NEXT i

DO
  FOR i = 1 TO COUNT
    PRESET (x(i), y(i))
    x(i) = x(i) - speed(i)
    IF x(i) < 0 THEN
      x(i) = 319
      y(i) = RND * 199
    END IF
    PSET (x(i), y(i)), 16 + speed(i) * 5
  NEXT i
LOOP UNTIL INKEY$ <> ""

SCREEN 0
PRINT "Goodbye."
`

const SUNSET_BAS = `' Every graphics statement this BASIC knows, in one picture.
SCREEN 13

' Sky: one filled line per row, walking up the palette.
FOR i = 0 TO 199
  LINE (0, i)-(319, i), 17 + INT(i / 10)
NEXT i

' Sun, drawn as an outline and then flooded.
CIRCLE (160, 90), 40, 44
PAINT (160, 90), 44, 44

' Rays: an arc apiece, stepping round the circle.
FOR a = 0 TO 5
  CIRCLE (160, 90), 55, 44, a * 1.05, a * 1.05 + .4
NEXT a

' Sea, and a boat drawn with the macro language.
LINE (0, 150)-(319, 199), 1, BF
DRAW "C15 BM130,150 R60 G10 L40 H10"
DRAW "C15 BM160,150 U25 F25"

LOCATE 24, 10
COLOR 15
PRINT "BEANWEB QBASIC";
`

/**
 * The sample drawing. Deliberately uses a rect, an ellipse, a curve and a text
 * run, so opening it exercises every shape kind Draw can edit.
 */
const BEANS_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="384" viewBox="0 0 512 384">
  <rect x="24" y="24" width="464" height="336" rx="10" fill="#ffffff" stroke="#336698" stroke-width="3"/>
  <text x="150" y="96" font-family="var(--font-plain)" font-size="30" fill="#336698" stroke="none" stroke-width="1">Two beans</text>
  <ellipse cx="180" cy="196" rx="76" ry="58" fill="#ffc900" stroke="#000000" stroke-width="2"/>
  <ellipse cx="326" cy="212" rx="58" ry="76" fill="#3d7a2f" stroke="#000000" stroke-width="2"/>
  <path d="M 90 306 C 170 260 330 350 420 296" fill="none" stroke="#c04a2b" stroke-width="4"/>
</svg>
`

function seed(): Record<string, FsNode> {
  const nodes: FsNode[] = [
    dir('/'),
    dir('/boot'),
    dir('/boot/home'),
    dir('/boot/home/Desktop'),
    dir('/boot/home/config'),
    dir('/boot/home/documents'),
    dir('/boot/home/basic'),
    dir('/boot/home/drawings'),
    // Empty until the level editor lands; `.bcl` files are what it will write.
    dir('/boot/home/beanchallenge'),
    dir('/boot/apps'),
    dir('/boot/system'),

    file('/boot/home/readme.txt', README),
    file('/boot/home/documents/haiku.txt', HAIKU),
    file('/boot/home/documents/tips.txt', TIPS),
    file(
      '/boot/home/documents/todo.txt',
      'Replicants\nWorkspaces (3x3)\nDeskCalc\nNetPositive\n',
    ),
    file(
      '/boot/system/version',
      'BeanWeb 0.1.0\nkernel: javascript\nabi: dom\n',
    ),

    file('/boot/home/drawings/beans.svg', BEANS_SVG),

    file('/boot/home/basic/hello.bas', HELLO_BAS),
    file('/boot/home/basic/guess.bas', GUESS_BAS),
    file('/boot/home/basic/sunset.bas', SUNSET_BAS),
    file('/boot/home/basic/stars.bas', STARS_BAS),

    app('/boot/apps/Tracker', 'tracker'),
    app('/boot/apps/Terminal', 'terminal'),
    app('/boot/apps/StyledEdit', 'styledit'),
    app('/boot/apps/Draw', 'draw'),
    app('/boot/apps/Tetris', 'tetris'),
    app('/boot/apps/BeanChallenge', 'beanchallenge'),
    app('/boot/apps/BASIC', 'basic'),
    app('/boot/apps/Claude', 'claude'),
    app('/boot/apps/Pulse', 'pulse'),
    app('/boot/apps/Coffee Shop', 'coffeeshop'),
  ]
  return Object.fromEntries(nodes.map((n) => [n.path, n]))
}

function load(): Record<string, FsNode> {
  try {
    const raw = kv.get(STORAGE_KEY)
    if (!raw) return seed()
    const parsed = JSON.parse(raw) as Record<string, FsNode>
    // A missing root means the payload is not one of ours; start clean.
    if (!parsed['/']) return seed()
    return parsed
  } catch {
    return seed()
  }
}

let saveTimer: number | undefined
let unsaved: Record<string, FsNode> | null = null

function writeNow() {
  clearTimeout(saveTimer)
  if (!unsaved) return
  const nodes = unsaved
  unsaved = null
  // The backend swallows a quota failure: the session still works in memory.
  kv.set(STORAGE_KEY, JSON.stringify(ownNodes(nodes, Object.keys(useFs.getState().drives))))
}

function persist(nodes: Record<string, FsNode>) {
  clearTimeout(saveTimer)
  unsaved = nodes
  // Coalesce bursts of edits (e.g. a text editor autosaving) into one write.
  saveTimer = setTimeout(writeNow, 250) as unknown as number
}

registerPendingWriter(writeNow)

/* --- drives ---------------------------------------------------------------- */

const beneath = (root: string, path: string) => path === root || path.startsWith(`${root}/`)

/** The user's own files, without those on the drives at `roots`. */
function ownNodes(nodes: Record<string, FsNode>, roots: string[]): Record<string, FsNode> {
  if (!roots.length) return nodes
  return Object.fromEntries(Object.entries(nodes).filter(([path]) => !roots.some((root) => beneath(root, path))))
}

/** How many files and folders are the user's own -- what About and Preferences count. */
export const countOwn = (s: Pick<FsStore, 'nodes' | 'drives'>): number => Object.keys(ownNodes(s.nodes, Object.keys(s.drives))).length

// Cached by the drive's own node, so a file nobody touched stays the same object.
const mountedNodes = new WeakMap<DriveNode, FsNode>()
function mounted(root: string, n: DriveNode): FsNode {
  const path = root + n.path
  let node = mountedNodes.get(n)
  if (node?.path !== path) {
    node = { path, name: basename(path), kind: n.kind, content: n.content, modified: n.modified, version: n.version, by: n.by }
    if (n.size !== undefined) node.size = n.size
    mountedNodes.set(n, node)
  }
  return node
}

/**
 * A user may already have a folder of their own where a drive is to go: from
 * before there was one, or an organisation's drive by the same name. It moves
 * into their home folder rather than vanishing.
 */
function makeWay(nodes: Record<string, FsNode>, root: string): Record<string, FsNode> {
  if (!Object.keys(nodes).some((path) => beneath(root, path))) return nodes
  const home = '/boot/home'
  let target = home + root
  for (let n = 2; nodes[target]; n++) target = `${home}${root} ${n}`
  const next = ownNodes(nodes, [root])
  if (!next['/boot']) next['/boot'] = dir('/boot')
  if (!next[home]) next[home] = dir(home)
  for (const [path, node] of Object.entries(nodes)) {
    if (!beneath(root, path)) continue
    const moved = target + path.slice(root.length)
    next[moved] = { ...node, path: moved, name: basename(moved) }
  }
  if (!next[target]) next[target] = dir(target)
  return next
}

/** Put what the drives hold now into the map, and take out those that are gone. */
function syncDrives() {
  const { nodes, drives: was } = useFs.getState()
  let own = ownNodes(nodes, Object.keys(was))
  const roots = driveRoots()
  for (const root of roots) {
    if (was[root]) continue
    const moved = makeWay(own, root)
    if (moved === own) continue
    own = moved
    persist(own)
  }
  const next = { ...own }
  const drives: FsStore['drives'] = {}
  for (const root of roots) {
    const drive = getDrive(root)!
    next[root] = was[root] && nodes[root] ? nodes[root] : dir(root)
    for (const n of drive.nodes()) next[root + n.path] = mounted(root, n)
    drives[root] = { writable: drive.writable, problem: drive.problem(), lazy: !!drive.lazy }
  }
  const shared = drives[SHARED_ROOT]
  useFs.setState({ nodes: next, drives, shared: shared ? { writable: shared.writable, problem: shared.problem } : null })
}

/** Changes sent to a drive and not answered yet. */
const underway = new Set<Promise<unknown>>()
function sent(result: Promise<DriveResult>) {
  underway.add(result)
  const done = () => void underway.delete(result)
  result.then(done, done)
  return result
}

/** Resolves when every change that has been sent to a drive is made or refused; null when none is waited for. */
export const changesMade = (): Promise<unknown> | null => (underway.size ? Promise.allSettled([...underway]) : null)

/** A change on a drive that nobody is waiting for: say so if it was not made. */
function unattended(path: string, result: Promise<DriveResult>, refused: (by: string | null) => string) {
  const drive = driveAt(path)?.drive
  void result.then((r) => {
    if (!r.ok) drive?.report(r.conflict ? refused(r.conflict.by) : r.message)
  })
}

/** The newest version at `path` or inside it: what someone looking at it now has seen. */
export function seenAt(path: string): Version {
  const { nodes, drives } = useFs.getState()
  // A bucket's versions have no order, and it only lets a file or an empty folder go.
  if (drives[rootOf(path) ?? '']?.lazy) return nodes[path]?.version ?? 0
  const inside = Object.values(nodes).filter((n) => beneath(path, n.path))
  return Math.max(0, ...inside.map((n) => Number(n.version ?? 0)))
}

interface FsStore {
  nodes: Record<string, FsNode>
  /** The shared drive, while one is mounted at `/shared`. */
  shared: { writable: boolean; problem: string | null } | null
  /** Every drive there is, by where it is mounted. */
  drives: Record<string, { writable: boolean; problem: string | null; lazy: boolean }>
  /** Whether `path` is on a drive, and not the user's own disk. */
  onDrive: (path: string) => boolean
  /** Whether the user may change what is at `path`. */
  writable: (path: string) => boolean
  list: (path: string) => FsNode[]
  /**
   * Fetch what is in a folder, where that is not already here, and again each
   * time it is asked. Null when there is nothing to wait for.
   */
  openFolder: (path: string) => Promise<Opened> | null
  /** The same for everything on the way to `path`, for one that was typed. */
  visit: (path: string) => Promise<void> | null
  /** Fetch a file's text, so that `read` has it. Null when it does already. */
  load: (path: string) => Promise<{ ok: true } | { ok: false; message: string; download?: boolean }> | null
  read: (path: string) => string | undefined
  write: (path: string, content: string) => void
  /**
   * `write`, for a caller that has to know whether it worked. `version` is the
   * one `content` was based on (`FsNode.version`, 0 for a new file); the user's
   * own disk has no versions and always takes it, before this returns.
   */
  put: (path: string, content: string, version?: Version) => Promise<DriveResult>
  mkdir: (path: string) => boolean
  /** Create an application stub. `write` only ever makes text nodes. */
  mkapp: (path: string, appId: string) => boolean
  /**
   * On a drive, `seen` is the newest version the user knew of when
   * they decided (`seenAt`). Anything newer in there stops the deletion, so a
   * caller that asks first has to take it before asking.
   */
  remove: (path: string, seen?: Version) => boolean
  rename: (path: string, name: string) => boolean
  exists: (path: string) => boolean
  reset: () => void
}

export const useFs = create<FsStore>((set, get) => ({
  nodes: load(),
  shared: null,
  drives: {},

  onDrive: (path) => get().drives[rootOf(path) ?? ''] !== undefined,
  writable: (path) => get().drives[rootOf(path) ?? '']?.writable ?? true,

  openFolder: (path) => {
    const at = driveAt(path)
    return at?.drive.lazy ? at.drive.lazy.open(at.inside) : null
  },

  visit: (path) => {
    const at = driveAt(path)
    if (!at?.drive.lazy) return null
    return (async () => {
      const steps = at.inside.split('/').filter(Boolean)
      let folder = at.root
      // Only where the next step is not known. The last is always looked at again.
      for (const step of steps) {
        const next = `${folder}/${step}`
        if (!get().nodes[next]) await get().openFolder(folder)
        if (get().nodes[next]?.kind !== 'dir') return
        folder = next
      }
      await get().openFolder(folder)
    })()
  },

  load: (path) => {
    const at = driveAt(path)
    return at?.drive.lazy && get().nodes[path]?.kind === 'text' ? at.drive.lazy.load(at.inside) : null
  },

  list: (path) => {
    const nodes = get().nodes
    return Object.values(nodes)
      .filter((n) => n.path !== '/' && dirname(n.path) === path)
      .sort((a, b) => {
        // Directories first, then case-insensitive by name -- Tracker's order.
        if (a.kind === 'dir' && b.kind !== 'dir') return -1
        if (b.kind === 'dir' && a.kind !== 'dir') return 1
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
      })
  },

  read: (path) => get().nodes[path]?.content,

  write: (path, content) => {
    if (get().onDrive(path)) {
      unattended(
        path,
        get().put(path, content, get().nodes[path]?.version ?? 0),
        (by) => `"${basename(path)}" was not saved: ${by ?? 'someone else'} has changed it.`,
      )
      return
    }
    set((s) => {
      const existing = s.nodes[path]
      const node: FsNode = existing
        ? { ...existing, content, modified: Date.now() }
        : { path, name: basename(path), kind: 'text', content, modified: Date.now() }
      const nodes = { ...s.nodes, [path]: node }
      persist(nodes)
      return { nodes }
    })
  },

  put: async (path, content, version = 0) => {
    const { onDrive, writable, write } = get()
    if (!onDrive(path)) {
      write(path, content)
      return { ok: true, version: 0 }
    }
    const { root, drive, inside } = driveAt(path)!
    if (path === root) return { ok: false, message: `That is ${drive.name} itself, not a file.` }
    if (!writable(path)) return { ok: false, message: cannotChange(drive) }
    return sent(drive.write(inside, content, version))
  },

  mkdir: (path) => {
    if (get().nodes[path] || !get().writable(path)) return false
    if (get().onDrive(path)) {
      const { drive, inside } = driveAt(path)!
      unattended(path, sent(drive.mkdir(inside)), () => `There is already a "${basename(path)}" here.`)
      return true
    }
    set((s) => {
      const nodes = { ...s.nodes, [path]: dir(path) }
      persist(nodes)
      return { nodes }
    })
    return true
  },

  mkapp: (path, appId) => {
    if (get().nodes[path] || get().onDrive(path)) return false
    set((s) => {
      const nodes = { ...s.nodes, [path]: app(path, appId) }
      persist(nodes)
      return { nodes }
    })
    return true
  },

  remove: (path, seen = seenAt(path)) => {
    if (path === '/' || !get().nodes[path]) return false
    if (get().onDrive(path)) {
      // The drive itself is not a folder anyone can throw away.
      const { root, drive, inside } = driveAt(path)!
      if (path === root || !get().writable(path)) return false
      unattended(
        path,
        sent(drive.remove(inside, seen)),
        (by) =>
          `"${basename(path)}" was not deleted: ${by ?? 'someone else'} has just changed it.\n\n` +
          'Delete it again if you still want it gone.',
      )
      return true
    }
    set((s) => {
      const nodes = { ...s.nodes }
      // Removing a directory takes its whole subtree with it.
      const prefix = path === '/' ? '/' : `${path}/`
      for (const key of Object.keys(nodes)) {
        if (key === path || key.startsWith(prefix)) delete nodes[key]
      }
      persist(nodes)
      return { nodes }
    })
    return true
  },

  rename: (path, name) => {
    const node = get().nodes[path]
    if (!node || !name || name.includes('/')) return false
    const target = joinPath(dirname(path), name)
    if (get().nodes[target]) return false
    if (get().onDrive(path)) {
      const { root, drive, inside } = driveAt(path)!
      if (path === root || !get().writable(path)) return false
      unattended(path, sent(drive.rename(inside, name)), () => `There is already a "${name}" here.`)
      return true
    }
    set((s) => {
      const nodes = { ...s.nodes }
      const prefix = `${path}/`
      for (const key of Object.keys(nodes)) {
        if (key === path) {
          nodes[target] = { ...nodes[key], path: target, name }
          delete nodes[key]
        } else if (key.startsWith(prefix)) {
          const moved = target + key.slice(path.length)
          nodes[moved] = { ...nodes[key], path: moved }
          delete nodes[key]
        }
      }
      persist(nodes)
      return { nodes }
    })
    return true
  },

  exists: (path) => Boolean(get().nodes[path]),

  // The user's own disk only: what is on a drive is not theirs alone to wipe.
  reset: () => {
    const nodes = seed()
    persist(nodes)
    set({ nodes, shared: null, drives: {} })
    syncDrives()
  },
}))

onDrives(syncDrives)

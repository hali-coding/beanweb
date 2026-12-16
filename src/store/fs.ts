import { create } from 'zustand'
import { kv, registerPendingWriter } from '@/lib/storage'
import {
  SHARED_ROOT,
  getSharedDrive,
  onSharedDrive,
  onSharedPath,
  type SharedNode,
  type SharedResult,
} from '@/lib/sharedDrive'

/**
 * A small in-memory filesystem, persisted to localStorage.
 *
 * Nodes are stored flat and keyed by path rather than by id: paths are what
 * Tracker, Terminal and StyledEdit all address files by, so keying on them
 * keeps every lookup O(1) and avoids a parallel id->path index.
 *
 * Under Pro the organisation's shared drive is mounted at `/shared` (see
 * `lib/sharedDrive.ts`). Its nodes sit in the same map, so every reader works
 * on them unchanged, but they are the server's: they are never persisted with
 * the user's disk, and every change to one goes to the drive and shows up here
 * once the server has made it.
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
  /** Shared drive only: what a write there has to name, and who made it. */
  version?: number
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
  kv.set(STORAGE_KEY, JSON.stringify(useFs.getState().shared ? ownNodes(nodes) : nodes))
}

function persist(nodes: Record<string, FsNode>) {
  clearTimeout(saveTimer)
  unsaved = nodes
  // Coalesce bursts of edits (e.g. a text editor autosaving) into one write.
  saveTimer = setTimeout(writeNow, 250) as unknown as number
}

registerPendingWriter(writeNow)

/* --- the shared drive ---------------------------------------------------- */

/** The user's own files, without the shared drive's. */
export function ownNodes(nodes: Record<string, FsNode>): Record<string, FsNode> {
  return Object.fromEntries(Object.entries(nodes).filter(([path]) => !onSharedPath(path)))
}

/** How many files and folders are the user's own -- what About and Preferences count. */
export const countOwn = (s: Pick<FsStore, 'nodes' | 'shared'>): number =>
  s.shared ? Object.keys(s.nodes).filter((p) => !onSharedPath(p)).length : Object.keys(s.nodes).length

const inDrive = (path: string) => path.slice(SHARED_ROOT.length)

// Cached by the drive's own node, so a file nobody touched stays the same object.
const mountedNodes = new WeakMap<SharedNode, FsNode>()
function mounted(n: SharedNode): FsNode {
  let node = mountedNodes.get(n)
  if (!node) {
    const path = SHARED_ROOT + n.path
    node = { path, name: basename(path), kind: n.kind, content: n.content, modified: n.modified, version: n.version, by: n.by }
    mountedNodes.set(n, node)
  }
  return node
}

/**
 * A user may already have a `/shared` of their own, from before there was a
 * drive to put there. It moves into their home folder rather than vanishing.
 */
function makeWay(nodes: Record<string, FsNode>): Record<string, FsNode> {
  if (!Object.keys(nodes).some(onSharedPath)) return nodes
  const home = '/boot/home'
  let target = `${home}/shared`
  for (let n = 2; nodes[target]; n++) target = `${home}/shared ${n}`
  const next = ownNodes(nodes)
  if (!next['/boot']) next['/boot'] = dir('/boot')
  if (!next[home]) next[home] = dir(home)
  for (const [path, node] of Object.entries(nodes)) {
    if (!onSharedPath(path)) continue
    const moved = target + path.slice(SHARED_ROOT.length)
    next[moved] = { ...node, path: moved, name: basename(moved) }
  }
  if (!next[target]) next[target] = dir(target)
  return next
}

/** Put what the drive holds now into the map, or take it out if it is gone. */
function syncShared() {
  const drive = getSharedDrive()
  const { nodes, shared } = useFs.getState()
  let own = nodes
  if (shared) own = ownNodes(nodes)
  else if (drive) {
    own = makeWay(nodes)
    if (own !== nodes) persist(own)
  }
  if (!drive) {
    if (shared) useFs.setState({ nodes: own, shared: null })
    return
  }
  const next: Record<string, FsNode> = { ...own, [SHARED_ROOT]: nodes[SHARED_ROOT] && shared ? nodes[SHARED_ROOT] : dir(SHARED_ROOT) }
  for (const n of drive.nodes()) next[SHARED_ROOT + n.path] = mounted(n)
  useFs.setState({ nodes: next, shared: { writable: drive.writable, problem: drive.problem() } })
}

/** A change on the drive that nobody is waiting for: say so if it was not made. */
function unattended(result: Promise<SharedResult>, refused: (by: string | null) => string) {
  const drive = getSharedDrive()
  void result.then((r) => {
    if (!r.ok) drive?.report(r.conflict ? refused(r.conflict.by) : r.message)
  })
}

const READ_ONLY = 'You can read the shared drive, but not change it.'

/** The newest version at `path` or inside it: what someone looking at it now has seen. */
export function seenAt(path: string): number {
  const inside = Object.values(useFs.getState().nodes).filter((n) => n.path === path || n.path.startsWith(`${path}/`))
  return Math.max(0, ...inside.map((n) => n.version ?? 0))
}

interface FsStore {
  nodes: Record<string, FsNode>
  /** The shared drive, while one is mounted at `/shared`. */
  shared: { writable: boolean; problem: string | null } | null
  /** Whether `path` is on the shared drive. */
  isShared: (path: string) => boolean
  /** Whether the user may change what is at `path`. */
  writable: (path: string) => boolean
  list: (path: string) => FsNode[]
  read: (path: string) => string | undefined
  write: (path: string, content: string) => void
  /**
   * `write`, for a caller that has to know whether it worked. `version` is the
   * one `content` was based on (`FsNode.version`, 0 for a new file); the user's
   * own disk has no versions and always takes it, before this returns.
   */
  put: (path: string, content: string, version?: number) => Promise<SharedResult>
  mkdir: (path: string) => boolean
  /** Create an application stub. `write` only ever makes text nodes. */
  mkapp: (path: string, appId: string) => boolean
  /**
   * On the shared drive, `seen` is the newest version the user knew of when
   * they decided (`seenAt`). Anything newer in there stops the deletion, so a
   * caller that asks first has to take it before asking.
   */
  remove: (path: string, seen?: number) => boolean
  rename: (path: string, name: string) => boolean
  exists: (path: string) => boolean
  reset: () => void
}

export const useFs = create<FsStore>((set, get) => ({
  nodes: load(),
  shared: null,

  isShared: (path) => get().shared !== null && onSharedPath(path),
  writable: (path) => !get().isShared(path) || get().shared!.writable,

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
    if (get().isShared(path)) {
      unattended(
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
    const { isShared, writable, write } = get()
    if (!isShared(path)) {
      write(path, content)
      return { ok: true, version: 0 }
    }
    if (path === SHARED_ROOT) return { ok: false, message: 'That is the shared drive itself, not a file.' }
    if (!writable(path)) return { ok: false, message: READ_ONLY }
    return getSharedDrive()!.write(inDrive(path), content, version)
  },

  mkdir: (path) => {
    if (get().nodes[path] || !get().writable(path)) return false
    if (get().isShared(path)) {
      unattended(getSharedDrive()!.mkdir(inDrive(path)), () => `There is already a "${basename(path)}" here.`)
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
    if (get().nodes[path] || get().isShared(path)) return false
    set((s) => {
      const nodes = { ...s.nodes, [path]: app(path, appId) }
      persist(nodes)
      return { nodes }
    })
    return true
  },

  remove: (path, seen = seenAt(path)) => {
    if (path === '/' || !get().nodes[path]) return false
    if (get().isShared(path)) {
      // The drive itself is not a folder anyone can throw away.
      if (path === SHARED_ROOT || !get().writable(path)) return false
      unattended(
        getSharedDrive()!.remove(inDrive(path), seen),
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
    if (get().isShared(path)) {
      if (path === SHARED_ROOT || !get().writable(path)) return false
      unattended(getSharedDrive()!.rename(inDrive(path), name), () => `There is already a "${name}" here.`)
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

  // The user's own disk only: the shared drive is not theirs to wipe.
  reset: () => {
    const nodes = seed()
    persist(nodes)
    set({ nodes, shared: null })
    syncShared()
  },
}))

onSharedDrive(syncShared)

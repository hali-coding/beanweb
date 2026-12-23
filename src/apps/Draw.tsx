import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MenuBar } from '@/widgets/Menu'
import type { MenuDef } from '@/widgets/Menu'
import { Box, Button, TextControl } from '@/widgets/controls'
import { DrawIcon } from '@/lib/icons'
import { basename, dirname, useFs } from '@/store/fs'
import { useDocument } from '@/lib/documents'
import { useDesktop } from '@/store/desktop'
import { useCloseGuard } from '@/lib/closeGuards'
import { exportText } from '@/lib/transfer'
import {
  addShape,
  anchorPoints,
  bakeRotation,
  bendSegment,
  bounds,
  centreOf,
  corner as cornerAt,
  cornerNode,
  corners,
  deleteNode,
  duplicateShape,
  emptyDoc,
  fillRef,
  findShape,
  fitPage,
  fitLoop,
  fitStroke,
  gradientDefs,
  gradientIds,
  insertNode,
  isEditable,
  isGradient,
  isStraight,
  lower,
  moveHandle,
  moveNode,
  nearestAnchor,
  nearestT,
  parseSVG,
  pathData,
  raise,
  removeShape,
  replaceShape,
  resizeBy,
  samePoint,
  setNodeSmooth,
  setStyle,
  shapeId,
  SvgError,
  toBack,
  toFront,
  toPath,
  toSVG,
  translate,
} from '@/lib/draw'
import type { DrawDoc, EditableShape, Gradient, PathNode, PathShape, Point, Shape, Style, TextShape } from '@/lib/draw'
import { registerApp } from './registry'
import type { AppProps } from './registry'
import './draw.css'

const DIR = '/boot/home/drawings'

type Tool = 'pick' | 'node' | 'rect' | 'ellipse' | 'line' | 'curve' | 'freehand' | 'text'

/**
 * The toolbox. `hint` is the tooltip; `status` is the line the status bar
 * shows while that tool is up, which is where a tool with more than one
 * gesture in it gets to explain itself. The two tools that act on an existing
 * object have no `status` and leave the bar to the selection instead.
 */
const TOOLS: { id: Tool; label: string; hint: string; status?: string }[] = [
  { id: 'pick', label: 'Pick', hint: 'Pick — select, move, resize and rotate' },
  {
    id: 'node',
    label: 'Node',
    hint: 'Node — drag the nodes of a curve, or the curve itself; double-click a rectangle or ellipse to convert it',
  },
  { id: 'rect', label: 'Rectangle', hint: 'Rectangle — drag to draw; Shift for a square', status: 'Drag to draw a rectangle. Hold Shift for a square.' },
  { id: 'ellipse', label: 'Ellipse', hint: 'Ellipse — drag to draw; Shift for a circle', status: 'Drag to draw an ellipse. Hold Shift for a circle.' },
  {
    id: 'line',
    label: 'Line',
    hint: 'Line — drag from one end to the other; both ends snap to nearby points; Shift for 45° steps',
    status: 'Drag from one end to the other. Both ends snap; hold Shift for 45° steps.',
  },
  {
    id: 'curve',
    label: 'Curve',
    hint:
      'Curve — click for a corner, or press and drag for a curve; points snap to nearby ends and corners. ' +
      'Double-click or Enter finishes, the first point closes, Backspace takes one back',
    // The status bar is one line and clips, so it carries what a user cannot
    // guess; the rest is in the tooltip above.
    status: 'Click for a corner, drag for a curve. Double-click to finish, first point to close.',
  },
  { id: 'freehand', label: 'Freehand', hint: 'Freehand — drag to draw; end where you began to close it', status: 'Drag to draw. End where you began to close the shape.' },
  { id: 'text', label: 'Text', hint: 'Text — click to place a line of text', status: 'Click to place a line of text.' },
]

/** How near, in *screen* pixels, a click has to land before it is a snap. */
const SNAP_PX = 9

/** How far, in screen pixels, a press has to travel before it is a drag. */
const DRAG_PX = 3

/** How closely, in screen pixels, a fitted curve follows a freehand stroke. */
const FIT_PX = 1.5

/**
 * The faces offered for text.
 *
 * Real stacks, not `var(--font-plain)`: `toSVG` writes the family into the
 * file verbatim, and a CSS variable there resolves to nothing outside this
 * page -- the drawing opened in anything else fell back to the reader's
 * default. The sans stack is the desktop's own, so nothing changes on screen.
 */
const FONTS: { label: string; value: string }[] = [
  {
    label: 'Sans',
    value: '"Bitstream Vera Sans", "DejaVu Sans", "Noto Sans", "Segoe UI", system-ui, sans-serif',
  },
  { label: 'Serif', value: 'Georgia, "Times New Roman", Times, serif' },
  {
    label: 'Mono',
    value: '"Bitstream Vera Sans Mono", "DejaVu Sans Mono", Consolas, "Courier New", monospace',
  },
]

/** What a new text object is born with, until the panel says otherwise. */
const DEFAULT_TEXT = { fontSize: 24, fontFamily: FONTS[0].value }

const PALETTE = [
  '#000000', '#515151', '#838383', '#b5b5b5', '#ffffff', '#7b1010',
  '#c04a2b', '#ffc900', '#3d7a2f', '#2f6ea8', '#336698', '#6b3a8f',
]

/** Selection handles and nodes, in screen pixels. */
const HANDLE_PX = 7

const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
}

const ZOOMS = [0.25, 0.5, 0.75, 1, 1.5, 2, 4]

/** The eight resize handles, as fractions of the shape's own box. */
const HANDLES: { id: string; u: number; v: number; cursor: string }[] = [
  { id: 'nw', u: 0, v: 0, cursor: 'nwse-resize' },
  { id: 'n', u: 0.5, v: 0, cursor: 'ns-resize' },
  { id: 'ne', u: 1, v: 0, cursor: 'nesw-resize' },
  { id: 'e', u: 1, v: 0.5, cursor: 'ew-resize' },
  { id: 'se', u: 1, v: 1, cursor: 'nwse-resize' },
  { id: 's', u: 0.5, v: 1, cursor: 'ns-resize' },
  { id: 'sw', u: 0, v: 1, cursor: 'nesw-resize' },
  { id: 'w', u: 0, v: 0.5, cursor: 'ew-resize' },
]

/**
 * In-flight gesture state. Every one of these lives in a ref and is read by a
 * `requestAnimationFrame` that writes attributes straight onto the DOM -- the
 * same rule as `wm/useWindowGesture.ts`. Nothing here reaches React until
 * `pointerup`, so a drag costs one attribute write per frame and no
 * reconciliation at all.
 */
type Gesture =
  | { kind: 'none' }
  /** `snap` is the line tool's: a rectangle dragged onto a corner is rarely meant. */
  | { kind: 'draw'; start: Point; cur: Point; snap: boolean; snapped: boolean }
  | { kind: 'free'; points: Point[] }
  /** `pulling` while the press that placed the last node is still down. */
  | { kind: 'poly'; nodes: PathNode[]; cur: Point; snapped: boolean; pulling: boolean }
  | EditGesture

/**
 * A gesture on a shape that already exists. `live` turns true once the pointer
 * has travelled `DRAG_PX`: a click must not edit, and neither may the two
 * presses inside a double-click. `shift` is the key's state as of the last move.
 */
type EditGesture = { id: string; start: Point; cur: Point; live: boolean; shift: boolean } & (
  | { kind: 'move' }
  | { kind: 'resize'; handle: string }
  | { kind: 'rotate'; centre: Point }
  /** `base` is the path as the press found it, its rotation baked in. */
  | { kind: 'node'; base: PathShape; index: number; part: 'p' | 'in' | 'out' }
  | { kind: 'bend'; base: PathShape; index: number; t: number }
)

const isEdit = (m: Gesture): m is EditGesture => 'live' in m

const angleOf = (from: Point, to: Point) => (Math.atan2(to.y - from.y, to.x - from.x) * 180) / Math.PI

/** `rotate(...)` for a shape at rest -- the value React itself renders. */
function restTransform(shape: Shape): string | undefined {
  if (!isEditable(shape) || !shape.rotation) return undefined
  const c = centreOf(shape)
  return `rotate(${shape.rotation} ${c.x} ${c.y})`
}

export function Draw({ windowId, args }: AppProps) {
  const [path, setPath] = useState<string | null>(args?.path ?? null)
  const [doc, setDoc] = useState<DrawDoc>(() => emptyDoc())
  /**
   * `dirty` is reference identity against the doc last written or read, not a
   * flag. Every op returns a new doc, so undoing back past the save point
   * clears the asterisk by itself and there is no flag to forget to reset.
   */
  // Seeded with the *same* object `doc` starts as, so an untitled drawing is
  // born clean rather than instantly showing an asterisk on an empty page.
  const [savedDoc, setSavedDoc] = useState<DrawDoc | null>(doc)
  const dirty = doc !== savedDoc

  const [tool, setTool] = useState<Tool>('pick')
  const [selected, setSelected] = useState<string | null>(null)
  /**
   * Which node of the selected path the node tool is working on.
   *
   * There was no such thing for a long time, and the Object menu had to guess:
   * *Delete node* took `nodes.length - 1` and *Smooth node* took `0`, whatever
   * you had clicked. Clicking a node only ever started a drag, so the two menu
   * items acted on a node nobody had chosen and the tool could not be used.
   */
  const [selectedNode, setSelectedNode] = useState<number | null>(null)
  const [zoom, setZoom] = useState(1)
  const [style, setStyleState] = useState<Style>({ fill: '#ffc900', stroke: '#000000', strokeWidth: 1 })
  /** Corner radius for rectangles drawn from now on. */
  const [corner, setCorner] = useState(0)
  /** Size and face for text placed from now on -- `corner`'s rule, for text. */
  const [textStyle, setTextStyle] = useState(DEFAULT_TEXT)
  /**
   * The text object being typed into on the page, and the line being typed.
   *
   * The draft is held here rather than committed per keystroke, so finishing
   * an edit is one undo step and abandoning it with Escape is free.
   */
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')

  // A node index only means anything against the path it came from.
  useEffect(() => setSelectedNode(null), [selected, tool])

  const surfaceRef = useRef<SVGSVGElement>(null)
  const previewRef = useRef<SVGPathElement>(null)
  const snapMarkRef = useRef<SVGCircleElement>(null)
  const editorRef = useRef<HTMLInputElement>(null)
  const overlayRef = useRef<SVGGElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  const read = useFs((s) => s.read)
  const file = useDocument('Draw')
  // The drawing as it is now, for a save that returns after another edit.
  const docRef = useRef(doc)
  docRef.current = doc
  const setTitle = useDesktop((s) => s.setTitle)
  const showAlert = useDesktop((s) => s.showAlert)
  const showSavePanel = useDesktop((s) => s.showSavePanel)
  const showOpenPanel = useDesktop((s) => s.showOpenPanel)
  const requestClose = useDesktop((s) => s.requestClose)
  const isActive = useDesktop((s) => s.activeId === windowId)

  // ------------------------------------------------------------------- history

  /**
   * `key` names what the last entry was for, so a run of edits that are one
   * change to the user can be one undo step -- see `commit`.
   */
  const history = useRef<{ past: DrawDoc[]; future: DrawDoc[]; key: string | null }>({
    past: [], future: [], key: null,
  })
  const [depth, setDepth] = useState({ undo: 0, redo: 0 })
  const UNDO_LIMIT = 50

  /**
   * Every edit goes through here, and every edit is followed by `fitPage` --
   * the page grows to hold whatever the edit put outside it. Doing it here
   * rather than at each call site is the point: it was on draw and resize but
   * not on move, so dragging a shape off the right edge clipped it against a
   * viewBox that never grew. `fitPage` returns the same document when nothing
   * moved out, so the identity check below still sees an edit that changed
   * nothing. A document arriving from disk does not come through here, so
   * opening a file never rewrites the page size it was saved with.
   */
  const commit = useCallback((next: DrawDoc | ((d: DrawDoc) => DrawDoc), coalesce?: string) => {
    setDoc((current) => {
      const value = fitPage(typeof next === 'function' ? next(current) : next)
      if (value === current) return current
      const h = history.current
      /*
       * Consecutive edits carrying the same key are one step. Typing a label
       * into the panel is one change to the person doing it; it used to push
       * an undo entry per keystroke, so undoing a word meant pressing Alt+Z
       * once per letter and the history filled with nothing else.
       */
      if (coalesce && h.key === coalesce && h.past.length) {
        h.future.length = 0
        return value
      }
      h.past.push(current)
      if (h.past.length > UNDO_LIMIT) h.past.shift()
      h.future.length = 0
      h.key = coalesce ?? null
      setDepth({ undo: h.past.length, redo: 0 })
      return value
    })
  }, [])

  const undo = useCallback(() => {
    const h = history.current
    h.key = null
    if (!h.past.length) return
    setDoc((current) => {
      h.future.push(current)
      const prev = h.past.pop()!
      setDepth({ undo: h.past.length, redo: h.future.length })
      return prev
    })
  }, [])

  const redo = useCallback(() => {
    const h = history.current
    h.key = null
    if (!h.future.length) return
    setDoc((current) => {
      h.past.push(current)
      const next = h.future.pop()!
      setDepth({ undo: h.past.length, redo: h.future.length })
      return next
    })
  }, [])

  /** A document arriving from disk is a new history, not an undoable edit. */
  const adopt = useCallback((next: DrawDoc) => {
    history.current = { past: [], future: [], key: null }
    setDepth({ undo: 0, redo: 0 })
    setDoc(next)
    setSavedDoc(next)
    setSelected(null)
  }, [])

  // ----------------------------------------------------------------- documents

  const loadFrom = useCallback(
    async (target: string): Promise<boolean> => {
      const text = read(target)
      if (text === undefined) {
        await showAlert('stop', 'Draw', `"${basename(target)}" is not on the disk any more.`)
        return false
      }
      try {
        const parsed = parseSVG(text)
        file.opened(target)
        adopt(parsed)
        if (parsed.lossy.length) {
          // Never let a save quietly rewrite what it could not understand.
          await showAlert(
            'warn',
            'Draw',
            `"${basename(target)}" has parts Draw cannot edit:\n\n` +
              parsed.lossy.map((l) => `• ${l}`).join('\n') +
              '\n\nThey are kept and written back out, but their formatting is not.',
          )
        }
        return true
      } catch (err) {
        const why = err instanceof SvgError ? err.message : 'Draw could not read this file.'
        await showAlert('stop', 'Draw', why)
        return false
      }
    },
    [adopt, file, read, showAlert],
  )

  // The file named at launch. Runs once per path, like StyledEdit's.
  const loadedRef = useRef<string | null>(null)
  useEffect(() => {
    if (!path || loadedRef.current === path) return
    loadedRef.current = path
    void loadFrom(path)
  }, [loadFrom, path])

  useEffect(() => {
    const name = path ? basename(path) : 'Untitled'
    setTitle(windowId, dirty ? `${name} *` : name)
  }, [dirty, path, setTitle, windowId])

  /**
   * A save has come back. On the shared drive that takes a moment, and an edit
   * made meanwhile leaves the drawing unsaved by itself, `dirty` being a
   * comparison -- but then whoever was about to close the window must not.
   */
  const settle = useCallback((target: string | null, saved: DrawDoc): string | null => {
    if (!target) return null
    setPath(target)
    loadedRef.current = target
    setSavedDoc(saved)
    return docRef.current === saved ? target : null
  }, [])

  const saveAs = useCallback(async (): Promise<string | null> => {
    const target = await showSavePanel(
      'Save drawing',
      path ? dirname(path) : DIR,
      path ? basename(path) : 'Untitled.svg',
    )
    if (!target) return null
    return settle(await file.saveTo(target, toSVG(doc)), doc)
  }, [doc, file, path, settle, showSavePanel])

  const save = useCallback(async (): Promise<string | null> => {
    if (!path) return saveAs()
    return settle(await file.save(path, toSVG(doc)), doc)
  }, [doc, file, path, saveAs, settle])

  const confirmDiscard = useCallback(
    async (what: string) => {
      if (!dirty) return true
      const answer = await showAlert(
        'warn',
        'Draw',
        `Save changes to "${path ? basename(path) : 'Untitled'}" ${what}`,
        ['Cancel', "Don't save", 'Save'],
        2,
      )
      if (answer === 0) return false
      if (answer === 2 && !(await save())) return false // save panel cancelled
      return true
    },
    [dirty, path, save, showAlert],
  )

  useCloseGuard(windowId, () => confirmDiscard('before closing?'))

  const open = useCallback(async () => {
    if (!(await confirmDiscard('before opening another?'))) return
    const target = await showOpenPanel('Open drawing', path ? dirname(path) : DIR)
    if (!target) return
    if (await loadFrom(target)) {
      setPath(target)
      loadedRef.current = target
    }
  }, [confirmDiscard, loadFrom, path, showOpenPanel])

  const newDrawing = useCallback(async () => {
    if (!(await confirmDiscard('before starting a new one?'))) return
    setPath(null)
    loadedRef.current = null
    adopt(emptyDoc())
  }, [adopt, confirmDiscard])

  const exportToHost = useCallback(() => {
    exportText(path ? basename(path) : 'Untitled.svg', toSVG(doc), 'image/svg+xml')
  }, [doc, path])

  // ------------------------------------------------------------------ geometry

  /**
   * Screen to document units.
   *
   * The `<svg>` is sized `doc.width * zoom` over a viewBox of `doc.width`, so
   * one CSS pixel is exactly `1/zoom` document units and the scroll container's
   * offset is already inside `getBoundingClientRect()`. Deliberately no
   * `getScreenCTM` -- jsdom does not implement one, and this is exact anyway.
   * Under jsdom the rect reads all zeros at zoom 1, which is what lets a test
   * fire pointer events with plain client coordinates and assert on the shape
   * that lands in the model.
   */
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const toDocPoint = useCallback(
    (e: { clientX: number; clientY: number }): Point => {
      const svg = surfaceRef.current
      if (!svg) return { x: 0, y: 0 }
      const r = svg.getBoundingClientRect()
      // Through a ref: a curve being clicked out outlives a change of zoom.
      const z = zoomRef.current
      return { x: (e.clientX - r.left) / z, y: (e.clientY - r.top) / z }
    },
    [],
  )

  /**
   * What a gesture may snap to, in document units.
   *
   * A live gesture never re-renders, so this is read through a ref rather
   * than closed over -- and it is kept current during render rather than in
   * an effect, because a gesture that began before the effect ran would
   * otherwise snap against the previous document. `radius` is a screen
   * distance divided by the zoom, so the snap feels the same size at every
   * magnification instead of growing with the picture.
   */
  const anchors = useMemo(() => anchorPoints(doc.shapes), [doc.shapes])
  const snapState = useRef<{ points: Point[]; radius: number }>({ points: [], radius: SNAP_PX })
  snapState.current.points = anchors
  snapState.current.radius = SNAP_PX / zoom

  /**
   * `extra` is offered ahead of the document's own anchors and so wins a tie.
   * It carries the points of the curve being clicked out, and landing back
   * on its first point -- which is how the shape closes -- has to beat any
   * corner that happens to lie under it.
   */
  const snapPoint = useCallback(
    (p: Point, extra: readonly Point[] = []): { p: Point; hit: boolean } => {
      const { points, radius } = snapState.current
      const hit = nearestAnchor(extra.length ? [...extra, ...points] : points, p, radius)
      return hit ? { p: hit, hit: true } : { p, hit: false }
    },
    [],
  )

  const shape = findShape(doc, selected)
  const editable = shape && isEditable(shape) ? shape : undefined
  /** The path the node tool is on, as drawn: see `bakeRotation`. */
  const nodePath = useMemo(
    () => (editable?.kind === 'path' ? bakeRotation(editable) : undefined),
    [editable],
  )

  // ------------------------------------------------------------------ gestures

  const gesture = useRef<{ mode: Gesture; raf: number; detach: (() => void) | null }>({
    mode: { kind: 'none' }, raf: 0, detach: null,
  })

  /** The path the overlay was last laid out from, while a node is dragged. */
  const laid = useRef<PathShape | undefined>(undefined)

  /** The one place a live gesture touches the DOM. */
  const flush = useCallback(() => {
    gesture.current.raf = 0
    const mode = gesture.current.mode
    const preview = previewRef.current
    const overlay = overlayRef.current
    if (!preview) return

    const showPreview = (d: string) => {
      preview.setAttribute('d', d)
      preview.removeAttribute('display')
    }

    /** The ring that says the next point will land on an existing one. */
    const showSnap = (at: Point | null) => {
      const mark = snapMarkRef.current
      if (!mark) return
      if (!at) {
        mark.setAttribute('display', 'none')
        return
      }
      mark.setAttribute('cx', String(at.x))
      mark.setAttribute('cy', String(at.y))
      mark.removeAttribute('display')
    }

    switch (mode.kind) {
      case 'draw': {
        const { start, cur } = mode
        if (tool === 'line') {
          showPreview(`M ${start.x} ${start.y} L ${cur.x} ${cur.y}`)
          showSnap(mode.snapped ? cur : null)
          break
        }
        const x = Math.min(start.x, cur.x)
        const y = Math.min(start.y, cur.y)
        const w = Math.abs(cur.x - start.x)
        const h = Math.abs(cur.y - start.y)
        if (tool === 'ellipse') {
          const rx = w / 2
          const ry = h / 2
          const cx = x + rx
          const cy = y + ry
          showPreview(
            `M ${cx - rx} ${cy} a ${rx} ${ry} 0 1 0 ${rx * 2} 0 a ${rx} ${ry} 0 1 0 ${-rx * 2} 0 Z`,
          )
        } else {
          showPreview(`M ${x} ${y} H ${x + w} V ${y + h} H ${x} Z`)
        }
        break
      }
      case 'free':
        showPreview(mode.points.map((p, i) => `${i ? 'L' : 'M'} ${p.x} ${p.y}`).join(' '))
        break
      case 'poly':
        showPreview(
          sketch(mode.pulling ? mode.nodes : [...mode.nodes, cornerAt(mode.cur.x, mode.cur.y)]) +
            (mode.pulling ? stems(mode.nodes[mode.nodes.length - 1]) : ''),
        )
        showSnap(mode.snapped ? mode.cur : null)
        break
      case 'move':
      case 'resize':
      case 'rotate':
      case 'node':
      case 'bend': {
        if (!mode.live) break
        const el = surfaceRef.current?.querySelector<SVGGElement>(`[data-id="${mode.id}"]`)
        const target = findShape(docRef.current, mode.id)
        if (!el || !target || !isEditable(target)) break
        const next = edited(target, mode)
        if (next.kind === 'path' && (mode.kind === 'node' || mode.kind === 'bend')) {
          // The node tool edits the geometry itself, so the exact path is
          // cheap to recompute and looks right rather than merely close. The
          // path is baked, so the shape's own rotation has to come off.
          el.removeAttribute('transform')
          el.querySelectorAll('path').forEach((n) => n.setAttribute('d', pathData(next)))
          if (overlay) layNodes(overlay, next, HANDLE_PX / zoomRef.current, laid.current)
          laid.current = next
          break
        }
        el.setAttribute('transform', previewTransform(target, next))
        if (overlay) layHandles(overlay, next, HANDLE_PX / zoomRef.current)
        break
      }
      case 'none':
        break
    }
  }, [tool])

  const schedule = useCallback(() => {
    if (gesture.current.raf) return
    gesture.current.raf = requestAnimationFrame(flush)
  }, [flush])

  const hidePreview = useCallback(() => {
    previewRef.current?.setAttribute('display', 'none')
    snapMarkRef.current?.setAttribute('display', 'none')
  }, [])

  /**
   * Undo the direct DOM writes, so React's own attributes are showing again.
   * React compares props, not the DOM: an attribute whose prop did not change
   * is never rewritten, so whatever a gesture wrote stays until this does.
   */
  const resetElement = useCallback((id: string) => {
    const target = findShape(docRef.current, id)
    const el = surfaceRef.current?.querySelector<SVGGElement>(`[data-id="${id}"]`)
    if (!el || !target || !isEditable(target)) return
    const rest = restTransform(target)
    if (rest) el.setAttribute('transform', rest)
    else el.removeAttribute('transform')
    if (target.kind === 'path') {
      el.querySelectorAll('path').forEach((n) => n.setAttribute('d', pathData(target)))
    }
    const overlay = overlayRef.current
    if (!overlay) return
    const size = HANDLE_PX / zoomRef.current
    layHandles(overlay, target, size)
    if (target.kind === 'path') layNodes(overlay, bakeRotation(target), size)
  }, [])

  /** Drop whatever gesture is under way, leaving the drawing as it was. */
  const abandon = useCallback(() => {
    const mode = gesture.current.mode
    gesture.current.mode = { kind: 'none' }
    hidePreview()
    if (isEdit(mode)) resetElement(mode.id)
  }, [hidePreview, resetElement])

  const finish = useCallback(() => {
    const mode = gesture.current.mode
    if (gesture.current.raf) {
      cancelAnimationFrame(gesture.current.raf)
      gesture.current.raf = 0
    }
    // The last frame, now: the DOM has to hold the very values React is about
    // to be given, for the reason in `resetElement`.
    if (isEdit(mode)) flush()
    gesture.current.mode = { kind: 'none' }
    hidePreview()

    switch (mode.kind) {
      case 'draw': {
        const { start, cur } = mode
        if (tool === 'line') {
          /*
           * Length, not the box: a horizontal line is zero units tall and a
           * vertical one zero wide, so the `w < 2 || h < 2` test below would
           * throw away exactly the two lines people draw most.
           */
          if (Math.hypot(cur.x - start.x, cur.y - start.y) < 2) return
          const id = shapeId()
          commit((d) =>
            addShape(d, {
              kind: 'path',
              id,
              // A line is a stroke. It has no interior to fill, and `null` is
              // also what puts a grabbable hitbox under it -- see `Hitbox`.
              style: { ...style, fill: null },
              rotation: 0,
              closed: false,
              nodes: [start, cur].map((q) => cornerAt(q.x, q.y)),
            }),
          )
          setSelected(id)
          setTool('pick')
          return
        }
        const x = Math.min(start.x, cur.x)
        const y = Math.min(start.y, cur.y)
        const w = Math.abs(cur.x - start.x)
        const h = Math.abs(cur.y - start.y)
        // A stray click is not a shape.
        if (w < 2 || h < 2) return
        const id = shapeId()
        const next: Shape =
          tool === 'ellipse'
            ? { kind: 'ellipse', id, style, rotation: 0, cx: x + w / 2, cy: y + h / 2, rx: w / 2, ry: h / 2 }
            : { kind: 'rect', id, style, rotation: 0, x, y, w, h, rx: corner }
        commit((d) => addShape(d, next))
        setSelected(id)
        setTool('pick')
        return
      }
      case 'free': {
        if (mode.points.length < 2) return
        const tolerance = FIT_PX / zoomRef.current
        const { points } = mode
        const first = points[0]
        const last = points[points.length - 1]
        const reach = SNAP_PX / zoomRef.current
        // Back where it began, having been somewhere: a closed shape.
        const closed =
          Math.hypot(last.x - first.x, last.y - first.y) < reach &&
          points.some((p) => Math.hypot(p.x - first.x, p.y - first.y) > reach * 2)
        const nodes = closed ? fitLoop(points, tolerance) : fitStroke(points, tolerance)
        if (nodes.length < 2) return
        const id = shapeId()
        commit((d) =>
          addShape(d, {
            kind: 'path', id, rotation: 0, closed, nodes,
            style: closed ? style : { ...style, fill: null },
          }),
        )
        setSelected(id)
        return
      }
      case 'move':
      case 'resize':
      case 'rotate':
      case 'node':
      case 'bend': {
        // A click is not an edit, and must not cost an undo step.
        if (!mode.live) return
        const target = findShape(docRef.current, mode.id)
        if (!target || !isEditable(target)) return
        // React owns `transform`, and a preview's is not a value it will ever
        // be given, so put back the one it last wrote.
        const el = surfaceRef.current?.querySelector(`[data-id="${mode.id}"]`)
        const rest = restTransform(target)
        if (rest) el?.setAttribute('transform', rest)
        else el?.removeAttribute('transform')
        const next = edited(target, mode)
        if (next !== target) commit((d) => replaceShape(d, next))
        return
      }
      default:
        return
    }
  }, [commit, corner, flush, hidePreview, style, tool])

  const beginDrag = useCallback(
    (mode: Gesture) => {
      laid.current = 'base' in mode ? mode.base : undefined
      gesture.current.mode = mode
      const move = (ev: PointerEvent) => {
        const p = toDocPoint(ev)
        const m = gesture.current.mode
        if (m.kind === 'draw') {
          const s = ev.shiftKey
            ? { p: constrained(m.start, p, m.snap), hit: false }
            : m.snap ? snapPoint(p) : { p, hit: false }
          m.cur = s.p
          m.snapped = s.hit
        } else if (m.kind === 'free') m.points.push(p)
        else if (isEdit(m)) {
          m.cur = p
          m.shift = ev.shiftKey
          m.live ||= Math.hypot(p.x - m.start.x, p.y - m.start.y) * zoomRef.current >= DRAG_PX
        }
        schedule()
      }
      const up = () => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        window.removeEventListener('pointercancel', up)
        finish()
      }
      // Listeners go on the window, as DesktopIcons does, so a drag that
      // leaves the surface still tracks.
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
      window.addEventListener('pointercancel', up)
    },
    [finish, schedule, snapPoint, toDocPoint],
  )

  /**
   * Commit the curve being clicked out. `closed` comes from the last click
   * having landed back on the first point -- every drawing program closes a
   * shape that way, and *Object -> Close curve* afterwards is the long road to
   * the same place. Left open it encloses nothing, so it is born unfilled.
   */
  const endCurve = useCallback(
    (nodes: PathNode[], closed: boolean) => {
      gesture.current.mode = { kind: 'none' }
      gesture.current.detach?.()
      hidePreview()
      if (nodes.length < 2) return
      const id = shapeId()
      const last = nodes.length - 1
      const none = { x: 0, y: 0 }
      commit((d) =>
        addShape(d, {
          kind: 'path', id, rotation: 0, closed,
          style: closed ? style : { ...style, fill: null },
          // The outer handles of an open curve bend nothing.
          nodes: closed
            ? nodes
            : nodes.map((n, i) =>
                i === 0 ? { ...n, in: none } : i === last ? { ...n, out: none } : n,
              ),
        }),
      )
      setSelected(id)
      setTool('pick')
    },
    [commit, hidePreview, style],
  )

  /** Backspace, and Undo, while a curve is being clicked out. */
  const takeBackPoint = useCallback(() => {
    const m = gesture.current.mode
    if (m.kind !== 'poly') return
    m.nodes.pop()
    m.pulling = false
    if (!m.nodes.length) {
      abandon()
      return
    }
    m.cur = m.nodes[m.nodes.length - 1].p
    m.snapped = false
    schedule()
  }, [abandon, schedule])

  /**
   * Type into a text object where it sits on the page.
   *
   * Editing only through the side panel was the whole of it for a long time,
   * and the two gestures a person actually reaches for -- double-click the
   * words, or pick the text tool and click them -- did nothing and silently
   * stacked a second "Text" on top respectively. The field in the panel stays;
   * this is the way that does not have to be found first.
   */
  const beginTextEdit = useCallback((shape: TextShape) => {
    setSelected(shape.id)
    setEditing(shape.id)
    setDraft(shape.text)
  }, [])

  const endTextEdit = useCallback(
    (keep: boolean) => {
      const id = editing
      setEditing(null)
      if (!id || !keep) return
      const shape = findShape(doc, id)
      if (!shape || shape.kind !== 'text' || draft === shape.text) return
      // Emptied on purpose: a text object with no text has no width, cannot be
      // clicked and cannot be seen, so it goes rather than becoming a ghost.
      commit((d) => (draft ? replaceShape(d, { ...shape, text: draft }) : removeShape(d, id)))
      if (!draft) setSelected(null)
    },
    [commit, doc, draft, editing],
  )

  // The input is mounted by the render that starts the edit, so the focus has
  // to wait for it. Selecting the line means typing replaces the placeholder.
  useEffect(() => {
    if (!editing) return
    const el = editorRef.current
    el?.focus()
    el?.select()
  }, [editing])

  /**
   * CorelDRAW's Alt+Q. It lives up here with the gestures rather than with the
   * other menu actions because the node tool's double-click needs it, and a
   * callback declared below this one could not be named in these deps.
   */
  const convertToCurves = useCallback(() => {
    if (!editable) return
    if (editable.kind === 'path') {
      setTool('node')
      return
    }
    const p = toPath(editable)
    if (!p) return
    commit((d) => replaceShape(d, { ...p, id: editable.id }))
    setTool('node')
  }, [commit, editable])

  const activeNode =
    nodePath && selectedNode !== null ? nodePath.nodes[selectedNode] : undefined

  /**
   * Whether a node op would actually do anything where the selection is.
   *
   * Every one of them hands back the *very same shape* at its boundary --
   * `insertNode` on the last node of an open path has no segment to split,
   * `deleteNode` at the minimum node count has nothing it may remove. Asking
   * the op is exactly right and cannot drift from the rule it enforces, which
   * re-stating the boundary here would.
   */
  const nodeOpApplies = useCallback(
    (fn: (shape: PathShape, index: number) => PathShape) => {
      if (!nodePath || selectedNode === null || !nodePath.nodes[selectedNode]) return false
      return fn(nodePath, selectedNode) !== nodePath
    },
    [nodePath, selectedNode],
  )

  const editNode = useCallback(
    (fn: (shape: PathShape, index: number) => PathShape, after?: number | null) => {
      if (!nodePath || selectedNode === null) return
      const next = fn(nodePath, selectedNode)
      /*
       * Nothing to do, and nothing to record. `replaceShape` builds a new
       * document around even an identical shape, and a new object is what
       * `commit` reads as an edit -- so refusing at the boundary used to cost
       * an undo step that changed nothing, and `after` then moved the
       * selection to a node the op never made.
       */
      if (next === nodePath) return
      commit((d) => replaceShape(d, next))
      if (after !== undefined) setSelectedNode(after)
    },
    [commit, nodePath, selectedNode],
  )

  const toggleSmooth = useCallback(
    (index: number) => {
      if (!nodePath) return
      const node = nodePath.nodes[index]
      if (!node) return
      commit((d) => replaceShape(d, setNodeSmooth(nodePath, index, !node.smooth)))
      setSelectedNode(index)
    },
    [commit, nodePath],
  )

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0) return
      const target = e.target as Element
      // Inside the line being typed, the press is the caret's.
      if (target.closest('.draw-textedit')) return
      // Most of what follows prevents the default, which is also what would
      // have moved the focus: a field in the panel kept it, and Delete went on
      // editing its number instead of deleting the shape just clicked.
      const focused = document.activeElement
      if (focused instanceof HTMLInputElement && rootRef.current?.contains(focused)) focused.blur()
      const p = toDocPoint(e)

      // The curve tool is click-by-click, so it is settled before anything
      // else looks at the event.
      if (tool === 'curve') {
        e.preventDefault()
        const m = gesture.current.mode
        if (m.kind === 'poly') {
          const snap = snapPoint(p, m.nodes.map((n) => n.p))
          // Back on the first point: close the shape and finish, rather than
          // leaving the user to find *Object -> Close curve*.
          if (m.nodes.length >= 2 && samePoint(snap.p, m.nodes[0].p)) {
            endCurve(m.nodes, true)
            return
          }
          // A double-click's own first press lands on the point just placed,
          // and so does a second click on the same snap. Neither is a node.
          if (!samePoint(snap.p, m.nodes[m.nodes.length - 1].p)) {
            m.nodes.push(cornerAt(snap.p.x, snap.p.y))
            m.pulling = true
          }
          m.cur = snap.p
          m.snapped = snap.hit
          schedule()
        } else {
          const snap = snapPoint(p)
          gesture.current.mode = {
            kind: 'poly', nodes: [cornerAt(snap.p.x, snap.p.y)], cur: snap.p, snapped: snap.hit, pulling: true,
          }
          // The rubber band has to follow the pointer *between* clicks, so
          // these listeners cannot end on the pointerup after their own press
          // the way `beginDrag`'s do -- they live as long as the line does.
          // That leaves four ways off the window, and it needs them all: they
          // drop themselves the moment the gesture stops being a poly,
          // finishing the line detaches them, `detach` in the ref is how the
          // unmount cleanup gets them when no move ever comes, and starting a
          // second line detaches the first rather than leaving two listeners
          // writing the same `cur`.
          gesture.current.detach?.()
          const move = (ev: PointerEvent) => {
            const mm = gesture.current.mode
            if (mm.kind !== 'poly') {
              gesture.current.detach?.()
              return
            }
            const at = toDocPoint(ev)
            if (mm.pulling) {
              // Still down on the node just placed: the drag is its handle,
              // and the one behind it mirrors.
              const i = mm.nodes.length - 1
              const n = mm.nodes[i]
              const out = { x: at.x - n.p.x, y: at.y - n.p.y }
              if (Math.hypot(out.x, out.y) * zoomRef.current < DRAG_PX) mm.nodes[i] = cornerAt(n.p.x, n.p.y)
              else mm.nodes[i] = { p: n.p, out, in: { x: -out.x, y: -out.y }, smooth: true }
              mm.snapped = false
            } else {
              const s = snapPoint(at, mm.nodes.map((n) => n.p))
              mm.cur = s.p
              mm.snapped = s.hit
            }
            schedule()
          }
          const up = () => {
            const mm = gesture.current.mode
            if (mm.kind === 'poly') mm.pulling = false
          }
          const detach = () => {
            window.removeEventListener('pointermove', move)
            window.removeEventListener('pointerup', up)
            window.removeEventListener('pointercancel', up)
            gesture.current.detach = null
          }
          window.addEventListener('pointermove', move)
          window.addEventListener('pointerup', up)
          window.addEventListener('pointercancel', up)
          gesture.current.detach = detach
        }
        return
      }

      if (tool === 'text') {
        // On an existing line of text, the tool edits it. It used to drop a
        // fresh "Text" on top of it instead, which is what "I cannot edit the
        // text" looks like from the outside.
        const hit = target.closest('[data-id]')
        const under = hit ? findShape(doc, hit.getAttribute('data-id')) : undefined
        if (under?.kind === 'text') {
          e.preventDefault()
          beginTextEdit(under)
          return
        }
        // Without this the browser's own mousedown action moves focus to the
        // body *after* the handler has mounted and focused the editor, and the
        // new object opens for typing and is blurred in the same breath --
        // the Terminal's click-to-focus rule, one more time.
        e.preventDefault()
        const id = shapeId()
        const next: TextShape = {
          kind: 'text', id, style, rotation: 0, x: p.x, y: p.y,
          text: 'Text', ...textStyle,
        }
        commit((d) => addShape(d, next))
        setSelected(id)
        setTool('pick')
        // Straight into the new object, so the placeholder can be typed over
        // rather than hunted for in the panel.
        setEditing(id)
        setDraft('Text')
        return
      }

      if (tool === 'rect' || tool === 'ellipse' || tool === 'line') {
        e.preventDefault()
        const snap = tool === 'line'
        const from = snap ? snapPoint(p) : { p, hit: false }
        beginDrag({ kind: 'draw', start: from.p, cur: from.p, snap, snapped: from.hit })
        return
      }

      if (tool === 'freehand') {
        e.preventDefault()
        beginDrag({ kind: 'free', points: [p] })
        return
      }

      // Pick and node share their hit-testing, and all of it is DOM: the
      // handles and nodes are real elements, so there is no geometry here.
      const press = { start: p, cur: p, live: false, shift: e.shiftKey }
      const handle = target.closest('[data-handle]')
      if (handle && editable) {
        e.preventDefault()
        const id = handle.getAttribute('data-handle')!
        if (id === 'rot') {
          beginDrag({ kind: 'rotate', id: editable.id, centre: centreOf(editable), ...press })
        } else {
          beginDrag({ kind: 'resize', id: editable.id, handle: id, ...press })
        }
        return
      }

      const nodeEl = target.closest('[data-node]')
      if (nodeEl && nodePath) {
        e.preventDefault()
        const [index, part] = nodeEl.getAttribute('data-node')!.split(':')
        setSelectedNode(Number(index))
        beginDrag({
          kind: 'node', id: nodePath.id, base: nodePath, index: Number(index),
          part: part as 'p' | 'in' | 'out', ...press,
        })
        return
      }

      // The curve itself, between its nodes: drag to bend it.
      const segEl = target.closest('[data-seg]')
      if (segEl && nodePath) {
        e.preventDefault()
        const index = Number(segEl.getAttribute('data-seg'))
        beginDrag({
          kind: 'bend', id: nodePath.id, base: nodePath, index, t: nearestT(nodePath, index, p), ...press,
        })
        return
      }

      /*
       * The overlay is the selected shape's own chrome and it paints *over*
       * the artwork. A press on one is a press on the
       * shape it belongs to, never on the background behind it. Letting it
       * fall through to the deselect below is what made clicking your own
       * curve throw the nodes away, and what stopped a double-click from ever
       * inserting one: the double-click's own first press deselected the path,
       * so `onDoubleClick` found nothing to split.
       */
      if (target.closest('.draw-overlay') && editable) {
        e.preventDefault()
        if (tool === 'pick') beginDrag({ kind: 'move', id: editable.id, ...press })
        return
      }

      const shapeEl = target.closest('[data-id]')
      if (!shapeEl) {
        setSelected(null)
        return
      }
      const id = shapeEl.getAttribute('data-id')!
      setSelected(id)
      if (tool === 'pick') {
        e.preventDefault()
        beginDrag({ kind: 'move', id, ...press })
      }
    },
    [
      beginDrag, beginTextEdit, commit, doc, editable, endCurve, nodePath, schedule,
      snapPoint, style, textStyle, toDocPoint, tool,
    ],
  )

  /**
   * Double-click ends a curve, splits a segment under the node tool, and --
   * on a shape that has no nodes to split -- converts it to curves, which is
   * what a double-click with the shape tool means in CorelDRAW too. Without
   * that last one the node tool does nothing at all to the two shapes people
   * draw most, and so reads as broken.
   */
  const onDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      const m = gesture.current.mode
      if (m.kind === 'poly') {
        endCurve(m.nodes, false)
        return
      }
      // Double-click is "edit this" everywhere else here, and on a line of
      // text that means typing it, whichever tool is up.
      if (editable?.kind === 'text') {
        beginTextEdit(editable)
        return
      }
      // Under the pick tool a curve opens for editing. Only a curve: turning
      // a rectangle into one is not something to do to a stray double-click.
      if (tool === 'pick' && editable?.kind === 'path') {
        setTool('node')
        return
      }
      if (tool !== 'node' || !editable) return
      if (nodePath) {
        // A node double-clicked is a node made smooth, or made a cusp again --
        // the gesture that pairs with double-clicking a segment to add one.
        const nodeEl = (e.target as Element).closest('[data-node]')
        if (nodeEl) {
          toggleSmooth(Number(nodeEl.getAttribute('data-node')!.split(':')[0]))
          return
        }
        const seg = (e.target as Element).closest('[data-seg]')
        if (!seg) return
        const at = Number(seg.getAttribute('data-seg'))
        // Where it was clicked, not halfway along -- but never on top of the
        // node at either end.
        const t = Math.min(0.95, Math.max(0.05, nearestT(nodePath, at, toDocPoint(e))))
        commit((d) => replaceShape(d, insertNode(nodePath, at, t)))
        // `insertNode` puts the new node just after the segment it split, and
        // it is the one you now want to drag.
        setSelectedNode(at + 1)
        return
      }
      convertToCurves()
    },
    [beginTextEdit, commit, convertToCurves, editable, endCurve, nodePath, toDocPoint, toggleSmooth, tool],
  )

  useEffect(() => () => {
    if (gesture.current.raf) cancelAnimationFrame(gesture.current.raf)
    gesture.current.detach?.()
  }, [])

  // ------------------------------------------------------------------- actions

  const withSelected = useCallback(
    (fn: (d: DrawDoc, id: string) => DrawDoc) => {
      if (!selected) return
      commit((d) => fn(d, selected))
    },
    [commit, selected],
  )

  const remove = useCallback(() => {
    if (!selected) return
    commit((d) => removeShape(d, selected))
    setSelected(null)
  }, [commit, selected])

  const duplicate = useCallback(() => {
    if (!selected) return
    let created: string | null = null
    commit((d) => {
      const r = duplicateShape(d, selected)
      created = r.id
      return r.doc
    })
    if (created) setSelected(created)
  }, [commit, selected])

  /** The arrow keys: the chosen node under the node tool, else the object. */
  const nudge = useCallback(
    (dx: number, dy: number) => {
      if (!editable) return
      if (tool === 'node' && nodePath && selectedNode !== null) {
        const n = nodePath.nodes[selectedNode]
        if (!n) return
        const next = moveNode(nodePath, selectedNode, { x: n.p.x + dx, y: n.p.y + dy })
        commit((d) => replaceShape(d, next), `nudge:${editable.id}:${selectedNode}`)
        return
      }
      commit((d) => replaceShape(d, translate(editable, dx, dy)), `nudge:${editable.id}`)
    },
    [commit, editable, nodePath, selectedNode, tool],
  )

  const toggleClosed = useCallback(() => {
    if (nodePath) commit((d) => replaceShape(d, { ...nodePath, closed: !nodePath.closed }))
  }, [commit, nodePath])

  const setSelectedStyle = useCallback(
    /** `key` for a number field: a value typed or spun is one undo step. */
    (patch: Partial<Style>, key?: string) => {
      setStyleState((s) => ({ ...s, ...patch }))
      if (selected) commit((d) => setStyle(d, selected, patch), key && `${key}:${selected}`)
    },
    [commit, selected],
  )

  /**
   * What the side panel shows. The selection wins over the tool's own style,
   * so clicking a green rect turns the panel green rather than leaving it on
   * whatever was last drawn.
   */
  const shown: Style = editable ? editable.style : style
  const fill = shown.fill
  const fillMode: 'none' | 'flat' | 'linear' | 'radial' =
    fill === null ? 'none' : typeof fill === 'string' ? 'flat' : fill.kind

  /** Switching mode keeps the colours already chosen wherever it can. */
  const setFillMode = useCallback(
    (mode: 'flat' | 'linear' | 'radial') => {
      const from = isGradient(fill) ? fill.stops[0].color : (fill ?? '#ffc900')
      const to = isGradient(fill) ? (fill.stops[1]?.color ?? '#ffffff') : '#ffffff'
      if (mode === 'flat') {
        setSelectedStyle({ fill: from })
        return
      }
      const stops = [
        { offset: 0, color: from },
        { offset: 1, color: to },
      ]
      const next: Gradient =
        mode === 'radial'
          ? { kind: 'radial', stops }
          : { kind: 'linear', angle: isGradient(fill) && fill.kind === 'linear' ? fill.angle : 90, stops }
      setSelectedStyle({ fill: next })
    },
    [fill, setSelectedStyle],
  )

  /** A swatch sets the flat colour, or one end of the gradient ramp. */
  const setFillStop = useCallback(
    (index: 0 | 1, colour: string | null) => {
      if (!isGradient(fill)) {
        setSelectedStyle({ fill: colour })
        return
      }
      // Clearing the first swatch drops the gradient rather than leaving a
      // ramp with a hole in it; a stop has no "none".
      if (colour === null) {
        setSelectedStyle({ fill: null })
        return
      }
      setSelectedStyle({
        fill: { ...fill, stops: fill.stops.map((s, i) => (i === index ? { ...s, color: colour } : s)) },
      })
    },
    [fill, setSelectedStyle],
  )

  /**
   * Size and face, the same bargain `setSelectedStyle` strikes: the panel
   * keeps what was last chosen and hands it to the next text placed, and a
   * selected object takes the change immediately. Keyed so that nudging the
   * size spinner is one undo step rather than one per press.
   */
  const setText = useCallback(
    (patch: Partial<typeof DEFAULT_TEXT>) => {
      setTextStyle((t) => ({ ...t, ...patch }))
      if (editable?.kind === 'text') {
        commit((d) => replaceShape(d, { ...editable, ...patch }), `text-style:${editable.id}`)
      }
    },
    [commit, editable],
  )

  /** The selection wins over the tool's own, as it does for fill and outline. */
  const shownText = editable?.kind === 'text' ? editable : textStyle

  const cornerRadius = editable?.kind === 'rect' ? editable.rx : corner
  const setCornerRadius = useCallback(
    (n: number) => {
      const v = Math.max(0, Number.isFinite(n) ? n : 0)
      setCorner(v)
      if (editable?.kind === 'rect') commit((d) => replaceShape(d, { ...editable, rx: v }), `corner:${editable.id}`)
    },
    [commit, editable],
  )

  // Mid-curve, Undo is about the curve and not the shape before it.
  const undoStep = useCallback(() => {
    if (gesture.current.mode.kind === 'poly') takeBackPoint()
    else undo()
  }, [takeBackPoint, undo])
  const redoStep = useCallback(() => {
    if (gesture.current.mode.kind !== 'poly') redo()
  }, [redo])

  // ------------------------------------------------------------------- menus

  const menus: MenuDef[] = useMemo(
    () => [
      {
        title: 'File',
        items: [
          { label: 'New', shortcut: 'Alt+N', onSelect: () => void newDrawing() },
          { label: 'Open…', shortcut: 'Alt+O', onSelect: () => void open() },
          { separator: true },
          { label: 'Save', shortcut: 'Alt+S', disabled: !dirty && Boolean(path), onSelect: () => void save() },
          { label: 'Save as…', onSelect: () => void saveAs() },
          { separator: true },
          { label: 'Export SVG…', onSelect: exportToHost },
          { separator: true },
          { label: 'Close', shortcut: 'Alt+W', onSelect: () => void requestClose(windowId) },
        ],
      },
      {
        title: 'Edit',
        items: [
          { label: 'Undo', shortcut: 'Alt+Z', disabled: !depth.undo, onSelect: undoStep },
          { label: 'Redo', shortcut: 'Alt+Shift+Z', disabled: !depth.redo, onSelect: redoStep },
          { separator: true },
          { label: 'Duplicate', shortcut: 'Alt+D', disabled: !editable, onSelect: duplicate },
          { label: 'Delete', shortcut: 'Del', disabled: !selected, onSelect: remove },
        ],
      },
      {
        title: 'Object',
        items: [
          {
            label: 'Convert to curves',
            shortcut: 'Alt+Q',
            disabled: !editable || editable.kind === 'path' || editable.kind === 'text',
            onSelect: convertToCurves,
          },
          { separator: true },
          /*
           * All four act on the node the node tool has selected, and are
           * disabled until there is one. They used to act on a hardcoded index
           * -- the last node for delete, the first for smooth -- so they moved
           * a node nobody had pointed at.
           */
          {
            label: 'Insert node',
            disabled: !nodeOpApplies(insertNode),
            onSelect: () => editNode(insertNode, (selectedNode ?? 0) + 1),
          },
          {
            label: 'Delete node',
            disabled: !nodeOpApplies(deleteNode),
            onSelect: () => editNode(deleteNode, null),
          },
          {
            label: activeNode?.smooth ? 'Cusp node' : 'Smooth node',
            disabled: !activeNode,
            onSelect: () => {
              if (selectedNode !== null) toggleSmooth(selectedNode)
            },
          },
          {
            label: 'Corner node',
            disabled: !nodeOpApplies(cornerNode),
            onSelect: () => editNode(cornerNode),
          },
          { separator: true },
          {
            label: editable?.kind === 'path' && editable.closed ? 'Open curve' : 'Close curve',
            disabled: editable?.kind !== 'path',
            onSelect: toggleClosed,
          },
        ],
      },
      {
        title: 'Arrange',
        items: [
          { label: 'To front', disabled: !selected, onSelect: () => withSelected(toFront) },
          { label: 'Forward one', disabled: !selected, onSelect: () => withSelected(raise) },
          { label: 'Back one', disabled: !selected, onSelect: () => withSelected(lower) },
          { label: 'To back', disabled: !selected, onSelect: () => withSelected(toBack) },
        ],
      },
      {
        title: 'View',
        items: ZOOMS.map((z) => ({
          label: `${Math.round(z * 100)}%`,
          checked: zoom === z,
          onSelect: () => setZoom(z),
        })),
      },
    ],
    [
      activeNode, convertToCurves, depth, dirty, duplicate, editNode, editable, exportToHost,
      newDrawing, nodeOpApplies, open, path, redoStep, remove, requestClose, save, saveAs, selected,
      selectedNode, toggleClosed, toggleSmooth, undoStep, windowId, withSelected, zoom,
    ],
  )

  // ------------------------------------------------------------------- keys

  useEffect(() => {
    if (!isActive) return
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      // Never steal a key from the side panel's own fields.
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return

      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        const key = e.key.toLowerCase()
        const bound: Record<string, () => void> = {
          s: () => void save(),
          o: () => void open(),
          n: () => void newDrawing(),
          d: duplicate,
          q: convertToCurves,
          z: e.shiftKey ? redoStep : undoStep,
        }
        if (bound[key]) {
          e.preventDefault()
          bound[key]()
        }
        return
      }
      if (e.ctrlKey || e.metaKey) return

      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault()
        // While a curve is being clicked out, Backspace takes back the last
        // point. Deleting the selected object instead would be a surprise.
        if (gesture.current.mode.kind === 'poly') {
          takeBackPoint()
          return
        }
        // Under the node tool a chosen node is the smaller thing to delete,
        // and deleting the whole path instead would be a nasty surprise.
        if (tool === 'node' && nodePath && selectedNode !== null) {
          editNode(deleteNode, null)
          return
        }
        remove()
      } else if (e.key === 'Escape') {
        // One step back at a time: the gesture under way, or else the
        // selection and the tool.
        if (gesture.current.mode.kind !== 'none') {
          abandon()
          return
        }
        setSelected(null)
        setTool('pick')
      } else if (e.key === 'Enter' && gesture.current.mode.kind === 'poly') {
        e.preventDefault()
        endCurve(gesture.current.mode.nodes, false)
      } else if (e.key in ARROWS && selected && gesture.current.mode.kind === 'none') {
        e.preventDefault()
        const [x, y] = ARROWS[e.key]
        const by = e.shiftKey ? 10 : 1
        nudge(x * by, y * by)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    abandon, convertToCurves, duplicate, editNode, endCurve, isActive, newDrawing, nodePath, nudge,
    open, redoStep, remove, save, selected, selectedNode, takeBackPoint, tool, undoStep,
  ])

  // ------------------------------------------------------------------ status

  /**
   * The status line, derived rather than stored -- there is nothing in it that
   * is not already a render's worth of state.
   *
   * A drawing tool says what to do with it, because until the first click
   * there is nothing else worth showing and the curve tool's several endings
   * have to be written down somewhere. Pick and the node tool describe the
   * selection instead, since that is what they act on -- and the node tool
   * adds the one sentence that turns "this tool does nothing" into an
   * instruction.
   */
  const status = useMemo(() => {
    const hint = TOOLS.find((t) => t.id === tool)?.status
    if (hint) return hint
    if (!editable) {
      if (tool === 'node') return 'Click a curve to edit its nodes.'
      return `${doc.shapes.length} object${doc.shapes.length === 1 ? '' : 's'}`
    }
    const b = bounds(editable)
    const name = editable.kind[0].toUpperCase() + editable.kind.slice(1)
    const geometry =
      `${name}   x ${Math.round(b.x)}  y ${Math.round(b.y)}  w ${Math.round(b.w)}  h ${Math.round(b.h)}` +
      (editable.rotation ? `  ${Math.round(editable.rotation)}°` : '')
    if (tool === 'node' && editable.kind === 'path') {
      const count = editable.nodes.length
      if (activeNode && selectedNode !== null) {
        return (
          `${geometry}   —   node ${selectedNode + 1} of ${count}, ` +
          `${activeNode.smooth ? 'smooth' : 'a cusp'} — double-click it to change that`
        )
      }
      return `${geometry}   —   drag the curve to bend it, double-click it to add a node`
    }
    if (tool !== 'node') return geometry
    return editable.kind === 'text'
      ? `${geometry}   —   text has no nodes to edit`
      : `${geometry}   —   double-click to convert it to curves`
  }, [activeNode, doc.shapes.length, editable, selectedNode, tool])

  // ------------------------------------------------------------------ render

  /**
   * The text being typed into, and the box the editor sits in. The width
   * follows the *draft*, so the field grows with the line instead of being
   * clipped at whatever the old text measured.
   */
  const editingShape = findShape(doc, editing)
  const editingText = editingShape?.kind === 'text' ? editingShape : undefined
  const editBox = useMemo(() => {
    if (!editingText) return { x: 0, y: 0, w: 0, h: 0 }
    const b = bounds(editingText)
    const wide = Math.max(b.w, draft.length * editingText.fontSize * 0.6)
    return { x: b.x, y: b.y, w: wide + editingText.fontSize * 2, h: editingText.fontSize * 1.6 }
  }, [draft, editingText])

  const handleSize = HANDLE_PX / zoom
  // The very markup `toSVG` writes, so the gradient on screen and the gradient
  // in the file cannot drift apart.
  const defs = useMemo(() => gradientDefs(doc), [doc])
  const gradIds = useMemo(() => gradientIds(doc), [doc])

  return (
    <div className="draw" ref={rootRef} data-tool={tool}>
      <MenuBar menus={menus} />
      <div className="draw-body">
        <div className="draw-tools" role="toolbar" aria-label="Tools">
          {TOOLS.map((t) => (
            <button
              key={t.id}
              type="button"
              className="b-button draw-tool"
              data-tool={t.id}
              data-active={tool === t.id}
              aria-pressed={tool === t.id}
              title={t.hint}
              aria-label={t.label}
              onClick={() => {
                // A curve half clicked out is finished, not thrown away.
                const m = gesture.current.mode
                if (m.kind === 'poly') endCurve(m.nodes, false)
                else abandon()
                setTool(t.id)
              }}
            >
              <ToolGlyph id={t.id} />
            </button>
          ))}
        </div>

        <div className="draw-stage b-scroll">
          <svg
            ref={surfaceRef}
            className="draw-surface"
            width={doc.width * zoom}
            height={doc.height * zoom}
            viewBox={`0 0 ${doc.width} ${doc.height}`}
            onPointerDown={onPointerDown}
            onDoubleClick={onDoubleClick}
          >
            <rect className="draw-page" x={0} y={0} width={doc.width} height={doc.height} />
            {defs && <g dangerouslySetInnerHTML={{ __html: defs }} />}
            {/* Whatever came in with the file, so a url(#gradient) still resolves. */}
            {doc.preamble.length > 0 && (
              <g dangerouslySetInnerHTML={{ __html: doc.preamble.join('') }} />
            )}
            {doc.shapes.map((s) => (
              <ShapeView key={s.id} shape={s} gradId={gradIds[s.id]} zoom={zoom} muted={editing === s.id} />
            ))}

            <g className="draw-overlay" ref={overlayRef}>
              {editable &&
                (tool !== 'node' ? (
                  <SelectionHandles shape={editable} size={handleSize} />
                ) : nodePath ? (
                  <NodeHandles shape={nodePath} size={handleSize} active={selectedNode} />
                ) : (
                  /*
                   * The node tool has nothing to edit on a rect, an ellipse or
                   * a line of text -- but drawing nothing at all is what made
                   * it look broken. The selection stays outlined and the
                   * status line says how to get nodes out of it.
                   */
                  <SelectionOutline shape={editable} />
                ))}
            </g>

            <path ref={previewRef} className="draw-preview" display="none" />
            {/* The snap ring: one element, moved by the gesture, never re-rendered. */}
            <circle ref={snapMarkRef} className="draw-snap" r={5 / zoom} display="none" />

            {/*
              * Typing happens inside the `<svg>`, in document units, so the
              * viewBox does the zoom arithmetic and there is no screen-space
              * maths to get wrong -- the same reason `toDocPoint` is arithmetic
              * rather than a CTM. The box is sized from the draft rather than
              * the shape, or it would stop growing as you type.
              */}
            {editingText && (
              <foreignObject
                x={editBox.x}
                y={editBox.y}
                width={editBox.w}
                height={editBox.h}
              >
                <input
                  ref={editorRef}
                  className="draw-textedit"
                  aria-label="Edit text"
                  value={draft}
                  style={{
                    fontFamily: editingText.fontFamily,
                    fontSize: `${editingText.fontSize}px`,
                  }}
                  onChange={(e) => setDraft(e.target.value)}
                  onBlur={() => endTextEdit(true)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      endTextEdit(true)
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      endTextEdit(false)
                    }
                  }}
                />
              </foreignObject>
            )}
          </svg>
        </div>

        <div className="draw-side">
          {/* Properties scroll; the actions below them never do. */}
          <div className="draw-props b-scroll">
          <Box label="Fill">
            <Swatches
              value={isGradient(fill) ? fill.stops[0].color : fill}
              onPick={(c) => setFillStop(0, c)}
            />
            <div className="draw-modes" role="group" aria-label="Fill type">
              {(['flat', 'linear', 'radial'] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  className="b-button draw-mode"
                  data-active={fillMode === m}
                  aria-pressed={fillMode === m}
                  aria-label={m === 'flat' ? 'Flat fill' : `${m} gradient`}
                  onClick={() => setFillMode(m)}
                >
                  {m === 'flat' ? 'Flat' : m === 'linear' ? 'Lin' : 'Rad'}
                </button>
              ))}
            </div>
            {isGradient(fill) && (
              <>
                <div className="draw-sublabel">to</div>
                <Swatches
                  value={fill.stops[1]?.color ?? null}
                  allowNone={false}
                  onPick={(c) => setFillStop(1, c)}
                />
                {fill.kind === 'linear' && (
                  <label className="draw-field">
                    <span>Angle</span>
                    <TextControl
                      type="number"
                      step={15}
                      value={fill.angle}
                      aria-label="Gradient angle"
                      onChange={(e) => {
                        const n = Number(e.target.value)
                        if (Number.isFinite(n)) {
                          setSelectedStyle({ fill: { ...fill, angle: ((n % 360) + 360) % 360 } }, 'angle')
                        }
                      }}
                    />
                  </label>
                )}
              </>
            )}
          </Box>
          {tool === 'node' && nodePath && (
            <Box label="Node">
              <div className="draw-nodeops" role="group" aria-label="Node">
                <button
                  type="button"
                  className="b-button draw-mode"
                  disabled={!activeNode}
                  title={activeNode?.smooth ? 'Let the two handles move apart' : 'Curve through this node'}
                  onClick={() => selectedNode !== null && toggleSmooth(selectedNode)}
                >
                  {activeNode?.smooth ? 'Cusp' : 'Smooth'}
                </button>
                <button
                  type="button"
                  className="b-button draw-mode"
                  disabled={!nodeOpApplies(cornerNode)}
                  title="Take the handles away"
                  onClick={() => editNode(cornerNode)}
                >
                  Corner
                </button>
                <button
                  type="button"
                  className="b-button draw-mode"
                  disabled={!nodeOpApplies(insertNode)}
                  title="Add a node after this one"
                  onClick={() => editNode(insertNode, (selectedNode ?? 0) + 1)}
                >
                  Add
                </button>
                <button
                  type="button"
                  className="b-button draw-mode"
                  disabled={!nodeOpApplies(deleteNode)}
                  title="Delete this node"
                  onClick={() => editNode(deleteNode, null)}
                >
                  Remove
                </button>
                <button type="button" className="b-button draw-mode draw-mode--wide" onClick={toggleClosed}>
                  {nodePath.closed ? 'Open curve' : 'Close curve'}
                </button>
              </div>
            </Box>
          )}
          {(editable?.kind === 'rect' || tool === 'rect') && (
            <Box label="Corners">
              <label className="draw-field">
                <span>Radius</span>
                <TextControl
                  type="number"
                  min={0}
                  step={2}
                  value={cornerRadius}
                  aria-label="Corner radius"
                  onChange={(e) => setCornerRadius(Number(e.target.value))}
                />
              </label>
            </Box>
          )}
          <Box label="Outline">
            <Swatches value={shown.stroke} onPick={(stroke) => setSelectedStyle({ stroke })} />
            <label className="draw-field">
              <span>Width</span>
              <TextControl
                type="number"
                min={0}
                max={40}
                step={0.5}
                value={shown.strokeWidth}
                aria-label="Outline width"
                onChange={(e) => {
                  const n = Number(e.target.value)
                  if (Number.isFinite(n)) setSelectedStyle({ strokeWidth: Math.max(0, n) }, 'width')
                }}
              />
            </label>
          </Box>
          {(editable?.kind === 'text' || tool === 'text') && (
            <Box label="Text">
              {editable?.kind === 'text' && (
                <TextControl
                  value={editable.text}
                  aria-label="Text content"
                  onChange={(e) =>
                    commit(
                      (d) => replaceShape(d, { ...editable, text: e.target.value }),
                      `text:${editable.id}`,
                    )
                  }
                />
              )}
              <label className="draw-field">
                <span>Size</span>
                <TextControl
                  type="number"
                  min={1}
                  max={400}
                  step={2}
                  value={shownText.fontSize}
                  aria-label="Font size"
                  onChange={(e) => {
                    const n = Number(e.target.value)
                    if (Number.isFinite(n) && n > 0) setText({ fontSize: Math.min(400, n) })
                  }}
                />
              </label>
              {/* Three faces, drawn as the Fill box draws Flat / Lin / Rad. */}
              <div className="draw-sublabel">Font</div>
              <div className="draw-modes" role="group" aria-label="Font">
                {FONTS.map((f) => (
                  <button
                    key={f.label}
                    type="button"
                    className="b-button draw-mode"
                    data-active={shownText.fontFamily === f.value}
                    aria-pressed={shownText.fontFamily === f.value}
                    aria-label={f.label}
                    onClick={() => setText({ fontFamily: f.value })}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </Box>
          )}
          </div>
          <div className="draw-buttons">
            <Button disabled={!selected} onClick={duplicate}>Duplicate</Button>
            <Button disabled={!selected} onClick={remove}>Delete</Button>
          </div>
        </div>
      </div>
      <div className="draw-status">
        {status}
        <span className="b-spacer" />
        {Math.round(zoom * 100)}%
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- sub-views

/**
 * The toolbox glyphs, drawn on a 16-unit grid.
 *
 * They were single characters once, and `◇` for the node tool sat between
 * `▭` and `◯` and read as "draw a diamond": people picked it, dragged, and got
 * nothing, because it edits the nodes of a curve that already exists. No
 * character in the font says "a curve with nodes on it", so these are drawn --
 * original artwork, like `lib/icons.tsx`, and for the same reason.
 *
 * Colour comes from `currentColor`, so a disabled or inverted button takes the
 * glyph with it and neither theme needs a second copy.
 */
function ToolGlyph({ id }: { id: Tool }) {
  const box = { viewBox: '0 0 16 16', className: 'draw-glyph', 'aria-hidden': true } as const
  switch (id) {
    case 'pick':
      // The arrow cursor itself, which is what the tool hands back.
      return (
        <svg {...box}>
          <path
            className="draw-glyph-solid"
            d="M4 2 L4 13.2 L6.9 10.5 L8.7 14.3 L10.6 13.4 L8.8 9.7 L12.4 9.4 Z"
          />
        </svg>
      )
    case 'node':
      // The arrow on a node of a curve: this one edits, where the curve tool
      // below draws. Without the arrow the two glyphs say the same thing.
      return (
        <svg {...box}>
          <path className="draw-glyph-line" d="M1.6 13.4 C1.6 7.4 4 4.2 10 3.4" />
          <rect className="draw-glyph-solid" x="3" y="4" width="3.6" height="3.6" />
          <path className="draw-glyph-solid" d="M7 6.6 L7 14.4 L9 12.6 L10.3 15.2 L11.8 14.5 L10.6 11.9 L13.2 11.6 Z" />
        </svg>
      )
    case 'rect':
      return (
        <svg {...box}>
          <rect className="draw-glyph-line" x="2.5" y="4" width="11" height="8" />
        </svg>
      )
    case 'ellipse':
      return (
        <svg {...box}>
          <circle className="draw-glyph-line" cx="8" cy="8" r="5.5" />
        </svg>
      )
    case 'line':
      return (
        <svg {...box}>
          <path className="draw-glyph-line" d="M3.4 12.6 L12.6 3.4" />
          <circle className="draw-glyph-solid" cx="3.4" cy="12.6" r="1.7" />
          <circle className="draw-glyph-solid" cx="12.6" cy="3.4" r="1.7" />
        </svg>
      )
    case 'curve':
      // A corner and a bend, because it draws both; the vertices are drawn
      // because they are also what a click snaps to.
      return (
        <svg {...box}>
          <path className="draw-glyph-line" d="M2.7 12.8 L5.4 4.2 C9.4 1.6 13.3 5.4 13.1 11.6" />
          <circle className="draw-glyph-solid" cx="2.7" cy="12.8" r="1.7" />
          <circle className="draw-glyph-solid" cx="5.4" cy="4.2" r="1.7" />
          <circle className="draw-glyph-solid" cx="13.1" cy="11.6" r="1.7" />
        </svg>
      )
    case 'freehand':
      return (
        <svg {...box}>
          <path className="draw-glyph-line" d="M2.6 13.4 L3.7 10.1 L10.4 3.4 L12.6 5.6 L5.9 12.3 Z" />
          <path className="draw-glyph-line" d="M3.7 10.1 L5.9 12.3" />
        </svg>
      )
    case 'text':
      return (
        <svg {...box}>
          <path className="draw-glyph-line" d="M3.4 13.2 L8 2.8 L12.6 13.2 M5.3 9.4 L10.7 9.4" />
        </svg>
      )
  }
}

function ShapeView({
  shape,
  gradId,
  zoom,
  muted,
}: {
  shape: Shape
  zoom: number
  gradId?: string
  /** Being typed into: the editor stands in for it, so it is not drawn twice. */
  muted?: boolean
}) {
  if (shape.kind === 'foreign') {
    // Drawn but not editable, and never a pointer target.
    return (
      <g
        data-foreign={shape.id}
        pointerEvents="none"
        dangerouslySetInnerHTML={{ __html: shape.markup }}
      />
    )
  }
  const paint = {
    fill: fillRef(shape.style.fill, gradId),
    stroke: shape.style.stroke ?? 'none',
    strokeWidth: shape.style.strokeWidth,
  }
  return (
    <g data-id={shape.id} transform={restTransform(shape)} visibility={muted ? 'hidden' : undefined}>
      {shape.kind === 'rect' && (
        <rect x={shape.x} y={shape.y} width={shape.w} height={shape.h} rx={shape.rx || undefined} {...paint} />
      )}
      {shape.kind === 'ellipse' && (
        <ellipse cx={shape.cx} cy={shape.cy} rx={shape.rx} ry={shape.ry} {...paint} />
      )}
      {shape.kind === 'path' && <path d={pathData(shape)} {...paint} />}
      {shape.kind === 'text' && (
        <text x={shape.x} y={shape.y} fontFamily={shape.fontFamily} fontSize={shape.fontSize} {...paint}>
          {shape.text}
        </text>
      )}
      {/* An unfilled outline has to be grabbable by its interior too. */}
      {shape.kind !== 'text' && shape.style.fill === null && (
        <Hitbox shape={shape} zoom={zoom} />
      )}
    </g>
  )
}

/** How wide a click target an unfilled path gets, in screen pixels. */
const HIT_WIDTH = 8

/** An invisible, filled copy of the shape, purely so clicks land on it. */
function Hitbox({ shape, zoom }: { shape: Shape; zoom: number }) {
  if (shape.kind === 'rect') {
    return <rect x={shape.x} y={shape.y} width={shape.w} height={shape.h} fill="transparent" stroke="none" />
  }
  if (shape.kind === 'ellipse') {
    return <ellipse cx={shape.cx} cy={shape.cy} rx={shape.rx} ry={shape.ry} fill="transparent" stroke="none" />
  }
  if (shape.kind === 'path') {
    /*
     * Along the stroke, not just inside it. An unfilled path encloses no area
     * -- a line encloses none at all -- so a filled copy catches nothing and
     * the only target was the stroke itself, one document unit wide by
     * default. This lays a fat transparent stroke over the same curve.
     */
    return (
      <path
        d={pathData(shape)}
        fill="transparent"
        stroke="transparent"
        strokeWidth={Math.max(HIT_WIDTH / zoom, shape.style.strokeWidth)}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    )
  }
  return null
}

/*
 * The overlay is laid out by functions that both the render and a live
 * gesture call, so the handles follow a drag and land exactly where the
 * committed shape puts them.
 */

const outlinePath = (shape: Shape) =>
  `M ${corners(shape).map((p) => `${p.x} ${p.y}`).join(' L ')} Z`

/** The marching-ants outline on its own, with no handles around it. */
function SelectionOutline({ shape }: { shape: Shape }) {
  return <path className="draw-marchers" d={outlinePath(shape)} fill="none" />
}

/** Where the eight handles and the rotate grip go. */
function handlePoints(shape: Shape, size: number): { at: Record<string, Point>; grip: Point } {
  const pts = corners(shape)
  const at: Record<string, Point> = {}
  for (const { id, u, v } of HANDLES) {
    // Bilinear across the (possibly rotated) corners, so an edge handle sits
    // on the edge rather than on the axis-aligned box around it.
    const top = { x: pts[0].x + (pts[1].x - pts[0].x) * u, y: pts[0].y + (pts[1].y - pts[0].y) * u }
    const bottom = { x: pts[3].x + (pts[2].x - pts[3].x) * u, y: pts[3].y + (pts[2].y - pts[3].y) * u }
    at[id] = { x: top.x + (bottom.x - top.x) * v, y: top.y + (bottom.y - top.y) * v }
  }
  const centre = centreOf(shape)
  // Straight up from the box, turned with it. Not measured from the centre to
  // the edge: on a flat line that distance is zero and the grip had no way out.
  const deg = isEditable(shape) ? shape.rotation : 0
  const rad = ((deg - 90) * Math.PI) / 180
  const reach = bounds(shape).h / 2 + size * 3
  return { at, grip: { x: centre.x + Math.cos(rad) * reach, y: centre.y + Math.sin(rad) * reach } }
}

function SelectionHandles({ shape, size }: { shape: Shape; size: number }) {
  const { at, grip } = handlePoints(shape, size)
  return (
    <>
      <SelectionOutline shape={shape} />
      <line className="draw-rotstem" x1={at.n.x} y1={at.n.y} x2={grip.x} y2={grip.y} />
      <circle className="draw-handle" data-handle="rot" cx={grip.x} cy={grip.y} r={size / 1.6} />
      {HANDLES.map((h) => (
        <rect
          key={h.id}
          className="draw-handle"
          data-handle={h.id}
          style={{ cursor: h.cursor }}
          x={at[h.id].x - size / 2}
          y={at[h.id].y - size / 2}
          width={size}
          height={size}
        />
      ))}
    </>
  )
}

const setAttrs = (el: Element | null | undefined, attrs: Record<string, string | number>) => {
  if (el) for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v))
}

/** `SelectionHandles`, written onto the elements it already rendered. */
function layHandles(overlay: Element, shape: Shape, size: number) {
  const { at, grip } = handlePoints(shape, size)
  setAttrs(overlay.querySelector('.draw-marchers'), { d: outlinePath(shape) })
  setAttrs(overlay.querySelector('.draw-rotstem'), { x1: at.n.x, y1: at.n.y, x2: grip.x, y2: grip.y })
  setAttrs(overlay.querySelector('[data-handle="rot"]'), { cx: grip.x, cy: grip.y })
  for (const { id } of HANDLES) {
    setAttrs(overlay.querySelector(`[data-handle="${id}"]`), { x: at[id].x - size / 2, y: at[id].y - size / 2 })
  }
}

function segmentPath(shape: PathShape, i: number): string {
  const a = shape.nodes[i]
  const b = shape.nodes[(i + 1) % shape.nodes.length]
  const from = `M ${a.p.x} ${a.p.y}`
  if (isStraight(a, b)) return `${from} L ${b.p.x} ${b.p.y}`
  return (
    `${from} C ${a.p.x + a.out.x} ${a.p.y + a.out.y}` +
    ` ${b.p.x + b.in.x} ${b.p.y + b.in.y} ${b.p.x} ${b.p.y}`
  )
}

const HANDLE_ENDS = ['in', 'out'] as const

/**
 * Every node has both of its stems and grips in the DOM, a collapsed one
 * hidden, so that bending a straight segment has something to show.
 */
function NodeHandles({
  shape,
  size,
  active,
}: {
  shape: PathShape
  size: number
  active: number | null
}) {
  const n = shape.nodes
  const segs = shape.closed ? n.length : n.length - 1
  return (
    <>
      {/* One invisible stripe per segment, so a press can name which. */}
      {Array.from({ length: Math.max(0, segs) }, (_, i) => (
        <path key={`s${i}`} className="draw-seg" data-seg={i} d={segmentPath(shape, i)} />
      ))}
      {n.map((node, i) => {
        // The chosen node is drawn larger as well as marked, because the menu
        // and the Delete key act on it and nothing else says which.
        const side = i === active ? size * 1.4 : size
        return (
          <g key={i}>
            {HANDLE_ENDS.map((end) => {
              const h = node[end]
              const on = h.x || h.y
              const tip = { x: node.p.x + h.x, y: node.p.y + h.y }
              return (
                <g key={end} data-arm={`${i}:${end}`} display={on ? undefined : 'none'}>
                  <line className="draw-hstem" x1={node.p.x} y1={node.p.y} x2={tip.x} y2={tip.y} />
                  <circle className="draw-grip" data-node={on ? `${i}:${end}` : undefined} cx={tip.x} cy={tip.y} r={size / 2} />
                </g>
              )
            })}
            <rect
              className="draw-node"
              data-node={`${i}:p`}
              data-smooth={node.smooth}
              data-active={i === active}
              x={node.p.x - side / 2}
              y={node.p.y - side / 2}
              width={side}
              height={side}
            />
          </g>
        )
      })}
    </>
  )
}

/**
 * `NodeHandles`, written onto the elements it already rendered. Given what is
 * showing now, only what differs is touched: an old freehand line can have
 * hundreds of nodes, and a drag moves one or two.
 */
function layNodes(overlay: Element, shape: PathShape, size: number, showing?: PathShape) {
  const n = shape.nodes
  const same = (i: number) => showing?.nodes[i] === n[i]
  n.forEach((node, i) => {
    if (same(i) && same((i + 1) % n.length)) return
    setAttrs(overlay.querySelector(`[data-seg="${i}"]`), { d: segmentPath(shape, i) })
    const square = overlay.querySelector(`[data-node="${i}:p"]`)
    const side = square?.getAttribute('data-active') === 'true' ? size * 1.4 : size
    setAttrs(square, { x: node.p.x - side / 2, y: node.p.y - side / 2 })
    for (const end of HANDLE_ENDS) {
      const arm = overlay.querySelector(`[data-arm="${i}:${end}"]`)
      const h = node[end]
      const tip = { x: node.p.x + h.x, y: node.p.y + h.y }
      if (h.x || h.y) arm?.removeAttribute('display')
      else arm?.setAttribute('display', 'none')
      setAttrs(arm?.querySelector('line'), { x1: node.p.x, y1: node.p.y, x2: tip.x, y2: tip.y })
      setAttrs(arm?.querySelector('circle'), { cx: tip.x, cy: tip.y })
    }
  })
}

function Swatches({
  value,
  onPick,
  allowNone = true,
}: {
  value: string | null
  onPick: (c: string | null) => void
  allowNone?: boolean
}) {
  return (
    <div className="draw-swatches">
      {allowNone && (
        <button
          type="button"
          className="draw-swatch draw-swatch--none"
          data-active={value === null}
          aria-label="None"
          title="None"
          onClick={() => onPick(null)}
        />
      )}
      {PALETTE.map((c) => (
        <button
          key={c}
          type="button"
          className="draw-swatch"
          data-active={value === c}
          style={{ background: c }}
          aria-label={c}
          title={c}
          onClick={() => onPick(c)}
        />
      ))}
    </div>
  )
}

// ------------------------------------------------------------------- helpers

const turn = (deg: number) => ((deg % 360) + 360) % 360

/**
 * The shape an edit gesture has made so far. The preview, the handles and the
 * commit all ask this one function, so what is let go of is what was shown.
 */
function edited(shape: EditableShape, mode: EditGesture): Shape {
  const dx = mode.cur.x - mode.start.x
  const dy = mode.cur.y - mode.start.y
  switch (mode.kind) {
    case 'move':
      return translate(shape, dx, dy)
    case 'resize':
      return resizeBy(shape, mode.handle, dx, dy, mode.shift)
    case 'rotate': {
      const by = angleOf(mode.centre, mode.cur) - angleOf(mode.centre, mode.start)
      const deg = shape.rotation + by
      return { ...shape, rotation: turn(mode.shift ? Math.round(deg / 15) * 15 : Math.round(deg)) }
    }
    case 'node': {
      // By how far the pointer went, not to where it is: the press is rarely
      // on the exact middle of a node, which used to jump to meet it.
      const n = mode.base.nodes[mode.index]
      const from = mode.part === 'p' ? n.p : { x: n.p.x + n[mode.part].x, y: n.p.y + n[mode.part].y }
      const to = { x: from.x + dx, y: from.y + dy }
      return mode.part === 'p'
        ? moveNode(mode.base, mode.index, to)
        : moveHandle(mode.base, mode.index, mode.part, to)
    }
    case 'bend':
      return bendSegment(mode.base, mode.index, mode.t, dx, dy)
  }
}

/** The transform that makes the element drawn for `shape` look like `next`. */
function previewTransform(shape: Shape, next: Shape): string {
  const a = bounds(shape)
  const b = bounds(next)
  const sx = a.w ? b.w / a.w : 1
  const sy = a.h ? b.h / a.h : 1
  const deg = isEditable(next) ? next.rotation : 0
  const c = centreOf(next)
  return (
    (deg ? `rotate(${deg} ${c.x} ${c.y}) ` : '') +
    `translate(${b.x - a.x * sx} ${b.y - a.y * sy})` +
    (sx === 1 && sy === 1 ? '' : ` scale(${sx} ${sy})`)
  )
}

/** Shift while drawing: a square, a circle, or a line in 45 degree steps. */
function constrained(start: Point, p: Point, line: boolean): Point {
  const dx = p.x - start.x
  const dy = p.y - start.y
  if (!line) {
    const side = Math.max(Math.abs(dx), Math.abs(dy))
    return { x: start.x + (dx < 0 ? -side : side), y: start.y + (dy < 0 ? -side : side) }
  }
  const step = Math.PI / 4
  const angle = Math.round(Math.atan2(dy, dx) / step) * step
  const ux = Math.cos(angle)
  const uy = Math.sin(angle)
  const len = dx * ux + dy * uy
  return { x: start.x + ux * len, y: start.y + uy * len }
}

/** `d` for a curve still being clicked out. */
const sketch = (nodes: PathNode[]) =>
  pathData({
    kind: 'path', id: '', rotation: 0, closed: false, nodes,
    style: { fill: null, stroke: null, strokeWidth: 0 },
  })

/** The two handles of the node being pulled, as a line through it. */
const stems = ({ p, in: i, out: o }: PathNode) =>
  o.x || o.y ? ` M ${p.x + i.x} ${p.y + i.y} L ${p.x + o.x} ${p.y + o.y}` : ''

registerApp({
  id: 'draw',
  name: 'Draw',
  component: Draw,
  icon: DrawIcon,
  // Wide enough for a 512-unit page at 100% with the toolbox and the side
  // panel either side of it, the stage's padding and the page's cast shadow --
  // eight pixels short and the pasteboard scrolls sideways on an empty page.
  defaultW: 720,
  // Tall enough for the whole property panel with a gradient's extra rows in
  // it, which is taller than the page needs.
  defaultH: 560,
  minW: 400,
  minH: 300,
  extensions: ['.svg'],
})

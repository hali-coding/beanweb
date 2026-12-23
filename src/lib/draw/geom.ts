/**
 * Geometry for Draw. Pure functions over `types.ts`, no DOM.
 *
 * Everything here is baked into coordinates rather than accumulated into a
 * matrix. A move changes `x`/`y`; a resize changes `w`/`h`. That keeps the SVG
 * output readable, keeps the parser from needing a matrix decomposer, and --
 * the reason that actually matters -- means the node editor is always looking
 * at the numbers it is about to change. `rotation` is the single exception,
 * for the reason given in types.ts.
 */

import type { Bounds, EllipseShape, PathNode, PathShape, Point, RectShape, Shape } from './types'
import { shapeId } from './types'

/**
 * `foreign` shapes appear in every one of these switches as a no-op. They have
 * markup and a place in the paint order and nothing else -- no geometry to
 * measure, move or scale -- so they are never selectable and every operation
 * hands them straight back.
 */
const NO_BOUNDS: Bounds = { x: 0, y: 0, w: 0, h: 0 }

/** Quarter-circle bezier constant: 4/3 * (sqrt(2) - 1). */
export const KAPPA = 0.5522847498307936

export const point = (x: number, y: number): Point => ({ x, y })

/** A corner node -- both control points collapsed onto the anchor. */
export const corner = (x: number, y: number): PathNode => ({
  p: { x, y },
  in: { x: 0, y: 0 },
  out: { x: 0, y: 0 },
  smooth: false,
})

export function rotatePoint(p: Point, centre: Point, deg: number): Point {
  if (!deg) return { ...p }
  const rad = (deg * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  const dx = p.x - centre.x
  const dy = p.y - centre.y
  return { x: centre.x + dx * cos - dy * sin, y: centre.y + dx * sin + dy * cos }
}

/**
 * Text is measured arithmetically, never with `getBBox`.
 *
 * jsdom has no `getBBox` at all, so a measured version would take every text
 * case out of the suite and leave the selection handles untestable. 0.6 em is
 * about right for the sans face the desktop uses; the handles around a text
 * object are therefore a few pixels loose, which is the trade.
 */
const TEXT_ADVANCE = 0.6
const TEXT_ASCENT = 0.8

/** Both facing handles collapsed: the segment from `a` to `b` is a line. */
export const isStraight = (a: PathNode, b: PathNode) => !a.out.x && !a.out.y && !b.in.x && !b.in.y

/** One coordinate of a cubic at `t`. */
function cubic(a: number, b: number, c: number, d: number, t: number): number {
  const s = 1 - t
  return s * s * s * a + 3 * s * s * t * b + 3 * s * t * t * c + t * t * t * d
}

/** Where one coordinate of a cubic stops and turns, strictly inside it. */
function turningPoints(a: number, b: number, c: number, d: number): number[] {
  const qa = d - 3 * c + 3 * b - a
  const qb = 2 * (c - 2 * b + a)
  const qc = b - a
  let roots: number[] = []
  if (Math.abs(qa) < 1e-9) {
    if (Math.abs(qb) > 1e-9) roots = [-qc / qb]
  } else {
    const disc = qb * qb - 4 * qa * qc
    if (disc >= 0) {
      const r = Math.sqrt(disc)
      roots = [(-qb + r) / (2 * qa), (-qb - r) / (2 * qa)]
    }
  }
  return roots.filter((t) => t > 1e-6 && t < 1 - 1e-6)
}

/** The bounding box in the shape's own unrotated frame. */
export function bounds(shape: Shape): Bounds {
  switch (shape.kind) {
    case 'foreign':
      return NO_BOUNDS
    case 'rect':
      return { x: shape.x, y: shape.y, w: shape.w, h: shape.h }
    case 'ellipse':
      return { x: shape.cx - shape.rx, y: shape.cy - shape.ry, w: shape.rx * 2, h: shape.ry * 2 }
    case 'text': {
      const w = shape.text.length * shape.fontSize * TEXT_ADVANCE
      return {
        x: shape.x,
        y: shape.y - shape.fontSize * TEXT_ASCENT,
        w,
        h: shape.fontSize,
      }
    }
    case 'path': {
      if (!shape.nodes.length) return { x: 0, y: 0, w: 0, h: 0 }
      // The curve itself, not its control hull: a hull puts the selection box
      // well outside what is drawn, turns the shape about a point that is not
      // its middle, and grows the page to hold a handle nobody can see.
      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      const eat = (x: number, y: number) => {
        if (x < minX) minX = x
        if (y < minY) minY = y
        if (x > maxX) maxX = x
        if (y > maxY) maxY = y
      }
      const n = shape.nodes
      for (const node of n) eat(node.p.x, node.p.y)
      const segs = shape.closed ? n.length : n.length - 1
      for (let i = 0; i < segs; i++) {
        const a = n[i]
        const b = n[(i + 1) % n.length]
        if (isStraight(a, b)) continue
        const xs = [a.p.x, a.p.x + a.out.x, b.p.x + b.in.x, b.p.x] as const
        const ys = [a.p.y, a.p.y + a.out.y, b.p.y + b.in.y, b.p.y] as const
        for (const t of [...turningPoints(...xs), ...turningPoints(...ys)]) {
          eat(cubic(...xs, t), cubic(...ys, t))
        }
      }
      return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
    }
  }
}

export function centreOf(shape: Shape): Point {
  const b = bounds(shape)
  return { x: b.x + b.w / 2, y: b.y + b.h / 2 }
}

/** The four corners of a shape's box after its own rotation is applied. */
export function corners(shape: Shape): Point[] {
  const b = bounds(shape)
  const c = { x: b.x + b.w / 2, y: b.y + b.h / 2 }
  const raw = [
    { x: b.x, y: b.y },
    { x: b.x + b.w, y: b.y },
    { x: b.x + b.w, y: b.y + b.h },
    { x: b.x, y: b.y + b.h },
  ]
  const deg = shape.kind === 'foreign' ? 0 : shape.rotation
  return deg ? raw.map((p) => rotatePoint(p, c, deg)) : raw
}

/** Axis-aligned box that contains the shape *including* its rotation. */
export function worldBounds(shape: Shape): Bounds {
  const pts = corners(shape)
  const xs = pts.map((p) => p.x)
  const ys = pts.map((p) => p.y)
  const minX = Math.min(...xs)
  const minY = Math.min(...ys)
  return { x: minX, y: minY, w: Math.max(...xs) - minX, h: Math.max(...ys) - minY }
}

export function unionBounds(list: Bounds[]): Bounds {
  if (!list.length) return { x: 0, y: 0, w: 0, h: 0 }
  const minX = Math.min(...list.map((b) => b.x))
  const minY = Math.min(...list.map((b) => b.y))
  const maxX = Math.max(...list.map((b) => b.x + b.w))
  const maxY = Math.max(...list.map((b) => b.y + b.h))
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

export function containsBounds(outer: Bounds, inner: Bounds): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w &&
    inner.y + inner.h <= outer.y + outer.h
  )
}

export function translate(shape: Shape, dx: number, dy: number): Shape {
  if (!dx && !dy) return shape
  switch (shape.kind) {
    case 'foreign':
      return shape
    case 'rect':
      return { ...shape, x: shape.x + dx, y: shape.y + dy }
    case 'ellipse':
      return { ...shape, cx: shape.cx + dx, cy: shape.cy + dy }
    case 'text':
      return { ...shape, x: shape.x + dx, y: shape.y + dy }
    case 'path':
      return {
        ...shape,
        // Only the anchors move; the offsets are relative and stay put.
        nodes: shape.nodes.map((n) => ({ ...n, p: { x: n.p.x + dx, y: n.p.y + dy } })),
      }
  }
}

/**
 * Scale about `anchor` -- which for a handle drag is the corner or edge
 * *opposite* the one being dragged, so that corner stays exactly where it is.
 *
 * Negative factors are a flip and are kept: the caller normalises the box
 * afterwards if it wants a positive width.
 */
export function scaleShape(shape: Shape, anchor: Point, sx: number, sy: number): Shape {
  const sp = (p: Point): Point => ({
    x: anchor.x + (p.x - anchor.x) * sx,
    y: anchor.y + (p.y - anchor.y) * sy,
  })
  switch (shape.kind) {
    case 'foreign':
      return shape
    case 'rect': {
      const a = sp({ x: shape.x, y: shape.y })
      const b = sp({ x: shape.x + shape.w, y: shape.y + shape.h })
      return {
        ...shape,
        x: Math.min(a.x, b.x),
        y: Math.min(a.y, b.y),
        w: Math.abs(b.x - a.x),
        h: Math.abs(b.y - a.y),
        rx: shape.rx * Math.abs(sx),
      }
    }
    case 'ellipse': {
      const c = sp({ x: shape.cx, y: shape.cy })
      return { ...shape, cx: c.x, cy: c.y, rx: shape.rx * Math.abs(sx), ry: shape.ry * Math.abs(sy) }
    }
    case 'text': {
      const a = sp({ x: shape.x, y: shape.y })
      // A glyph cannot be stretched on one axis without a transform, so text
      // takes the vertical factor and stays proportional. CorelDRAW would
      // stretch it; doing that here would mean a matrix, and the whole model
      // is built on not having one.
      return { ...shape, x: a.x, y: a.y, fontSize: Math.max(1, shape.fontSize * Math.abs(sy)) }
    }
    case 'path':
      return {
        ...shape,
        nodes: shape.nodes.map((n) => ({
          ...n,
          p: sp(n.p),
          in: { x: n.in.x * sx, y: n.in.y * sy },
          out: { x: n.out.x * sx, y: n.out.y * sy },
        })),
      }
  }
}

/**
 * A path with its rotation worked into its nodes, drawn exactly where it was.
 *
 * The node tool works on this. A path's `rotation` turns about the centre of
 * its own box, so moving one node moves the centre and swings every other node
 * with it -- and the nodes were drawn where they are *stored*, nowhere near
 * the turned shape on screen. Hands back the same object when there is no
 * rotation, so an op's refusal can still be told by identity.
 */
export function bakeRotation(shape: PathShape): PathShape {
  if (!shape.rotation) return shape
  const deg = shape.rotation
  const c = centreOf(shape)
  const o = { x: 0, y: 0 }
  const fill = shape.style.fill
  return {
    ...shape,
    rotation: 0,
    // A ramp is relative to the box, so it has to be turned as well.
    style:
      typeof fill === 'object' && fill?.kind === 'linear'
        ? { ...shape.style, fill: { ...fill, angle: (((fill.angle + deg) % 360) + 360) % 360 } }
        : shape.style,
    nodes: shape.nodes.map((n) => ({
      ...n,
      p: rotatePoint(n.p, c, deg),
      in: rotatePoint(n.in, o, deg),
      out: rotatePoint(n.out, o, deg),
    })),
  }
}

/**
 * Resize by moving one handle `dx`,`dy` *on the page*.
 *
 * A turned shape's box is in its own frame, so the drag is turned into that
 * frame first. The box then grows about a new centre, which would swing the
 * corner that should stay put; the last step puts it back.
 */
export function resizeBy(shape: Shape, handle: string, dx: number, dy: number, keepAspect = false): Shape {
  if (shape.kind === 'foreign') return shape
  const deg = shape.rotation
  const d = rotatePoint({ x: dx, y: dy }, { x: 0, y: 0 }, -deg)
  const box = bounds(shape)
  const w = handle.includes('e') ? box.w + d.x : handle.includes('w') ? box.w - d.x : box.w
  const h = handle.includes('s') ? box.h + d.y : handle.includes('n') ? box.h - d.y : box.h
  // Dragged through itself, a box flips rather than inverting its dimensions.
  let nw = Math.max(1, Math.abs(w))
  let nh = Math.max(1, Math.abs(h))
  if (shape.kind === 'text' && handle.length === 1 && 'ew'.includes(handle)) {
    // Text has one size, so its side handles scale it rather than do nothing.
    nh = box.w ? (box.h * nw) / box.w : box.h
  } else if (keepAspect && handle.length === 2 && box.w && box.h) {
    const k = Math.max(nw / box.w, nh / box.h)
    nw = box.w * k
    nh = box.h * k
  }
  // The edge opposite the handle is the one that holds still.
  const x = handle.includes('w')
    ? box.x + box.w - (w < 0 ? 0 : nw)
    : box.x - (w < 0 ? nw : 0)
  const y = handle.includes('n')
    ? box.y + box.h - (h < 0 ? 0 : nh)
    : box.y - (h < 0 ? nh : 0)
  const next = resizeTo(shape, { x, y, w: nw, h: nh })
  if (!deg) return next
  const a = centreOf(shape)
  const b = centreOf(next)
  const move = { x: b.x - a.x, y: b.y - a.y }
  const turned = rotatePoint(move, { x: 0, y: 0 }, deg)
  return translate(next, turned.x - move.x, turned.y - move.y)
}

/** Resize a shape so its unrotated box becomes exactly `next`. */
export function resizeTo(shape: Shape, next: Bounds): Shape {
  const b = bounds(shape)
  const sx = b.w === 0 ? 1 : next.w / b.w
  const sy = b.h === 0 ? 1 : next.h / b.h
  const scaled = scaleShape(shape, { x: b.x, y: b.y }, sx, sy)
  const after = bounds(scaled)
  return translate(scaled, next.x - after.x, next.y - after.y)
}

// ------------------------------------------------------------ convert to curves

/**
 * CorelDRAW's Ctrl+Q. A rect or an ellipse becomes an editable path so the
 * node tool has something to work on; text refuses, because there are no
 * glyph outlines here to convert to.
 */
export function toPath(shape: Shape): PathShape | null {
  switch (shape.kind) {
    case 'path':
      return shape
    case 'foreign':
    case 'text':
      return null
    case 'rect':
      return rectToPath(shape)
    case 'ellipse':
      return ellipseToPath(shape)
  }
}

function rectToPath(r: RectShape): PathShape {
  const { x, y, w, h } = r
  const rx = Math.min(r.rx, w / 2, h / 2)
  const base = { id: shapeId('p'), style: r.style, rotation: r.rotation, closed: true } as const

  if (rx <= 0) {
    return {
      ...base,
      kind: 'path',
      nodes: [corner(x, y), corner(x + w, y), corner(x + w, y + h), corner(x, y + h)],
    }
  }

  const k = rx * KAPPA
  // Eight nodes: two per corner, each with the one control point that bends
  // its own quarter-arc. The straight edges between them stay straight because
  // the facing offsets are zero.
  const nodes: PathNode[] = [
    { p: { x: x + rx, y }, in: { x: 0, y: 0 }, out: { x: 0, y: 0 }, smooth: false },
    { p: { x: x + w - rx, y }, in: { x: 0, y: 0 }, out: { x: k, y: 0 }, smooth: false },
    { p: { x: x + w, y: y + rx }, in: { x: 0, y: -k }, out: { x: 0, y: 0 }, smooth: false },
    { p: { x: x + w, y: y + h - rx }, in: { x: 0, y: 0 }, out: { x: 0, y: k }, smooth: false },
    { p: { x: x + w - rx, y: y + h }, in: { x: k, y: 0 }, out: { x: 0, y: 0 }, smooth: false },
    { p: { x: x + rx, y: y + h }, in: { x: 0, y: 0 }, out: { x: -k, y: 0 }, smooth: false },
    { p: { x, y: y + h - rx }, in: { x: 0, y: k }, out: { x: 0, y: 0 }, smooth: false },
    { p: { x, y: y + rx }, in: { x: 0, y: 0 }, out: { x: 0, y: -k }, smooth: false },
  ]
  // Closing back onto the first node needs that node's incoming handle.
  nodes[0].in = { x: -k, y: 0 }
  return { ...base, kind: 'path', nodes }
}

function ellipseToPath(e: EllipseShape): PathShape {
  const kx = e.rx * KAPPA
  const ky = e.ry * KAPPA
  const nodes: PathNode[] = [
    { p: { x: e.cx + e.rx, y: e.cy }, in: { x: 0, y: -ky }, out: { x: 0, y: ky }, smooth: true },
    { p: { x: e.cx, y: e.cy + e.ry }, in: { x: kx, y: 0 }, out: { x: -kx, y: 0 }, smooth: true },
    { p: { x: e.cx - e.rx, y: e.cy }, in: { x: 0, y: ky }, out: { x: 0, y: -ky }, smooth: true },
    { p: { x: e.cx, y: e.cy - e.ry }, in: { x: -kx, y: 0 }, out: { x: kx, y: 0 }, smooth: true },
  ]
  return { id: shapeId('p'), kind: 'path', style: e.style, rotation: e.rotation, nodes, closed: true }
}

// ------------------------------------------------------------------ segments

/** How far along segment `index` the point nearest `to` lies, 0 to 1. */
export function nearestT(shape: PathShape, index: number, to: Point): number {
  const a = shape.nodes[index]
  const b = shape.nodes[(index + 1) % shape.nodes.length]
  if (!a || !b) return 0.5
  const off = (t: number) => {
    const x = cubic(a.p.x, a.p.x + a.out.x, b.p.x + b.in.x, b.p.x, t) - to.x
    const y = cubic(a.p.y, a.p.y + a.out.y, b.p.y + b.in.y, b.p.y, t) - to.y
    return x * x + y * y
  }
  const STEPS = 40
  let best = 0
  for (let i = 1; i <= STEPS; i++) if (off(i / STEPS) < off(best)) best = i / STEPS
  let lo = Math.max(0, best - 1 / STEPS)
  let hi = Math.min(1, best + 1 / STEPS)
  for (let i = 0; i < 24; i++) {
    const m1 = lo + (hi - lo) / 3
    const m2 = hi - (hi - lo) / 3
    if (off(m1) < off(m2)) hi = m2
    else lo = m1
  }
  return (lo + hi) / 2
}

// ------------------------------------------------------------------ snapping

/**
 * The points a gesture may snap to.
 *
 * A path contributes its node anchors -- the end points of every segment,
 * which is what one line wants to meet another at. Everything else
 * contributes the four corners and the centre of the box its handles already
 * draw, so a line can be pinned to a rectangle's corner without that
 * rectangle first being converted to curves.
 *
 * Anchors come before boxes so that a node wins a tie against a corner lying
 * on top of it: `nearestAnchor` keeps the first of two equal candidates.
 * Rotation is applied here, because a snap target has to be where the shape
 * is *drawn* -- for a path that is the anchor spun about its own centre, and
 * `corners()` already does the same for a box.
 */
export function anchorPoints(shapes: readonly Shape[]): Point[] {
  const nodes: Point[] = []
  const boxes: Point[] = []
  for (const s of shapes) {
    if (s.kind === 'foreign') continue
    if (s.kind === 'path') {
      const c = centreOf(s)
      for (const n of s.nodes) nodes.push(s.rotation ? rotatePoint(n.p, c, s.rotation) : { ...n.p })
      continue
    }
    boxes.push(...corners(s), centreOf(s))
  }
  return [...nodes, ...boxes]
}

/**
 * The candidate nearest `to`, or null if none is within `radius`.
 *
 * `radius` is in document units, so the caller divides a screen distance by
 * the zoom and the snap feels the same size at every magnification.
 */
export function nearestAnchor(points: readonly Point[], to: Point, radius: number): Point | null {
  let best: Point | null = null
  let bestSq = radius * radius
  for (const p of points) {
    const dx = p.x - to.x
    const dy = p.y - to.y
    const sq = dx * dx + dy * dy
    // Strictly nearer, so the earliest of two equal candidates wins.
    if (sq < bestSq) {
      bestSq = sq
      best = p
    }
  }
  return best ? { ...best } : null
}

/** Exactly the same point, as a snap produces: compared, never approximated. */
export const samePoint = (a: Point, b: Point) => a.x === b.x && a.y === b.y

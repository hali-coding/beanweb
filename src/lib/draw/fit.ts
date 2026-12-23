/**
 * Fitting curves to a freehand stroke, after Schneider's "An Algorithm for
 * Automatically Fitting Digitized Curves" (Graphics Gems, 1990).
 *
 * A stroke used to be stored as it arrived, one corner node per pointer event:
 * a hand-drawn wave came out as 121 cusps, which looks faceted, cannot be
 * edited with the node tool and makes the file enormous. The same wave is
 * about half a dozen smooth nodes.
 */

import type { PathNode, Point } from './types'
import { corner } from './geom'
import { insertNode } from './ops'

type Cubic = [Point, Point, Point, Point]

const sub = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y })
const along = (p: Point, dir: Point, by: number): Point => ({ x: p.x + dir.x * by, y: p.y + dir.y * by })
const dot = (a: Point, b: Point) => a.x * b.x + a.y * b.y
const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const unit = (v: Point): Point => {
  const len = Math.hypot(v.x, v.y)
  return len < 1e-9 ? { x: 0, y: 0 } : { x: v.x / len, y: v.y / len }
}

/** A turn sharper than this is a corner the hand meant, not a tight curve. */
const CORNER_COS = Math.cos((60 * Math.PI) / 180)

export function cubicAt([p0, p1, p2, p3]: Cubic, t: number): Point {
  const s = 1 - t
  const a = s * s * s
  const b = 3 * s * s * t
  const c = 3 * s * t * t
  const d = t * t * t
  return {
    x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
    y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
  }
}

/** The point at least `reach` away from `i`, walking in direction `step`. */
function lookFrom(pts: Point[], i: number, step: 1 | -1, reach: number): Point {
  let j = i
  while (j + step >= 0 && j + step < pts.length) {
    j += step
    if (dist(pts[j], pts[i]) >= reach) break
  }
  return pts[j]
}

/**
 * Where the stroke turns sharply. Directions are taken over `reach` rather
 * than between neighbours, or a one-pixel wobble reads as a corner.
 */
function cornersOf(pts: Point[], reach: number): number[] {
  const out: number[] = []
  let best = -1
  let bestCos = 1
  const close = () => {
    if (best >= 0) out.push(best)
    best = -1
    bestCos = 1
  }
  for (let i = 1; i < pts.length - 1; i++) {
    const from = unit(sub(pts[i], lookFrom(pts, i, -1, reach)))
    const to = unit(sub(lookFrom(pts, i, 1, reach), pts[i]))
    const cos = dot(from, to)
    // One corner is seen from several points around it; keep the sharpest.
    if (cos < CORNER_COS) {
      if (best >= 0 && dist(pts[i], pts[best]) > reach) close()
      if (cos < bestCos) {
        best = i
        bestCos = cos
      }
    } else if (best >= 0 && dist(pts[i], pts[best]) > reach) close()
  }
  close()
  return out
}

function chordParams(pts: Point[]): number[] {
  const u = [0]
  for (let i = 1; i < pts.length; i++) u.push(u[i - 1] + dist(pts[i], pts[i - 1]))
  const total = u[u.length - 1] || 1
  return u.map((v) => v / total)
}

/** The least-squares cubic through both ends with the given end tangents. */
function generate(pts: Point[], u: number[], t1: Point, t2: Point): Cubic {
  const first = pts[0]
  const last = pts[pts.length - 1]
  let c00 = 0
  let c01 = 0
  let c11 = 0
  let x0 = 0
  let x1 = 0
  pts.forEach((p, i) => {
    const t = u[i]
    const s = 1 - t
    const b1 = 3 * s * s * t
    const b2 = 3 * s * t * t
    const a1 = { x: t1.x * b1, y: t1.y * b1 }
    const a2 = { x: t2.x * b2, y: t2.y * b2 }
    c00 += dot(a1, a1)
    c01 += dot(a1, a2)
    c11 += dot(a2, a2)
    const rest = sub(p, cubicAt([first, first, last, last], t))
    x0 += dot(a1, rest)
    x1 += dot(a2, rest)
  })
  const det = c00 * c11 - c01 * c01
  const span = dist(first, last)
  let l = Math.abs(det) < 1e-9 ? 0 : (x0 * c11 - x1 * c01) / det
  let r = Math.abs(det) < 1e-9 ? 0 : (c00 * x1 - c01 * x0) / det
  // A vanishing or backwards handle is the fit failing; use the usual third.
  if (l < span * 1e-3 || r < span * 1e-3) l = r = span / 3
  return [first, along(first, t1, l), along(last, t2, r), last]
}

/** One Newton step per point, toward the parameter nearest to it. */
function reparameterise(pts: Point[], u: number[], [p0, p1, p2, p3]: Cubic): number[] {
  const d1 = [sub(p1, p0), sub(p2, p1), sub(p3, p2)].map((v) => ({ x: v.x * 3, y: v.y * 3 }))
  const d2 = [sub(d1[1], d1[0]), sub(d1[2], d1[1])].map((v) => ({ x: v.x * 2, y: v.y * 2 }))
  return u.map((t, i) => {
    const s = 1 - t
    const off = sub(cubicAt([p0, p1, p2, p3], t), pts[i])
    const v = {
      x: s * s * d1[0].x + 2 * s * t * d1[1].x + t * t * d1[2].x,
      y: s * s * d1[0].y + 2 * s * t * d1[1].y + t * t * d1[2].y,
    }
    const a = { x: s * d2[0].x + t * d2[1].x, y: s * d2[0].y + t * d2[1].y }
    const den = dot(v, v) + dot(off, a)
    return Math.abs(den) < 1e-9 ? t : Math.min(1, Math.max(0, t - dot(off, v) / den))
  })
}

function worst(pts: Point[], u: number[], c: Cubic): { error: number; at: number } {
  let error = 0
  let at = Math.floor(pts.length / 2)
  for (let i = 1; i < pts.length - 1; i++) {
    const d = dist(cubicAt(c, u[i]), pts[i])
    if (d > error) {
      error = d
      at = i
    }
  }
  return { error, at }
}

function fitCubic(pts: Point[], t1: Point, t2: Point, tolerance: number): Cubic[] {
  const first = pts[0]
  const last = pts[pts.length - 1]
  if (pts.length === 2) {
    const third = dist(first, last) / 3
    return [[first, along(first, t1, third), along(last, t2, third), last]]
  }
  let u = chordParams(pts)
  let curve = generate(pts, u, t1, t2)
  let miss = worst(pts, u, curve)
  for (let i = 0; i < 4 && miss.error > tolerance && miss.error < tolerance * 6; i++) {
    u = reparameterise(pts, u, curve)
    curve = generate(pts, u, t1, t2)
    miss = worst(pts, u, curve)
  }
  if (miss.error <= tolerance) return [curve]

  // Split where it fits worst. Both halves share a tangent there, which is
  // what makes the join smooth.
  const at = miss.at
  const reach = tolerance * 2
  const back = unit(sub(lookFrom(pts, at, -1, reach), lookFrom(pts, at, 1, reach)))
  return [
    ...fitCubic(pts.slice(0, at + 1), t1, back, tolerance),
    ...fitCubic(pts.slice(at), { x: -back.x, y: -back.y }, t2, tolerance),
  ]
}

/** Does every point lie within `tolerance` of the straight line end to end? */
function isStraight(pts: Point[], tolerance: number): boolean {
  const a = pts[0]
  const dir = unit(sub(pts[pts.length - 1], a))
  if (!dir.x && !dir.y) return false
  return pts.every((p) => {
    const v = sub(p, a)
    return Math.abs(v.x * dir.y - v.y * dir.x) <= tolerance
  })
}

/**
 * The same for a stroke that comes back to where it began: a ring, its last
 * node merged into its first.
 */
export function fitLoop(points: readonly Point[], tolerance: number): PathNode[] {
  let nodes = fitStroke([...points, points[0]], tolerance)
  // One cubic can draw a whole petal, and merging its two ends would leave a
  // single node, which draws nothing at all.
  if (nodes.length === 2) {
    nodes = insertNode(
      { kind: 'path', id: '', rotation: 0, closed: false, nodes, style: { fill: null, stroke: null, strokeWidth: 0 } },
      0,
    ).nodes
  }
  if (nodes.length < 3) return nodes
  return [{ ...nodes[0], in: nodes[nodes.length - 1].in }, ...nodes.slice(1, -1)]
}

/**
 * The nodes of a curve through `points`, never further than about `tolerance`
 * from them. Both are document units, so the caller divides a screen distance
 * by the zoom.
 */
export function fitStroke(points: readonly Point[], tolerance: number): PathNode[] {
  if (!points.length) return []
  const pts: Point[] = [points[0]]
  for (const p of points) if (dist(p, pts[pts.length - 1]) >= tolerance / 2) pts.push(p)
  // The stroke ends where the pointer was let go, however short the last step.
  const end = points[points.length - 1]
  if (dist(end, pts[pts.length - 1]) > 1e-9) {
    if (pts.length > 1) pts[pts.length - 1] = end
    else pts.push(end)
  }
  if (pts.length < 2) return [corner(pts[0].x, pts[0].y)]

  const cuts = [0, ...cornersOf(pts, tolerance * 4), pts.length - 1]
  const nodes: PathNode[] = [corner(pts[0].x, pts[0].y)]
  for (let c = 1; c < cuts.length; c++) {
    const run = pts.slice(cuts[c - 1], cuts[c] + 1)
    if (run.length < 2) continue
    if (isStraight(run, tolerance)) {
      const to = run[run.length - 1]
      nodes.push(corner(to.x, to.y))
      continue
    }
    const reach = tolerance * 2
    const t1 = unit(sub(lookFrom(run, 0, 1, reach), run[0]))
    const t2 = unit(sub(lookFrom(run, run.length - 1, -1, reach), run[run.length - 1]))
    const curves = fitCubic(run, t1, t2, tolerance)
    curves.forEach(([p0, p1, p2, p3], i) => {
      nodes[nodes.length - 1].out = sub(p1, p0)
      nodes.push({ p: { ...p3 }, in: sub(p2, p3), out: { x: 0, y: 0 }, smooth: i < curves.length - 1 })
    })
  }
  return nodes
}

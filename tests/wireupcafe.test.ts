import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { packageIcon } from '@/apps/packageApp'
import { AppIcon } from '@/lib/icons'
import { readPackage } from '@/lib/packages/archive'
import { errorsIn, validatePackage } from '@/lib/packages/manifest'

/**
 * WireupCafe's rules, without its window.
 *
 * A package is one script that nothing can import, so the half of `main.js`
 * between its `engine` markers is cut out and run on its own. If that throws,
 * something in there has started to reach for the DOM or for code below the
 * closing marker.
 */

const ROOT = join(__dirname, '..')
const source = readFileSync(join(ROOT, 'pkgs', 'wireup-cafe', 'main.js'), 'utf8')
const engine = source.slice(source.indexOf('/* ===== engine:start'), source.indexOf('/* ===== engine:end'))

interface Port { id: string; speed: number }
interface Node {
  id: string; kind: string; name: string; x: number; y: number; ports: Port[]
  roles: Record<string, boolean>; networks: { id: string; ssid: string; band: string }[]
}
interface Plan {
  nodes: Node[]
  links: { id: string; a: [string, string]; b: [string, string] }[]
  airs: { id: string; client: string; node: string; network: string }[]
}
interface Tip { level: string; title: string; text: string; fix?: Plan }
type Spec = Record<string, unknown>

const E = new Function(
  `${engine}\nreturn { emptyPlan, makeNode, analyse, advise, percent, betterPorts, betterWiring, movesBetween,
    findPath, internetPath, simulate, parsePlan, serialise, examplePlan, tidy, shapeOf, flipsOf, jackPoint, objective, share }`,
)() as {
  emptyPlan(): Plan
  makeNode(id: string, spec: Spec): Node
  analyse(p: Plan): { score: number | null; g: { byId: Map<string, { state: string; speed: number }> }; rush: { total: number } }
  advise(info: unknown): Tip[]
  percent(score: number | null): number | null
  betterPorts(p: Plan): Plan
  betterWiring(p: Plan): Plan
  movesBetween(a: Plan, b: Plan): string[]
  findPath(g: unknown, a: string, b: string): { speed: number; nodes: string[] } | null
  internetPath(g: unknown, a: string): { speed: number; routed: boolean; detour: string | null; nodes: string[] } | null
  simulate(g: unknown, mode: string, a?: string, b?: string): { total: number; rate: Map<string, number> }
  parsePlan(text: string): Plan
  serialise(p: Plan): string
  examplePlan(): Plan
  tidy(p: Plan): Plan
  shapeOf(n: Node, flipped?: string[]): { w: number; h: number }
  flipsOf(p: Plan): Map<string, string[]>
  jackPoint(n: Node, port: string, flipped?: string[]): { x: number; y: number; dir: number }
  objective(info: unknown): number
}

const G = 1000

/** `wires` are `[node, port number, node, port number]`. */
function net(specs: Record<string, Spec>, wires: [string, number, string, number][] = [], airs: [string, string, string][] = []): Plan {
  const plan = E.emptyPlan()
  for (const [id, spec] of Object.entries(specs)) plan.nodes.push(E.makeNode(id, { name: id, ...spec }))
  wires.forEach(([a, pa, b, pb], i) => plan.links.push({ id: `l${i}`, a: [a, `p${pa}`], b: [b, `p${pb}`] }))
  airs.forEach(([client, node, network], i) => plan.airs.push({ id: `a${i}`, client, node, network }))
  return plan
}

const speedBetween = (p: Plan, a: string, b: string) => E.findPath(E.analyse(p).g, a, b)?.speed ?? 0
const score = (p: Plan) => E.percent(E.analyse(p).score)
const titles = (p: Plan) => E.advise(E.analyse(p)).map((t) => t.title)

const nas = { type: 'nas', ports: [[1, 10 * G]] }
const pc = { type: 'desktop', ports: [[1, 10 * G]] }
const switchOf = (...ports: [number, number][]) => ({ roles: ['switch'], ports })
const line = { ports: [[1, 10 * G]], wan: [G, 500] }
const router = { roles: ['router', 'switch'], ports: [[4, G]] }

describe('the package', () => {
  it('builds into something Coffee Shop accepts', () => {
    const dist = mkdtempSync(join(tmpdir(), 'pkgs-wireup-'))
    try {
      execFileSync(process.execPath, [join(ROOT, 'pkgs', 'build.mjs'), 'wireup-cafe', '--dist', dist], { cwd: ROOT })
      const contents = readPackage(new Uint8Array(readFileSync(join(dist, 'com.beanweb.wireupcafe.pkg'))))
      expect(errorsIn(validatePackage(contents))).toEqual([])
      expect(contents.manifest.name).toBe('WireupCafe')
      expect(contents.manifest.extensions).toEqual(['.wireup'])
      expect(contents.manifest.permissions).toEqual(['fs'])
    } finally {
      rmSync(dist, { recursive: true, force: true })
    }
  })

  it('has an icon that survives the sanitiser', () => {
    expect(packageIcon(readFileSync(join(ROOT, 'pkgs', 'wireup-cafe', 'icon.svg'), 'utf8'))).not.toBe(AppIcon)
  })
})

describe('a path', () => {
  it('runs at the speed of its slowest cable, and a cable at that of its slower port', () => {
    const p = net(
      { nas, pc, s1: switchOf([2, 10 * G]), s2: switchOf([1, 2500], [1, 10 * G]) },
      [['nas', 1, 's1', 1], ['s1', 2, 's2', 1], ['s2', 2, 'pc', 1]],
    )
    expect(speedBetween(p, 'nas', 'pc')).toBe(2500)
  })

  it('keeps the fastest cable when two switches are joined twice', () => {
    const p = net(
      { nas, pc, s1: switchOf([1, G], [2, 10 * G]), s2: switchOf([1, G], [2, 10 * G]) },
      [['nas', 1, 's1', 2], ['s1', 1, 's2', 1], ['s1', 3, 's2', 3], ['s2', 2, 'pc', 1]],
    )
    const { g } = E.analyse(p)
    expect(g.byId.get('l1')!.state).toBe('loop')
    expect(speedBetween(p, 'nas', 'pc')).toBe(10 * G)
    expect(titles(p)).toContain('s1 and s2 are joined twice')
  })

  it('does not go through a client, or through an access point that is not a switch', () => {
    const viaClient = net(
      { a: pc, mid: { type: 'server', ports: [[2, 10 * G]] }, b: pc },
      [['a', 1, 'mid', 1], ['mid', 2, 'b', 1]],
    )
    expect(speedBetween(viaClient, 'a', 'b')).toBe(0)
    const viaAp = net({ a: pc, ap: { roles: ['wifi'], ports: [[2, G]] }, b: pc }, [['a', 1, 'ap', 1], ['b', 1, 'ap', 2]])
    expect(speedBetween(viaAp, 'a', 'b')).toBe(0)
    expect(titles(viaAp)).toContain('ap can only use one cable')
  })

  it('needs a router to get out to the internet', () => {
    const specs = { line, pc, s: switchOf([3, G]) }
    const wires: [string, number, string, number][] = [['line', 1, 's', 1], ['pc', 1, 's', 2]]
    const without = E.analyse(net(specs, wires))
    expect(E.internetPath(without.g, 'pc')!.routed).toBe(false)
    expect(without.rush.total).toBe(0)

    // A router hanging off the switch works, by way of a detour.
    const aside = E.analyse(net({ ...specs, r: { roles: ['router'], ports: [[1, G]] } }, [...wires, ['r', 1, 's', 3]]))
    const out = E.internetPath(aside.g, 'pc')!
    expect(out).toMatchObject({ routed: true, detour: 'r' })
    expect(out.nodes).toEqual(['pc', 's', 'r', 's', 'line'])
  })

  it('gets no internet from a router that is not plugged into a line', () => {
    const specs = { router, pc, line }
    const p = net(specs, [['pc', 1, 'router', 1]])
    expect(E.internetPath(E.analyse(p).g, 'pc')).toBeNull()
    expect(titles(p)).toContain('line is not plugged into anything')
    const q = net(specs, [['pc', 1, 'router', 1], ['line', 1, 'router', 2]])
    expect(E.internetPath(E.analyse(q).g, 'pc')).toMatchObject({ routed: true, speed: G, nodes: ['pc', 'router', 'line'] })
  })
})

describe('traffic', () => {
  it('shares the internet line fairly, and gives what one client cannot use to the rest', () => {
    const p = net(
      { line, gw: router, a: pc, b: pc, old: { type: 'printer', ports: [[1, 100]] } },
      [['a', 1, 'gw', 1], ['b', 1, 'gw', 2], ['old', 1, 'gw', 3], ['line', 1, 'gw', 4]],
    )
    const { rate, total } = E.simulate(E.analyse(p).g, 'down')
    expect(rate.get('old')).toBeCloseTo(100)
    expect(rate.get('a')).toBeCloseTo(450)
    expect(rate.get('b')).toBeCloseTo(450)
    expect(total).toBeCloseTo(G)
    expect(E.simulate(E.analyse(p).g, 'up').total).toBeCloseTo(500)
  })

  it('shares one radio between networks on the same band, but not across bands', () => {
    const ap = (bands: string[]) => ({
      roles: ['router', 'wifi'], gen: '6', ports: [[1, 10 * G]], networks: bands.map((b, i) => [`net${i}`, b]),
    })
    const fast = { ports: [[1, 10 * G]], wan: [10 * G, G] }
    const phone = { type: 'phone', gen: '6' }
    const joined: [string, string, string][] = [['a', 'ap', 'w1'], ['b', 'ap', 'w2']]
    const down = (bands: string[]) => E.simulate(E.analyse(net({ line: fast, ap: ap(bands), a: phone, b: phone }, [['line', 1, 'ap', 1]], joined)).g, 'down').total
    expect(down(['5', '5'])).toBeCloseTo(800)
    expect(down(['2.4', '5'])).toBeCloseTo(1000)
  })

  it('lets a slow client use up airtime a fast one wanted', () => {
    const p = net(
      { line: { ports: [[1, 10 * G]], wan: [10 * G, G] }, ap: { roles: ['router', 'wifi'], gen: '7', ports: [[1, 10 * G]], networks: [['Home', '5']] }, fast: { type: 'phone', gen: '7' }, slow: { type: 'phone', gen: '4' } },
      [['line', 1, 'ap', 1]], [['fast', 'ap', 'w1'], ['slow', 'ap', 'w1']],
    )
    const { rate } = E.simulate(E.analyse(p).g, 'down')
    expect(rate.get('fast')).toBeCloseTo(rate.get('slow')!)
    expect(rate.get('fast')).toBeCloseTo(1 / (1 / 1200 + 1 / 200))
  })
})

describe('better wiring', () => {
  it('gets a NAS and a computer talking at 10G across a chain of switches', () => {
    // Every cable on a slow port, and three uplinks in a row: fixing any one
    // of them alone changes nothing, which is where a naive climb gets stuck.
    const mixed = switchOf([4, G], [2, 10 * G])
    const p = net(
      { nas, pc, s1: mixed, s2: mixed, s3: mixed },
      [['nas', 1, 's1', 1], ['s1', 2, 's2', 1], ['s2', 2, 's3', 1], ['s3', 2, 'pc', 1]],
    )
    expect(speedBetween(p, 'nas', 'pc')).toBe(G)
    const q = E.betterPorts(p)
    expect(speedBetween(q, 'nas', 'pc')).toBe(10 * G)
    expect(score(q)).toBe(100)
    expect(E.movesBetween(p, q)).toHaveLength(6)
    // The same cables between the same boxes.
    expect(q.links.map((l) => [l.id, l.a[0], l.b[0]])).toEqual(p.links.map((l) => [l.id, l.a[0], l.b[0]]))
  })

  it('takes a fast port back from something that cannot use it', () => {
    const p = net(
      { nas, pc, printer: { type: 'printer', ports: [[1, 100]] }, s: switchOf([2, G], [2, 10 * G]) },
      [['nas', 1, 's', 1], ['pc', 1, 's', 3], ['printer', 1, 's', 4]],
    )
    const q = E.betterPorts(p)
    expect(speedBetween(q, 'nas', 'pc')).toBe(10 * G)
    expect(E.movesBetween(p, q)).toHaveLength(2)
  })

  it('moves a client to another switch only when anything may move', () => {
    const p = net(
      { nas, pc, slow: switchOf([4, G]), fast: switchOf([4, 10 * G]) },
      [['nas', 1, 'fast', 1], ['slow', 1, 'fast', 2], ['pc', 1, 'slow', 2]],
    )
    expect(E.betterPorts(p)).toBe(p)
    const q = E.betterWiring(p)
    expect(speedBetween(q, 'nas', 'pc')).toBe(10 * G)
    expect(E.movesBetween(p, q)).toHaveLength(1)
  })

  it('wires a heap of unconnected gear, with the router in front', () => {
    const p = net({
      line: { ports: [[1, 2500]], wan: [2 * G, G] },
      r: { roles: ['router', 'switch'], ports: [[4, G], [2, 2500]] },
      s: switchOf([4, 2500], [2, 10 * G]),
      ap: { roles: ['wifi'], gen: '6', ports: [[1, 2500]], networks: [['Home', '5']] },
      nas, pc, phone: { type: 'phone', gen: '6' },
    })
    const q = E.betterWiring(p)
    expect(score(q)).toBe(100)
    expect(speedBetween(q, 'nas', 'pc')).toBe(10 * G)
    expect(E.internetPath(E.analyse(q).g, 'phone')).toMatchObject({ routed: true, detour: null })
  })

  it('leaves a plan alone when there is nothing to gain', () => {
    const p = net({ nas, pc, s: switchOf([2, 10 * G]) }, [['nas', 1, 's', 1], ['pc', 1, 's', 2]])
    expect(E.betterPorts(p)).toBe(p)
    expect(E.betterWiring(p)).toBe(p)
    expect(E.advise(E.analyse(p)).filter((t) => t.level !== 'warn')).toEqual([])
  })

  it('says what to buy when no port will do', () => {
    const p = net(
      { nas, pc, s1: switchOf([4, G], [1, 10 * G]), s2: switchOf([4, G], [1, 10 * G]) },
      [['nas', 1, 's1', 5], ['s1', 1, 's2', 1], ['pc', 1, 's2', 5]],
    )
    const tip = E.advise(E.analyse(p)).find((t) => t.title === 's1 to s2 is stuck at 1G')!
    expect(tip.fix).toBeUndefined()
    expect(tip.text).toMatch(/needs 10G on s1 and s2, worth \+\d+%/)
  })
})

describe('the example cafe', () => {
  it('starts badly and can be put right with the gear it has', () => {
    const p = E.examplePlan()
    expect(score(p)).toBeLessThan(50)
    expect(score(E.betterWiring(p))).toBe(100)
  })

  it('never makes things worse by taking a tip', () => {
    const before = E.analyse(E.examplePlan())
    const fixes = E.advise(before).filter((t) => t.fix)
    expect(fixes.length).toBeGreaterThan(3)
    for (const t of fixes) expect(E.objective(E.analyse(t.fix!))).toBeGreaterThanOrEqual(E.objective(before) - 1e-9)
  })

  it('tidies up without putting one card on another', () => {
    const boxes = E.tidy(E.examplePlan()).nodes.map((n) => ({ ...n, ...E.shapeOf(n) }))
    for (const a of boxes) {
      for (const b of boxes) {
        if (a === b) continue
        expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(false)
      }
    }
  })
})

describe('two internet lines', () => {
  it('sends each direction out of the line that is faster that way', () => {
    const p = net(
      {
        a: { ports: [[1, 10 * G]], wan: [10 * G, 100] },
        b: { ports: [[1, 10 * G]], wan: [100, 10 * G] },
        r: { roles: ['router', 'switch'], ports: [[3, 10 * G]] },
        c: { type: 'desktop', ports: [[1, 10 * G]] },
      },
      [['a', 1, 'r', 1], ['b', 1, 'r', 2], ['c', 1, 'r', 3]],
    )
    const { g } = E.analyse(p)
    expect(E.simulate(g, 'down').total).toBe(10 * G)
    expect(E.simulate(g, 'up').total).toBe(10 * G)
  })
})

describe('where the ports go', () => {
  const p = net(
    { line, router, s: switchOf([2, G]), pc },
    [['line', 1, 'router', 1], ['router', 2, 's', 1], ['s', 2, 'pc', 1]],
  )
  const at = (plan: Plan, id: string) => plan.nodes.find((n) => n.id === id)!

  it('puts the line at the top and each uplink on the upper edge of what is below it', () => {
    const q = E.tidy(p)
    const order = ['line', 'router', 's', 'pc'].map((id) => at(q, id).y)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    const flips = E.flipsOf(q)
    expect(flips.get('line')).toEqual([])
    expect(flips.get('router')).toEqual(['p1'])
    expect(flips.get('s')).toEqual(['p1'])
    // A client has its ports on top already.
    expect(flips.get('pc')).toEqual([])
    expect(E.jackPoint(at(q, 'router'), 'p1', flips.get('router')).dir).toBe(-1)
    expect(E.jackPoint(at(q, 'router'), 'p2', flips.get('router')).dir).toBe(1)
  })

  it('keeps every line on top when there are two', () => {
    const q = E.tidy(net(
      { r1: router, r2: router, l1: line, l2: line },
      [['r1', 1, 'r2', 1], ['l1', 1, 'r1', 2], ['l2', 1, 'r2', 2]],
    ))
    const bottom = Math.max(at(q, 'l1').y, at(q, 'l2').y)
    expect(Math.min(at(q, 'r1').y, at(q, 'r2').y)).toBeGreaterThan(bottom)
  })

  it('turns a client over when its switch is below it, and never resizes a card', () => {
    const q = E.tidy(p)
    at(q, 'pc').y = -500
    const flips = E.flipsOf(q)
    expect(flips.get('pc')).toEqual(['p1'])
    expect([...flips.get('s')!].sort()).toEqual(['p1', 'p2'])
    for (const n of q.nodes) {
      const { w, h } = E.shapeOf(n, flips.get(n.id))
      expect({ w, h }).toEqual({ w: E.shapeOf(n).w, h: E.shapeOf(n).h })
    }
  })
})

describe('the .wireup file', () => {
  it('reads back exactly what it wrote', () => {
    const text = E.serialise(E.examplePlan())
    expect(E.parsePlan(text)).toEqual(E.examplePlan())
    expect(E.serialise(E.parsePlan(text))).toBe(text)
  })

  it('refuses what is not one, and what a later version wrote', () => {
    expect(() => E.parsePlan('hello')).toThrow('not a .wireup file')
    expect(() => E.parsePlan('{"nodes":[]}')).toThrow('not a .wireup file')
    expect(() => E.parsePlan('{"wireup":2}')).toThrow('newer')
  })

  it('drops what points at nothing instead of failing later', () => {
    const raw = JSON.parse(E.serialise(E.examplePlan()))
    raw.links.push({ id: 'x1', a: ['nas', 'p1'], b: ['studio', 'p6'] }, { id: 'x2', a: ['gone', 'p1'], b: ['studio', 'p6'] }, null)
    raw.airs.push({ id: 'x3', client: 'nas', node: 'ap', network: 'w1' })
    raw.nodes.push({ id: 'n1', kind: 'client', name: 5, ports: [{ id: 'p1', speed: 123 }], x: 'left' }, { id: 'nas', kind: 'client' })
    const p = E.parsePlan(JSON.stringify(raw))
    expect(p.links).toHaveLength(E.examplePlan().links.length)
    expect(p.airs).toHaveLength(E.examplePlan().airs.length)
    expect(p.nodes.at(-1)).toMatchObject({ id: 'n1', name: 'Unnamed', ports: [], x: 0 })
    expect(() => E.advise(E.analyse(p))).not.toThrow()
  })
})

/*
 * WireupCafe -- a BeanWeb package.
 *
 * A network plan you wire by hand: switches, routers, access points and
 * internet lines, the clients that use them, and cables dragged from port to
 * port. It says how much of the hardware's speed the wiring really gets, names
 * the choke points, and can work out better wiring for the same gear.
 *
 * Plain ES2020 with no build step. `index.html` is the markup and the styles,
 * this is the program, and `window.bw` is everything outside the frame
 * (docs/packages.md). There is no `<form>`, `prompt()` or `fetch()` here
 * because the sandbox blocks all three.
 *
 * The first half of the file, between the two `engine` markers, is pure: no
 * DOM, no `bw`, no clock. tests/wireupcafe.test.ts cuts it out and runs it, so
 * nothing in there may reach below the closing marker.
 */

/* ===== engine:start ===== */

/*
 * The plan.
 *
 *   node    line:   the internet coming into the building: one port, and a
 *                   plan, wan { down, up }
 *           device: roles { switch, router, wifi }, ports, gen, networks
 *           client: type, ports, gen (null when it has no Wi-Fi)
 *   link    a cable, between two [nodeId, portId] ends
 *   air     a client joined to one Wi-Fi network of one device
 *
 * The internet is a thing of its own and never a role of a router: a router is
 * plugged into a line like anything else, so the cable between the two is there
 * to be seen, and to be too slow.
 *
 * Every speed is in Mbit/s. A plan is never changed in place: each operation
 * takes one and returns another, so undo is a list of plans and "unsaved" is
 * `plan !== savedPlan`.
 *
 * There are no VLANs yet. Ports and Wi-Fi networks are objects with ids so
 * that a later version has somewhere to put a tag, and `compile` is the only
 * function that decides what can reach what, so it is the only one that would
 * have to run once per VLAN. FORMAT goes up then: a version that does not know
 * about VLANs has to refuse the file rather than quietly flatten it.
 */
const FORMAT = 1
const SPEEDS = [100, 1000, 2500, 5000, 10000, 25000, 100000]
const MAX_PORTS = 64
const MAX_NODES = 200
const BAND_IDS = ['2.4', '5', '6']
const GENS = ['4', '5', '6', '6E', '7']
const ROLES = ['switch', 'router', 'wifi']
const CLIENT_TYPES = ['nas', 'server', 'desktop', 'laptop', 'phone', 'tablet', 'tv', 'console', 'printer', 'camera', 'till', 'other']
const STORAGE_TYPES = ['nas', 'server']

/*
 * What a two-antenna client near the access point really gets, not the number
 * on the box. Round figures on purpose: they are for comparing one plan with
 * another, and no table could predict a real room.
 */
const AIR_RATES = {
  4: { 2.4: 100, 5: 200 },
  5: { 2.4: 100, 5: 500 },
  6: { 2.4: 200, 5: 800 },
  '6E': { 2.4: 200, 5: 800, 6: 1400 },
  7: { 2.4: 250, 5: 1200, 6: 2400 },
}

/** The rate two radios agree on: the older one decides. 0 means they cannot talk. */
function airRate(genA, genB, band) {
  const i = Math.min(GENS.indexOf(genA), GENS.indexOf(genB))
  if (i < 0) return 0
  return (AIR_RATES[genA][band] && AIR_RATES[genB][band] && AIR_RATES[GENS[i]][band]) || 0
}

const clonePlan = (plan) => structuredClone(plan)
const nodeOf = (plan, id) => plan.nodes.find((n) => n.id === id)
const portOf = (node, id) => node.ports.find((p) => p.id === id)
const isClient = (n) => n.kind === 'client'
const isLine = (n) => n.kind === 'line'
const isRouter = (n) => n.kind === 'device' && n.roles.router
/** Only a switch or a router passes traffic from one of its cables to another. */
const forwards = (n) => n.kind === 'device' && (n.roles.switch || n.roles.router)
const topSpeed = (node) => node.ports.reduce((m, p) => Math.max(m, p.speed), 0)
const keyOf = (nodeId, portId) => `${nodeId}/${portId}`

/** The cable in each port, by `node/port`. */
function occupancy(plan) {
  const used = new Map()
  for (const l of plan.links) {
    used.set(keyOf(...l.a), l)
    used.set(keyOf(...l.b), l)
  }
  return used
}

function newId(plan, prefix) {
  const taken = new Set([...plan.nodes, ...plan.links, ...plan.airs].map((x) => x.id))
  let i = taken.size + 1
  while (taken.has(prefix + i)) i++
  return prefix + i
}

function newPortId(node) {
  let i = node.ports.length + 1
  while (node.ports.some((p) => p.id === `p${i}`)) i++
  return `p${i}`
}

const emptyPlan = () => ({ nodes: [], links: [], airs: [] })

/** Build a node from a short description; the palette and the example both use it. */
function makeNode(id, spec, x = 0, y = 0) {
  const ports = []
  for (const [count, speed] of spec.ports || []) {
    for (let i = 0; i < count; i++) ports.push({ id: `p${ports.length + 1}`, speed })
  }
  if (spec.type) {
    return { id, kind: 'client', name: spec.name, x, y, ports, type: spec.type, gen: spec.gen || null }
  }
  if (spec.wan) {
    return { id, kind: 'line', name: spec.name, x, y, ports, wan: { down: spec.wan[0], up: spec.wan[1] } }
  }
  const roles = {}
  for (const r of ROLES) roles[r] = (spec.roles || []).includes(r)
  return {
    id, kind: 'device', name: spec.name, x, y, ports, roles,
    gen: spec.gen || '6',
    networks: (spec.networks || []).map(([ssid, band], i) => ({ id: `w${i + 1}`, ssid, band })),
  }
}

/* --- who can reach whom --------------------------------------------------- */

/**
 * Turn a plan into something paths can be found on.
 *
 * Switches must not form a ring, so the cables between devices are cut back to
 * a tree, keeping the fastest. That is close to what spanning tree does, and a
 * maximum spanning tree has the property this app leans on everywhere: the one
 * path left between two devices is also the fastest one there was.
 *
 * Clients are never part of the tree. Traffic ends at a client, so one with
 * two cables is simply reachable two ways rather than being a loop.
 */
function compile(plan) {
  const nodes = new Map(plan.nodes.map((n) => [n.id, n]))
  const edges = []
  const firstCable = new Map()

  for (const l of plan.links) {
    const a = nodes.get(l.a[0])
    const b = nodes.get(l.b[0])
    const pa = portOf(a, l.a[1])
    const pb = portOf(b, l.b[1])
    const e = { id: l.id, type: 'wire', u: a.id, v: b.id, speed: Math.min(pa.speed, pb.speed), state: 'active' }
    // A plain access point has one cable to the rest of the world.
    for (const n of [a, b]) {
      if (isClient(n) || forwards(n)) continue
      if (firstCable.has(n.id)) { e.state = 'nofwd'; e.at = n.id }
    }
    if (e.state === 'active') for (const n of [a, b]) if (!firstCable.has(n.id)) firstCable.set(n.id, l.id)
    edges.push(e)
  }
  for (const w of plan.airs) {
    const c = nodes.get(w.client)
    const d = nodes.get(w.node)
    const network = d.networks.find((x) => x.id === w.network)
    const speed = d.roles.wifi && network ? airRate(c.gen, d.gen, network.band) : 0
    edges.push({
      id: w.id, type: 'air', u: c.id, v: d.id, speed,
      state: speed ? 'active' : 'deaf', radio: `${d.id}:${network ? network.band : ''}`,
    })
  }

  // Kruskal, fastest first; sort is stable, so equal cables keep plan order.
  const group = new Map(plan.nodes.map((n) => [n.id, n.id]))
  const find = (x) => {
    while (group.get(x) !== x) x = group.get(x)
    return x
  }
  const tree = new Map()
  const attach = new Map()
  for (const n of plan.nodes) (isClient(n) ? attach : tree).set(n.id, [])
  const backbone = edges.filter((e) => e.type === 'wire' && e.state === 'active' && !isClient(nodes.get(e.u)) && !isClient(nodes.get(e.v)))
  for (const e of [...backbone].sort((x, y) => y.speed - x.speed)) {
    const ru = find(e.u)
    const rv = find(e.v)
    if (ru === rv) { e.state = 'loop'; continue }
    group.set(ru, rv)
    tree.get(e.u).push({ e, to: e.v })
    tree.get(e.v).push({ e, to: e.u })
  }
  for (const e of edges) {
    if (e.state !== 'active' || backbone.includes(e)) continue
    if (attach.has(e.u)) attach.get(e.u).push({ e, to: e.v })
    if (attach.has(e.v)) attach.get(e.v).push({ e, to: e.u })
  }

  // From each device, every other: how fast, how far, and the step back to it.
  const reach = new Map()
  for (const id of tree.keys()) {
    const seen = new Map([[id, { speed: Infinity, hops: 0, from: null, e: null }]])
    const queue = [id]
    for (let i = 0; i < queue.length; i++) {
      const at = seen.get(queue[i])
      for (const { e, to } of tree.get(queue[i])) {
        if (seen.has(to)) continue
        seen.set(to, { speed: Math.min(at.speed, e.speed), hops: at.hops + 1, from: queue[i], e })
        queue.push(to)
      }
    }
    reach.set(id, seen)
  }

  return { plan, nodes, edges, tree, attach, reach, byId: new Map(edges.map((e) => [e.id, e])) }
}

/**
 * The best path between two nodes, or null.
 * `steps` is each edge crossed, with the node it was entered from.
 */
function findPath(g, from, to) {
  const ends = (id) => (g.attach.has(id) ? g.attach.get(id) : [{ e: null, to: id }])
  let best = null
  const offer = (p) => {
    if (!best || p.speed > best.speed || (p.speed === best.speed && p.hops < best.hops)) best = p
  }
  for (const a of ends(from)) {
    if (a.e && a.to === to) { offer({ speed: a.e.speed, hops: 1, direct: a.e }); continue }
    if (!g.reach.has(a.to)) continue
    for (const b of ends(to)) {
      const mid = g.reach.get(a.to).get(b.to)
      if (!mid) continue
      offer({
        speed: Math.min(a.e ? a.e.speed : Infinity, mid.speed, b.e ? b.e.speed : Infinity),
        hops: mid.hops + (a.e ? 1 : 0) + (b.e ? 1 : 0), a, b,
      })
    }
  }
  if (!best) return null
  if (best.direct) return { speed: best.speed, steps: [{ e: best.direct, from }], nodes: [from, to] }

  const middle = []
  const seen = g.reach.get(best.a.to)
  for (let at = best.b.to; seen.get(at).from !== null; at = seen.get(at).from) {
    middle.unshift({ e: seen.get(at).e, from: seen.get(at).from })
  }
  const steps = [...(best.a.e ? [{ e: best.a.e, from }] : []), ...middle, ...(best.b.e ? [{ e: best.b.e, from: best.b.to }] : [])]
  return { speed: best.speed, steps, nodes: [...steps.map((s) => s.from), to] }
}

/**
 * How a node gets to the internet. Layer 3 comes in here: the way out has to
 * pass a router. When the router is not between the client and the line but is
 * somewhere on the network, traffic goes there first and comes back, crossing
 * some cables twice. With no router at all, `routed` is false and nothing flows.
 */
function internetPath(g, from, way = 'down') {
  let best = null
  const offer = (p) => {
    const full = { ...p, speed: Math.min(p.speed, g.nodes.get(p.egress).wan[way]) }
    if (!best || full.routed > best.routed || (full.routed === best.routed && full.speed > best.speed)) best = full
  }
  const nodes = [...g.nodes.values()]
  for (const line of nodes.filter(isLine)) {
    const straight = findPath(g, from, line.id)
    if (!straight) continue
    if (straight.nodes.some((id) => isRouter(g.nodes.get(id)))) {
      offer({ ...straight, egress: line.id, routed: true, detour: null })
      continue
    }
    let viaRouter = false
    for (const r of nodes.filter(isRouter)) {
      const there = findPath(g, from, r.id)
      const out = findPath(g, r.id, line.id)
      if (!there || !out) continue
      viaRouter = true
      offer({
        speed: Math.min(there.speed, out.speed), steps: [...there.steps, ...out.steps],
        nodes: [...there.nodes, ...out.nodes.slice(1)], egress: line.id, routed: true, detour: r.id,
      })
    }
    if (!viaRouter) offer({ ...straight, egress: line.id, routed: false, detour: null })
  }
  return best
}

/* --- traffic --------------------------------------------------------------- */

/**
 * Share the network out fairly between flows: every flow speeds up together
 * until something fills, those flows stop there, and the rest carry on. That
 * is max-min fairness, and it is roughly what many TCP streams settle into.
 *
 * A flow is { id, uses: [[key, coefficient]] } and `caps` maps each key to its
 * capacity. A cable is full duplex, so it is two keys, one per direction, with
 * coefficient 1. A radio is a single key of capacity 1 -- all of its airtime --
 * and a flow costs 1/rate of it: one slow phone really does slow everybody.
 */
function share(flows, caps) {
  const left = new Map(caps)
  const rate = new Map(flows.map((f) => [f.id, 0]))
  const limit = new Map()
  let live = flows.filter((f) => f.uses.length)
  while (live.length) {
    const weight = new Map()
    for (const f of live) for (const [k, c] of f.uses) weight.set(k, (weight.get(k) || 0) + c)
    let step = Infinity
    for (const [k, w] of weight) step = Math.min(step, Math.max(0, left.get(k)) / w)
    const full = new Set()
    for (const [k, w] of weight) {
      const rest = left.get(k) - step * w
      left.set(k, rest)
      if (rest <= caps.get(k) * 1e-9) full.add(k)
    }
    for (const f of live) rate.set(f.id, rate.get(f.id) + step)
    const next = []
    for (const f of live) {
      const stop = f.uses.find(([k]) => full.has(k))
      if (stop) limit.set(f.id, stop[0])
      else next.push(f)
    }
    if (next.length === live.length) break
    live = next
  }
  const load = new Map()
  for (const f of flows) for (const [k, c] of f.uses) load.set(k, (load.get(k) || 0) + c * rate.get(f.id))
  return { rate, limit, load }
}

/** The keys a path uses. `reverse` is for data coming back along it. */
function usesOf(path, reverse, caps) {
  const sum = new Map()
  for (const { e, from } of path.steps) {
    if (e.type === 'air') {
      caps.set(`air:${e.radio}`, 1)
      sum.set(`air:${e.radio}`, (sum.get(`air:${e.radio}`) || 0) + 1 / e.speed)
      continue
    }
    const key = `wire:${e.id}:${(from === e.u) !== reverse ? 'uv' : 'vu'}`
    caps.set(key, e.speed)
    sum.set(key, (sum.get(key) || 0) + 1)
  }
  return [...sum]
}

/**
 * Run one kind of traffic over the plan.
 *
 *   down / up   every client uses the internet at once
 *   files       every client reads from the storage it reaches fastest
 *   pair        one transfer, from `a` to `b`; `b` may be an internet line
 */
function simulate(g, mode, a, b) {
  const caps = new Map()
  const flows = []
  const clients = g.plan.nodes.filter(isClient)

  const internet = (c, up) => {
    const way = up ? 'up' : 'down'
    const path = internetPath(g, c.id, way)
    if (!path || !path.routed) return { id: c.id, client: c.id, path, uses: [] }
    const wan = `wan:${path.egress}:${way}`
    caps.set(wan, g.nodes.get(path.egress).wan[way])
    return { id: c.id, client: c.id, path, reverse: !up, uses: [[wan, 1], ...usesOf(path, !up, caps)] }
  }

  if (mode === 'down' || mode === 'up') {
    for (const c of clients) flows.push(internet(c, mode === 'up'))
  } else if (mode === 'files') {
    const stores = clients.filter((c) => STORAGE_TYPES.includes(c.type))
    for (const c of clients) {
      if (stores.includes(c)) continue
      let path = null
      for (const s of stores) {
        const p = findPath(g, c.id, s.id)
        if (p && (!path || p.speed > path.speed)) path = p
      }
      flows.push({ id: c.id, client: c.id, path, reverse: true, uses: path ? usesOf(path, true, caps) : [] })
    }
  } else if (mode === 'pair' && a && b) {
    const target = g.nodes.get(b)
    if (isLine(target)) flows.push(internet(g.nodes.get(a), false))
    else {
      const path = findPath(g, a, b)
      flows.push({ id: a, client: a, path, reverse: false, uses: path ? usesOf(path, false, caps) : [] })
    }
  }

  const out = share(flows, caps)
  const total = [...out.rate.values()].reduce((s, r) => s + r, 0)
  return { mode, flows, caps, total, ...out }
}

/* --- the score ------------------------------------------------------------- */

/**
 * The fastest this client could ever go, given its own hardware: its best port
 * if it is on a cable, or the best this Wi-Fi name offers it if it is not. A
 * laptop on Wi-Fi is not marked down for owning a port nobody plugs in, nor a
 * guest's phone for staying off the staff network.
 */
function capOf(g, client) {
  const links = g.attach.get(client.id)
  if (links.some((l) => l.e.type === 'wire')) return topSpeed(client)
  const air = links.find((l) => l.e.type === 'air')
  if (air) {
    const joined = g.plan.airs.find((w) => w.id === air.e.id)
    const ssid = networkOf(g.plan, joined).ssid
    return bestNetwork(g.plan, client, ssid).rate
  }
  return topSpeed(client) || bestNetwork(g.plan, client).rate
}

const networkOf = (plan, air) => nodeOf(plan, air.node).networks.find((x) => x.id === air.network)

/** The fastest Wi-Fi network a client can join; the emptiest one on a tie. */
function bestNetwork(plan, client, ssid) {
  let best = { rate: 0, users: 0, node: null, network: null }
  if (!client.gen) return best
  for (const d of plan.nodes) {
    if (d.kind !== 'device' || !d.roles.wifi) continue
    for (const w of d.networks) {
      if (ssid !== undefined && w.ssid !== ssid) continue
      const rate = airRate(client.gen, d.gen, w.band)
      const users = plan.airs.filter((x) => x.node === d.id && x.network === w.id && x.client !== client.id).length
      if (rate > best.rate || (rate && rate === best.rate && users < best.users)) best = { rate, users, node: d.id, network: w.id }
    }
  }
  return best
}

/**
 * Everything the app says about a plan.
 *
 * Each pair of clients, and each client with the internet, has a speed its
 * hardware allows and a speed the wiring gives it. A client scores the second
 * over the first across everyone it might talk to; clients are then averaged,
 * weighted by the fastest thing each one could do. Averaging pairs instead
 * would let a hundred idle printers hide the one NAS on the wrong port.
 *
 * `need` on an edge is the speed past which it stops holding anybody back.
 */
function analyse(plan) {
  const g = compile(plan)
  const clients = plan.nodes.filter(isClient)
  const cap = new Map(clients.map((c) => [c.id, capOf(g, c)]))
  const pot = new Map(clients.map((c) => [c.id, 0]))
  const act = new Map(clients.map((c) => [c.id, 0]))
  const top = new Map(clients.map((c) => [c.id, 0]))
  const need = new Map(g.edges.map((e) => [e.id, 0]))
  const weight = new Map(g.edges.map((e) => [e.id, 0]))
  const held = new Map(g.edges.map((e) => [e.id, []]))
  const tally = (id, could, does) => {
    pot.set(id, pot.get(id) + could)
    act.set(id, act.get(id) + Math.min(could, does))
    top.set(id, Math.max(top.get(id), could))
  }
  const cross = (path, could, a, b) => {
    for (const { e } of path.steps) {
      need.set(e.id, Math.max(need.get(e.id), could))
      weight.set(e.id, weight.get(e.id) + could)
      if (e.speed < could) held.get(e.id).push({ a, b, could })
    }
  }

  for (let i = 0; i < clients.length; i++) {
    for (let j = i + 1; j < clients.length; j++) {
      const [a, b] = [clients[i].id, clients[j].id]
      const could = Math.min(cap.get(a), cap.get(b))
      if (!could) continue
      const path = findPath(g, a, b)
      tally(a, could, path ? path.speed : 0)
      tally(b, could, path ? path.speed : 0)
      if (path) cross(path, could, a, b)
    }
  }

  const lines = plan.nodes.filter(isLine)
  const exits = new Map()
  if (lines.length) {
    const best = Math.max(...lines.map((n) => n.wan.down))
    const behind = new Map()
    for (const c of clients) {
      const could = Math.min(cap.get(c.id), best)
      const path = internetPath(g, c.id)
      exits.set(c.id, path)
      tally(c.id, could, path && path.routed ? path.speed : 0)
      if (!path) continue
      cross(path, could, c.id, path.egress)
      const wan = g.nodes.get(path.egress).wan
      for (const { e } of path.steps) {
        if (!behind.has(e.id)) behind.set(e.id, { sum: 0, line: Math.max(wan.down, wan.up) })
        behind.get(e.id).sum += cap.get(c.id)
      }
    }
    // A shared cable also has to carry everybody's internet at once. A radio
    // does not get this: no port is fast enough to make air less shared.
    for (const [id, { sum, line }] of behind) {
      if (g.byId.get(id).type === 'wire') need.set(id, Math.max(need.get(id), Math.min(sum, line)))
    }
  }

  let score = null
  const weights = clients.reduce((s, c) => s + top.get(c.id), 0)
  if (weights) {
    score = clients.reduce((s, c) => s + (pot.get(c.id) ? (top.get(c.id) * act.get(c.id)) / pot.get(c.id) : 0), 0) / weights
  }

  // The same question for everyone at once, on the internet line alone.
  let rush = null
  if (lines.length && clients.length) {
    const real = simulate(g, 'down')
    const caps = new Map([['line', lines.reduce((s, n) => s + n.wan.down, 0)]])
    const flows = clients.map((c) => {
      const uses = [['line', 1]]
      if (cap.get(c.id)) { caps.set(c.id, cap.get(c.id)); uses.push([c.id, 1]) }
      const air = !g.attach.get(c.id).some((l) => l.e.type === 'wire') && g.attach.get(c.id).find((l) => l.e.type === 'air')
      if (air) { caps.set(air.e.radio, 1); uses.push([air.e.radio, 1 / air.e.speed]) }
      return { id: c.id, uses: cap.get(c.id) ? uses : [] }
    })
    const could = [...share(flows, caps).rate.values()].reduce((s, r) => s + r, 0)
    rush = { total: real.total, could, sim: real }
    if (score !== null && could) score = 0.85 * score + 0.15 * Math.min(1, real.total / could)
  }

  return { plan, g, clients, cap, pot, act, need, weight, held, lines, exits, rush, score }
}

/*
 * What the optimiser climbs. The score alone has flat spots: with three slow
 * uplinks in a row, fixing the first changes nothing until the other two are
 * fixed. So each cable's own shortfall counts too, but only to break a tie.
 */
function objective(info) {
  let sum = 0
  let n = 0
  for (const e of info.g.edges) {
    const want = info.need.get(e.id)
    if (!want) continue
    sum += Math.min(1, e.speed / want)
    n++
  }
  return (info.score || 0) + (n ? 0.001 * (sum / n) : 0)
}

/** 0..100, or null. Rounded down, so 100 is only ever said when it is true. */
const percent = (score) => (score === null ? null : Math.floor(score * 100 + 1e-6))

/* --- better wiring --------------------------------------------------------- */

/** The free port to use for a given speed: the slowest that will do, else the fastest. */
function pickPort(node, used, speed) {
  const free = node.ports.filter((p) => !used.has(keyOf(node.id, p.id)))
  const enough = free.filter((p) => p.speed >= speed)
  const pool = enough.length ? enough : free
  if (!pool.length) return null
  const target = (enough.length ? Math.min : Math.max)(...pool.map((p) => p.speed))
  return pool.find((p) => p.speed === target)
}

/**
 * Deal the ports out again, leaving every cable between the same two boxes.
 *
 * The neediest cable chooses first, and takes the slowest port that is enough
 * at each end, so a 10G port is never spent on a printer -- or on one end of a
 * cable whose other end could not keep up.
 */
function dealPorts(plan, info) {
  const next = clonePlan(plan)
  const used = new Map()
  const order = [...next.links].sort(
    (x, y) => info.need.get(y.id) - info.need.get(x.id) || info.weight.get(y.id) - info.weight.get(x.id),
  )
  for (const l of order) {
    const a = nodeOf(next, l.a[0])
    const b = nodeOf(next, l.b[0])
    const most = (n) => Math.max(...n.ports.filter((p) => !used.has(keyOf(n.id, p.id))).map((p) => p.speed))
    const want = Math.min(info.need.get(l.id) || SPEEDS[0], most(a), most(b))
    for (const end of ['a', 'b']) {
      const node = end === 'a' ? a : b
      const now = portOf(node, l[end][1])
      const pick = pickPort(node, used, want)
      // Same speed is the same port as far as anyone cares: leave it plugged in.
      const stay = now && now.speed === pick.speed && !used.has(keyOf(node.id, now.id))
      l[end] = [node.id, (stay ? now : pick).id]
      used.set(keyOf(...l[end]), l)
    }
  }
  return next
}

/** Trade two ports on one node, whatever is or is not plugged into them. */
function swapPorts(plan, nodeId, p, q) {
  const next = clonePlan(plan)
  for (const l of next.links) {
    for (const end of ['a', 'b']) {
      if (l[end][0] !== nodeId) continue
      if (l[end][1] === p) l[end] = [nodeId, q]
      else if (l[end][1] === q) l[end] = [nodeId, p]
    }
  }
  return next
}

/** How many plans a search may try: analysing a big one costs more. */
const budgetFor = (plan) => {
  const n = plan.nodes.filter(isClient).length
  return Math.max(30, Math.min(400, Math.floor(60000 / (n * n + 1))))
}

/** The best use of the ports for the cables there are. Never worse than `plan`. */
function betterPorts(plan) {
  const before = objective(analyse(plan))
  let best = plan
  let value = before
  let tries = budgetFor(plan)
  const consider = (candidate, floor) => {
    tries--
    const v = objective(analyse(candidate))
    if (v > floor) { best = candidate; value = v; return true }
    return false
  }

  let dealt = plan
  for (let i = 0; i < 3; i++) {
    dealt = dealPorts(dealt, analyse(dealt))
    consider(dealt, value + 1e-9)
  }

  // Then try trading ports of different speeds, one pair at a time.
  for (let again = true; again && tries > 0; ) {
    again = false
    for (const n of plan.nodes) {
      const tried = new Set()
      for (let i = 0; i < n.ports.length && tries > 0; i++) {
        for (let j = i + 1; j < n.ports.length && tries > 0; j++) {
          const [p, q] = [n.ports[i], n.ports[j]]
          if (p.speed === q.speed) continue
          const used = occupancy(best)
          const lp = used.get(keyOf(n.id, p.id))
          const lq = used.get(keyOf(n.id, q.id))
          if (!lp && !lq) continue
          const kind = `${lp ? lp.id : p.speed}|${lq ? lq.id : q.speed}`
          if (tried.has(kind)) continue
          tried.add(kind)
          if (consider(swapPorts(best, n.id, p.id, q.id), value + 1e-9)) again = true
        }
      }
    }
  }
  return best === plan ? plan : fewestMoves(plan, best)
}

/**
 * Put back everything that did not need to move. The shorter the list of
 * things to do behind the rack, the more likely somebody does them.
 */
function fewestMoves(from, to) {
  let best = to
  const floor = objective(analyse(to)) - 1e-9
  let count = movesBetween(from, to).length
  let tries = budgetFor(from)
  const original = new Map(from.links.map((l) => [l.id, l]))
  const consider = (candidate) => {
    const moves = movesBetween(from, candidate).length
    if (moves >= count || tries-- <= 0 || objective(analyse(candidate)) < floor) return false
    best = candidate
    count = moves
    return true
  }
  for (let again = true; again && tries > 0; ) {
    again = false
    for (const { id } of to.links) {
      const was = original.get(id)
      const now = best.links.find((l) => l.id === id)
      if (!was || !now) continue
      // The whole cable back where it was, if nothing else has its ports now.
      const used = occupancy(best)
      if ([was.a, was.b].every((end) => [undefined, now].includes(used.get(keyOf(...end))))) {
        if (consider({ ...best, links: best.links.map((l) => (l === now ? was : l)) })) { again = true; continue }
      }
      // Or one end of it, trading ports with whatever does.
      for (const end of [was.a, was.b]) {
        const here = [now.a, now.b].find((x) => x[0] === end[0])
        if (here && here[1] !== end[1] && consider(swapPorts(best, end[0], here[1], end[1]))) { again = true; break }
      }
    }
  }
  return best
}

/** Plug in whatever is not connected to anything, wherever it fits best. */
function connectLoose(plan) {
  const next = clonePlan(plan)
  const linked = new Set(next.links.flatMap((l) => [l.a[0], l.b[0]]))
  for (const w of next.airs) linked.add(w.client)
  const hosts = next.nodes.filter(forwards)
  for (const c of next.nodes.filter(isClient).sort((x, y) => topSpeed(y) - topSpeed(x))) {
    if (linked.has(c.id)) continue
    if (!plugInto(next, c, hosts)) {
      const w = bestNetwork(next, c)
      if (w.rate) next.airs.push({ id: newId(next, 'a'), client: c.id, node: w.node, network: w.network })
    }
  }
  return next
}

/** Cable a client to the host that gives it most. Changes `plan`; false if nothing is free. */
function plugInto(plan, client, hosts, reachOf = () => Infinity, keep = null, linkId = null) {
  const used = occupancy(plan)
  const want = topSpeed(client)
  let best = null
  for (const h of hosts) {
    const port = pickPort(h, used, want)
    if (!port) continue
    const speed = Math.min(want, port.speed, reachOf(h.id))
    const better = !best || speed > best.speed || (speed === best.speed && h.id === keep)
    if (better) best = { h, port, speed }
  }
  if (!best || !want) return false
  const own = pickPort(client, used, best.port.speed)
  if (!own) return false
  plan.links.push({ id: linkId || newId(plan, 'l'), a: [client.id, own.id], b: [best.h.id, best.port.id] })
  return true
}

/**
 * Wire the devices into a tree around `core`, then hang the clients off it.
 * The internet line goes straight onto the router, so that everyone's way out passes it.
 */
function rebuildAround(plan, core) {
  const next = { nodes: plan.nodes, links: [], airs: plan.airs.map((w) => ({ ...w })) }
  const devices = plan.nodes.filter((n) => !isClient(n))
  const between = (a, b) => plan.links.find((l) => (l.a[0] === a && l.b[0] === b) || (l.b[0] === a && l.a[0] === b))
  const router = devices.find(isRouter)

  const connect = (a, b, speed) => {
    const used = occupancy(next)
    const pa = pickPort(a, used, speed)
    const pb = pickPort(b, used, speed)
    if (!pa || !pb) return false
    const old = between(a.id, b.id)
    next.links.push({ id: old ? old.id : newId({ ...next, links: [...next.links, ...plan.links] }, 'l'), a: [a.id, pa.id], b: [b.id, pb.id] })
    return true
  }
  const fastest = (n) => {
    const used = occupancy(next)
    return n.ports.reduce((m, p) => (used.has(keyOf(n.id, p.id)) ? m : Math.max(m, p.speed)), 0)
  }

  if (router) {
    for (const d of devices.filter(isLine)) connect(d, router, Math.min(topSpeed(d), fastest(router)))
  }
  const inTree = [core]
  const depth = new Map([[core.id, 0]])
  const waiting = devices.filter((d) => d !== core && !(router && isLine(d)))
  while (waiting.length) {
    let best = null
    for (const t of inTree) {
      if (!forwards(t)) continue
      for (const d of waiting) {
        const speed = Math.min(fastest(t), fastest(d))
        if (!speed) continue
        const rank = [speed, forwards(d) ? 1 : 0, between(t.id, d.id) ? 1 : 0, -depth.get(t.id)]
        const i = best ? rank.findIndex((r, k) => r !== best.rank[k]) : 0
        if (!best || (i >= 0 && rank[i] > best.rank[i])) best = { t, d, speed, rank }
      }
    }
    if (!best) break
    connect(best.t, best.d, best.speed)
    depth.set(best.d.id, depth.get(best.t.id) + 1)
    inTree.push(best.d)
    waiting.splice(waiting.indexOf(best.d), 1)
  }

  const reach = compile({ ...next, airs: [] }).reach.get(core.id)
  const hosts = inTree.filter(forwards)
  const wired = new Set(plan.links.flatMap((l) => [l.a[0], l.b[0]]))
  const onAir = new Set(plan.airs.map((w) => w.client))
  const clients = plan.nodes.filter((c) => isClient(c) && c.ports.length && (wired.has(c.id) || !onAir.has(c.id)))
  clients.sort((x, y) => topSpeed(y) - topSpeed(x) || STORAGE_TYPES.includes(y.type) - STORAGE_TYPES.includes(x.type))
  for (const c of clients) {
    const old = plan.links.find((l) => l.a[0] === c.id || l.b[0] === c.id)
    const host = old && (old.a[0] === c.id ? old.b[0] : old.a[0])
    const id = old && !next.links.some((l) => l.id === old.id) ? old.id : newId({ ...next, links: [...next.links, ...plan.links] }, 'l')
    plugInto(next, c, hosts, (h) => (reach.has(h) ? reach.get(h).speed : 0), host, id)
  }
  return connectLoose(next)
}

/**
 * The best wiring this can find if any cable may go anywhere. Tries every
 * switch and router as the centre, then moves clients one at a time.
 * Wi-Fi clients stay on the network name they are on.
 */
function betterWiring(plan) {
  const start = connectLoose(plan)
  for (const w of start.airs) {
    const best = bestNetwork(start, nodeOf(start, w.client), networkOf(start, w).ssid)
    const now = airRate(nodeOf(start, w.client).gen, nodeOf(start, w.node).gen, networkOf(start, w).band)
    if (best.rate > now) { w.node = best.node; w.network = best.network }
  }
  let best = start
  let value = objective(analyse(start))
  let tries = budgetFor(plan)
  const consider = (candidate) => {
    tries--
    const dealt = dealPorts(candidate, analyse(candidate))
    for (const c of [candidate, dealt]) {
      const v = objective(analyse(c))
      if (v > value + 1e-9) { best = c; value = v }
    }
  }
  consider(start)
  for (const core of start.nodes.filter(forwards)) consider(rebuildAround(start, core))

  for (let last = -1; last < value && tries > 0; ) {
    last = value
    for (const c of start.nodes.filter(isClient)) {
      for (const h of start.nodes.filter(forwards)) {
        if (tries <= 0) break
        const mine = best.links.filter((l) => l.a[0] === c.id || l.b[0] === c.id)
        if (mine.length !== 1 || mine[0].a[0] === h.id || mine[0].b[0] === h.id) continue
        const candidate = clonePlan(best)
        candidate.links = candidate.links.filter((l) => l.id !== mine[0].id)
        if (plugInto(candidate, nodeOf(candidate, c.id), [h], undefined, null, mine[0].id)) consider(candidate)
      }
    }
  }
  const done = betterPorts(best)
  return objective(analyse(done)) > objective(analyse(plan)) + 1e-9 ? fewestMoves(plan, done) : plan
}

const portName = (plan, [nodeId, portId]) => {
  const node = nodeOf(plan, nodeId)
  return `port ${node.ports.findIndex((p) => p.id === portId) + 1} (${speedName(portOf(node, portId).speed)})`
}

/** What somebody has to do by hand to turn one plan into the other. */
function movesBetween(from, to) {
  const moves = []
  const name = (id) => nodeOf(to, id).name
  const old = new Map(from.links.map((l) => [l.id, l]))
  for (const l of to.links) {
    const was = old.get(l.id)
    old.delete(l.id)
    if (!was) {
      moves.push(`Plug ${name(l.a[0])} ${portName(to, l.a)} into ${name(l.b[0])} ${portName(to, l.b)}`)
      continue
    }
    // Either end may have been written first, so match them up by node.
    const ends = [[was.a, l.a, l.b], [was.b, l.b, l.a]]
    if (was.a[0] === l.b[0] || was.b[0] === l.a[0]) { ends[0] = [was.a, l.b, l.a]; ends[1] = [was.b, l.a, l.b] }
    for (const [a, b, other] of ends) {
      if (a[0] === b[0] && a[1] === b[1]) continue
      if (a[0] === b[0]) moves.push(`On ${name(a[0])}, move the ${name(other[0])} cable from ${portName(from, a)} to ${portName(to, b)}`)
      else moves.push(`Move the ${name(other[0])} cable from ${name(a[0])} to ${name(b[0])} ${portName(to, b)}`)
    }
  }
  for (const l of old.values()) moves.push(`Unplug the cable between ${name(l.a[0])} and ${name(l.b[0])}`)
  const airs = new Map(from.airs.map((w) => [w.client, w]))
  for (const w of to.airs) {
    const was = airs.get(w.client)
    if (was && was.node === w.node && was.network === w.network) continue
    moves.push(`Join ${name(w.client)} to ${networkOf(to, w).ssid} (${networkOf(to, w).band} GHz) on ${name(w.node)}`)
  }
  return moves
}

/* --- advice ---------------------------------------------------------------- */

const speedName = (mbps) => (mbps >= 1000 ? `${mbps / 1000}G` : `${mbps}M`)

/** A measured rate: three figures is as much as anyone believes. */
function rateName(mbps) {
  if (mbps >= 1000) return `${Number((mbps / 1000).toFixed(mbps >= 10000 ? 1 : 2))} Gbit/s`
  if (mbps >= 10) return `${Math.round(mbps)} Mbit/s`
  return `${Number(mbps.toFixed(1))} Mbit/s`
}

/** Give one slow cable better ports, trading with a cable that needs them less. */
function fixCable(info, edgeId) {
  let plan = info.plan
  const link = plan.links.find((l) => l.id === edgeId)
  const want = info.need.get(edgeId)
  const used = occupancy(plan)
  for (const [nodeId, portId] of [link.a, link.b]) {
    const node = nodeOf(plan, nodeId)
    const now = portOf(node, portId)
    if (now.speed >= want) continue
    const options = node.ports.filter((p) => {
      if (p.speed <= now.speed) return false
      const other = used.get(keyOf(nodeId, p.id))
      return !other || info.need.get(other.id) < Math.min(want, p.speed)
    })
    if (!options.length) continue
    const enough = options.filter((p) => p.speed >= want)
    const pool = enough.length ? enough : options
    const speed = (enough.length ? Math.min : Math.max)(...pool.map((p) => p.speed))
    const pick = pool.filter((p) => p.speed === speed).sort((p, q) => used.has(keyOf(nodeId, p.id)) - used.has(keyOf(nodeId, q.id)))[0]
    plan = swapPorts(plan, nodeId, portId, pick.id)
  }
  if (plan === info.plan) return null
  const after = analyse(plan)
  if (after.g.byId.get(edgeId).speed <= info.g.byId.get(edgeId).speed) return null
  return objective(after) > objective(info) - 1e-9 ? plan : null
}

/** The score if this cable's ports were as fast as it needs: what an upgrade buys. */
function withUpgrade(info, edgeId) {
  const plan = clonePlan(info.plan)
  const link = plan.links.find((l) => l.id === edgeId)
  const want = SPEEDS.find((s) => s >= info.need.get(edgeId)) || SPEEDS.at(-1)
  const buys = []
  for (const [nodeId, portId] of [link.a, link.b]) {
    const port = portOf(nodeOf(plan, nodeId), portId)
    if (port.speed >= want) continue
    port.speed = want
    buys.push(nodeOf(plan, nodeId).name)
  }
  return { want, buys, score: analyse(plan).score }
}

/**
 * The tips, worst first. `fix` is a plan, ready to be adopted, or absent when
 * no amount of moving cables about would help.
 */
function advise(info) {
  const { plan, g } = info
  const tips = []
  const name = (id) => g.nodes.get(id).name
  const list = (names) => (names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(names.length === 2 ? ' and ' : ', '))
  const add = (level, title, text, extra = {}) => tips.push({ level, title, text, nodes: [], ...extra })
  const devices = plan.nodes.filter((n) => n.kind === 'device')

  const loose = info.clients.filter((c) => !g.attach.get(c.id).length)
  if (loose.length) {
    const fixed = connectLoose(plan)
    const can = fixed.links.length + fixed.airs.length > plan.links.length + plan.airs.length
    add('error', `${list(loose.map((c) => c.name))} ${loose.length === 1 ? 'is' : 'are'} not connected`,
      'Drag a cable from a port, or the Wi-Fi badge onto a network.',
      { nodes: loose.map((c) => c.id), fix: can ? fixed : undefined, fixLabel: 'Plug in' })
  }

  const cabled = new Set(plan.links.flatMap((l) => [l.a[0], l.b[0]]))
  for (const d of devices) {
    if (devices.length < 2 || cabled.has(d.id)) continue
    add('warn', `${d.name} is not plugged into anything`, 'Drag a cable from one of its ports to another device.', { nodes: [d.id] })
  }
  for (const line of info.lines) {
    if (devices.length && !cabled.has(line.id)) add('warn', `${line.name} is not plugged into anything`, 'Drag a cable from its port to your router.', { nodes: [line.id] })
  }

  if (info.clients.length && devices.length && !info.lines.length) {
    add('warn', 'There is no internet here', 'Drag in an internet line and plug your router into it.')
  }
  const online = info.clients.filter((c) => g.attach.get(c.id).length)
  if (info.lines.length) {
    const noRouter = online.filter((c) => info.exits.get(c.id) && !info.exits.get(c.id).routed)
    if (noRouter.length) {
      add('error', 'There is no router on the way out',
        `${list(noRouter.map((c) => c.name))} can reach the internet line, but it takes a router to get out through it. Put one between them.`,
        { nodes: info.lines.map((n) => n.id) })
    }
    const cutOff = online.filter((c) => !info.exits.get(c.id))
    if (cutOff.length) {
      add('error', `No way to the internet for ${list(cutOff.map((c) => c.name))}`, 'The devices in between are not joined up. Run a cable between them.', { nodes: cutOff.map((c) => c.id) })
    }
    const detour = online.map((c) => info.exits.get(c.id)).find((p) => p && p.detour)
    if (detour) {
      add('warn', `${name(detour.detour)} is off to one side`,
        'Internet traffic goes to the router and then back out over the same cables. Put the router between the internet line and everything else.',
        { nodes: [detour.detour] })
    }
    const double = online.map((c) => info.exits.get(c.id)).find((p) => p && p.nodes.filter((id) => isRouter(g.nodes.get(id))).length > 1)
    if (double) {
      const routers = [...new Set(double.nodes.filter((id) => isRouter(g.nodes.get(id))))]
      if (routers.length > 1) {
        add('info', 'Two routers in a row', `Traffic passes ${list(routers.map(name))}, so addresses get translated twice. It works, but games and calls can suffer. Untick Router on one of them.`, { nodes: routers })
      }
    }
  }

  for (const e of g.edges) {
    if (e.state === 'loop') {
      add('warn', `${name(e.u)} and ${name(e.v)} are joined twice`,
        'That makes a loop. Switches with spanning tree keep one path in reserve; switches without it fall over. This cable adds no speed.', { edge: e.id })
    } else if (e.state === 'nofwd') {
      add('error', `${name(e.at)} can only use one cable`, 'It is not a switch or a router, so it cannot pass traffic between cables. Tick Switch if it really is one.', { edge: e.id, nodes: [e.at] })
    }
  }

  // Slow cables. `need` already folds in the shared internet load.
  const slow = g.edges.filter((e) => e.type === 'wire' && e.state === 'active' && e.speed < info.need.get(e.id))
  slow.sort((x, y) => info.weight.get(y.id) - info.weight.get(x.id))
  for (const e of slow) {
    const want = info.need.get(e.id)
    const victims = info.held.get(e.id)
    const fastest = victims.reduce((m, v) => Math.max(m, v.could), 0)
    const pairs = victims.filter((v) => v.could === fastest)
    const toLine = pairs.length && isLine(g.nodes.get(pairs[0].b))
    let why = !pairs.length
      ? `Everyone behind it could pull ${speedName(want)} from the internet together.`
      : toLine
        ? `${name(pairs[0].a)} could get ${speedName(fastest)} from the internet.`
        : `${name(pairs[0].a)} and ${name(pairs[0].b)} could do ${speedName(fastest)}.`
    const fix = fixCable(info, e.id) || undefined
    if (!fix) {
      const up = withUpgrade(info, e.id)
      const gain = percent(up.score) - percent(info.score)
      why += ` No spare port is fast enough: it needs ${speedName(up.want)} on ${list(up.buys)}${gain > 0 ? `, worth +${gain}%` : ''}.`
    }
    add('warn', `${name(e.u)} to ${name(e.v)} is stuck at ${speedName(e.speed)}`, why, { edge: e.id, fix, fixLabel: 'Use a faster port' })
  }

  for (const w of plan.airs) {
    const client = nodeOf(plan, w.client)
    const network = networkOf(plan, w)
    const now = g.byId.get(w.id).speed
    const best = bestNetwork(plan, client, network.ssid)
    if (!now) {
      add('error', `${client.name} cannot hear ${network.ssid}`, `It has no ${network.band} GHz radio, or this device has none.`, { edge: w.id })
    } else if (best.rate > now) {
      const fix = clonePlan(plan)
      Object.assign(fix.airs.find((x) => x.id === w.id), { node: best.node, network: best.network })
      add('info', `${client.name} is on the slow band`, `${network.ssid} at ${networkOf(fix, fix.airs.find((x) => x.id === w.id)).band} GHz would give it ${speedName(best.rate)} rather than ${speedName(now)}.`, { edge: w.id, fix, fixLabel: 'Switch band' })
    }
  }
  for (const d of devices) {
    if (!d.roles.wifi) continue
    if (!d.networks.length) add('info', `${d.name} has no Wi-Fi networks`, 'Add one in its details.', { nodes: [d.id] })
    for (const band of BAND_IDS) {
      const same = d.networks.filter((w) => w.band === band)
      if (same.length < 2) continue
      add('info', `${list(same.map((w) => w.ssid))} share one radio`, `They are all ${band} GHz on ${d.name}, so they split its airtime. Extra names do not add speed.`, { nodes: [d.id] })
    }
  }

  const rank = { error: 0, warn: 1, info: 2 }
  return tips.sort((x, y) => rank[x.level] - rank[y.level])
}

/* --- the file -------------------------------------------------------------- */

const serialise = (plan) => `${JSON.stringify({ wireup: FORMAT, ...plan }, null, 1)}\n`

/**
 * Read a `.wireup` file. It may have been edited by hand, so every field is
 * checked and anything that points at nothing is dropped rather than carried
 * into code that assumes it resolves.
 */
function parsePlan(text) {
  let raw
  try { raw = JSON.parse(text) } catch { throw new Error('That is not a .wireup file.') }
  if (!raw || typeof raw !== 'object' || typeof raw.wireup !== 'number') throw new Error('That is not a .wireup file.')
  if (raw.wireup > FORMAT) throw new Error('That plan was made by a newer WireupCafe.')

  const arr = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : [])
  const str = (v, fallback, max = 40) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : fallback)
  const num = (v, fallback, lo, hi) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback)
  const ids = new Set()
  const id = (v) => {
    if (typeof v !== 'string' || !/^[\w-]{1,24}$/.test(v) || ids.has(v)) return null
    ids.add(v)
    return v
  }
  const unique = (list) => list.filter((x, i) => typeof x.id === 'string' && /^[\w-]{1,24}$/.test(x.id) && list.findIndex((y) => y.id === x.id) === i)

  const plan = emptyPlan()
  for (const n of arr(raw.nodes).slice(0, MAX_NODES)) {
    const nodeId = id(n.id)
    if (!nodeId) continue
    const ports = unique(arr(n.ports)).filter((p) => SPEEDS.includes(p.speed)).slice(0, MAX_PORTS).map((p) => ({ id: p.id, speed: p.speed }))
    const base = { id: nodeId, kind: n.kind, name: str(n.name, 'Unnamed'), x: num(n.x, 0, -1e5, 1e5), y: num(n.y, 0, -1e5, 1e5), ports }
    if (n.kind === 'client') {
      plan.nodes.push({ ...base, type: CLIENT_TYPES.includes(n.type) ? n.type : 'other', gen: GENS.includes(n.gen) ? n.gen : null })
    } else if (n.kind === 'line') {
      const wan = n.wan && typeof n.wan === 'object' ? n.wan : {}
      plan.nodes.push({
        ...base, ports: ports.length ? ports.slice(0, 1) : [{ id: 'p1', speed: 1000 }],
        wan: { down: num(wan.down, 1000, 1, 1e6), up: num(wan.up, 1000, 1, 1e6) },
      })
    } else if (n.kind === 'device') {
      const roles = {}
      for (const r of ROLES) roles[r] = Boolean(n.roles && n.roles[r])
      plan.nodes.push({
        ...base, roles, gen: GENS.includes(n.gen) ? n.gen : '6',
        networks: unique(arr(n.networks)).slice(0, 16).map((w) => ({ id: w.id, ssid: str(w.ssid, 'Wi-Fi', 32), band: BAND_IDS.includes(w.band) ? w.band : '5' })),
      })
    }
  }
  const used = new Set()
  const end = (v) => {
    if (!Array.isArray(v)) return null
    const node = nodeOf(plan, v[0])
    return node && portOf(node, v[1]) && !used.has(keyOf(v[0], v[1])) ? [v[0], v[1]] : null
  }
  for (const l of arr(raw.links)) {
    const [a, b] = [end(l.a), end(l.b)]
    const linkId = a && b && a[0] !== b[0] && id(l.id)
    if (!linkId) continue
    used.add(keyOf(...a)).add(keyOf(...b))
    plan.links.push({ id: linkId, a, b })
  }
  for (const w of arr(raw.airs)) {
    const c = nodeOf(plan, w.client)
    const d = nodeOf(plan, w.node)
    if (!c || !isClient(c) || !c.gen || !d || d.kind !== 'device' || !d.roles.wifi) continue
    if (!d.networks.some((x) => x.id === w.network) || plan.airs.some((x) => x.client === c.id)) continue
    const airId = id(w.id)
    if (airId) plan.airs.push({ id: airId, client: c.id, node: d.id, network: w.network })
  }
  return plan
}

/** A small cafe, wired by somebody in a hurry. Every fault in it can be fixed. */
function examplePlan() {
  const plan = emptyPlan()
  const add = (id, spec) => plan.nodes.push(makeNode(id, spec))
  add('line', { name: 'Internet line', ports: [[1, 2500]], wan: [2500, 1000] })
  add('router', { name: 'Counter router', roles: ['router', 'switch'], ports: [[4, 1000], [2, 2500]] })
  add('studio', { name: 'Studio switch', roles: ['switch'], ports: [[4, 2500], [2, 10000]] })
  add('office', { name: 'Back office switch', roles: ['switch'], ports: [[8, 1000], [2, 10000]] })
  add('ap', { name: 'Ceiling Wi-Fi', roles: ['wifi'], gen: '6', ports: [[1, 2500]], networks: [['Cafe Guest', '2.4'], ['Cafe Guest', '5'], ['Staff', '5']] })
  add('nas', { name: 'NAS', type: 'nas', ports: [[1, 10000]] })
  add('till', { name: 'Till', type: 'till', ports: [[1, 1000]] })
  add('printer', { name: 'Printer', type: 'printer', ports: [[1, 100]] })
  add('edit', { name: 'Video editor', type: 'desktop', ports: [[1, 1000], [1, 10000]] })
  add('tv', { name: 'Menu screen', type: 'tv', ports: [[1, 1000]], gen: '5' })
  add('laptop', { name: 'Laptop', type: 'laptop', ports: [], gen: '6' })
  add('phone', { name: 'Phone', type: 'phone', gen: '7' })
  add('tablet', { name: 'Tablet', type: 'tablet', gen: '5' })
  const wire = (id, a, pa, b, pb) => plan.links.push({ id, a: [a, `p${pa}`], b: [b, `p${pb}`] })
  wire('l1', 'line', 1, 'router', 1)
  wire('l2', 'router', 2, 'studio', 1)
  wire('l3', 'studio', 2, 'office', 1)
  wire('l4', 'ap', 1, 'studio', 3)
  wire('l5', 'nas', 1, 'office', 2)
  wire('l6', 'till', 1, 'office', 9)
  wire('l7', 'printer', 1, 'office', 3)
  wire('l8', 'edit', 1, 'studio', 4)
  wire('l9', 'tv', 1, 'studio', 5)
  plan.airs.push({ id: 'a1', client: 'laptop', node: 'ap', network: 'w3' })
  plan.airs.push({ id: 'a2', client: 'phone', node: 'ap', network: 'w1' })
  plan.airs.push({ id: 'a3', client: 'tablet', node: 'ap', network: 'w2' })
  return tidy(plan)
}

/* --- where things are drawn ------------------------------------------------ *
 * Sizes are worked out rather than measured, so a cable can be aimed at a port
 * that is not on the page yet, and all of this runs without a browser.
 */
const JACK = { w: 26, h: 19, dx: 29, dy: 23 }
const CLIENT_W = 108
const CHIP_H = 20
const textW = (s, px = 6.6) => Math.ceil(String(s).length * px)

/** How far a port on the left or right sticks out: nearly all of it, clear of what is on the card. */
const SIDE_OUT = 21
/** No port anywhere but on its usual edge. */
const AT_HOME = { over: [], left: [], right: [] }

/**
 * The size of a card, and where everything on it goes.
 *
 * A device has its ports along the bottom and a client along the top. `sides`
 * lists the ports that go somewhere else, in order: `over` on the opposite
 * edge, `left` and `right` down the sides. See `sidesOf`. It moves ports about
 * but never changes the size, or a card would twitch as it is dragged past its
 * neighbours. Ports an edge has no room for stay on the usual one.
 */
function shapeOf(node, sides = AT_HOME) {
  const jacks = new Map()
  const beside = (h, inset = 0) => {
    const room = Math.max(1, Math.floor((h + 4) / JACK.dy))
    const [left, right] = [sides.left.slice(0, room), sides.right.slice(0, room)]
    return {
      ids: [...left, ...right],
      place: (w) => {
        placeColumn(jacks, left, inset - SIDE_OUT, h, 'left')
        placeColumn(jacks, right, w - inset + SIDE_OUT - JACK.w, h, 'right')
      },
    }
  }
  if (isClient(node)) {
    const rows = Math.ceil(node.ports.length / 3)
    const top = rows ? 14 + (rows - 1) * JACK.dy : 6
    const h = top + 38 + 18 + (node.gen ? 24 : 4)
    const badge = node.gen ? { x: 9, y: top + 56, w: CLIENT_W - 18, h: 18 } : null
    const side = beside(h)
    const over = sides.over.slice(0, 3)
    placeRows(jacks, node.ports.map((p) => p.id).filter((id) => !over.includes(id) && !side.ids.includes(id)), 3, CLIENT_W, -9, 'up')
    placeRows(jacks, over, 3, CLIENT_W, h - 5, 'down')
    side.place(CLIENT_W)
    return { w: CLIENT_W, h, jacks, icon: { x: CLIENT_W / 2 - 17, y: top + 2, size: 34 }, label: top + 50, badge }
  }
  if (isLine(node)) {
    const w = Math.max(184, textW(node.name, 7.2) + 70)
    const side = beside(82 + 38, 4)
    for (const p of node.ports) if (!side.ids.includes(p.id)) jacks.set(p.id, { x: (w - JACK.w) / 2, y: 73, side: 'down', deep: 0 })
    // Level with the widest part of the cloud, which is below its middle.
    side.place(w)
    return { w, h: 82, jacks, chips: [] }
  }
  const n = node.ports.length
  const cols = n <= 10 ? n : n <= 24 ? Math.ceil(n / 2) : 16
  const rows = n ? Math.ceil(n / cols) : 0
  const w = Math.max(190, cols * JACK.dx + 15, textW(node.name, 7.2) + 112)
  const chips = []
  let y = 38
  if (node.roles.wifi) {
    let x = 9
    for (const net of node.networks) {
      const cw = Math.min(w - 18, textW(`${net.ssid} ${net.band}G`) + 30)
      if (x > 9 && x + cw > w - 9) { x = 9; y += CHIP_H + 4 }
      chips.push({ id: net.id, x, y, w: cw })
      x += cw + 5
    }
    if (chips.length) y += CHIP_H + 8
  }
  const h = y + (rows ? rows * JACK.dy - 8 : 4)
  const side = beside(h)
  const over = sides.over.slice(0, Math.floor((w - 12) / JACK.dx))
  const under = node.ports.map((p) => p.id).filter((id) => !over.includes(id) && !side.ids.includes(id))
  // The last row hangs over the bottom edge, where the cables come out, and
  // the flipped ones stick out of the top far enough to miss the name.
  placeRows(jacks, under, cols, w, h - 13 - (Math.ceil(under.length / cols) - 1) * JACK.dy, 'down')
  placeRows(jacks, over, over.length, w, -14, 'up')
  side.place(w)
  return { w, h, jacks, chips }
}

/**
 * Ports in rows, each row in the middle of the card. `side` is the way their
 * cables leave, and `deep` how many rows of ports a cable passes on its way out.
 */
function placeRows(jacks, ids, cols, w, y, side) {
  const last = Math.ceil(ids.length / cols) - 1
  ids.forEach((id, i) => {
    const row = Math.floor(i / cols)
    const inRow = Math.min(cols, ids.length - row * cols)
    jacks.set(id, { x: (w - (inRow * JACK.dx - 3)) / 2 + (i % cols) * JACK.dx, y: y + row * JACK.dy, side, deep: side === 'up' ? row : last - row })
  })
}

/** Ports one under another, in the middle of a side. */
function placeColumn(jacks, ids, x, h, side) {
  ids.forEach((id, i) => jacks.set(id, { x, y: (h - ids.length * JACK.dy + JACK.dy - JACK.h) / 2 + i * JACK.dy, side, deep: 0 }))
}

const boxOf = (node) => { const { w, h } = shapeOf(node); return { x: node.x, y: node.y, w, h } }

/** How far apart two cards side by side have to be for a cable to fit between their ports. */
const SIDE_GAP = 2 * SIDE_OUT + 14

/**
 * Which way one box is from another: `up` or `down` when it is wholly above or
 * below, give or take a port, `left` or `right` when it is beside, and null
 * when the two are too close together to say.
 */
function sideToward(from, to) {
  if (to.y + to.h < from.y + 10) return 'up'
  if (from.y + from.h < to.y + 10) return 'down'
  if (to.x + to.w + SIDE_GAP <= from.x) return 'left'
  if (from.x + from.w + SIDE_GAP <= to.x) return 'right'
  return null
}

/**
 * Which ports are not on the usual edge of their card, by node. A port goes on
 * the edge that faces what its cable leads to, and each edge is in the order of
 * what it leads to, so that cables side by side do not cross. An internet line
 * never has its port on top, because nothing is meant to be above it.
 */
function sidesOf(plan) {
  const boxes = new Map(plan.nodes.map((n) => [n.id, boxOf(n)]))
  const out = new Map()
  const found = new Map(plan.nodes.map((n) => [n.id, { over: [], left: [], right: [] }]))
  for (const n of plan.nodes) out.set(n.id, isLine(n) ? null : isClient(n) ? 'down' : 'up')
  for (const l of plan.links) {
    for (const [mine, theirs] of [[l.a, l.b], [l.b, l.a]]) {
      const other = boxes.get(theirs[0])
      const way = sideToward(boxes.get(mine[0]), other)
      const edge = way && way === out.get(mine[0]) ? 'over' : way === 'left' || way === 'right' ? way : null
      if (edge) found.get(mine[0])[edge].push({ port: mine[1], at: edge === 'over' ? other.x + other.w / 2 : other.y + other.h / 2 })
    }
  }
  const inOrder = (list) => list.sort((a, b) => a.at - b.at).map((f) => f.port)
  return new Map([...found].map(([id, s]) => [id, { over: inOrder(s.over), left: inOrder(s.left), right: inOrder(s.right) }]))
}

/**
 * Whether a port is drawn anywhere but on the usual edge of its card. Ask this
 * and not `sides`, which also lists the ports an edge turned out to have no
 * room for.
 */
function isMoved(node, portId, sides) {
  return shapeOf(node, sides).jacks.get(portId).side !== (isClient(node) ? 'up' : 'down')
}

/** The way a cable leaves each edge. */
const WAYS = { up: { dx: 0, dy: -1 }, down: { dx: 0, dy: 1 }, left: { dx: -1, dy: 0 }, right: { dx: 1, dy: 0 } }

/**
 * Where a cable meets a port, and which way it leaves. `nudge` is for square
 * cables: ports in rows above one another would otherwise share one line.
 */
function jackPoint(node, portId, sides) {
  const j = shapeOf(node, sides).jacks.get(portId)
  const { dx, dy } = WAYS[j.side]
  return { x: node.x + j.x + (JACK.w * (1 + dx)) / 2, y: node.y + j.y + (JACK.h * (1 + dy)) / 2, dx, dy, nudge: [0, 9, -9, 4][j.deep % 4] }
}

/** Where a Wi-Fi link leaves a network: under its name, or out of the side of the card beside it. */
function chipPoint(node, networkId, side) {
  const { w, chips } = shapeOf(node)
  const i = chips.findIndex((x) => x.id === networkId)
  const c = chips[i] || { x: 0, y: 0, w: 40 }
  if (side === 'left' || side === 'right') return { x: node.x + (side === 'left' ? 0 : w), y: node.y + c.y + CHIP_H / 2 + ((i % 3) - 1) * 6, ...WAYS[side] }
  return { x: node.x + c.x + c.w / 2, y: node.y + c.y + (side === 'up' ? 0 : CHIP_H), ...WAYS[side === 'up' ? 'up' : 'down'] }
}

/** A Wi-Fi link reaches a client at the edge of its card, clear of any ports. */
function airPoint(node, side) {
  const { h, badge } = shapeOf(node)
  if (side === 'left' || side === 'right') return { x: node.x + (side === 'left' ? 0 : CLIENT_W), y: node.y + badge.y + badge.h / 2, ...WAYS[side] }
  const down = side === 'down'
  return { x: node.x + (node.ports.length ? CLIENT_W - 12 : CLIENT_W / 2), y: node.y + (down ? h : 0), ...WAYS[down ? 'down' : 'up'] }
}

/** A cable hanging between two points: slack grows with the distance. */
function cablePath(a, b) {
  const sag = Math.max(26, Math.min(130, Math.hypot(b.x - a.x, b.y - a.y) * 0.38))
  const c = { x: a.x + a.dx * sag, y: a.y + a.dy * sag }
  const d = { x: b.x + b.dx * sag, y: b.y + b.dy * sag }
  const along = (t) => {
    const u = 1 - t
    const at = (k) => u * u * u * a[k] + 3 * u * u * t * c[k] + 3 * u * t * t * d[k] + t * t * t * b[k]
    return { x: at('x'), y: at('y') }
  }
  return { d: `M${a.x} ${a.y}C${c.x} ${c.y} ${d.x} ${d.y} ${b.x} ${b.y}`, along }
}

/* Square cables: how far one goes before it may turn, and how far apart two run. */
const STUB = 14
const LANE = 9

/** The corners of a path, without the points it runs straight through. Null if it doubles back on itself. */
function corners(pts) {
  const out = []
  for (const p of pts) {
    const q = out.at(-1)
    if (q && q.x === p.x && q.y === p.y) continue
    const o = out.at(-2)
    if (o && ((o.x === q.x && q.x === p.x) || (o.y === q.y && q.y === p.y))) {
      if ((q.x - o.x) * (p.x - q.x) + (q.y - o.y) * (p.y - q.y) < 0) return null
      out.pop()
    }
    out.push(p)
  }
  return out
}

/** Whether a level or upright stretch goes through a box. Along its edge does not count. */
const cuts = (p, q, b) =>
  Math.max(p.x, q.x) > b.x && Math.min(p.x, q.x) < b.x + b.w && Math.max(p.y, q.y) > b.y && Math.min(p.y, q.y) < b.y + b.h

/** What it costs to have two stretches where they are: a lot on top of each other, a little to cross. */
function clash(p, q, r, s) {
  const x = Math.min(Math.max(p.x, q.x), Math.max(r.x, s.x)) - Math.max(Math.min(p.x, q.x), Math.min(r.x, s.x))
  const y = Math.min(Math.max(p.y, q.y), Math.max(r.y, s.y)) - Math.max(Math.min(p.y, q.y), Math.min(r.y, s.y))
  const level = p.y === q.y
  if (level !== (r.y === s.y)) return x >= 0 && y >= 0 ? 25 : 0
  // Side by side, the shorter way between them comes out as minus the distance.
  const [run, gap] = level ? [x, -y] : [y, -x]
  return run > 0 && gap < LANE - 2 ? 120 + 2 * run : 0
}

/**
 * Square cables: level and upright stretches only, with 90 degree corners.
 *
 * `wires` are { id, a, b }, where each end is a point with the way it leaves
 * and the `box` it is on. Every wire tries a number of routes and takes the one
 * that is cheapest: short, few corners, around the cards in `boxes`, and not on
 * top of a wire that is there already. `kept` are the corners of wires that
 * stay put. The shortest go first, as they have the least choice. Returns the
 * corners of each by id.
 */
function routeSquare(wires, boxes = [], kept = []) {
  const laid = []
  const lay = (pts) => { for (let i = 1; i < pts.length; i++) laid.push([pts[i - 1], pts[i]]) }
  kept.forEach(lay)
  const out = new Map()
  const reach = ({ a, b }) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y)
  for (const wire of [...wires].sort((x, y) => reach(x) - reach(y))) {
    const pts = routeOne(wire, boxes, laid)
    out.set(wire.id, pts)
    lay(pts)
  }
  return out
}

function routeOne(wire, boxes, laid) {
  let [a, b] = [wire.a, wire.b].map((p) => ({ ...p, x: p.x + (p.nudge || 0) }))
  // Two ports that nearly face each other get one straight cable, not a kink.
  for (const [k, way] of [['x', 'dy'], ['y', 'dx']]) {
    if (a[way] * b[way] < 0 && a[k] !== b[k] && Math.abs(a[k] - b[k]) <= 8) {
      const mid = (a[k] + b[k]) / 2
      a = { ...a, [k]: mid }
      b = { ...b, [k]: mid }
    }
  }
  /** The first place it may turn: clear of its own card, and further out for `k`. */
  const exit = (p, k = 0) => {
    const box = p.box || { x: p.x, y: p.y, w: 0, h: 0 }
    const go = STUB + k * LANE
    if (p.dy) return { x: p.x, y: p.dy > 0 ? Math.max(p.y, box.y + box.h) + go : Math.min(p.y, box.y) - go }
    if (p.dx) return { x: p.dx > 0 ? Math.max(p.x, box.x + box.w) + go : Math.min(p.x, box.x) - go, y: p.y }
    return { x: p.x, y: p.y }
  }
  const [a0, b0] = [exit(a), exit(b)]

  let best = null
  let least = Infinity
  const routes = []
  /** Routes over a channel at `c`: level (k is `y`) or upright (k is `x`). */
  const through = (k, channels, depth) => {
    const way = k === 'y' ? 'dx' : 'dy'
    const mid = (a0[k] + b0[k]) / 2
    // Only an end that sets off along the channel has a choice of how far out to turn.
    const turns = (p) => Array.from({ length: p[way] ? depth : 1 }, (_, i) => exit(p, i))
    for (const p of turns(a)) {
      for (const q of turns(b)) {
        for (const c of channels) {
          const pts = corners([a, p, { ...p, [k]: c }, { ...q, [k]: c }, q, b].map(({ x, y }) => ({ x, y })))
          if (!pts) continue
          let cost = pts.length * 12 + Math.abs(c - mid) * 0.1
          for (let i = 1; i < pts.length; i++) cost += Math.abs(pts[i].x - pts[i - 1].x) + Math.abs(pts[i].y - pts[i - 1].y)
          if (cost < least) routes.push({ pts, cost })
        }
      }
    }
  }
  const spread = (v, n) => Array.from({ length: 2 * n + 1 }, (_, i) => v + (i - n) * LANE)
  const near = (k) => [...new Set([...spread((a0[k] + b0[k]) / 2, 4), a0[k], b0[k], a[k], b[k]])]
  /** Through the gaps beside every card that could be in the way. */
  const around = (k) => {
    const size = k === 'x' ? 'w' : 'h'
    const [x0, x1] = [Math.min(a0.x, b0.x) - 60, Math.max(a0.x, b0.x) + 60]
    const [y0, y1] = [Math.min(a0.y, b0.y) - 60, Math.max(a0.y, b0.y) + 60]
    const gaps = boxes.filter((o) => o.x < x1 && o.x + o.w > x0 && o.y < y1 && o.y + o.h > y0)
      .flatMap((o) => [LANE, STUB, STUB + LANE].flatMap((gap) => [o[k] - gap, o[k] + o[size] + gap]))
    return [...new Set([...spread((a0[k] + b0[k]) / 2, 8), ...gaps])]
  }

  const pick = () => {
    routes.sort((x, y) => x.cost - y.cost)
    // Only what is near any of these routes can be in their way.
    const all = routes.flatMap((o) => o.pts)
    const span = (k) => all.reduce(([lo, hi], p) => [Math.min(lo, p[k]), Math.max(hi, p[k])], [Infinity, -Infinity])
    const [[x0, x1], [y0, y1]] = [span('x'), span('y')]
    const cards = boxes.filter((o) => o.x < x1 && o.x + o.w > x0 && o.y < y1 && o.y + o.h > y0)
    const others = laid.filter(([p, q]) => Math.min(p.x, q.x) < x1 + LANE && Math.max(p.x, q.x) > x0 - LANE && Math.min(p.y, q.y) < y1 + LANE && Math.max(p.y, q.y) > y0 - LANE)
    for (const { pts, cost } of routes) {
      if (cost >= least) break
      let sum = cost
      for (let i = 1; i < pts.length && sum < least; i++) {
        const [p, q] = [pts[i - 1], pts[i]]
        for (const o of cards) {
          // The stretch that comes out from behind its own card is fine there.
          if (cuts(p, q, o) && !((i === 1 && o === wire.a.box) || (i === pts.length - 1 && o === wire.b.box))) sum += 400
        }
        for (const [r, s] of others) {
          sum += clash(p, q, r, s)
          if (sum >= least) break
        }
      }
      if (sum < least) { least = sum; best = { pts, clean: sum - cost < 100 } }
    }
    routes.length = 0
  }
  through('y', near('y'), 2)
  through('x', near('x'), 2)
  pick()
  if (!best || !best.clean) {
    through('y', around('y'), 3)
    through('x', around('x'), 3)
    pick()
  }
  // Two ends on top of each other leave nothing to route.
  return best ? best.pts : [{ x: a.x, y: a.y }, { x: b.x, y: a.y }, { x: b.x, y: b.y }]
}

/** The same as `cablePath` gives, for a list of corners. */
function squarePath(pts) {
  const runs = pts.slice(1).map((p, i) => Math.abs(p.x - pts[i].x) + Math.abs(p.y - pts[i].y))
  const total = runs.reduce((sum, n) => sum + n, 0)
  const along = (t) => {
    let left = t * total
    for (let i = 0; i < runs.length; i++) {
      if (left <= runs[i] && runs[i]) {
        const f = left / runs[i]
        return { x: pts[i].x + (pts[i + 1].x - pts[i].x) * f, y: pts[i].y + (pts[i + 1].y - pts[i].y) * f }
      }
      left -= runs[i]
    }
    return { ...pts.at(-1) }
  }
  return { d: `M${pts.map((p) => `${p.x} ${p.y}`).join('L')}`, along }
}

/** Where on a cable its label goes: near the middle, clear of cards and other labels. */
function labelSpot(along, w, boxes) {
  const spots = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.18, 0.82].map(along)
  const clear = (p) => boxes.every((b) => p.x + w / 2 < b.x || p.x - w / 2 > b.x + b.w || p.y + 9 < b.y || p.y - 9 > b.y + b.h)
  return spots.find(clear) || spots[0]
}

/** The nearest place to a point where a card of this size covers nothing. */
function freeSpot(plan, size, x, y) {
  const boxes = plan.nodes.map((n) => ({ x: n.x, y: n.y, ...shapeOf(n) }))
  const clear = (cx, cy) => boxes.every((b) =>
    cx - size.w / 2 - 26 > b.x + b.w || cx + size.w / 2 + 26 < b.x || cy - size.h / 2 - 40 > b.y + b.h || cy + size.h / 2 + 40 < b.y)
  for (let r = 0; r < 4000; r += 40) {
    const turns = r ? 16 : 1
    for (let i = 0; i < turns; i++) {
      const a = Math.PI / 2 + (i * 2 * Math.PI) / turns
      const p = { x: x + r * Math.cos(a), y: y + r * Math.sin(a) }
      if (clear(p.x, p.y)) return p
    }
  }
  return { x, y }
}

/**
 * Space the plan out as a tree: internet lines along the top, the routers they
 * feed under them, and everything else below those.
 */
function tidy(plan) {
  const next = clonePlan(plan)
  const g = compile(next)
  const GAP_X = 34
  const GAP_Y = 96
  const placed = new Set()
  const owned = new Map(next.nodes.map((n) => [n.id, []]))
  for (const c of next.nodes.filter(isClient)) {
    const best = [...g.attach.get(c.id)].filter((l) => g.tree.has(l.to)).sort((x, y) => y.e.speed - x.e.speed)[0]
    if (best) owned.get(best.to).push({ c, e: best.e })
  }
  // Left to right in the order of the ports they hang from, so that cables
  // leaving the same switch do not cross.
  const slot = (node, edge) => {
    if (edge.type === 'air') return node.networks.findIndex((w) => w.id === next.airs.find((x) => x.id === edge.id).network)
    const l = next.links.find((x) => x.id === edge.id)
    return node.ports.findIndex((p) => p.id === (l.a[0] === node.id ? l.a : l.b)[1])
  }

  // Lays a device and everything below it out with its top left at 0,0.
  const block = (node) => {
    placed.add(node.id)
    const size = shapeOf(node)
    const below = []
    const hung = owned.get(node.id).map(({ c, e }) => ({ c, at: slot(node, e) })).sort((a, b) => a.at - b.at)
    const mine = hung.map((h) => h.c)
    if (mine.length) {
      mine.forEach((c) => placed.add(c.id))
      const cols = Math.min(6, mine.length)
      const items = []
      let y = 0
      for (let i = 0; i < mine.length; i += cols) {
        const row = mine.slice(i, i + cols)
        const shift = (i / cols) % 2 ? (CLIENT_W + 18) / 2 : 0
        row.forEach((c, k) => items.push({ node: c, x: shift + k * (CLIENT_W + 18), y }))
        y += Math.max(...row.map((c) => shapeOf(c).h)) + 44
      }
      below.push({ w: cols * (CLIENT_W + 18) - 18 + (mine.length > cols ? (CLIENT_W + 18) / 2 : 0), h: y - 44, items, at: hung.reduce((sum, h) => sum + h.at, 0) / hung.length })
    }
    for (const { e, to } of g.tree.get(node.id)) {
      if (!placed.has(to) && !isLine(nodeOf(next, to))) below.push({ ...block(nodeOf(next, to)), at: slot(node, e) })
    }
    below.sort((a, b) => a.at - b.at)
    const span = below.reduce((s, b) => s + b.w + GAP_X, -GAP_X)
    const w = Math.max(size.w, span)
    const items = [{ node, x: (w - size.w) / 2, y: 0 }]
    let x = (w - span) / 2
    for (const b of below) {
      for (const it of b.items) items.push({ node: it.node, x: it.x + x, y: it.y + size.h + GAP_Y })
      x += b.w + GAP_X
    }
    return { w, h: size.h + (below.length ? GAP_Y + Math.max(...below.map((b) => b.h)) : 0), items }
  }

  const lines = next.nodes.filter(isLine)
  const feeds = (n) => g.tree.get(n.id).some((t) => isLine(nodeOf(next, t.to)))
  const roots = next.nodes.filter((n) => n.kind === 'device')
  roots.sort((x, y) => (feeds(y) - feeds(x)) || (isRouter(y) - isRouter(x)) || (topSpeed(y) - topSpeed(x)))
  const first = lines.length ? shapeOf(lines[0]).h + GAP_Y : 0
  let left = 0
  let bottom = 0
  for (const r of roots) {
    if (placed.has(r.id)) continue
    const b = block(r)
    for (const it of b.items) { it.node.x = Math.round(left + it.x); it.node.y = Math.round(first + it.y) }
    left += b.w + 70
    bottom = Math.max(bottom, first + b.h)
  }
  // Each line over the middle of what it feeds, and the idle ones at the end.
  const aims = lines.map((line) => {
    const [fed] = g.tree.get(line.id)
    const under = fed && nodeOf(next, fed.to)
    return { line, x: under ? under.x + (shapeOf(under).w - shapeOf(line).w) / 2 : Infinity }
  })
  let edge = -Infinity
  for (const { line, x } of aims.sort((a, b) => (a.x === b.x ? 0 : a.x - b.x))) {
    placed.add(line.id)
    const at = x === Infinity ? Math.max(edge, 0) : Math.max(edge, x)
    line.x = Math.round(at)
    line.y = 0
    edge = line.x + shapeOf(line).w + GAP_X
  }
  bottom = Math.max(bottom, first)
  next.nodes.filter((n) => !placed.has(n.id)).forEach((n, i) => {
    n.x = (i % 8) * (CLIENT_W + 22)
    n.y = bottom + 70 + Math.floor(i / 8) * 150
  })
  return next
}

/* ===== engine:end ===== */

/* --- palette and artwork --------------------------------------------------- */

/* By name, so that what is drawn follows the theme: index.html has both sets. */
const COLOURS = Object.fromEntries(SPEEDS.map((s) => [s, `var(--w-${s})`]))
const BAD = 'var(--w-bad)'
/** Wi-Fi rates fall between the port speeds, so a colour is for "up to" one. */
const colourOf = (mbps) => COLOURS[SPEEDS.find((s) => mbps <= s) || SPEEDS.at(-1)]

const DRAFT = 'draft.json'
const EXT = '.wireup'
const UNDO_DEPTH = 100
const TYPE_NAMES = {
  nas: 'NAS', server: 'Server', desktop: 'Desktop', laptop: 'Laptop', phone: 'Phone', tablet: 'Tablet', tv: 'TV',
  console: 'Console', printer: 'Printer', camera: 'Camera', till: 'Till', other: 'Something else',
}
const ROLE_NAMES = {
  switch: ['Switch', 'Passes traffic between its ports'],
  router: ['Router', 'Gets everyone out through the internet line'],
  wifi: ['Wi-Fi', 'Clients can join it over the air'],
}

const GEAR = [
  { name: 'Internet line', note: '1G plan', ports: [[1, 2500]], wan: [1000, 1000] },
  { name: 'Home router', note: 'with Wi-Fi', roles: ROLES, gen: '6', ports: [[4, 1000], [1, 2500]], networks: [['Home', '2.4'], ['Home', '5']] },
  { name: 'Router', note: '4×1G 2×2.5G', roles: ['router', 'switch'], ports: [[4, 1000], [2, 2500]] },
  { name: 'Switch', note: '8×1G', roles: ['switch'], ports: [[8, 1000]] },
  { name: 'Fast switch', note: '4×2.5G 2×10G', roles: ['switch'], ports: [[4, 2500], [2, 10000]] },
  { name: 'Rack switch', note: '24×1G 4×10G', roles: ['switch'], ports: [[24, 1000], [4, 10000]] },
  { name: 'Core switch', note: '10, 25, 100G', roles: ['switch'], ports: [[8, 10000], [4, 25000], [2, 100000]] },
  { name: 'Access point', note: 'Wi-Fi 7', roles: ['wifi'], gen: '7', ports: [[1, 2500]], networks: [['Home', '5'], ['Home', '6']] },
]
const CLIENTS = [
  { name: 'NAS', type: 'nas', ports: [[1, 10000]] },
  { name: 'Server', type: 'server', ports: [[1, 25000]] },
  { name: 'Desktop', type: 'desktop', ports: [[1, 2500]] },
  { name: 'Laptop', type: 'laptop', ports: [[1, 1000]], gen: '6' },
  { name: 'Phone', type: 'phone', gen: '7' },
  { name: 'Tablet', type: 'tablet', gen: '6' },
  { name: 'TV', type: 'tv', ports: [[1, 100]], gen: '5' },
  { name: 'Console', type: 'console', ports: [[1, 1000]], gen: '6' },
  { name: 'Printer', type: 'printer', ports: [[1, 100]], gen: '4' },
  { name: 'Camera', type: 'camera', ports: [[1, 100]], gen: '4' },
]

/* Original artwork on a 24-unit grid, like the desktop's own icons. */
const INK = 'stroke="var(--w-ink)" stroke-width="1.3" stroke-linejoin="round"'
const ART = {
  nas: `<rect x="5" y="3" width="14" height="18" rx="1.5" fill="#b9c2cc" ${INK}/><path d="M7.5 6h9v3.4h-9zM7.5 11h9v3.4h-9z" fill="#4c5a68"/><circle cx="8.6" cy="18" r="1" fill="#37b24d"/><circle cx="11.6" cy="18" r="1" fill="#ffc900"/>`,
  server: `<path d="M3 4h18v5H3zM3 10h18v5H3zM3 16h18v5H3z" fill="#8f9aa6" ${INK}/><path d="M5.5 6.5h6M5.5 12.5h6M5.5 18.5h6" stroke="#2c333a" stroke-width="1.4"/><circle cx="18" cy="6.5" r="1" fill="#69db7c"/><circle cx="18" cy="12.5" r="1" fill="#69db7c"/><circle cx="18" cy="18.5" r="1" fill="#ffc900"/>`,
  desktop: `<rect x="2.5" y="3.5" width="19" height="13" rx="1.2" fill="#cfd6dd" ${INK}/><path d="M4.5 5.5h15v9h-15z" fill="#4a7fd4"/><path d="M9.5 16.5h5l1 4h-7z" fill="#cfd6dd" ${INK}/>`,
  laptop: `<path d="M5 5h14v10H5z" fill="#cfd6dd" ${INK}/><path d="M6.6 6.6h10.8v6.8H6.6z" fill="#4a7fd4"/><path d="M2 16h20l-1.5 3h-17z" fill="#aab4be" ${INK}/>`,
  phone: `<rect x="7" y="2.5" width="10" height="19" rx="2" fill="#3a4049" ${INK}/><path d="M8.6 5h6.8v12.6H8.6z" fill="#74c0fc"/><circle cx="12" cy="19.6" r=".9" fill="#dee2e6"/>`,
  tablet: `<rect x="4" y="3" width="16" height="18" rx="2" fill="#3a4049" ${INK}/><path d="M6 5.4h12v12.8H6z" fill="#96f2d7"/><circle cx="12" cy="19.7" r=".8" fill="#dee2e6"/>`,
  tv: `<rect x="2" y="4" width="20" height="13" rx="1" fill="#2c333a" ${INK}/><path d="M4 6h16v9H4z" fill="#f08c00"/><path d="M4 15l5-5 4 3 3-2 4 4z" fill="#8a4b00"/><path d="M7 20.5h10M12 17v3.5" stroke="var(--w-ink)" stroke-width="1.6"/>`,
  console: `<path d="M7 8h10c3 0 4.5 8 3.5 10-.8 1.6-3 .8-4.5-2h-8c-1.5 2.8-3.7 3.6-4.5 2C2.5 16 4 8 7 8z" fill="#8f5fbf" ${INK}/><path d="M8 10.5v3.5M6.2 12.2h3.5" stroke="#fff" stroke-width="1.3"/><circle cx="15" cy="13.5" r="1" fill="#ffc900"/><circle cx="17" cy="11.3" r="1" fill="#ff8787"/>`,
  printer: `<path d="M7 3h10v6H7z" fill="#fff" ${INK}/><rect x="3" y="8.5" width="18" height="8.5" rx="1.2" fill="#aab4be" ${INK}/><path d="M7 14h10v7H7z" fill="#fff" ${INK}/><path d="M9 16.5h6M9 18.6h4" stroke="#7b838a" stroke-width="1"/><circle cx="18" cy="11" r=".9" fill="#37b24d"/>`,
  camera: `<circle cx="12" cy="10" r="7" fill="#e9ecef" ${INK}/><circle cx="12" cy="10" r="3.6" fill="#2c333a"/><circle cx="13" cy="9" r="1" fill="#74c0fc"/><path d="M8 20.5h8l-1.5-4h-5z" fill="#aab4be" ${INK}/>`,
  till: `<path d="M6 4h12v6H6z" fill="#69db7c" ${INK}/><path d="M4 10h16l1.5 6h-19z" fill="#cfd6dd" ${INK}/><rect x="2.5" y="16" width="19" height="5" fill="#8a6642" ${INK}/><path d="M7 12.2h2M11 12.2h2M15 12.2h2M6.5 14.2h2M11 14.2h2M15.5 14.2h2" stroke="#3a4049" stroke-width="1.2"/><path d="M10 18.5h4" stroke="#ffc900" stroke-width="1.4"/>`,
  other: `<rect x="4" y="4" width="16" height="16" rx="3" fill="#cfd6dd" ${INK}/><path d="M9.5 9.5a2.6 2.6 0 1 1 3.5 2.5c-.8.3-1 .8-1 1.8" fill="none" stroke="#3a4049" stroke-width="1.6"/><circle cx="12" cy="16.4" r="1" fill="#3a4049"/>`,
  switch: `<rect x="2" y="7" width="20" height="10" rx="1.2" fill="#5c7c9c" ${INK}/><path d="M4.5 12h3v3h-3zM9 12h3v3H9zM13.5 12h3v3h-3z" fill="#1f2a35"/><circle cx="19" cy="13.5" r="1" fill="#69db7c"/><path d="M4.5 9.5h9" stroke="#c5d3e0" stroke-width="1"/>`,
  router: `<circle cx="12" cy="12" r="9" fill="#e8913a" ${INK}/><path d="M12 5v5M12 19v-5M5 12h5M19 12h-5" stroke="#fff" stroke-width="1.7"/><path d="M10 7l2-2.2L14 7M10 17l2 2.2 2-2.2M8 10l2 2-2 2M16 10l-2 2 2 2" fill="none" stroke="#fff" stroke-width="1.5"/>`,
  wifi: `<rect x="3" y="15" width="18" height="5.5" rx="2.5" fill="#e9ecef" ${INK}/><circle cx="17.5" cy="17.7" r="1" fill="#4a7fd4"/><path d="M5 9.5a10 10 0 0 1 14 0M8 12.5a6 6 0 0 1 8 0" fill="none" stroke="#4a7fd4" stroke-width="2" stroke-linecap="round"/>`,
  internet: `<circle cx="12" cy="12" r="9" fill="#74b3e8" ${INK}/><path d="M3 12h18M12 3c-5 5-5 13 0 18M12 3c5 5 5 13 0 18M5 7c4 2 10 2 14 0M5 17c4-2 10-2 14 0" fill="none" stroke="#1d4e79" stroke-width="1.1"/>`,
}
const FAN = 'M1 4.5a7 7 0 0 1 10 0M3.2 7a4 4 0 0 1 5.6 0'

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
const roleOf = (n) => (isLine(n) ? 'internet' : n.roles.router ? 'router' : n.roles.switch ? 'switch' : n.roles.wifi ? 'wifi' : 'other')
const artOf = (n) => ART[isClient(n) ? n.type : roleOf(n)]
const fit = (s, room, px) => (textW(s, px) <= room ? s : `${s.slice(0, Math.max(1, Math.floor(room / px) - 1))}…`)

/* --- state ------------------------------------------------------------------ */

const $ = (sel) => document.querySelector(sel)
const scene = $('.scene')
const world = $('.world')
const pane = $('.pane')
const { ui } = bw

let plan = emptyPlan()
let saved = plan
let savedText = ''
/** A name in our own folder, the absolute path of a file anywhere else, or null. */
let path = null
/** The file Tracker opened this window on, if it did, and our own folder. */
let opened = null
let root = ''
let docName = 'Untitled'
let undoStack = []
let redoStack = []

let info = analyse(plan)
let tips = []
let sim = null
let brewed = null
let sel = null
/** Ports that are not on the usual edge of their card, by node: `sidesOf` the plan as drawn. */
let sides = new Map()
/** The corners of each square cable as drawn, by edge. */
let corner = new Map()
/** How this person likes cables drawn. Not part of a plan, so it is kept beside them. */
let square = false
let tab = 'tips'
let flowMode = ''
let pair = { a: null, b: null }
let view = { x: 0, y: 0, k: 1 }

const isDirty = () => plan !== saved
/** Whether throwing the plan away loses anything. An empty page does not, unless a file says otherwise. */
const unsaved = () => isDirty() && (plan.nodes.length > 0 || path !== null)

/** Adopt an edited plan. Returning the same plan means nothing happened. */
function commit(next) {
  if (next === plan) return
  undoStack.push(plan)
  if (undoStack.length > UNDO_DEPTH) undoStack.shift()
  redoStack = []
  plan = next
  $('.hint').hidden = true
  changed()
}

/** Run an edit on a copy of the plan and adopt the copy. */
function edit(fn) {
  const next = clonePlan(plan)
  fn(next)
  commit(next)
}

function travel(from, to) {
  if (!from.length) return
  to.push(plan)
  plan = from.pop()
  changed()
}

let brewTimer = 0

function changed() {
  if (sel && !(sel.type === 'node' ? nodeOf(plan, sel.id) : info && [...plan.links, ...plan.airs].some((l) => l.id === sel.id))) sel = null
  if (pair.a && !nodeOf(plan, pair.a)) pair = { a: null, b: null }
  if (pair.b && !nodeOf(plan, pair.b)) pair.b = null
  info = analyse(plan)
  tips = advise(info)
  runFlow()
  brewed = null
  paint()
  saveDraft()
  // Searching for better wiring takes a moment on a big plan, so it waits
  // until the hand is still rather than running inside every drop. On a very
  // big one it is most of a second, so there it waits to be asked.
  clearTimeout(brewTimer)
  if (plan.nodes.length <= 100) brewTimer = setTimeout(() => { brew(); paintCup() }, 250)
}

function brew() {
  if (brewed && brewed.plan === plan) return brewed
  const ports = betterPorts(plan)
  const all = betterWiring(plan)
  const of = (p) => ({ plan: p, moves: movesBetween(plan, p), info: analyse(p) })
  brewed = { plan, options: [] }
  if (ports !== plan) brewed.options.push({ title: 'Same cables, better ports', ...of(ports) })
  if (all !== plan) {
    const o = of(all)
    const first = brewed.options[0]
    if (!first || objective(o.info) > objective(first.info) + 1e-6) brewed.options.push({ title: 'Plug anything in anywhere', ...o })
  }
  return brewed
}

/* --- painting --------------------------------------------------------------- */

function paint() {
  paintScene()
  paintCup()
  paintPane()
  paintFlow()
  paintBar()
}

let shown = ''

/** A name still being typed. Alt+W never reaches us, so it has to count before it lands. */
function halfTyped() {
  const field = document.activeElement
  return Boolean(field && pane.contains(field) && field.matches('.b-textcontrol') && field.value !== field.defaultValue)
}

/** The window's title, and whether closing it has to ask. */
function paintBar() {
  $('.empty').hidden = plan.nodes.length > 0
  const title = path ? baseName(path) : docName
  const dirty = unsaved() || halfTyped()
  const now = `${dirty} ${title}`
  if (now === shown) return
  shown = now
  void bw.setTitle(title).catch(() => {})
  void bw.setDirty(dirty).catch(() => {})
}

function paintView() {
  world.setAttribute('transform', `translate(${view.x} ${view.y}) scale(${view.k})`)
}

function jackSvg(node, port, j, link) {
  const speed = link ? info.g.byId.get(link.id).speed : 0
  const label = `${node.name} port ${node.ports.indexOf(port) + 1}, ${speedName(port.speed)}${link ? ', in use' : ', free'}`
  return `<g class="jack${link ? ' used' : ''}" data-jack="${port.id}" transform="translate(${j.x} ${j.y})"><title>${esc(label)}</title>
    <rect width="${JACK.w}" height="${JACK.h}" rx="3" fill="${link ? colourOf(speed) : 'var(--w-jack)'}" stroke="${COLOURS[port.speed]}" stroke-width="2"/>
    <text x="${JACK.w / 2}" y="${JACK.h / 2 + 3}">${speedName(port.speed)}</text></g>`
}

function nodeSvg(n, used, flags) {
  const s = shapeOf(n, sides.get(n.id))
  const cls = ['node', sel && sel.type === 'node' && sel.id === n.id ? 'sel' : '', flags.has(n.id) || pair.a === n.id || pair.b === n.id ? 'flag' : ''].join(' ')
  const jacks = n.ports.map((p) => jackSvg(n, p, s.jacks.get(p.id), used.get(keyOf(n.id, p.id)))).join('')
  const open = `<g class="${cls}" data-node="${n.id}" tabindex="0" role="button" aria-label="${esc(n.name)}" transform="translate(${n.x} ${n.y})">`
  if (isClient(n)) {
    const air = plan.airs.find((w) => w.client === n.id)
    return `${open}<rect class="card" width="${s.w}" height="${s.h}" rx="7"/>
      <svg x="${s.icon.x}" y="${s.icon.y}" width="34" height="34" viewBox="0 0 24 24">${artOf(n)}</svg>
      <text class="nname" x="${s.w / 2}" y="${s.label}" text-anchor="middle">${esc(fit(n.name, s.w - 10, 6.8))}</text>
      ${s.badge ? `<g class="badge" data-badge transform="translate(${s.badge.x} ${s.badge.y})"><title>Drag onto a Wi-Fi network</title><rect width="${s.badge.w}" height="${s.badge.h}" rx="9"/><path class="fan" d="${FAN}" transform="translate(7 4)"/><text x="23" y="13">${esc(fit(air ? networkOf(plan, air).ssid : `Wi-Fi ${n.gen}`, s.badge.w - 27, 6.2))}</text></g>` : ''}
      ${jacks}</g>`
  }
  if (isLine(n)) {
    // The line is the cloud itself, so there is no box to mistake for a router.
    return `${open}<path class="card cloud" transform="translate(${s.w / 2 + (4.5 * s.w) / 134} ${s.h + 36}) scale(${s.w / 134} 1.72)" d="M-58 -22a12 12 0 0 1 2-23 17 17 0 0 1 31-7 19 19 0 0 1 35-1 15 15 0 0 1 27 4 13 13 0 0 1 20 13 10 10 0 0 1-5 14z"/>
      <svg x="${s.w / 2 - 10}" y="10" width="20" height="20" viewBox="0 0 24 24">${ART.internet}</svg>
      <text class="nname" x="${s.w / 2}" y="45" text-anchor="middle">${esc(n.name)}</text>
      <text x="${s.w / 2}" y="61" text-anchor="middle" font-size="11">${speedName(n.wan.down)} down, ${speedName(n.wan.up)} up</text>${jacks}</g>`
  }
  const roles = ROLES.filter((r) => n.roles[r] && r !== roleOf(n))
  return `${open}<rect class="card" width="${s.w}" height="${s.h}" rx="5"/>
    <path class="cap" d="M5 .8H${s.w - 5}A4.2 4.2 0 0 1 ${s.w - 0.8} 5V31H.8V5A4.2 4.2 0 0 1 5 .8z"/>
    <svg x="7" y="4" width="24" height="24" viewBox="0 0 24 24">${artOf(n)}</svg>
    <text class="nname" x="37" y="20">${esc(n.name)}</text>
    ${roles.map((r, i) => `<svg x="${s.w - 23 - i * 21}" y="7" width="18" height="18" viewBox="0 0 24 24"><title>${ROLE_NAMES[r][0]}</title>${ART[r]}</svg>`).join('')}
    ${s.chips.map((c) => {
      const net = n.networks.find((x) => x.id === c.id)
      return `<g class="chip" data-chip="${c.id}" transform="translate(${c.x} ${c.y})"><title>Drag onto a client with Wi-Fi</title><rect width="${c.w}" height="${CHIP_H}" rx="10"/><path class="fan" d="${FAN}" transform="translate(8 5)"/><text x="25" y="14">${esc(fit(`${net.ssid} ${net.band}G`, c.w - 28, 6.6))}</text></g>`
    }).join('')}${jacks}</g>`
}

/** The two points an edge runs between. `at` overrides a node being dragged. */
function endsOf(edge, at = (id) => nodeOf(plan, id), over = sides) {
  if (edge.type === 'wire') {
    const l = plan.links.find((x) => x.id === edge.id)
    return [l.a, l.b].map(([id, port]) => jackPoint(at(id), port, over.get(id)))
  }
  const w = plan.airs.find((x) => x.id === edge.id)
  const [client, host] = [at(w.client), at(w.node)]
  return [airPoint(client, sideToward(boxOf(client), boxOf(host))), chipPoint(host, w.network, sideToward(boxOf(host), boxOf(client)))]
}

/**
 * The line of each of these edges, by id. Square ones keep off each other and
 * off the `boxes`, one per node in order, so any edge not asked for here is
 * taken to stay as it was last drawn.
 */
function linesOf(edges, boxes, at, over) {
  if (!square) return new Map(edges.map((e) => [e.id, cablePath(...endsOf(e, at, over))]))
  const own = new Map(plan.nodes.map((n, i) => [n.id, boxes[i]]))
  const wires = edges.map((e) => {
    const l = plan.links.find((x) => x.id === e.id)
    const w = l ? null : plan.airs.find((x) => x.id === e.id)
    const ids = l ? [l.a[0], l.b[0]] : [w.client, w.node]
    const [a, b] = endsOf(e, at, over).map((p, i) => ({ ...p, box: own.get(ids[i]) }))
    return { id: e.id, a, b }
  })
  const moving = new Set(edges.map((e) => e.id))
  const pts = routeSquare(wires, boxes, [...corner].filter(([id]) => !moving.has(id)).map(([, p]) => p))
  for (const [id, p] of pts) corner.set(id, p)
  return new Map([...pts].map(([id, p]) => [id, squarePath(p)]))
}

/** What the traffic does to each edge: the rate each way, and how full it is. */
function loads() {
  const out = new Map()
  if (!sim) return out
  for (const f of sim.flows) {
    const rate = sim.rate.get(f.id)
    if (!rate) continue
    for (const { e, from } of f.path.steps) {
      const o = out.get(e.id) || { uv: 0, vu: 0, full: 0 }
      o[(from === e.u) !== Boolean(f.reverse) ? 'uv' : 'vu'] += rate
      out.set(e.id, o)
    }
  }
  for (const [id, o] of out) {
    const e = info.g.byId.get(id)
    o.full = e.type === 'air' ? sim.load.get(`air:${e.radio}`) : Math.max(o.uv, o.vu) / e.speed
  }
  return out
}

/** The room each card takes up, ports and all. */
const cardBoxes = (at = (id) => nodeOf(plan, id), over = sides) => plan.nodes.map((n) => {
  const { w, h } = shapeOf(n)
  const { left, right } = over.get(n.id)
  const out = [left, right].map((list) => (list.length ? SIDE_OUT : 0))
  return { x: at(n.id).x - out[0], y: at(n.id).y - 14, w: w + out[0] + out[1], h: h + 20 }
})

/** How far under a client its rate goes: further when it has a port down there. */
const rateDrop = (n, over) => (isClient(n) && over.get(n.id).over.length ? 25 : 11)

function paintScene() {
  sides = sidesOf(plan)
  corner = new Map()
  const used = occupancy(plan)
  const flags = new Set()
  const slow = new Set(tips.filter((t) => t.edge && t.level !== 'info').map((t) => t.edge))
  const traffic = loads()
  const focused = document.activeElement && document.activeElement.closest && document.activeElement.closest('[data-node]')
  const focusId = focused && focused.dataset.node

  let hits = ''
  let cables = ''
  let pills = ''
  const boxes = cardBoxes()
  const lines = linesOf(info.g.edges, boxes)
  for (const e of info.g.edges) {
    const { d, along } = lines.get(e.id)
    const colour = e.speed ? colourOf(e.speed) : BAD
    const width = e.type === 'air' ? 2.5 : 3 + Math.log10(e.speed / 100) * 1.3
    const load = traffic.get(e.id)
    const text = speedName(e.speed) + (load ? ` ${Math.round(load.full * 100)}%` : '')
    const w = textW(text, 6.2) + 12
    const mid = labelSpot(along, w, boxes)
    boxes.push({ x: mid.x - w / 2, y: mid.y - 8, w, h: 16 })
    const cls = ['edge', e.type === 'air' ? 'air' : '', sel && sel.type === 'edge' && sel.id === e.id ? 'sel' : '', e.state === 'active' ? '' : 'idle'].join(' ')
    const busy = load && Math.max(load.uv, load.vu) > 0
    const pace = busy ? (1.5 - Math.min(1, load.full) * 1.1).toFixed(2) : 0
    hits += `<path class="hit" data-edge="${e.id}" d="${d}"><title>${esc(`${info.g.nodes.get(e.u).name} to ${info.g.nodes.get(e.v).name}, ${speedName(e.speed)}`)}</title></path>`
    cables += `<g class="${cls}" data-e="${e.id}"><path class="under" d="${d}" stroke-width="${width + 3}"/>
      <path class="cable" d="${d}" stroke="${colour}" stroke-width="${width}"${e.type === 'air' ? ' stroke-dasharray="1 7"' : e.state === 'active' ? '' : ' stroke-dasharray="9 8"'}/>
      ${busy ? `<path class="flow ${load.vu > load.uv ? 'back' : ''} ${load.full > 0.985 ? 'full' : ''}" d="${d}" stroke-width="${Math.max(2.5, width - 1.5)}" style="animation-duration:${pace}s"/>` : ''}
</g>`
    pills += `<g class="pill${slow.has(e.id) ? ' slow' : ''}" data-pill="${e.id}" data-w="${w}" transform="translate(${mid.x} ${mid.y})"><rect x="${-w / 2}" y="-8" width="${w}" height="16" rx="8" fill="${colour}"/><text y="3.5">${text}</text></g>`
  }
  // Cables run behind the cards, so one going past a switch does not cross out
  // its name, and a press on a port always reaches the port. Labels go on top.
  world.querySelector('.nodes').innerHTML = `<g class="hits">${hits}</g><g class="cables">${cables}</g>${plan.nodes.map((n) => nodeSvg(n, used, flags)).join('')}`
  world.querySelector('.pills').innerHTML = pills
  world.querySelector('.rates').innerHTML = !sim ? '' : sim.flows.map((f) => {
    const n = nodeOf(plan, f.client)
    const s = shapeOf(n)
    const text = sim.rate.get(f.id) ? rateName(sim.rate.get(f.id)) : 'Nothing'
    const w = textW(text, 6.2) + 14
    return `<g class="rate" data-rate="${n.id}" transform="translate(${n.x + s.w / 2} ${n.y + s.h + rateDrop(n, sides)})"><rect x="${-w / 2}" y="-8" width="${w}" height="17" rx="3"/><text y="4">${text}</text></g>`
  }).join('')
  if (focusId) {
    const again = world.querySelector(`[data-node="${focusId}"]`)
    if (again) again.focus({ preventScroll: true })
  }
  // Here because everything that changes what they offer is drawn here too.
  paintMenus()
}

const VERDICTS = [[40, 'Cold dregs'], [70, 'Lukewarm'], [90, 'A decent brew'], [100, 'Strong stuff'], [101, 'The perfect roast']]

function paintCup() {
  const pct = percent(info.score)
  const cup = $('.cup')
  cup.querySelector('.coffee').style.transform = `translateY(${(1 - (pct || 0) / 100) * 38}px)`
  cup.classList.toggle('hot', pct !== null && pct >= 90)
  cup.querySelector('strong').textContent = pct === null ? 'No beans yet' : `${pct}%`
  const best = brewed && brewed.options.length ? percent(brewed.options.at(-1).info.score) : null
  cup.querySelector('span').textContent = pct === null
    ? 'Add two clients, or one and the internet.'
    : `${VERDICTS.find(([top]) => pct < top)[1]}. ${best !== null && best > pct ? `The same gear could reach ${best}%.` : 'That is how much of your gear’s speed you get.'}`
  // For a test driving the page: the frame is on an opaque origin, so this is
  // easier to read than the drawing.
  document.body.dataset.score = pct === null ? '' : String(pct)
}

function paintFlow() {
  for (const b of document.querySelectorAll('[data-flow]')) b.setAttribute('aria-pressed', String(b.dataset.flow === flowMode))
  $('.sum output').innerHTML = flowText()
}

/** What stopped a flow going faster, in words. */
function limitName(key) {
  if (!key) return ''
  const [kind, id] = key.split(':')
  if (kind === 'wire') {
    const e = info.g.byId.get(id)
    return `the ${speedName(e.speed)} cable from ${info.g.nodes.get(e.u).name} to ${info.g.nodes.get(e.v).name}`
  }
  if (kind === 'air') return `the ${key.split(':')[2]} GHz airtime on ${info.g.nodes.get(id).name}`
  return `the internet plan on ${info.g.nodes.get(id).name}`
}

function flowText() {
  if (!flowMode) return 'Pick some traffic to watch it move.'
  if (flowMode === 'pair') {
    if (!pair.a) return 'Click the client to test from.'
    const a = nodeOf(plan, pair.a).name
    if (!pair.b) return `From <b>${esc(a)}</b>. Now click another client, or the internet line.`
    const f = sim.flows[0]
    const b = nodeOf(plan, pair.b).name
    const rate = sim.rate.get(f.id)
    if (!rate) return `<b>${esc(a)}</b> cannot reach <b>${esc(b)}</b>${f.path && f.path.routed === false ? ': there is no router on the way' : ''}.`
    return `${esc(a)} to ${esc(b)}: <b>${rateName(rate)}</b>, limited by ${esc(limitName(sim.limit.get(f.id)))}.`
  }
  if (!sim.flows.length) return flowMode === 'files' ? 'There is nobody to read any files.' : 'There are no clients yet.'
  const moving = sim.flows.filter((f) => sim.rate.get(f.id))
  if (!moving.length) return flowMode === 'files' ? 'Nobody can reach a NAS or a server.' : 'Nobody can get to the internet.'
  const slowest = moving.reduce((m, f) => (sim.rate.get(f.id) < sim.rate.get(m.id) ? f : m))
  if (moving.length === 1) return `<b>${rateName(sim.total)}</b> for ${esc(nodeOf(plan, slowest.client).name)}, limited by ${esc(limitName(sim.limit.get(slowest.id)))}.`
  const counts = new Map()
  for (const f of moving) counts.set(sim.limit.get(f.id), (counts.get(sim.limit.get(f.id)) || 0) + 1)
  const [key] = [...counts].sort((x, y) => y[1] - x[1])[0]
  return `<b>${rateName(sim.total)}</b> between ${moving.length}. Slowest is ${esc(nodeOf(plan, slowest.client).name)} at <b>${rateName(sim.rate.get(slowest.id))}</b>. Most are held by ${esc(limitName(key))}.`
}

function runFlow() {
  sim = flowMode && (flowMode !== 'pair' || (pair.a && pair.b)) ? simulate(info.g, flowMode, pair.a, pair.b) : null
}

/* --- the side panel --------------------------------------------------------- */

const option = (value, label, on) => `<option value="${esc(value)}"${on ? ' selected' : ''}>${esc(label)}</option>`
const tag = (speed) => `<i class="tag" style="background:${speed ? colourOf(speed) : BAD}">${speedName(speed)}</i>`

/** A titled box, holding markup. */
const box = (label, html) => `<div class="b-box"><span class="b-box-label">${label}</span>${html}</div>`
const LEVELS = { error: 'Problem', warn: 'Warning', info: 'Suggestion' }

const tabs = ui.tabs([{ id: 'tips', label: 'Tips' }, { id: 'details', label: 'Details' }], {
  label: 'About the plan',
  onSelect: (id) => { tab = id; paintPane() },
})
pane.before(tabs)

function paintPane() {
  tabs.select(tab)
  tabs.setLabel('tips', tips.length ? `Tips (${tips.length})` : 'Tips')
  const field = document.activeElement && pane.contains(document.activeElement) ? document.activeElement.dataset.f : null
  pane.innerHTML = tab === 'tips' ? tipsHtml() : detailsHtml()
  const again = field && pane.querySelector(`[data-f="${field}"]`)
  if (again) again.focus({ preventScroll: true })
}

function tipsHtml() {
  if (!plan.nodes.length) return '<div class="done">Tips turn up here once there is something to look at.</div>'
  if (!tips.length) return '<div class="done"><b>Nothing to fix</b>Everything runs as fast as it can. Have a coffee.</div>'
  return tips.map((t, i) => `<div class="tip ${t.level}" data-tip="${i}" title="Show it on the plan"><small>${LEVELS[t.level]}</small><b>${esc(t.title)}</b><p>${esc(t.text)}</p>${t.fix ? `<button class="b-button" data-fix="${i}">${esc(t.fixLabel)}</button>` : ''}</div>`).join('')
}

function portsHtml(n) {
  return box('Ports', `<div class="ports">${SPEEDS.map((s) => {
    const count = n.ports.filter((p) => p.speed === s).length
    return `<div class="step"><button class="b-button" data-port="-${s}" data-f="port-${s}" aria-label="One fewer ${speedName(s)} port"${count ? '' : ' disabled'}>−</button><output>${count}</output><button class="b-button" data-port="${s}" data-f="port${s}" aria-label="One more ${speedName(s)} port"${n.ports.length < MAX_PORTS ? '' : ' disabled'}>+</button><i class="swatch" style="background:${COLOURS[s]}"></i><span>${speedName(s)}</span></div>`
  }).join('')}</div>`)
}

function plugsHtml(n) {
  const edges = info.g.edges.filter((e) => e.u === n.id || e.v === n.id)
  const others = plan.nodes.filter((o) => o.id !== n.id)
  const free = (o) => o.ports.length > plan.links.filter((l) => l.a[0] === o.id || l.b[0] === o.id).length
  const cables = free(n) ? others.filter(free).map((o) => option(o.id, o.name)) : []
  const airs = isClient(n) && n.gen
    ? others.flatMap((o) => (o.kind !== 'device' || !o.roles.wifi ? [] : o.networks.filter((w) => airRate(n.gen, o.gen, w.band)).map((w) => option(`${o.id}/${w.id}`, `${w.ssid} ${w.band} GHz on ${o.name}`))))
    : []
  return box('Plugged into', `<ul class="plugs">${edges.map((e) => {
    const other = info.g.nodes.get(e.u === n.id ? e.v : e.u)
    return `<li>${tag(e.speed)}<span>${esc(other.name)}${e.type === 'air' ? ' (Wi-Fi)' : ''}</span><button class="b-button b-button--tool" data-pick="${e.id}">Show</button><button class="b-button b-button--tool" data-cut="${e.id}">Unplug</button></li>`
  }).join('') || '<li><span>Nothing yet</span></li>'}</ul>
  ${cables.length || airs.length ? `<div class="row"><label for="join">Connect</label><select class="b-select" id="join" data-f="join"><option value="">Choose…</option>${cables.length ? `<optgroup label="By cable">${cables.join('')}</optgroup>` : ''}${airs.length ? `<optgroup label="By Wi-Fi">${airs.join('')}</optgroup>` : ''}</select></div>` : ''}`)
}

function routeHtml(n) {
  if (!info.lines.length) return ''
  const p = info.exits.get(n.id)
  const body = !p
    ? 'No way out.'
    : !p.routed
      ? 'There is no router on the way out.'
      : `${p.nodes.map((id) => esc(info.g.nodes.get(id).name)).join(' → ')}<br><b>${speedName(p.speed)}</b>${p.detour ? ', with a detour to the router' : ''}`
  return box('Way to the internet', `<div class="route">${body}</div>`)
}

function detailsHtml() {
  if (!sel) return '<div class="done">Click a device, a client or a cable to see its details.</div>'
  if (sel.type === 'edge') return edgeHtml()
  const n = nodeOf(plan, sel.id)
  const head = `<div class="row"><label for="name">Name</label><input class="b-textcontrol" id="name" autocomplete="off" spellcheck="false" data-f="name" maxlength="40" value="${esc(n.name)}"></div>`
  const foot = '<div class="actions"><button class="b-button" data-act="duplicate">Duplicate</button><button class="b-button" data-act="delete">Delete</button></div>'
  if (isClient(n)) {
    return `${head}
      <div class="row"><label for="type">Kind</label><select class="b-select" id="type" data-f="type">${CLIENT_TYPES.map((t) => option(t, TYPE_NAMES[t], t === n.type)).join('')}</select></div>
      <div class="row"><label for="gen">Wi-Fi</label><select class="b-select" id="gen" data-f="gen">${option('', 'None', !n.gen)}${GENS.map((g) => option(g, `Wi-Fi ${g}`, g === n.gen)).join('')}</select></div>
      ${portsHtml(n)}${plugsHtml(n)}${routeHtml(n)}${foot}`
  }
  if (isLine(n)) {
    const plans = [...new Set([50, 100, 250, 500, 1000, 2000, 2500, 5000, 8000, 10000, 25000, n.wan.down, n.wan.up])].sort((a, b) => a - b)
    return `${head}
      ${box('Internet plan', `${[['down', 'Download'], ['up', 'Upload']].map(([k, label]) => `<div class="row"><label for="wan-${k}">${label}</label><select class="b-select" id="wan-${k}" data-f="wan-${k}">${plans.map((s) => option(s, speedName(s), s === n.wan[k])).join('')}</select></div>`).join('')}
      <div class="row"><label for="handoff">Port</label><select class="b-select" id="handoff" data-f="handoff">${SPEEDS.map((s) => option(s, speedName(s), s === n.ports[0].speed)).join('')}</select></div>`)}
      ${plugsHtml(n)}${foot}`
  }
  return `${head}
    ${box('What it does', ROLES.map((r) => `<label class="b-control-row role"><input type="checkbox" data-role="${r}" data-f="role-${r}"${n.roles[r] ? ' checked' : ''}><span class="b-checkbox-box" aria-hidden="true"></span><span>${ROLE_NAMES[r][0]}<small>${ROLE_NAMES[r][1]}</small></span></label>`).join(''))}
    ${n.roles.wifi ? box('Wi-Fi networks', `<div class="row"><label for="gen">Radio</label><select class="b-select" id="gen" data-f="gen">${GENS.map((g) => option(g, `Wi-Fi ${g}`, g === n.gen)).join('')}</select></div>
      ${n.networks.map((w) => `<div class="row"><input class="b-textcontrol" autocomplete="off" spellcheck="false" data-f="ssid-${w.id}" aria-label="Network name" maxlength="32" value="${esc(w.ssid)}"><select class="b-select" data-f="band-${w.id}" aria-label="Band">${BAND_IDS.map((b) => option(b, `${b} GHz${AIR_RATES[n.gen][b] ? '' : ' (none)'}`, b === w.band)).join('')}</select><button class="b-button b-button--tool" data-net="${w.id}" aria-label="Remove ${esc(w.ssid)}">✕</button></div>`).join('')}
      <button class="b-button" data-net="+"${n.networks.length < 16 ? '' : ' disabled'}>Add Network</button>`) : ''}
    ${portsHtml(n)}${plugsHtml(n)}${foot}`
}

function edgeHtml() {
  const e = info.g.byId.get(sel.id)
  const name = (id) => esc(info.g.nodes.get(id).name)
  const state = { loop: 'Spare. It would make a loop, so it carries nothing.', nofwd: 'Not working. See Tips.', deaf: 'Not working. The two have no band in common.' }[e.state]
  let ends = ''
  if (e.type === 'wire') {
    const l = plan.links.find((x) => x.id === e.id)
    const used = occupancy(plan)
    ends = ['a', 'b'].map((k) => {
      const n = nodeOf(plan, l[k][0])
      const ports = n.ports.map((p, i) => [p, i]).filter(([p]) => p.id === l[k][1] || !used.has(keyOf(n.id, p.id)))
      return `<div class="row"><label for="end-${k}">${esc(n.name)}</label><select class="b-select" id="end-${k}" data-f="end-${k}" aria-label="Port on ${esc(n.name)}">${ports.map(([p, i]) => option(p.id, `Port ${i + 1}, ${speedName(p.speed)}`, p.id === l[k][1])).join('')}</select></div>`
    }).join('')
  }
  const want = info.need.get(e.id)
  const note = state || (want > e.speed ? `It would need ${speedName(want)} to stop holding anyone back.` : 'It is not holding anyone back.')
  return `${box(e.type === 'air' ? 'Wi-Fi link' : 'Cable', `<div class="route">${name(e.u)} to ${name(e.v)}<br><b>${speedName(e.speed)}</b>. ${esc(note)}</div>`)}
    ${ends ? box('Ports', ends) : ''}<div class="actions"><button class="b-button" data-act="delete">Unplug</button></div>`
}

/* --- edits ------------------------------------------------------------------ */

const dropLinks = (p, test) => { p.links = p.links.filter((l) => !test(l)) }

function remove({ type, id }) {
  edit((p) => {
    if (type === 'edge') {
      dropLinks(p, (l) => l.id === id)
      p.airs = p.airs.filter((w) => w.id !== id)
    } else {
      p.nodes = p.nodes.filter((n) => n.id !== id)
      dropLinks(p, (l) => l.a[0] === id || l.b[0] === id)
      p.airs = p.airs.filter((w) => w.client !== id && w.node !== id)
    }
  })
}

function freshName(base) {
  const stem = base.replace(/ \d+$/, '')
  const names = new Set(plan.nodes.map((n) => n.name))
  if (!names.has(stem)) return stem
  let i = 2
  while (names.has(`${stem} ${i}`)) i++
  return `${stem} ${i}`
}

function addNode(spec, x, y) {
  if (plan.nodes.length >= MAX_NODES) { toast(`A plan holds ${MAX_NODES} things at most.`); return }
  const node = makeNode(newId(plan, 'n'), { ...spec, name: freshName(spec.name) })
  const s = shapeOf(node)
  node.x = Math.round(x - s.w / 2)
  node.y = Math.round(y - s.h / 2)
  sel = { type: 'node', id: node.id }
  edit((p) => p.nodes.push(node))
}

function duplicate(id) {
  const n = nodeOf(plan, id)
  const copy = { ...structuredClone(n), id: newId(plan, 'n'), name: freshName(n.name), x: n.x + 30, y: n.y + shapeOf(n).h + 30 }
  sel = { type: 'node', id: copy.id }
  edit((p) => p.nodes.push(copy))
}

/** Put a cable in. `linkId` re-uses the cable being moved. */
function plug(a, b, linkId) {
  const id = linkId || newId(plan, 'l')
  sel = { type: 'edge', id }
  edit((p) => {
    dropLinks(p, (l) => l.id === id)
    p.links.push({ id, a, b })
  })
  const e = info.g.byId.get(id)
  toast(e.state === 'active' ? `Connected at ${speedName(e.speed)}.` : tips.find((t) => t.edge === id).title)
}

function join(client, node, network) {
  const old = plan.airs.find((w) => w.client === client)
  if (old && old.node === node && old.network === network) return
  const id = old ? old.id : newId(plan, 'a')
  sel = { type: 'edge', id }
  edit((p) => {
    p.airs = p.airs.filter((w) => w.client !== client)
    p.airs.push({ id, client, node, network })
  })
  const n = networkOf(plan, plan.airs.find((w) => w.id === id))
  toast(`On ${n.ssid} at about ${speedName(info.g.byId.get(id).speed)}.`)
}

/** The best free port for each end, used when nobody picked one by hand. */
function connectNodes(aId, bId) {
  const used = occupancy(plan)
  const [a, b] = [nodeOf(plan, aId), nodeOf(plan, bId)]
  const top = (n) => Math.max(0, ...n.ports.filter((p) => !used.has(keyOf(n.id, p.id))).map((p) => p.speed))
  const want = Math.min(top(a), top(b))
  if (!want) return
  plug([aId, pickPort(a, used, want).id], [bId, pickPort(b, used, want).id])
}

function changePorts(id, speed, more) {
  edit((p) => {
    const n = nodeOf(p, id)
    if (more) {
      n.ports.push({ id: newPortId(n), speed })
      n.ports.sort((x, y) => x.speed - y.speed)
      return
    }
    const used = occupancy(p)
    const same = n.ports.filter((x) => x.speed === speed)
    const gone = [...same].reverse().find((x) => !used.has(keyOf(id, x.id))) || same.at(-1)
    n.ports = n.ports.filter((x) => x !== gone)
    dropLinks(p, (l) => [l.a, l.b].some((e) => e[0] === id && e[1] === gone.id))
  })
}

function changeField(f, el) {
  const id = sel && sel.id
  const text = el.value.trim()
  if (f === 'join') {
    const [node, network] = el.value.split('/')
    if (network) join(id, node, network)
    else if (node) connectNodes(id, node)
    return
  }
  if (f.startsWith('end-')) {
    edit((p) => { p.links.find((l) => l.id === id)[f.slice(4)][1] = el.value })
    return
  }
  edit((p) => {
    const n = nodeOf(p, id)
    if (f === 'name') n.name = text || n.name
    else if (f === 'type') n.type = el.value
    else if (f === 'gen') {
      n.gen = el.value || null
      if (!n.gen) p.airs = p.airs.filter((w) => w.client !== id)
    } else if (f === 'handoff') n.ports[0].speed = Number(el.value)
    else if (f.startsWith('wan-')) n.wan[f.slice(4)] = Number(el.value)
    else if (f.startsWith('ssid-')) { const w = n.networks.find((x) => x.id === f.slice(5)); w.ssid = text || w.ssid }
    else if (f.startsWith('band-')) n.networks.find((x) => x.id === f.slice(5)).band = el.value
    else if (f.startsWith('role-')) {
      const role = f.slice(5)
      n.roles[role] = el.checked
      if (role === 'wifi' && el.checked && !n.networks.length) n.networks.push({ id: 'w1', ssid: 'Home', band: '5' })
      if (role === 'wifi' && !el.checked) p.airs = p.airs.filter((w) => w.node !== id)
    }
  })
}

function changeNetworks(id, which) {
  edit((p) => {
    const n = nodeOf(p, id)
    if (which === '+') {
      let i = n.networks.length + 1
      while (n.networks.some((w) => w.id === `w${i}`)) i++
      n.networks.push({ id: `w${i}`, ssid: n.networks.length ? 'Guest' : 'Home', band: '5' })
    } else {
      n.networks = n.networks.filter((w) => w.id !== which)
      p.airs = p.airs.filter((w) => w.node !== id || w.network !== which)
    }
  })
}

/* --- pointing at things ------------------------------------------------------ *
 * One gesture at a time, held here and not in the plan. While it runs nothing
 * is repainted: a moving card writes its own transform and the paths of the
 * cables on it, and a cable being pulled is a single <path>. The plan changes
 * once, when the button comes up.
 */

let gesture = null
const SLOP = 4

/** Let a half-typed name land: it is an edit too, and has to come before the next one. */
function land() {
  if (document.activeElement && pane.contains(document.activeElement)) document.activeElement.blur()
}

const toWorld = (e) => {
  const r = scene.getBoundingClientRect()
  return { x: (e.clientX - r.left - view.x) / view.k, y: (e.clientY - r.top - view.y) / view.k }
}

function select(next) {
  sel = next
  if (next) tab = 'details'
  paintScene()
  paintPane()
}

/** Go to a thing's name, ready to be typed over. */
function rename(id) {
  select({ type: 'node', id })
  const field = pane.querySelector('#name')
  field.focus()
  field.select()
}

function setFlow(mode, from = null) {
  flowMode = mode
  pair = { a: from, b: null }
  runFlow()
  paintScene()
  paintFlow()
}

function pickForTest(id) {
  const n = nodeOf(plan, id)
  if (!pair.a || pair.b) {
    if (!isClient(n)) { toast('Start from a client.'); return }
    pair = { a: id, b: null }
  } else if (id !== pair.a) {
    if (!isClient(n) && !isLine(n)) { toast('Pick another client, or the internet line.'); return }
    pair.b = id
  }
  runFlow()
  paintScene()
  paintFlow()
}

scene.addEventListener('pointerdown', (e) => {
  if (gesture || e.button > 0) return
  // Commit whatever is being typed first: the edit it makes must not land in
  // the middle of a gesture.
  land()
  const at = (s) => e.target.closest(s)
  const nodeEl = at('[data-node]')
  const id = nodeEl && nodeEl.dataset.node
  const start = { pointer: e.pointerId, x: e.clientX, y: e.clientY, moved: false }
  scene.setPointerCapture(e.pointerId)

  if (at('[data-jack]')) {
    const here = [id, at('[data-jack]').dataset.jack]
    const link = occupancy(plan).get(keyOf(...here))
    // A plugged port gives you its plug: the other end stays where it is.
    const fixed = !link ? here : link.a[0] === here[0] && link.a[1] === here[1] ? link.b : link.a
    gesture = { ...start, kind: 'wire', fixed, link: link ? link.id : null, node: id }
  } else if (at('[data-chip]')) gesture = { ...start, kind: 'air', node: id, network: at('[data-chip]').dataset.chip }
  else if (at('[data-badge]')) gesture = { ...start, kind: 'air', client: id, node: id }
  else if (id) gesture = { ...start, kind: 'move', node: id, frame: 0 }
  else if (at('[data-edge]')) gesture = { ...start, kind: 'edge', edge: at('[data-edge]').dataset.edge }
  else gesture = { ...start, kind: 'pan', view: { ...view } }
})

scene.addEventListener('pointermove', (e) => {
  const g = gesture
  if (!g || e.pointerId !== g.pointer) return
  if (!g.moved) {
    if (Math.hypot(e.clientX - g.x, e.clientY - g.y) < SLOP) return
    g.moved = true
    if (g.kind === 'wire' || g.kind === 'air') beginPull(g)
    if (g.kind === 'pan') { follow = false; scene.classList.add('panning') }
    $('.hint').hidden = true
  }
  if (g.kind === 'pan') {
    view.x = g.view.x + e.clientX - g.x
    view.y = g.view.y + e.clientY - g.y
    paintView()
  } else if (g.kind === 'move') {
    g.dx = (e.clientX - g.x) / view.k
    g.dy = (e.clientY - g.y) / view.k
    if (!g.frame) g.frame = requestAnimationFrame(() => { g.frame = 0; dragNode(g) })
  } else if (g.kind === 'wire' || g.kind === 'air') {
    pull(g, e)
  }
})

function dragNode(g) {
  const n = nodeOf(plan, g.node)
  if (!n || gesture !== g) return
  const moved = { ...n, x: n.x + g.dx, y: n.y + g.dy }
  world.querySelector(`[data-node="${n.id}"]`).setAttribute('transform', `translate(${moved.x} ${moved.y})`)
  const at = (id) => (id === n.id ? moved : nodeOf(plan, id))
  // Going past a neighbour can send a port to another edge, here or on the
  // neighbour, and that moves the ports beside it and their cables too.
  const over = sidesOf({ ...plan, nodes: plan.nodes.map((x) => at(x.id)) })
  const boxes = cardBoxes(at, over)
  const near = new Set([n.id])
  for (const e of info.g.edges) if (e.u === n.id || e.v === n.id) near.add(e.u).add(e.v)
  for (const id of near) {
    const { jacks } = shapeOf(nodeOf(plan, id), over.get(id))
    for (const el of world.querySelectorAll(`[data-node="${id}"] [data-jack]`)) {
      const j = jacks.get(el.dataset.jack)
      el.setAttribute('transform', `translate(${j.x} ${j.y})`)
    }
  }
  // The rest of the square cables stay where they are until the card is let
  // go, when everything finds its way again.
  for (const [id, { d, along }] of linesOf(info.g.edges.filter((e) => near.has(e.u) || near.has(e.v)), boxes, at, over)) {
    world.querySelector(`[data-edge="${id}"]`).setAttribute('d', d)
    const el = world.querySelector(`[data-e="${id}"]`)
    for (const p of el.querySelectorAll(':scope > path')) p.setAttribute('d', d)
    const pill = world.querySelector(`[data-pill="${id}"]`)
    const spot = labelSpot(along, Number(pill.dataset.w), boxes)
    pill.setAttribute('transform', `translate(${spot.x} ${spot.y})`)
  }
  const rate = world.querySelector(`[data-rate="${n.id}"]`)
  const s = shapeOf(n)
  if (rate) rate.setAttribute('transform', `translate(${moved.x + s.w / 2} ${moved.y + s.h + rateDrop(n, over)})`)
}

/** Light up everywhere the cable or the Wi-Fi link could go. */
function beginPull(g) {
  scene.classList.add('wiring')
  if (g.kind === 'air') scene.classList.add('air')
  const held = g.link || (g.client && (plan.airs.find((w) => w.client === g.client) || {}).id)
  g.held = held || null
  if (held) for (const el of world.querySelectorAll(`[data-e="${held}"], [data-pill="${held}"]`)) el.style.display = 'none'
  const used = occupancy(plan)
  for (const el of world.querySelectorAll('[data-jack]')) {
    const id = el.closest('[data-node]').dataset.node
    const link = used.get(keyOf(id, el.dataset.jack))
    const can = g.kind === 'wire' && id !== g.fixed[0] && (!link || link.id === g.link)
    el.classList.add(can ? 'can' : 'cannot')
  }
  if (g.client) {
    for (const el of world.querySelectorAll('[data-chip]')) {
      if (airSpeed(g.client, el.closest('[data-node]').dataset.node, el.dataset.chip)) el.classList.add('can')
    }
  }
  $('.band').removeAttribute('hidden')
}

function airSpeed(client, node, network) {
  const d = nodeOf(plan, node)
  const w = d.networks.find((x) => x.id === network)
  return w ? airRate(nodeOf(plan, client).gen, d.gen, w.band) : 0
}

/** What letting go here would do: { el, speed, text?, go } or null for nothing. */
function targetAt(g, e) {
  const el = document.elementFromPoint(e.clientX, e.clientY)
  const nodeEl = el && el.closest && el.closest('[data-node]')
  if (!nodeEl) return null
  const id = nodeEl.dataset.node
  const node = nodeOf(plan, id)
  const no = (text) => ({ el: nodeEl, speed: 0, text })

  if (g.kind === 'air') {
    const client = g.client || (isClient(node) ? id : null)
    if (!client) return null
    if (g.client === id) return null
    if (!nodeOf(plan, client).gen) return no('No Wi-Fi')
    const host = g.client ? id : g.node
    let network = g.client ? (el.closest('[data-chip]') || { dataset: {} }).dataset.chip : g.network
    if (isClient(nodeOf(plan, host))) return null
    if (!network) network = bestNetwork({ ...plan, nodes: [node] }, nodeOf(plan, client)).network
    const speed = network ? airSpeed(client, host, network) : 0
    if (!speed) return no('No signal')
    return { el: g.client ? nodeEl.querySelector(`[data-chip="${network}"]`) : nodeEl, speed, go: () => join(client, host, network) }
  }

  if (id === g.fixed[0]) return null
  const used = occupancy(plan)
  if (g.link) for (const [k, l] of used) if (l.id === g.link) used.delete(k)
  const from = portOf(nodeOf(plan, g.fixed[0]), g.fixed[1]).speed
  // A port in use on top or at a side sits right where a cable meant for the
  // whole device gets dropped, so it counts as the card.
  const hit = el.closest('[data-jack]')
  const uplink = hit && !isClient(node) && isMoved(node, hit.dataset.jack, sides.get(id)) && used.has(keyOf(id, hit.dataset.jack))
  const jack = uplink ? null : hit
  const port = jack ? portOf(node, jack.dataset.jack) : pickPort(node, used, from)
  if (!port) return no(node.ports.length ? 'All full' : 'No ports')
  if (used.has(keyOf(id, port.id))) return no('Taken')
  return {
    el: nodeEl.querySelector(`[data-jack="${port.id}"]`), speed: Math.min(from, port.speed),
    go: () => {
      const was = g.link && plan.links.find((l) => l.id === g.link)
      const end = [id, port.id]
      if (was && [was.a, was.b].some((x) => x[0] === end[0] && x[1] === end[1])) { paintScene(); return }
      plug(g.fixed, end, g.link)
    },
  }
}

function pull(g, e) {
  const target = targetAt(g, e)
  if (g.over && (!target || target.el !== g.over)) g.over.classList.remove('hover', 'drop')
  g.over = target && target.el
  if (g.over) g.over.classList.add(g.over.matches('[data-node]') ? 'drop' : 'hover')

  const p = toWorld(e)
  const toward = (n) => sideToward(boxOf(n), { ...p, w: 0, h: 0 })
  const from = g.kind === 'wire'
    ? jackPoint(nodeOf(plan, g.fixed[0]), g.fixed[1], sides.get(g.fixed[0]))
    : g.client ? airPoint(nodeOf(plan, g.client), toward(nodeOf(plan, g.client))) : chipPoint(nodeOf(plan, g.node), g.network, toward(nodeOf(plan, g.node)))
  const base = g.kind === 'wire' ? portOf(nodeOf(plan, g.fixed[0]), g.fixed[1]).speed : 0
  const colour = target && target.speed ? colourOf(target.speed) : base ? COLOURS[base] : 'var(--w-air)'
  const band = $('.band')
  const loose = { ...p, dx: 0, dy: 0 }
  // Around the card it comes from, and over anything else on the way.
  const box = square && cardBoxes()[plan.nodes.findIndex((n) => n.id === (g.kind === 'wire' ? g.fixed[0] : g.client || g.node))]
  band.setAttribute('d', (square ? squarePath(routeSquare([{ id: 'band', a: { ...from, box }, b: loose }], [box]).get('band')) : cablePath(from, loose)).d)
  band.setAttribute('stroke', colour)
  band.setAttribute('stroke-dasharray', g.kind === 'air' ? '1 9' : 'none')
  const label = $('.bandtag')
  const text = target ? target.text || speedName(target.speed) : ''
  label.toggleAttribute('hidden', !text)
  label.setAttribute('transform', `translate(${p.x} ${p.y - 24 / view.k}) scale(${1 / view.k})`)
  label.querySelector('rect').setAttribute('fill', target && target.speed ? colour : BAD)
  label.querySelector('text').textContent = text
}

function endGesture() {
  const g = gesture
  gesture = null
  scene.classList.remove('wiring', 'air', 'panning')
  $('.band').setAttribute('hidden', '')
  $('.bandtag').setAttribute('hidden', '')
  if (g && g.frame) cancelAnimationFrame(g.frame)
  return g
}

let lastClick = { id: null, at: 0 }

scene.addEventListener('pointerup', (e) => {
  if (!gesture || e.pointerId !== gesture.pointer) return
  const target = gesture.moved && (gesture.kind === 'wire' || gesture.kind === 'air') ? targetAt(gesture, e) : null
  const g = endGesture()

  if (!g.moved) {
    if (g.node && flowMode === 'pair') { pickForTest(g.node); return }
    if (g.kind === 'edge' || (g.kind === 'wire' && g.link)) select({ type: 'edge', id: g.edge || g.link })
    else if (g.node) {
      select({ type: 'node', id: g.node })
      // A second click on the same thing goes straight to its name.
      if (lastClick.id === g.node && e.timeStamp - lastClick.at < 400) rename(g.node)
      lastClick = { id: g.node, at: e.timeStamp }
    } else select(null)
    return
  }
  if (g.kind === 'move') {
    sel = { type: 'node', id: g.node }
    edit((p) => { const n = nodeOf(p, g.node); n.x = Math.round(n.x + g.dx); n.y = Math.round(n.y + g.dy) })
    return
  }
  if (g.kind !== 'wire' && g.kind !== 'air') return
  if (target && target.go) { target.go(); return }
  const el = document.elementFromPoint(e.clientX, e.clientY)
  const onNothing = !target && !(el && el.closest('[data-node]')) && el && el.closest('.scene')
  if (g.held && onNothing) {
    sel = { type: 'edge', id: g.held }
    remove(sel)
    toast('Unplugged.')
    return
  }
  paintScene()
})

scene.addEventListener('pointercancel', (e) => {
  if (!gesture || e.pointerId !== gesture.pointer) return
  endGesture()
  paintScene()
})

/** What can be done to the thing under the pointer, whatever is selected. */
scene.addEventListener('contextmenu', (e) => {
  e.preventDefault()
  // A held finger, or a Mac's Ctrl-click, has started a gesture as well.
  if (gesture && gesture.moved) return
  endGesture()
  land()
  const at = (s) => e.target.closest(s)
  const id = at('[data-node]') && at('[data-node]').dataset.node
  const link = at('[data-jack]') && occupancy(plan).get(keyOf(id, at('[data-jack]').dataset.jack))
  const edge = link ? link.id : at('[data-edge]') && at('[data-edge]').dataset.edge
  if (edge) {
    const thing = { type: 'edge', id: edge }
    select(thing)
    void bw.popupMenu([{ label: 'Unplug', onSelect: () => remove(thing) }], e).catch(() => {})
  } else if (id) {
    select({ type: 'node', id })
    void bw.popupMenu([
      { label: 'Rename', onSelect: () => rename(id) },
      { label: 'Duplicate', onSelect: () => duplicate(id) },
      ...(isClient(nodeOf(plan, id)) ? [{ label: 'Speed Test from Here', onSelect: () => setFlow('pair', id) }] : []),
      { separator: true },
      { label: 'Delete', onSelect: () => remove({ type: 'node', id }) },
    ], e).catch(() => {})
  } else {
    void bw.popupMenu([
      { label: 'Tidy Up', disabled: !plan.nodes.length, onSelect: ACTS.tidy },
      { label: 'Show Everything', onSelect: fitView },
      { separator: true },
      ...cableItems(),
    ], e).catch(() => {})
  }
})

/*
 * Until somebody pans or zooms, the plan is kept in view as the window changes
 * size. That includes the first size it gets: the frame can start this script
 * before it has been laid out, when it is still nought by nought.
 */
let follow = true
new ResizeObserver(() => { if (follow && !gesture) fitView() }).observe($('.stage'))

function zoomBy(factor, cx = scene.clientWidth / 2, cy = scene.clientHeight / 2) {
  follow = false
  const k = Math.max(0.2, Math.min(3, view.k * factor))
  view = { k, x: cx - ((cx - view.x) * k) / view.k, y: cy - ((cy - view.y) * k) / view.k }
  paintView()
}

scene.addEventListener('wheel', (e) => {
  e.preventDefault()
  const r = scene.getBoundingClientRect()
  zoomBy(Math.exp(-Math.max(-120, Math.min(120, e.deltaY)) * 0.0016), e.clientX - r.left, e.clientY - r.top)
}, { passive: false })

function fitView() {
  follow = true
  if (!plan.nodes.length) { view = { x: 0, y: 0, k: 1 }; paintView(); return }
  const boxes = cardBoxes().map((b) => [b.x, b.y, b.x + b.w, b.y + b.h + 20])
  const x0 = Math.min(...boxes.map((b) => b[0]))
  const y0 = Math.min(...boxes.map((b) => b[1]))
  const x1 = Math.max(...boxes.map((b) => b[2]))
  const y1 = Math.max(...boxes.map((b) => b[3]))
  const [w, h] = [scene.clientWidth, scene.clientHeight]
  if (!w || !h) return
  // Clear of the hint while there is one.
  const top = $('.hint').hidden ? 0 : $('.hint').offsetHeight + 10
  const k = Math.max(0.2, Math.min(1.15, (w - 40) / (x1 - x0), (h - top - 50) / (y1 - y0)))
  view = { k, x: (w - (x1 - x0) * k) / 2 - x0 * k, y: top + (h - top - (y1 - y0) * k) / 2 - y0 * k }
  paintView()
}

/* --- the shelf ---------------------------------------------------------------- */

const SHELF = [...GEAR, ...CLIENTS]

$('.gear').innerHTML = [['Network', GEAR, 0], ['Clients', CLIENTS, GEAR.length]].map(([title, list, base]) =>
  `<h2>${title}</h2>${list.map((s, i) => {
    const note = s.note || [...(s.ports || []).map(([, speed]) => speedName(speed)), ...(s.gen ? [`Wi-Fi ${s.gen}`] : [])].join(', ')
    return `<button class="item" data-item="${base + i}" title="Drag onto the plan"><svg viewBox="0 0 24 24" aria-hidden="true">${ART[s.type || (s.wan ? 'internet' : s.gen ? 'wifi' : s.roles[0])]}</svg><span>${s.name}<small>${note}</small></span></button>`
  }).join('')}`).join('')

let carry = null

$('.gear').addEventListener('pointerdown', (e) => {
  const item = e.target.closest('[data-item]')
  if (!item || e.button > 0) return
  carry = { pointer: e.pointerId, item, x: e.clientX, y: e.clientY, ghost: null }
  item.setPointerCapture(e.pointerId)
})
$('.gear').addEventListener('pointermove', (e) => {
  if (!carry || e.pointerId !== carry.pointer) return
  if (!carry.ghost) {
    if (Math.hypot(e.clientX - carry.x, e.clientY - carry.y) < SLOP) return
    carry.ghost = carry.item.cloneNode(true)
    carry.ghost.classList.add('ghost')
    document.body.appendChild(carry.ghost)
  }
  carry.ghost.style.left = `${e.clientX}px`
  carry.ghost.style.top = `${e.clientY}px`
})
function letGo(e) {
  if (!carry || e.pointerId !== carry.pointer) return
  const { ghost, item } = carry
  carry = null
  if (!ghost) return
  ghost.remove()
  // The browser may follow this with a click on the button; it was a drag.
  item.dataset.dragged = '1'
  setTimeout(() => delete item.dataset.dragged, 0)
  const r = scene.getBoundingClientRect()
  const over = e.clientX > r.left && e.clientX < r.right && e.clientY > r.top && e.clientY < r.bottom
  if (e.type === 'pointerup' && over) {
    const p = toWorld(e)
    tab = 'details'
    addNode(SHELF[item.dataset.item], p.x, p.y)
  }
}
$('.gear').addEventListener('pointerup', letGo)
$('.gear').addEventListener('pointercancel', letGo)
// A click, a tap or Enter puts one down without any dragging.
$('.gear').addEventListener('click', (e) => {
  const item = e.target.closest('[data-item]')
  if (!item || item.dataset.dragged) return
  place(SHELF[item.dataset.item])
})
$('.gear').addEventListener('contextmenu', (e) => {
  const item = e.target.closest('[data-item]')
  e.preventDefault()
  if (item && !carry) void bw.popupMenu([{ label: 'Add to the Plan', onSelect: () => place(SHELF[item.dataset.item]) }], e).catch(() => {})
})

/** Put one down where there is room for it. */
function place(spec) {
  const size = shapeOf(makeNode('x', spec))
  const mid = { x: (scene.clientWidth / 2 - view.x) / view.k, y: (scene.clientHeight / 2 - view.y) / view.k }
  // The internet comes in at the top, above whatever is there already.
  // A second line goes beside the first.
  const last = plan.nodes.filter(isLine).sort((a, b) => b.x - a.x)[0]
  const spot = !spec.wan || !plan.nodes.length
    ? freeSpot(plan, size, mid.x, mid.y)
    : last
      ? freeSpot(plan, size, last.x + shapeOf(last).w + size.w / 2 + 34, last.y + size.h / 2)
      : freeSpot(plan, size, mid.x, Math.min(...plan.nodes.map((n) => n.y)) - size.h / 2 - 80)
  tab = 'details'
  addNode(spec, spot.x, spot.y)
  if (follow) fitView()
}

/* --- sheets, files, buttons --------------------------------------------------- */

let toastTimer = 0
function toast(text) {
  const el = $('.toast')
  el.textContent = text
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { el.hidden = true }, 2400)
}

async function askBrew() {
  const { options } = brew()
  if (!options.length) {
    const upgrade = tips.find((t) => t.edge && !t.fix && t.level === 'warn')
    await bw.alert(!plan.nodes.length
      ? 'Add some gear first.'
      : `This is already the best brew. There is no better way to wire the gear you have, or none I can find.${upgrade ? `\n\nTo go faster, something needs replacing. ${upgrade.title}: ${upgrade.text}` : ''}`, 'info')
    return
  }
  const from = percent(info.score)
  const labels = options.map((o) => `${o.title}: ${from === null ? '' : `${from}% → `}${percent(o.info.score)}%`)
  const moves = ui.el('ol', { class: 'moves b-scroll bevel-thin-sunken' })
  let chosen
  const choose = (i) => {
    chosen = options[i]
    moves.replaceChildren(...chosen.moves.map((m) => ui.el('li', null, m)))
  }
  choose(0)
  const answer = await ui.sheet({
    title: 'Better wiring for the same gear',
    width: 440,
    ok: 'Use This',
    content: [
      options.length === 1
        ? ui.el('div', null, labels[0])
        : ui.radios('Wiring', labels.map((label, value) => ({ value, label })), { value: 0, onChange: (v) => choose(Number(v)) }),
      moves,
    ],
    submit: () => chosen,
  })
  if (!answer) return
  sel = null
  tab = 'tips'
  commit(answer.plan)
  toast(`Brewed. Up from ${from}% to ${percent(info.score)}%.`)
}

const HELP = `<p><b>Add</b> things by dragging them in from the left. <b>Wire</b> them by dragging from port to port, or onto a device to let it pick the port. Drag a plug out of its port to move it, or drop it on nothing to unplug it.</p>
  <p><b>Wi-Fi</b> works the same way: drag a client’s Wi-Fi badge onto a network name. A device can have several networks, but those on the same band share one radio.</p>
  <p><b>A cable</b> runs at the speed of its slower port. A path runs at the speed of its slowest cable. The cup shows how much of your gear’s speed gets through, between every pair of clients and out to the internet.</p>
  <p><b>Everyone Downloads</b> shares the line fairly between clients, and shows who ends up with what. The internet comes in on its own line: plug a router into it, and everything else in behind the router.</p>
  <p><b>A port</b> moves to the edge of the card that faces what it is plugged into: top, bottom, left or right. <b>Curved</b> and <b>Straight</b> in the View menu choose how cables are drawn. Straight ones run level and upright, with square corners.</p>
  <p>Wi-Fi speeds are rough real-world figures for a client near the access point. Fibre and copper ports are treated alike, and there are no VLANs or bonded cables yet.</p>
  <p>The wheel zooms, and dragging the background moves the plan. Right-click anything to see what you can do with it.</p>`

/** Focused as a whole, or a small window would open it scrolled down to its button. */
function help() {
  const text = ui.el('div', { class: 'help', tabIndex: 0 })
  text.innerHTML = HELP
  return ui.sheet({ title: 'How it works', width: 460, ok: 'Close', cancel: null, content: text })
}

const baseName = (p) => p.split('/').pop()
const stemOf = (p) => baseName(p).replace(/\.wireup$/i, '')

/** A path from the file panel, as we keep it: just the name when it is in our own folder. */
const keepPath = (p) => (p !== opened && p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p)

/*
 * Closing the window asks about unsaved work, but a tab that goes away does
 * not. So every change is also written to a draft in our own folder, and the
 * next window picks it up. Writes go out in order, and one that fails costs
 * only the safety net, so it is not worth interrupting anybody over.
 */
let usedDraft = false

function saveDraft() {
  const file = draftOf(path)
  const draft = { path, name: docName, dirty: isDirty(), base: savedText, text: serialise(plan) }
  if (file === DRAFT) {
    // A window Tracker opened leaves the shared one alone until it has work
    // of its own to keep there.
    if (opened && !draft.dirty && !usedDraft) return
    usedDraft = true
  }
  const done = file === DRAFT || draft.dirty ? bw.fs.write(file, JSON.stringify(draft)) : bw.fs.remove(file)
  void done.catch(() => {})
}

/**
 * Which draft a plan has. The file Tracker opened this window on gets its own,
 * and only while it has unsaved changes: looking at a file must not cost
 * somebody the untitled plan they left in the shared one. A file picked in a
 * panel is in the shared one, because the next window is not given that file
 * again and has nowhere else to look.
 */
function draftOf(where) {
  if (!where || where !== opened) return DRAFT
  let h = 0
  for (const c of where) h = (Math.imul(h, 31) + c.codePointAt(0)) >>> 0
  return `draft-${h.toString(36)}.json`
}

/** *Don't save*: the next window finds the plan as it was last saved, if it was. */
async function dropDraft() {
  const file = draftOf(path)
  if (file !== DRAFT || !savedText) return bw.fs.remove(file)
  await bw.fs.write(file, JSON.stringify({ path, name: docName, dirty: false, base: savedText, text: savedText }))
}

async function readDraft(where) {
  try {
    const d = JSON.parse(await bw.fs.read(draftOf(where)))
    return d && typeof d.text === 'string' ? { ...d, plan: parsePlan(d.text) } : null
  } catch { return null }
}

function adopt(next, { text = '', at = null, name = 'Untitled', clean = true }) {
  // Whoever left the opened file for this has been asked about its changes.
  if (draftOf(path) !== DRAFT && at !== path) void bw.fs.remove(draftOf(path)).catch(() => {})
  plan = next
  saved = clean ? next : null
  savedText = text
  path = at
  docName = name
  undoStack = []
  redoStack = []
  sel = null
  tab = 'tips'
  pair = { a: null, b: null }
  changed()
  fitView()
}

/** Ask the desktop for a file. One is null when the user backs out. */
async function pick(panel) {
  try {
    return await panel()
  } catch (err) {
    await bw.alert(err.message, 'stop')
    return null
  }
}
const ONLY_PLANS = { types: [EXT] }

/** False when the plan was not saved, which also keeps a closing window open. */
async function save(as) {
  land()
  let to = path
  if (as || !to) {
    const file = await pick(() => bw.savePanel(docName, ONLY_PLANS))
    if (!file) return false
    to = keepPath(file.path)
  }
  const text = serialise(plan)
  const was = plan
  try {
    await bw.fs.write(to, text)
  } catch {
    // The desktop has said why.
    toast('Not saved.')
    return false
  }
  if (to !== path && draftOf(path) !== DRAFT) void bw.fs.remove(draftOf(path)).catch(() => {})
  path = to
  docName = stemOf(to)
  saved = was
  savedText = text
  paintBar()
  saveDraft()
  toast('Saved.')
  return true
}

/** True when it is fine to throw the current plan away. */
async function settled() {
  land()
  if (!unsaved()) return true
  const answer = await bw.alert(`Save changes to "${path ? baseName(path) : docName}"?`, 'warn', ['Cancel', "Don't save", 'Save'])
  return answer === 1 || (answer === 2 && (await save(false)))
}

async function openFile() {
  if (!(await settled())) return
  const file = await pick(() => bw.openPanel(ONLY_PLANS))
  if (!file) return
  const at = keepPath(file.path)
  try {
    const text = (await bw.fs.read(at)) || ''
    adopt(readPlan(text), { text, at, name: stemOf(at) })
  } catch (err) {
    await bw.alert(`${file.name} could not be opened. ${err.message}`, 'stop')
  }
}

/** An empty file is a new plan, not a broken one. */
const readPlan = (text) => (text.trim() ? parsePlan(text) : emptyPlan())

const SETTINGS = 'settings.json'

/** Draw cables square or curved. Nothing about the plan changes, so there is nothing to undo or save. */
function drawSquare(on) {
  square = on
  paintScene()
  void bw.fs.write(SETTINGS, JSON.stringify({ cables: on ? 'straight' : 'curved' })).catch(() => {})
}

async function readSettings() {
  try { square = JSON.parse(await bw.fs.read(SETTINGS)).cables === 'straight' } catch { /* none yet: cables are curved */ }
}

const ACTS = {
  new: async () => { if (await settled()) adopt(emptyPlan(), {}) },
  example: async () => { if (await settled()) adopt(examplePlan(), { name: 'Example cafe' }) },
  open: openFile,
  save: () => save(false),
  saveas: () => save(true),
  undo: () => travel(undoStack, redoStack),
  redo: () => travel(redoStack, undoStack),
  tidy: () => { if (plan.nodes.length) { commit(tidy(plan)); fitView() } },
  help,
  brew: askBrew,
  hint: () => { $('.hint').hidden = true },
  zoomin: () => zoomBy(1.25),
  zoomout: () => zoomBy(0.8),
  fit: fitView,
  duplicate: () => duplicate(sel.id),
  rename: () => rename(sel.id),
  delete: () => { if (sel) remove(sel) },
}

const cableItems = () => [
  { label: 'Curved Cables', checked: !square, onSelect: () => drawSquare(false) },
  { label: 'Straight Cables', checked: square, onSelect: () => drawSquare(true) },
]
const FLOWS = [['', 'Quiet'], ['down', 'Everyone Downloads'], ['up', 'Everyone Uploads'], ['files', 'Read the NAS'], ['pair', 'Speed Test…']]

let menusFor = ''

/** The menu bar, sent again only when something in it is different. */
function paintMenus() {
  const has = plan.nodes.length > 0
  const what = sel && sel.type
  const now = [undoStack.length > 0, redoStack.length > 0, has, what, flowMode, square].join()
  if (now === menusFor) return
  menusFor = now
  // Not in the middle of a drag, and never ahead of a name still being typed.
  const act = (run) => () => { if (!gesture && !carry) { land(); void run() } }
  const item = (label, run, more) => ({ label, onSelect: act(run), ...more })
  const line = { separator: true }
  void bw.setMenus([
    { title: 'File', items: [
      item('New', ACTS.new, { shortcut: 'Alt+N' }),
      item('Open…', ACTS.open, { shortcut: 'Alt+O' }),
      item('Open the Example Cafe', ACTS.example),
      line,
      item('Save', ACTS.save, { shortcut: 'Alt+S' }),
      item('Save As…', ACTS.saveas, { shortcut: 'Alt+Shift+S' }),
      line,
      { label: 'Close', shortcut: 'Alt+W', onSelect: () => { land(); void bw.close() } },
    ] },
    { title: 'Edit', items: [
      item('Undo', ACTS.undo, { shortcut: 'Alt+Z', disabled: !undoStack.length }),
      item('Redo', ACTS.redo, { shortcut: 'Alt+Shift+Z', disabled: !redoStack.length }),
      line,
      item('Rename', ACTS.rename, { shortcut: 'F2', disabled: what !== 'node' }),
      item('Duplicate', ACTS.duplicate, { shortcut: 'Alt+D', disabled: what !== 'node' }),
      item(what === 'edge' ? 'Unplug' : 'Delete', ACTS.delete, { shortcut: 'Del', disabled: !what }),
    ] },
    { title: 'Add', items: [
      ...GEAR.map((s) => item(s.name, () => place(s))),
      line,
      ...CLIENTS.map((s) => item(s.name, () => place(s))),
    ] },
    { title: 'Plan', items: [
      item('Brew Better Wiring…', ACTS.brew, { shortcut: 'Alt+B' }),
      item('Tidy Up', ACTS.tidy, { shortcut: 'Alt+T', disabled: !has }),
    ] },
    { title: 'Traffic', items: FLOWS.map(([mode, label]) => item(label, () => setFlow(mode), { checked: flowMode === mode })) },
    { title: 'View', items: [
      item('Zoom In', ACTS.zoomin, { shortcut: 'Alt+=' }),
      item('Zoom Out', ACTS.zoomout, { shortcut: 'Alt+-' }),
      item('Show Everything', ACTS.fit, { shortcut: 'Alt+0' }),
      line,
      ...cableItems().map((i) => ({ ...i, onSelect: act(i.onSelect) })),
    ] },
    { title: 'Help', items: [item('How It Works', ACTS.help, { shortcut: 'F1' })] },
  ]).catch(() => {})
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('button, [data-tip]')
  if (!b || b.disabled) return
  const d = b.dataset
  if (d.act) void ACTS[d.act]()
  else if (d.flow !== undefined) setFlow(d.flow)
  else if (d.fix) { const t = tips[d.fix]; commit(t.fix); toast(`Now at ${percent(info.score)}%.`) }
  else if (d.tip) {
    // Point at what the tip is about, without leaving the list.
    const t = tips[d.tip]
    sel = t.edge ? { type: 'edge', id: t.edge } : t.nodes.length ? { type: 'node', id: t.nodes[0] } : sel
    paintScene()
  } else if (d.port) changePorts(sel.id, Math.abs(Number(d.port)), Number(d.port) > 0)
  else if (d.net) changeNetworks(sel.id, d.net)
  else if (d.pick) select({ type: 'edge', id: d.pick })
  else if (d.cut) {
    const keep = sel
    edit((p) => { dropLinks(p, (l) => l.id === d.cut); p.airs = p.airs.filter((w) => w.id !== d.cut) })
    sel = keep
  }
})

pane.addEventListener('change', (e) => { if (e.target.dataset.f) changeField(e.target.dataset.f, e.target) })
pane.addEventListener('input', paintBar)
pane.addEventListener('focusout', paintBar)
pane.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('input:not([type="checkbox"])')) e.target.blur() })

/* The keys that are not in the menus, which bind their own. */
document.addEventListener('keydown', (e) => {
  if (e.altKey || e.ctrlKey || e.metaKey || $('.b-sheet-scrim')) return
  const key = e.key.toLowerCase()
  if (e.target.matches('input, select')) return
  const node = e.target.closest('[data-node]')
  if (key === 'escape') {
    if (gesture) { endGesture(); paintScene() } else select(null)
  } else if (key === 'backspace' && sel && !gesture) {
    e.preventDefault()
    remove(sel)
  } else if (node && (key === 'enter' || key === ' ')) {
    e.preventDefault()
    if (flowMode === 'pair') pickForTest(node.dataset.node)
    else select({ type: 'node', id: node.dataset.node })
  } else if (node && !gesture && key.startsWith('arrow')) {
    e.preventDefault()
    const [dx, dy] = { arrowleft: [-12, 0], arrowright: [12, 0], arrowup: [0, -12], arrowdown: [0, 12] }[key]
    edit((p) => { const n = nodeOf(p, node.dataset.node); n.x += dx; n.y += dy })
  }
})

$('.legend').innerHTML = SPEEDS.map((s) => `<span><i style="background:${COLOURS[s]}"></i>${speedName(s)}</span>`).join('')

/* --- opening ------------------------------------------------------------------ */

async function start() {
  ;({ path: opened, root } = await bw.ready())
  bw.onSave(() => save(false))
  bw.onDiscard(dropDraft)
  await readSettings()
  const draft = await readDraft(opened)
  if (opened) {
    const name = stemOf(opened)
    let text = ''
    try {
      text = (await bw.fs.read(opened)) || ''
      const next = readPlan(text)
      // Unsaved work on this very file, if the file is still what it was.
      if (draft && draft.dirty && draft.path === opened && draft.base === text) {
        adopt(draft.plan, { text, at: opened, name, clean: false })
        toast('Picked up your unsaved changes.')
      } else adopt(next, { text, at: opened, name })
    } catch (err) {
      adopt(emptyPlan(), {})
      await bw.alert(`${baseName(opened)} could not be opened. ${err.message}`, 'stop')
    }
    return
  }
  if (draft) {
    // A file outside our folder is only ours to read while the window it was
    // picked in is open, so a draft of one comes back as a copy with no file.
    // It asks to be saved only if it was not: the rest is safe where it was.
    const ours = typeof draft.path === 'string' && !draft.path.startsWith('/')
    adopt(draft.plan, { text: draft.base || '', at: ours ? draft.path : null, name: typeof draft.name === 'string' ? draft.name : 'Untitled', clean: !draft.dirty })
    return
  }
  adopt(examplePlan(), { name: 'Example cafe' })
  $('.hint span').textContent = 'This cafe was wired in a hurry. Drag a plug to a faster port, or press Brew Better Wiring.'
  $('.hint').hidden = false
  fitView()
}

void start()

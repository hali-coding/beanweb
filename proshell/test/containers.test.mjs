import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createContainers, END, LIST, Refused } from '../containers.mjs'
import { createKeeps } from '../keeps.mjs'
import { checkRuntime } from '../image.mjs'
import { bytes, checkBody, containerBody, containerName, LABEL_USER, linuxName, terminalSize, volumeName } from '../plan.mjs'

const A = 'a'.repeat(32)
const B = 'b'.repeat(32)
const C = 'c'.repeat(32)
const limits = { memory: 1024 ** 3, nanoCpus: 1e9, pids: 512, disk: 5 * 1024 ** 3, storage: 2 * 1024 ** 3 }

const isAttach = (e) => e.body.Cmd[3] === 'bean-attach'
const says = { sessions: '' }

/** dockerode, as much of it as is used. */
function fakeDocker() {
  const boxes = new Map() // name -> { user, running, generation }
  const execs = []
  const volumes = new Set()
  const calls = []
  const err = (statusCode) => Object.assign(new Error(String(statusCode)), { statusCode })
  const box = (name) => {
    if (!boxes.has(name)) throw err(404)
    return boxes.get(name)
  }
  return {
    boxes, execs, calls, volumes,
    getVolume: (name) => ({ async remove() { if (!volumes.delete(name)) throw err(404) } }),
    async createContainer(body) {
      if (boxes.has(body.name)) throw err(409)
      calls.push(`create ${body.name}`)
      boxes.set(body.name, { body, running: false })
      for (const m of body.HostConfig.Mounts) volumes.add(m.Source)
    },
    async listContainers() {
      return [...boxes.values()].filter((b) => b.running).map((b) => ({ Labels: b.body.Labels }))
    },
    getContainer: (name) => ({
      async inspect() { return { State: { Running: box(name).running, StartedAt: 'since' }, Created: 'then', HostConfig: box(name).body.HostConfig } },
      async update(to) { assert.equal(box(name).running, false); calls.push(`update ${name}`); Object.assign(box(name).body.HostConfig, to) },
      async start() { calls.push(`start ${name}`); box(name).running = true },
      async stop() { if (!box(name).running) throw err(304); calls.push(`stop ${name}`); boxes.get(name).running = false },
      async remove() { box(name); calls.push(`remove ${name}`); boxes.delete(name) },
      async exec(body) {
        const exec = { name, body, sizes: [], stream: new PassThrough(), start: async () => exec.stream, resize: async (s) => void exec.sizes.push(s) }
        execs.push(exec)
        if (!isAttach(exec)) exec.stream.end(body.Cmd[2] === LIST ? says.sessions : '')
        return exec
      },
    }),
  }
}

function setup(options = {}) {
  const docker = fakeDocker()
  const clock = { now: 1_000_000 }
  const containers = createContainers({ docker, image: () => 'beancontainer:x', limits, maxRunning: 2, keeps: createKeeps({ fallback: 1 }), now: () => clock.now, ...options })
  return { docker, clock, containers }
}

test('the container is a fixed template that only the user varies', () => {
  const body = containerBody({ user: A, image: 'beancontainer:x', limits })
  const h = body.HostConfig
  assert.equal(h.Runtime, 'runsc')
  assert.equal(h.Privileged, false)
  assert.deepEqual(h.CapDrop, ['ALL'])
  for (const cap of ['SYS_ADMIN', 'NET_ADMIN', 'NET_RAW', 'SYS_PTRACE', 'SYS_MODULE', 'MKNOD']) assert.ok(!h.CapAdd.includes(cap), cap)
  for (const field of ['Binds', 'Devices', 'PidMode', 'IpcMode', 'UsernsMode', 'SecurityOpt', 'PortBindings']) assert.equal(h[field], undefined, field)
  assert.equal(h.NetworkMode, 'bridge')
  assert.equal(h.MemorySwap, h.Memory)
  assert.equal(h.StorageOpt.size, String(limits.disk))
  assert.equal(h.Mounts.length, 1)
  assert.deepEqual([h.Mounts[0].Type, h.Mounts[0].Source, h.Mounts[0].Target], ['volume', volumeName(A), '/storage'])
  assert.deepEqual(h.Mounts[0].VolumeOptions.DriverConfig, { Name: 'local', Options: { size: String(limits.storage) } })
  const other = containerBody({ user: B, username: '--privileged; rm', image: 'beancontainer:x', limits })
  assert.deepEqual(other.Cmd, ['bean-init', 'privileged-rm'])
  assert.equal(other.HostConfig.Mounts[0].Source, volumeName(B))
  const same = (b) => ({ ...b, name: 0, Labels: 0, Cmd: 0, HostConfig: { ...b.HostConfig, Mounts: 0 } })
  assert.deepEqual(same(other), same(body))
})

test('a BeanWeb name as a Linux one', () => {
  const names = {
    ada: 'ada', 'Ada.Lovelace@example.com': 'ada.lovelace', 'CORP\\ada': 'ada', 'Åsa Öberg': 'asa-oberg', '007': 'u007',
    安娜: 'bean', '': 'bean', '-rf': 'rf', '$(id)': 'id', 'a\nroot:x:0': 'a-root-x-0', '@ada': 'ada', '../etc': 'etc', _svc: '_svc',
  }
  for (const [given, name] of Object.entries(names)) assert.equal(linuxName(given), name, given)
  assert.equal(linuxName(undefined), 'bean')
  assert.equal(linuxName('x'.repeat(26) + '.y').length, 26)
})

test('sizes', () => {
  assert.deepEqual(terminalSize('120', '40'), { w: 120, h: 40 })
  assert.deepEqual(terminalSize('0', 'x'), { w: 80, h: 24 })
  assert.deepEqual(terminalSize(1e9, -1), { w: 80, h: 24 })
  assert.equal(bytes('5g'), 5 * 1024 ** 3)
  assert.throws(() => bytes('lots'))
})

test('the first window makes the container, and later ones reuse it', async () => {
  const { docker, containers } = setup()
  assert.equal((await containers.status(A)).state, 'none')
  const [one, two] = await Promise.all([containers.open(A, 'w1', 90, 30), containers.open(A, 'w2', 80, 24)])
  assert.deepEqual(docker.calls, [`create ${containerName(A)}`, `start ${containerName(A)}`])
  assert.deepEqual(docker.execs[0].sizes, [{ w: 90, h: 30 }])
  assert.equal(docker.execs[0].body.User, '1000:1000')
  one.leave()
  two.leave()
  await containers.stop(A)
  assert.equal((await containers.status(A)).state, 'stopped')
  await containers.open(A, 'w3', 80, 24)
  assert.equal(docker.calls.filter((c) => c.startsWith('create')).length, 1, 'a stopped container is started, never remade')
})

test('one user cannot reach another\'s window or container', async () => {
  const { docker, containers } = setup()
  await containers.open(A, 'w1', 80, 24)
  assert.equal(await containers.resize(B, 'w1', 10, 10), false)
  await containers.reset(B)
  assert.ok(docker.boxes.has(containerName(A)))
  assert.equal(docker.boxes.get(containerName(A)).body.Labels[LABEL_USER], A)
  assert.equal(await containers.resize(A, 'w1', 100, 50), true)
})

test('leaving detaches the old window, once', async () => {
  const { docker, containers } = setup()
  const shell = await containers.open(A, 'w1', 80, 24)
  shell.leave()
  shell.leave()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(docker.execs.slice(1).map((e) => e.body.Cmd), [['bean-detach', 'w1']])
})

test('a container stops when its time is up, one with a window does not, and nothing is removed', async () => {
  const { docker, clock, containers } = setup()
  await containers.open(A, 'w1', 80, 24)
  const b = await containers.open(B, 'w1', 80, 24)
  b.leave()
  clock.now += 59_999
  await containers.stopIdle()
  assert.equal((await containers.status(B)).state, 'running')
  clock.now += 1
  await containers.stopIdle()
  assert.equal((await containers.status(B)).state, 'stopped')
  assert.ok(!docker.calls.some((c) => c.startsWith('remove')))
  clock.now += 1e9
  await containers.stopIdle()
  assert.equal((await containers.status(A)).state, 'running')
})

test('each user says how long, and until stopped is for ever', async () => {
  const { clock, containers } = setup()
  for (const user of [A, B]) (await containers.open(user, 'w1', 80, 24)).leave()
  await containers.keep(A, null)
  await containers.keep(B, 30)
  assert.equal((await containers.status(A)).keep, null)
  assert.equal((await containers.status(C)).keep, 1, 'the server\'s own, until they say')
  clock.now += 30 * 60_000 - 1
  await containers.stopIdle()
  assert.equal((await containers.status(B)).state, 'running')
  clock.now += 1e12
  await containers.stopIdle()
  assert.equal((await containers.status(B)).state, 'stopped')
  assert.equal((await containers.status(A)).state, 'running')
})

test('what was chosen outlives the broker, and an erased user', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'keeps-')), 'keep.json')
  const keeps = createKeeps({ file, fallback: 120 })
  keeps.set(A, null)
  keeps.set(B, 30)
  keeps.forget(B)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { [A]: null })
  const again = createKeeps({ file, fallback: 120 })
  assert.equal(again.get(A), null)
  assert.equal(again.get(B), 120)
  writeFileSync(file, '{"half')
  const said = []
  assert.equal(createKeeps({ file, fallback: 120, log: (l) => said.push(l) }).get(A), 120)
  assert.equal(said.length, 1)
  const lost = createKeeps({ file: '/nowhere/keep.json', fallback: 120 })
  assert.throws(() => lost.set(A, 5))
  assert.equal(lost.get(A), 120, 'never claimed when it was not kept')
})

test('a container found running after a restart gets its full time', async () => {
  const first = setup()
  await first.containers.open(A, 'w1', 80, 24)
  const clock = { now: 5e9 }
  const again = createContainers({ docker: first.docker, image: () => 'x', limits, maxRunning: 2, keeps: createKeeps({ fallback: 1 }), now: () => clock.now })
  await again.stopIdle()
  assert.equal((await again.status(A)).state, 'running')
  clock.now += 60_000
  await again.stopIdle()
  assert.equal((await again.status(A)).state, 'stopped')
})

test('after a restart the first window back clears the old ones, once', async () => {
  const { docker, containers } = setup()
  await containers.open(A, 'w1', 80, 24)
  await containers.open(A, 'w2', 80, 24)
  const cmds = () => docker.execs.map((e) => (isAttach(e) ? 'attach' : 'detach'))
  assert.deepEqual(cmds(), ['attach', 'attach'], 'nothing to clear in one just started')
  const again = createContainers({ docker, image: () => 'x', limits, maxRunning: 2, keeps: createKeeps({ fallback: 1 }) })
  await Promise.all([again.open(A, 'w3', 80, 24), again.open(A, 'w4', 80, 24)])
  assert.deepEqual(cmds().slice(2), ['detach', 'attach', 'attach'])
})

test('a full server refuses, and takes nobody\'s container', async () => {
  const { docker, containers } = setup()
  const a = await containers.open(A, 'w1', 80, 24)
  await containers.open(B, 'w1', 80, 24)
  a.leave()
  await assert.rejects(containers.open(C, 'w1', 80, 24), (e) => e instanceof Refused && !e.retry)
  assert.equal((await containers.status(A)).state, 'running', 'idle or not')
  assert.equal(docker.boxes.has(containerName(C)), false)
  await containers.open(A, 'w2', 80, 24) // its own user is not refused
  await containers.reset(A)
  await containers.open(C, 'w1', 80, 24) // and the refused id is free again
})

test('the check runs what users run, and is nobody\'s', async () => {
  const body = checkBody({ image: 'x', limits })
  assert.deepEqual(body.HostConfig, containerBody({ user: 'check', image: 'x', limits }).HostConfig)
  assert.equal(body.Labels, undefined)
  const docker = (StatusCode) => {
    const done = []
    const container = { start: async () => {}, wait: async () => ({ StatusCode }), remove: async () => void done.push('removed') }
    return { done, getVolume: () => ({ remove: async () => {} }), getContainer: () => container, createContainer: async () => container }
  }
  await checkRuntime(docker(0), { image: 'x', limits })
  const bad = docker(1)
  await assert.rejects(checkRuntime(bad, { image: 'x', limits }))
  assert.equal(bad.done.length, 2, 'the last one, and its own')
})

test('a reset keeps the storage, and an erase does not', async () => {
  const { docker, containers } = setup()
  await containers.open(A, 'w1', 80, 24, 'ada')
  await containers.open(B, 'w1', 80, 24, 'bob')
  assert.deepEqual(docker.boxes.get(containerName(A)).body.Cmd, ['bean-init', 'ada'])
  await containers.reset(A)
  assert.ok(docker.volumes.has(volumeName(A)))
  await containers.erase(A)
  await containers.erase(A) // nothing there is not an error
  assert.deepEqual([...docker.volumes], [volumeName(B)])
})

test('reset removes the container, and before the image is ready says to wait', async () => {
  let image = 'x'
  const { containers } = setup({ image: () => image })
  await containers.open(A, 'w1', 80, 24)
  await containers.reset(A)
  assert.equal((await containers.status(A)).state, 'none')
  await containers.reset(A) // nothing there is not an error
  image = null
  await assert.rejects(containers.open(A, 'w2', 80, 24), (e) => e instanceof Refused && e.retry)
})

test('a window that closed while it waited does not undo a stop', async () => {
  const { containers } = setup()
  ;(await containers.open(A, 'w1', 80, 24)).leave()
  let closed = false
  const stopping = containers.stop(A)
  const late = containers.open(A, 'w2', 80, 24, 'ada', { hasLeft: () => closed })
  closed = true
  await stopping
  await assert.rejects(late, Refused)
  assert.equal((await containers.status(A)).state, 'stopped')
  await containers.open(A, 'w2', 80, 24) // and is not left counted
})

test('an administrator\'s limits hold for what starts after them, and stop nobody', async () => {
  const { docker, containers } = setup()
  const memory = () => docker.boxes.get(containerName(A)).body.HostConfig.Memory
  await containers.open(A, 'w1', 80, 24)
  await containers.open(B, 'w1', 80, 24)
  await assert.rejects(containers.open(C, 'w1', 80, 24, 'c', { limits: { running: 2 } }), Refused)
  await containers.open(C, 'w1', 80, 24, 'c', { limits: { running: 3, memory: 512 } })
  assert.equal(docker.boxes.get(containerName(C)).body.HostConfig.Memory, 512)
  await containers.open(A, 'w2', 80, 24, 'a', { limits: { running: 1, memory: 2048 } })
  assert.equal(memory(), limits.memory, 'never changed under a running one')
  await containers.stop(C)
  await containers.stop(A)
  await containers.open(A, 'w3', 80, 24, 'a', { limits: { memory: 2048 } })
  assert.equal(memory(), 2048)
  assert.equal(docker.boxes.get(containerName(A)).body.HostConfig.MemorySwap, 2048)
  await containers.stop(A)
  await containers.open(A, 'w4', 80, 24)
  assert.equal(memory(), limits.memory, 'and back to this server\'s own')
})

test('the overview is every running container and this server\'s own limits', async () => {
  const { clock, containers } = setup({ ceiling: 5 })
  await containers.open(A, 'w1', 80, 24)
  ;(await containers.open(B, 'w1', 80, 24)).leave()
  await containers.keep(B, null)
  const both = await containers.overview()
  assert.deepEqual([both.defaults, both.ceiling], [{ memory: limits.memory, running: 2 }, 5])
  const shared = { started: 'since', memory: limits.memory }
  assert.deepEqual(both.running, [
    { user: A, windows: 1, idleSince: null, keep: 1, ...shared },
    { user: B, windows: 0, idleSince: clock.now, keep: null, ...shared },
  ])
  await containers.stop(B)
  assert.deepEqual((await containers.overview()).running.map((c) => c.user), [A])
})

test('each tab has a shell of its own, listed oldest first and ended alone', async () => {
  const { docker, containers } = setup()
  says.sessions = '200 tab-0000000a busy vim\r\n100 main idle bash\r\n50 mine busy htop\r\nno server running\r\n'
  assert.deepEqual(await containers.shells(A), [], 'and looking starts nothing')
  await containers.end(A, 'main')
  assert.deepEqual(docker.calls, [])
  await containers.open(A, 'w1', 80, 24)
  await containers.open(A, 'w2', 80, 24, 'a', { shell: 'tab-0000000a' })
  assert.deepEqual(docker.execs.map((e) => e.body.Cmd.slice(3)), [['bean-attach', 'w1', 'main'], ['bean-attach', 'w2', 'tab-0000000a']])
  assert.match(docker.execs[0].body.Cmd[2], /new-session -A -s "\$\{2:-main\}"/, 'the script goes along, for a container older than it')
  assert.deepEqual(await containers.shells(A), [{ name: 'main', command: 'bash', busy: false }, { name: 'tab-0000000a', command: 'vim', busy: true }])
  await containers.end(A, 'tab-0000000a')
  assert.deepEqual(docker.execs.at(-1).body.Cmd.slice(2), [END, 'end', 'tab-0000000a'])
  assert.equal((await containers.status(A)).state, 'running')
  says.sessions = ''
})

test('tells a prompt from a program, and ends a shell with all in it', { skip: spawnSync('tmux', ['-V']).error && 'no tmux here' }, async (t) => {
  const env = { ...process.env, TMUX_TMPDIR: mkdtempSync(join(tmpdir(), 'bean-tmux-')) }
  delete env.TMUX
  const tmux = (...args) => execFileSync('tmux', ['-L', 'beancontainer', '-f', '/dev/null', ...args], { env }).toString()
  const sh = (script, ...args) => spawnSync('sh', ['-c', script, ...args], { env }).stdout.toString()
  const until = async (pattern) => {
    for (let i = 0; i < 100 && !pattern.test(sh(LIST)); i++) await new Promise((r) => setTimeout(r, 50))
    assert.match(sh(LIST), pattern)
  }
  t.after(() => tmux('kill-server'))
  for (const name of ['main', 'tab-0000000a']) tmux('new-session', '-d', '-s', name, 'exec env -u TMUX bash --norc')
  await until(/main idle bash\n\d+ tab-0000000a idle bash\n$/)
  tmux('send-keys', '-t', '=tab-0000000a:', 'sleep 60', 'Enter')
  await until(/main idle bash\n\d+ tab-0000000a busy sleep\n$/)
  const pid = Number(tmux('list-panes', '-t', '=tab-0000000a:', '-F', '#{pane_pid}'))
  const alive = () => spawnSync('kill', ['-0', String(pid)]).status === 0
  assert.ok(alive())
  sh(END, 'end', 'tab-0000000a')
  sh(END, 'end', 'tab-0000000b')
  await until(/^\d+ main idle bash\n$/)
  assert.equal(alive(), false, 'its bash is gone too')

  tmux('new-session', '-d', '-s', 'tab-0000000c', `exec sh -c 'trap "" HUP; while :; do sleep 0.1; done'`)
  await until(/tab-0000000c busy/)
  const deaf = tmux('list-panes', '-t', '=tab-0000000c:', '-F', '#{pane_pid}').trim()
  sh(END, 'end', 'tab-0000000c')
  for (let i = 0; i < 20 && spawnSync('kill', ['-0', deaf]).status === 0; i++) await new Promise((r) => setTimeout(r, 50))
  assert.notEqual(spawnSync('kill', ['-0', deaf]).status, 0, 'nor does one that hears no hangup stay')
})

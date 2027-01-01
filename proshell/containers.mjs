import { containerBody, containerName, execBody, LABEL_USER, SHELL, SHELL_USER, terminalSize, volumeName } from './plan.mjs'

/**
 * Every user's container: made on first use, stopped when nobody has had a
 * window on it for as long as its user chose (`keeps.mjs`), and removed only by
 * a reset. A full server refuses whoever comes next and never stops someone
 * else's. The container's own filesystem is the user's disk, so a reset loses
 * what is in it, all but their storage: that is a volume, and only `erase`
 * removes it.
 *
 * What is known about windows is in memory. After a restart of this process
 * every window has been cut off and reconnects, and a container found running
 * counts as idle from that moment. The windows' ends inside it are still there,
 * though, so the first to come back clears them away.
 *
 * Docker is injected (a dockerode instance), so this tests against a fake.
 */

/** A refusal with a sentence for the user. `retry`: it will pass by itself. */
export class Refused extends Error {
  constructor(message, { retry = false } = {}) {
    super(message)
    this.retry = retry
  }
}

const gone = (err) => {
  if (err.statusCode !== 404) throw err
  return null
}
const already = (err) => {
  if (err.statusCode !== 304 && err.statusCode !== 404) throw err
}

const TMUX = ['tmux', '-L', 'beancontainer']

/**
 * A line for each shell: when it was made, its name, `idle` or `busy`, and the
 * program in front. Read from /proc, because tmux cannot tell under gVisor and
 * says `env` whatever runs. Field 8 of `stat` is the process group in front, and
 * the program's name before it may have spaces in it.
 */
export const LIST = `${TMUX.join(' ')} list-sessions -F '#{session_created} #{session_name} #{pane_pid}' | while read -r at name pid; do
  stat="$(cat "/proc/$pid/stat" 2>/dev/null)"
  set -- \${stat##*) }
  front="\${6:-none}"
  program="$(cat "/proc/$front/comm" 2>/dev/null)"
  state=busy
  [ "$front" = "$pid" ] && [ "$program" = bash ] && state=idle
  echo "$at $name $state $program"
done`

/**
 * End the shell named $1. Under gVisor its bash can outlive its terminal, and
 * one signal does not always end it: so it is told until it goes, and after two
 * seconds made to.
 */
export const END = `pids="$(${TMUX.join(' ')} list-panes -s -t "=$1:" -F '#{pane_pid}')" || exit 0
${TMUX.join(' ')} kill-session -t "=$1"
for pid in $pids; do
  tries=0
  while kill -HUP "$pid" 2>/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -le 10 ] || { kill -KILL "$pid"; break; }
    sleep 0.2
  done
done`

export function createContainers({ docker, image, limits, maxRunning, ceiling = null, keeps, maxWindows = 16, now = Date.now, log = () => {} }) {
  /** user -> Map(window id -> { exec }), the exec missing while it is being opened */
  const windows = new Map()
  /** user -> when their last window went */
  const idleSince = new Map()
  /** Whose container has had its left-over windows cleared, or started since this process did. */
  const clean = new Set()
  /** What must not overlap: one user's start, stop and reset; and all starts, which share the limit. */
  const queues = new Map()

  function queued(key, fn) {
    const run = (queues.get(key) ?? Promise.resolve()).then(fn)
    const settled = run.catch(() => undefined).then(() => {
      if (queues.get(key) === settled) queues.delete(key)
    })
    queues.set(key, settled)
    return run
  }

  const inspect = (user) => docker.getContainer(containerName(user)).inspect().catch(gone)
  const count = (user) => windows.get(user)?.size ?? 0

  async function running() {
    const list = await docker.listContainers({ filters: { label: [LABEL_USER], status: ['running'] } })
    return list.map((c) => {
      const user = c.Labels[LABEL_USER]
      if (!count(user) && !idleSince.has(user)) idleSince.set(user, now())
      return { user, windows: count(user), idleSince: idleSince.get(user) ?? now() }
    })
  }

  async function halt(user) {
    await docker.getContainer(containerName(user)).stop({ t: 5 }).catch(already)
    idleSince.delete(user)
  }

  /** `chosen` is an administrator's `{ memory, running }`, either of which may be missing. */
  async function ensureRunning(user, username, chosen) {
    const info = await inspect(user)
    if (info?.State.Running) {
      if (!clean.has(user)) await detachAll(user).catch((err) => log(`[proshell] detach ${user}: ${err.message}`))
      clean.add(user)
      return
    }
    const tag = image()
    if (!info && !tag) throw new Refused('BeanContainer is still being set up. This takes a few minutes the first time.', { retry: true })
    await queued('*starts', async () => {
      const up = await running()
      if (up.length >= (chosen.running ?? maxRunning)) {
        throw new Refused('Every BeanContainer this server has room for is running. Try again later, or ask an administrator.')
      }
      const memory = chosen.memory ?? limits.memory
      const container = docker.getContainer(containerName(user))
      if (!info) await docker.createContainer(containerBody({ user, username, image: tag, limits: { ...limits, memory } }))
      // Only ever while it is stopped: a smaller limit would kill what is running.
      else if (info.HostConfig.Memory !== memory) await container.update({ Memory: memory, MemorySwap: memory })
      await container.start().catch(already)
    })
    clean.add(user)
    log(`[proshell] started ${user}`)
  }

  function closed(user, id) {
    const mine = windows.get(user)
    if (!mine?.delete(id)) return
    if (!mine.size) {
      windows.delete(user)
      idleSince.set(user, now())
    }
  }

  async function detach(user, id) {
    const exec = await docker
      .getContainer(containerName(user))
      .exec({ Cmd: ['bean-detach', id], User: SHELL_USER })
    await exec.start({ Detach: true })
  }

  /** Run something in the user's container to its end, or for five seconds; what it said. */
  async function run(user, Cmd) {
    const exec = await docker.getContainer(containerName(user)).exec({ Cmd, User: SHELL_USER, AttachStdout: true, Tty: true })
    const stream = await exec.start({ hijack: true, stdin: false, Tty: true })
    let said = ''
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5000)
      const done = () => (clearTimeout(timer), resolve())
      stream.on('data', (chunk) => (said += chunk)).on('end', done).on('close', done).on('error', done)
    })
    stream.destroy()
    return said
  }

  /** Waited for, so that it cannot catch the window about to be opened. */
  const detachAll = (user) =>
    run(user, ['sh', '-c', `${TMUX.join(' ')} list-clients -F '#{client_name}' | while read -r c; do ${TMUX.join(' ')} detach-client -t "$c"; done`])

  async function remove(user) {
    await docker.getContainer(containerName(user)).remove({ force: true, v: true }).catch(gone)
    idleSince.delete(user)
  }

  return {
    async status(user) {
      const info = await inspect(user)
      return { state: !info ? 'none' : info.State.Running ? 'running' : 'stopped', created: info?.Created ?? null, ready: !!image(), keep: keeps.get(user) }
    },

    /**
     * Open the user's shell: a duplex stream of terminal bytes, and how to leave
     * it. `limits` are an administrator's, for a container this starts. `hasLeft` is asked once it is this window's turn: one that closed while it
     * waited behind a stop must not start the container again.
     */
    open: (user, id, cols, rows, username, { shell = 'main', limits: chosen = {}, hasLeft = () => false } = {}) =>
      queued(user, async () => {
        if (hasLeft()) throw new Refused('The window has closed.')
        if (count(user) >= maxWindows) throw new Refused('Your BeanContainer is open in too many tabs.')
        if (windows.get(user)?.has(id)) throw new Refused('That tab is already connected.')
        // Counted from here, so that it is not idle while its user comes back.
        const window = { exec: null }
        if (!windows.has(user)) windows.set(user, new Map())
        windows.get(user).set(id, window)
        let exec, stream
        try {
          await ensureRunning(user, username, chosen)
          exec = await docker.getContainer(containerName(user)).exec(execBody(id, shell))
          stream = await exec.start({ hijack: true, stdin: true, Tty: true })
        } catch (err) {
          closed(user, id)
          throw err
        }
        window.exec = exec
        idleSince.delete(user)
        await exec.resize(terminalSize(cols, rows)).catch(() => undefined)
        let left = false
        return {
          stream,
          leave() {
            if (left) return
            left = true
            closed(user, id)
            stream.destroy()
            detach(user, id).catch(() => undefined)
          },
        }
      }),

    /** The shells there are, oldest first, what each is running, and whether that is more than its prompt. None in a container that is stopped. */
    async shells(user) {
      if (!(await inspect(user))?.State.Running) return []
      const said = await run(user, ['sh', '-c', LIST])
      return said
        .split(/\r?\n/)
        .map((line) => /^(\d+) (\S+) (idle|busy) ?(.*)$/.exec(line))
        .filter((m) => m && SHELL.test(m[2]))
        .sort((a, b) => a[1] - b[1])
        .map(([, , name, state, command]) => ({ name, command, busy: state === 'busy' }))
    },

    /** End one shell and what runs in it. The others, and the container, stay. */
    end: (user, shell) =>
      queued(user, async () => {
        if ((await inspect(user))?.State.Running) await run(user, ['sh', '-c', END, 'end', shell])
      }),

    async resize(user, id, cols, rows) {
      const window = windows.get(user)?.get(id)
      if (window?.exec) await window.exec.resize(terminalSize(cols, rows)).catch(() => undefined)
      return !!window
    },

    /** How long it runs with no window open: minutes, or null for until it is stopped. */
    keep: (user, minutes) => queued(user, () => keeps.set(user, minutes)),

    /** End what runs in it and keep its files. The next window starts it again. */
    stop: (user) => queued(user, () => halt(user)),

    /** Remove the container. The next window starts afresh, with the same storage. */
    reset: (user) =>
      queued(user, async () => {
        await remove(user)
        log(`[proshell] reset ${user}`)
      }),

    /** Remove the container and the storage: a factory reset, or a user who is gone. */
    erase: (user) =>
      queued(user, async () => {
        await remove(user)
        await docker.getVolume(volumeName(user)).remove().catch(gone)
        keeps.forget(user)
        log(`[proshell] erased ${user}`)
      }),

    /**
     * Every container that runs, and what this server was set up with: what holds
     * where an administrator has chosen nothing, and the memory there is for all of
     * them together, null where nobody has said.
     */
    async overview() {
      const list = await Promise.all(
        (await running()).map(async (c) => {
          const info = await inspect(c.user)
          return info?.State.Running
            ? { ...c, idleSince: c.windows ? null : c.idleSince, keep: keeps.get(c.user), started: info.State.StartedAt, memory: info.HostConfig.Memory }
            : null
        }),
      )
      return { running: list.filter(Boolean), defaults: { memory: limits.memory, running: maxRunning }, ceiling }
    },

    /** One pass over the containers whose time is up. */
    async stopIdle() {
      for (const { user } of await running()) {
        await queued(user, async () => {
          const since = idleSince.get(user)
          const keep = keeps.get(user)
          if (keep === null || count(user) || since === undefined || now() - since < keep * 60_000) return
          await halt(user)
          log(`[proshell] stopped ${user}, its time was up`)
        })
      }
    },
  }
}

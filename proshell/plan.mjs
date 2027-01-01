/**
 * The pure half: what a user's container looks like.
 *
 * **The container body is a fixed template**, as the app deployer's is. A
 * request contributes whose container it is, and the name of the account in it,
 * so there is no route from a browser to `Privileged`, a mount or another
 * runtime. The one mount is the user's own storage, a volume named like the
 * container.
 *
 * It is looser than the deployer's in the two places a shell needs: the root
 * filesystem is writable, because it *is* the user's disk, and
 * `no-new-privileges` is off, because sudo is setuid. gVisor is what makes that
 * reasonable: root in here is root on a kernel of its own, not on the host's.
 */

import { readFileSync } from 'node:fs'

export const LABEL_USER = 'beanweb.pro.container.user'
export const RUNTIME = 'runsc'
/** By number: the account's name is the user's, and `image/bean-init` makes it. */
export const SHELL_USER = '1000:1000'
export const STORAGE = '/storage'

export const containerName = (user) => `bean-${user}`
export const volumeName = (user) => `bean-${user}-storage`

/**
 * A BeanWeb user name as a Linux one: `Ada.Lovelace@example.com` is
 * `ada.lovelace`. One with nothing Linux can write is `bean`. A name the
 * system already uses is for `bean-init` to avoid, as it can see them.
 */
export function linuxName(username) {
  const name = String(username ?? '')
    .replace(/^.*\\/, '') // DOMAIN\ada
    .replace(/(?!^)@.*$/, '')
    .normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 27) // of 32, leaving room for `-user`
    .replace(/[-.]+$/, '')
  if (!name) return 'bean'
  return /^[a-z_]/.test(name) ? name : `u${name}`
}

/** Docker's default set without NET_RAW and MKNOD: enough for apt and sudo. */
const CAPABILITIES = [
  'AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL',
  'NET_BIND_SERVICE', 'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT',
]

export function containerBody({ user, username, image, limits }) {
  return {
    name: containerName(user),
    Image: image,
    Cmd: ['bean-init', linuxName(username)],
    Hostname: 'beancontainer',
    Labels: { [LABEL_USER]: user },
    HostConfig: {
      Runtime: RUNTIME,
      NetworkMode: 'bridge',
      Privileged: false,
      Init: true,
      // Started when someone opens a window, never by the daemon.
      RestartPolicy: { Name: 'no' },
      CapDrop: ['ALL'],
      CapAdd: CAPABILITIES,
      Memory: limits.memory,
      MemorySwap: limits.memory,
      NanoCpus: limits.nanoCpus,
      PidsLimit: limits.pids,
      StorageOpt: { size: String(limits.disk) },
      // Made with the container if there is none, and outlives it. The size is
      // the one it was made with: Docker ignores this for one that exists.
      Mounts: [{
        Type: 'volume', Source: volumeName(user), Target: STORAGE,
        VolumeOptions: { DriverConfig: { Name: 'local', Options: { size: String(limits.storage) } } },
      }],
      // Nothing reads it, and it would grow outside the container's own limit.
      LogConfig: { Type: 'none', Config: {} },
    },
  }
}

/**
 * The same container with nothing to do, to find out whether this host can run
 * one at all. No user's label, so that nothing takes it for theirs.
 */
export function checkBody({ image, limits }) {
  const { Labels: _none, ...body } = containerBody({ user: 'check', image, limits })
  return { ...body, name: 'beancontainer-check', Cmd: ['touch', `${STORAGE}/check`] }
}

/** One shell of a user's: the first, or one of the tabs opened after it. A tmux session's name. */
export const SHELL = /^(main|tab-[0-9a-f]{8})$/
const ATTACH = readFileSync(new URL('./image/bean-attach', import.meta.url), 'utf8')

export function execBody(id, shell = 'main') {
  return {
    Cmd: ['sh', '-c', ATTACH, 'bean-attach', id, shell],
    User: SHELL_USER,
    WorkingDir: '/',
    Env: ['TERM=xterm-256color', 'COLORTERM=truecolor'],
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: true,
  }
}

/** A terminal size as asked for, or the usual one. */
export function terminalSize(cols, rows) {
  const within = (v, max, fallback) => {
    const n = Number(v)
    return Number.isInteger(n) && n >= 1 && n <= max ? n : fallback
  }
  return { w: within(cols, 1000, 80), h: within(rows, 500, 24) }
}

/** `512m`, `5g` in bytes. */
export function bytes(v) {
  const m = /^(\d+)([kmg]?)$/i.exec(String(v).trim())
  if (!m) throw new Error(`"${v}" is not a size like 512m`)
  return Number(m[1]) * { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2].toLowerCase()]
}

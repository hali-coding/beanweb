/**
 * BeanContainer's client: its few requests, and the address of its socket.
 * The other end is `proserver/containers.mjs`.
 */
import { BASE_URL } from './api'

/** How a socket said it ended. Below 4000 the connection was simply lost. */
export const CLOSE = { ended: 4000, notAllowed: 4001, refused: 4002, retry: 4003 } as const

/** One tab's shell: the first, or `tab-` and eight hex digits. */
export interface Shell {
  name: string
  /** The program in front, if that could be read. */
  command: string
  /** More than its prompt is in front. */
  busy: boolean
}
export const FIRST = 'main'
export const newShell = () => `tab-${windowId().slice(0, 8)}`

/** The shells there are, oldest first; null if that could not be read. */
async function shells(): Promise<Shell[] | null> {
  try {
    const res = await fetch(`${BASE_URL}/container/shells`, { credentials: 'same-origin', headers: { 'X-BeanWeb': '1' } })
    const list = res.ok ? ((await res.json()) as { shells?: unknown }).shells : null
    return Array.isArray(list) ? (list as Shell[]) : null
  } catch {
    return null
  }
}

async function post(path: string, body: unknown = {}): Promise<void> {
  let res: Response
  try {
    res = await fetch(`${BASE_URL}/container/${path}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-BeanWeb': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch {
    throw new Error('The BeanWeb server could not be reached.')
  }
  if (res.ok) return
  const answer = (await res.json().catch(() => null)) as { error?: unknown } | null
  throw new Error(typeof answer?.error === 'string' ? answer.error : `The BeanWeb server said ${res.status}.`)
}

/** Minutes with no window open before the container stops, null for never, undefined if it could not be read. */
async function kept(): Promise<number | null | undefined> {
  try {
    const res = await fetch(`${BASE_URL}/container`, { credentials: 'same-origin', headers: { 'X-BeanWeb': '1' } })
    const keep = res.ok ? ((await res.json()) as { keep?: unknown }).keep : undefined
    return keep === null || typeof keep === 'number' ? keep : undefined
  } catch {
    return undefined
  }
}

/** How long a container is kept, in words. */
export function keepLabel(minutes: number | null): string {
  if (minutes === null) return 'Until stopped'
  const hours = minutes / 60
  const [n, unit] = Number.isInteger(hours) ? [hours, 'hour'] : [minutes, 'minute']
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}

export const containerApi = {
  shells,
  /** Ends one shell and what runs in it. */
  end: (shell: string) => post('end', { shell }),
  kept,
  keep: (minutes: number | null) => post('keep', { minutes }),
  /** Ends what is running and keeps the files; the next window starts it again. */
  stop: () => post('stop'),
  /** Removes the container, not its storage; the next window makes a new one. */
  reset: () => post('reset'),
  /** A reset, and the storage a reset keeps. */
  erase: () => post('erase'),
  resize: (id: string, cols: number, rows: number) => post('resize', { id, cols, rows }),
}

export function attachUrl(id: string, shell: string, cols: number, rows: number, from: Location = window.location): string {
  const url = new URL(`${BASE_URL}/container/attach`, from.href)
  url.protocol = from.protocol === 'https:' ? 'wss:' : 'ws:'
  url.search = new URLSearchParams({ id, shell, cols: String(cols), rows: String(rows) }).toString()
  return url.href
}

/** `crypto.randomUUID` is missing on plain http, where an office may well run this. */
export function windowId(): string {
  const hex = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')
}

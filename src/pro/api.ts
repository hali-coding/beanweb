/**
 * The Pro edition's client for its server, mounted at `/api/pro`.
 *
 * A relative, same-origin base for the reason `lib/packages/coffeeshop.ts`
 * gives: nginx proxies it in production and `vite.config.ts` in development,
 * so moving between them is a deployment change, not a code change. The
 * session is an HttpOnly cookie scoped to this path -- no script here ever
 * sees a token -- so every call sends credentials and none carries one.
 *
 * Everything the server sends is parsed as untrusted, as Coffee Shop's
 * listings are: a field of the wrong type falls back to the most restrictive
 * reading, never the most permissive one.
 */

import type { Policy, PolicyUser } from '@/lib/policy'
import type { DriveConflict, DriveNode, Version } from '@/lib/drives'
import type { SharedNode } from '@/lib/sharedDrive'

export const BASE_URL = '/api/pro'

export class ProError extends Error {
  readonly status: number
  constructor(message: string, status = 0) {
    super(message)
    this.name = 'ProError'
    this.status = status
  }
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(`${BASE_URL}${path}`, {
      credentials: 'same-origin',
      ...init,
      headers: { 'X-BeanWeb': '1', ...(init.headers ?? {}) },
    })
  } catch {
    throw new ProError('The BeanWeb server could not be reached.')
  }
}

async function json(res: Response): Promise<unknown> {
  try {
    return await res.json()
  } catch {
    throw new ProError('The BeanWeb server sent something that is not JSON.', res.status)
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []

/* --- session ------------------------------------------------------------- */

export interface Session {
  user: PolicyUser
  policy: Omit<Policy, 'user'>
}

/** Apps the Pro edition never offers, whatever a policy says. See CLAUDE.md. */
export const PRO_EXCLUDED_APPS = ['claude']

export function parseSession(body: unknown): Session | null {
  if (!isObj(body) || !isObj(body.user) || typeof body.user.name !== 'string') return null
  const u = body.user
  const p = isObj(body.policy) ? body.policy : {}
  return {
    user: {
      name: u.name as string,
      displayName: typeof u.displayName === 'string' ? u.displayName : (u.name as string),
      groups: strings(u.groups),
      admin: u.admin === true,
      capabilities: strings(u.capabilities),
    },
    policy: {
      apps: p.apps === '*' ? '*' : strings(p.apps),
      deny: [...new Set([...strings(p.deny), ...PRO_EXCLUDED_APPS])],
      allowInstall: p.allowInstall === true,
      allowFactoryReset: p.allowFactoryReset === true,
      allowShutdown: p.allowShutdown === true,
      startup: Array.isArray(p.startup) ? strings(p.startup) : null,
      persist: p.persist !== false,
      sharedDrive: p.sharedDrive === 'write' || p.sharedDrive === 'read' ? p.sharedDrive : 'none',
      allowContainer: p.allowContainer === true,
      drives: p.drives === true,
      allowOwnDrives: p.drives === true && p.allowOwnDrives === true,
    },
  }
}

/** The signed-in user and their policy, or null when nobody is signed in. */
export async function fetchSession(): Promise<Session | null> {
  const res = await call('/session')
  if (res.status === 401) return null
  if (!res.ok) throw new ProError(`The BeanWeb server said ${res.status}.`, res.status)
  const body = await json(res)
  if (isObj(body) && body.user === null) return null
  const session = parseSession(body)
  if (!session) throw new ProError('The BeanWeb server sent a session it could not read.')
  return session
}

export async function logout(): Promise<void> {
  const res = await call('/logout', { method: 'POST' })
  if (!res.ok && res.status !== 401) {
    throw new ProError(`The BeanWeb server could not end the session (${res.status}).`, res.status)
  }
}

/* --- sign-in providers --------------------------------------------------- */

export type ProviderKind = 'redirect' | 'credentials' | 'auto'

export interface ProviderInfo {
  id: string
  kind: ProviderKind
  label: string
}

export async function fetchProviders(): Promise<ProviderInfo[]> {
  const res = await call('/auth/providers')
  if (!res.ok) throw new ProError(`The BeanWeb server said ${res.status}.`, res.status)
  const body = await json(res)
  const list = isObj(body) && Array.isArray(body.providers) ? body.providers : []
  return list.flatMap((p): ProviderInfo[] =>
    isObj(p) &&
    typeof p.id === 'string' &&
    typeof p.label === 'string' &&
    (p.kind === 'redirect' || p.kind === 'credentials' || p.kind === 'auto')
      ? [{ id: p.id, kind: p.kind, label: p.label }]
      : [],
  )
}

/** Leaving the page, behind a seam the tests can watch: jsdom cannot navigate. */
export const navigation = {
  assign: (url: string) => window.location.assign(url),
}

/** Where a redirect provider's sign-in starts; `hint` is the name already typed. */
export const loginUrl = (id: string, hint?: string) =>
  `${BASE_URL}/auth/${encodeURIComponent(id)}/login` + (hint ? `?login_hint=${encodeURIComponent(hint)}` : '')

/**
 * The login screen's first step: which provider a name signs in with. The
 * server decides (`chooseProvider` in proserver/auth/index.mjs) -- an email
 * domain, a local account, or the default.
 */
export async function discoverProvider(username: string): Promise<ProviderInfo> {
  const res = await call('/auth/discover', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username }),
  })
  const body: unknown = await res.json().catch(() => null)
  if (!res.ok) {
    throw new ProError(
      isObj(body) && typeof body.error === 'string' ? body.error : `The BeanWeb server said ${res.status}.`,
      res.status,
    )
  }
  const p = isObj(body) && isObj(body.provider) ? body.provider : null
  if (!p || typeof p.id !== 'string' || typeof p.label !== 'string' || (p.kind !== 'redirect' && p.kind !== 'credentials')) {
    throw new ProError('The BeanWeb server gave an answer this page does not understand.', res.status)
  }
  return { id: p.id, kind: p.kind, label: p.label }
}

/** Sign in without leaving the page: a credentials or an automatic provider. */
export async function loginInPlace(
  id: string,
  body: Record<string, string> = {},
): Promise<{ ok: true } | { ok: false; message: string }> {
  const res = await call(`/auth/${encodeURIComponent(id)}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (res.ok) return { ok: true }
  let message = `Signing in failed (${res.status}).`
  try {
    const err = (await res.json()) as unknown
    if (isObj(err) && typeof err.error === 'string') message = err.error
  } catch {
    /* keep the generic message */
  }
  return { ok: false, message }
}

/* --- the user's records -------------------------------------------------- */

export interface StoredValue {
  value: string
  version: number
}

export async function fetchState(): Promise<Record<string, StoredValue>> {
  const res = await call('/state')
  if (!res.ok) throw new ProError(`Your desktop could not be loaded (${res.status}).`, res.status)
  const body = await json(res)
  const out: Record<string, StoredValue> = {}
  const state = isObj(body) && isObj(body.state) ? body.state : {}
  for (const [key, entry] of Object.entries(state)) {
    if (isObj(entry) && typeof entry.value === 'string' && typeof entry.version === 'number') {
      out[key] = { value: entry.value, version: entry.version }
    }
  }
  return out
}

/**
 * `permanent` is a refusal that asking again cannot change -- the session
 * has ended (401), the account may not (403), it is over quota (413). The
 * backend stops retrying those, as it does a conflict; anything else (the
 * network, a 5xx) is worth another try.
 */
export type WriteResult =
  | { ok: true; version: number }
  | { ok: false; conflict: true }
  | { ok: false; conflict: false; permanent: boolean; status: number; message: string }

const PERMANENT: Record<number, string> = {
  400: 'The server would not accept part of your desktop.',
  401: 'Your session has ended. Log in again to keep working; your latest changes were not saved.',
  403: 'Your account is not allowed to save this desktop.',
  413: 'Your desktop is over its storage limit, so your latest changes were not saved.',
}

/**
 * Write one record, or delete it with `value: null`. `version` is the one this
 * tab last saw -- 0 for a record it has never seen -- and a server holding a
 * newer one refuses with 409 rather than letting either write vanish.
 */
export async function writeState(key: string, value: string | null, version: number): Promise<WriteResult> {
  let res: Response
  try {
    res = await call(`/state/${encodeURIComponent(key)}`, {
      method: value === null ? 'DELETE' : 'PUT',
      headers: { 'If-Match': String(version), 'Content-Type': 'text/plain;charset=utf-8' },
      ...(value === null ? {} : { body: value }),
    })
  } catch (e) {
    return { ok: false, conflict: false, permanent: false, status: 0, message: (e as Error).message }
  }
  if (res.status === 409) return { ok: false, conflict: true }
  if (!res.ok) {
    const permanent = res.status in PERMANENT
    return {
      ok: false,
      conflict: false,
      permanent,
      status: res.status,
      message: PERMANENT[res.status] ?? `The BeanWeb server said ${res.status}; still trying.`,
    }
  }
  const body = await json(res).catch(() => null)
  const next = isObj(body) && typeof body.version === 'number' ? body.version : version + 1
  return { ok: true, version: next }
}

/* --- package payloads ---------------------------------------------------- */

export async function readPayloadBytes(id: string): Promise<Uint8Array | null> {
  const res = await call(`/payloads/${encodeURIComponent(id)}`)
  if (res.status === 404 || !res.ok) return null
  return new Uint8Array(await res.arrayBuffer())
}

export async function writePayloadBytes(id: string, bytes: Uint8Array): Promise<boolean> {
  const res = await call(`/payloads/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes as BodyInit,
  })
  return res.ok
}

export async function deletePayloadBytes(id: string): Promise<boolean> {
  const res = await call(`/payloads/${encodeURIComponent(id)}`, { method: 'DELETE' })
  return res.ok || res.status === 404
}

/* --- the shared drive ---------------------------------------------------- */

export interface SharedChanges {
  revision: number
  nodes: SharedNode[]
  removed: string[]
  /** `nodes` is the whole drive, whatever was asked. */
  complete: boolean
  /** Whether the user may change it, as their policy stands now. */
  writable: boolean
}

export type DriveAnswer<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; message: string; conflict?: DriveConflict }
export type SharedAnswer<T> = DriveAnswer<T>

function parseSharedNode(v: unknown): SharedNode | null {
  if (!isObj(v) || typeof v.path !== 'string' || !v.path.startsWith('/') || typeof v.version !== 'number') return null
  if (v.kind !== 'dir' && v.kind !== 'text') return null
  return {
    path: v.path,
    kind: v.kind,
    ...(v.kind === 'text' ? { content: typeof v.content === 'string' ? v.content : '' } : {}),
    version: v.version,
    by: typeof v.by === 'string' ? v.by : '',
    modified: typeof v.modified === 'number' ? v.modified : 0,
  }
}

const isVersion = (v: unknown): v is Version => typeof v === 'number' || typeof v === 'string'

/** Ask a drive for something. A refusal is an answer, never thrown. */
async function onDrive<T>(path: string, init: RequestInit, parse: (body: unknown) => T | null): Promise<DriveAnswer<T>> {
  try {
    const res = await call(path, init)
    const body: unknown = await res.json().catch(() => null)
    if (res.ok) {
      const value = parse(body)
      if (value) return { ok: true, value }
      return { ok: false, status: 0, message: 'The BeanWeb server gave an answer this page does not understand.' }
    }
    const message =
      res.status === 401
        ? 'Your session has ended. Log in again to keep working.'
        : isObj(body) && typeof body.error === 'string'
          ? body.error
          : `The BeanWeb server said ${res.status}.`
    const c = isObj(body) && isObj(body.conflict) ? body.conflict : null
    return {
      ok: false,
      status: res.status,
      message,
      ...(res.status === 409 && c
        ? { conflict: { version: isVersion(c.version) ? c.version : 0, by: typeof c.by === 'string' ? c.by : null, kind: c.kind === 'dir' || c.kind === 'text' ? c.kind : null } }
        : {}),
    }
  } catch (e) {
    return { ok: false, status: 0, message: (e as Error).message }
  }
}

const shared = <T>(path: string, init: RequestInit, parse: (body: unknown) => T | null) => onDrive(`/shared${path}`, init, parse)

const post = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})
const parseMade = (body: unknown) => {
  const node = isObj(body) ? parseSharedNode(body.node) : null
  return node && { node }
}
const at = (path: string) => `?path=${encodeURIComponent(path)}`

export const sharedApi = {
  /** What has changed after `since`; 0 for everything. Never counts as the session being used. */
  read: (since: number) =>
    shared(`?since=${since}`, {}, (body): SharedChanges | null =>
      isObj(body) && typeof body.revision === 'number' && Array.isArray(body.nodes) && Array.isArray(body.removed)
        ? {
            revision: body.revision,
            nodes: body.nodes.flatMap((n) => parseSharedNode(n) ?? []),
            removed: body.removed.flatMap((r) => (isObj(r) && typeof r.path === 'string' ? [r.path] : [])),
            complete: body.complete === true,
            writable: body.access === 'write',
          }
        : null,
    ),
  write: (path: string, content: string, version: number) =>
    shared(
      `/file${at(path)}`,
      { method: 'PUT', headers: { 'If-Match': String(version), 'Content-Type': 'text/plain;charset=utf-8' }, body: content },
      parseMade,
    ),
  mkdir: (path: string) => shared('/folder', post({ path }), parseMade),
  rename: (path: string, name: string) => shared('/rename', post({ path, name }), () => ({})),
  remove: (path: string, version: number) =>
    shared(`/node${at(path)}`, { method: 'DELETE', headers: { 'If-Match': String(version) } }, () => ({})),
}

/* --- S3 drives ------------------------------------------------------------ */

/** What is kept about a drive, its keys aside: those go in and never come out. */
export interface DriveSettings {
  name: string
  endpoint: string
  region: string
  bucket: string
  /** The folder in the bucket that is the drive, or empty for all of it. */
  prefix: string
  pathStyle: boolean
  readOnly: boolean
}

/** As typed. Both keys empty on a drive that has them leaves them as they are. */
export interface DriveForm extends DriveSettings {
  accessKeyId: string
  secretAccessKey: string
}

/**
 * Whether files there can be changed. `unsafe`: the storage server would replace
 * a file whoever had changed it in between, so the drive is read only.
 */
export type DriveWrites = 'safe' | 'unsafe' | 'denied' | 'off'

export interface DriveInfo {
  id: string
  name: string
  mine: boolean
  writable: boolean
  /** One's own only. `keyHint` is the end of the key's id, null for one that cannot be read any more. */
  settings?: DriveSettings & { keyHint: string | null }
}

export interface DriveListing {
  nodes: DriveNode[]
  /** Left out, for names that no path here can have. */
  skipped: number
  next: string | null
}

export function parseDriveSettings(v: unknown): (DriveSettings & { keyHint: string | null }) | null {
  if (!isObj(v)) return null
  const text = (key: string) => (typeof v[key] === 'string' ? (v[key] as string) : '')
  return {
    name: text('name'),
    endpoint: text('endpoint'),
    region: text('region'),
    bucket: text('bucket'),
    prefix: text('prefix'),
    pathStyle: v.pathStyle === true,
    readOnly: v.readOnly !== false,
    keyHint: typeof v.keyHint === 'string' ? v.keyHint : null,
  }
}

export const parseWrites = (body: unknown): DriveWrites =>
  isObj(body) && (body.writes === 'safe' || body.writes === 'unsafe' || body.writes === 'off') ? body.writes : 'denied'

/** Its name is a folder in the root here, whatever it is on the server. */
const isName = (v: unknown): v is string => typeof v === 'string' && v !== '' && v !== '.' && v !== '..' && !v.includes('/')

/** A request that is refused with a sentence for the user, thrown. */
async function asked(path: string, method = 'GET', body?: unknown): Promise<unknown> {
  const res = await call(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  const answer: unknown = await res.json().catch(() => null)
  if (res.ok) return answer
  const message = res.status === 401 ? 'Your session has ended. Log in again to keep working.' : isObj(answer) && typeof answer.error === 'string' ? answer.error : null
  throw new ProError(message ?? `The BeanWeb server said ${res.status}.`, res.status)
}

/** One's own drives, and the list of all one may use. */
export const drivesApi = {
  list: async (): Promise<DriveInfo[]> => {
    const body = await asked('/drives')
    return (isObj(body) && Array.isArray(body.drives) ? body.drives : []).flatMap((d): DriveInfo[] => {
      if (!isObj(d) || typeof d.id !== 'string' || !isName(d.name) || d.name === 'boot' || d.name === 'shared') return []
      const settings = d.mine === true ? parseDriveSettings(d.settings) : null
      return [{ id: d.id, name: d.name, mine: d.mine === true, writable: d.writable === true, ...(settings ? { settings } : {}) }]
    })
  },
  test: async (form: DriveForm, id?: string) => parseWrites(await asked('/drives/test', 'POST', { ...form, id })),
  save: async (form: DriveForm, id?: string) => parseWrites(await asked(id ? `/drives/${id}` : '/drives', id ? 'PUT' : 'POST', form)),
  remove: async (id: string) => void (await asked(`/drives/${id}`, 'DELETE')),
  removeAll: async () => void (await asked('/drives', 'DELETE')),
}

function parseDriveNode(v: unknown): DriveNode | null {
  if (!isObj(v) || typeof v.path !== 'string' || !v.path.startsWith('/') || v.path === '/' || !isVersion(v.version)) return null
  if (v.kind !== 'dir' && v.kind !== 'text') return null
  return {
    path: v.path,
    kind: v.kind,
    version: v.version,
    ...(typeof v.content === 'string' ? { content: v.content } : {}),
    ...(typeof v.size === 'number' ? { size: v.size } : {}),
    modified: typeof v.modified === 'number' ? v.modified : 0,
  }
}
const parseMadeOnDrive = (body: unknown) => {
  const node = isObj(body) ? parseDriveNode(body.node) : null
  return node && { node }
}

/** What is in one drive. */
export function driveApi(id: string) {
  const base = `/drives/${encodeURIComponent(id)}`
  return {
    list: (path: string, token: string | null) =>
      onDrive(`${base}/list${at(path)}${token ? `&token=${encodeURIComponent(token)}` : ''}`, {}, (body): DriveListing | null =>
        isObj(body) && Array.isArray(body.nodes)
          ? {
              nodes: body.nodes.flatMap((n) => parseDriveNode(n) ?? []),
              skipped: typeof body.skipped === 'number' ? body.skipped : 0,
              next: typeof body.next === 'string' ? body.next : null,
            }
          : null,
      ),
    read: (path: string) =>
      onDrive(`${base}/file${at(path)}`, {}, (body) => {
        const made = parseMadeOnDrive(body)
        return made?.node.content === undefined ? null : made
      }),
    downloadUrl: (path: string) => `${BASE_URL}${base}/download${at(path)}`,
    write: (path: string, content: string, version: Version) =>
      onDrive(
        `${base}/file${at(path)}`,
        {
          method: 'PUT',
          headers: { ...(version ? { 'If-Match': String(version) } : { 'If-None-Match': '*' }), 'Content-Type': 'text/plain;charset=utf-8' },
          body: content,
        },
        parseMadeOnDrive,
      ),
    mkdir: (path: string) => onDrive(`${base}/folder`, post({ path }), parseMadeOnDrive),
    rename: (path: string, name: string) => onDrive(`${base}/rename`, post({ path, name }), () => ({})),
    remove: (path: string, version: Version) =>
      onDrive(`${base}/node${at(path)}`, { method: 'DELETE', ...(version ? { headers: { 'If-Match': String(version) } } : {}) }, () => ({})),
  }
}

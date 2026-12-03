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
    },
    policy: {
      apps: p.apps === '*' ? '*' : strings(p.apps),
      deny: [...new Set([...strings(p.deny), ...PRO_EXCLUDED_APPS])],
      allowInstall: p.allowInstall === true,
      allowFactoryReset: p.allowFactoryReset === true,
      allowShutdown: p.allowShutdown === true,
      startup: Array.isArray(p.startup) ? strings(p.startup) : null,
      persist: p.persist !== false,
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

/**
 * How a package reaches its own service, as the shared code sees it.
 *
 * The desktop edition has no server and never installs a transport, so the
 * bridge's `api.request` answers "needs BeanWeb Pro". The Pro edition installs
 * one at boot (`pro/appApi.ts`, from `pro/main.tsx`) that sends the request to
 * the Pro server's gateway, which signs the user in on the service's side.
 *
 * Kept as a seam rather than imported from `pro/` -- `lib/session.ts`'s
 * reasoning -- so the bridge, which both editions share, carries no Pro code
 * and no `/api/pro` into the desktop bundle. `pr.yml` greps `dist/` for that
 * string and fails if one ever leaks in.
 *
 * Imports nothing, on purpose: `pro/main.tsx` installs a transport before any
 * store is evaluated, and may statically import only modules that read no
 * stored record.
 */

/** Caps on what a guest sends its service and what comes back. */
export const MAX_API_BODY = 256 * 1024
export const MAX_API_RESPONSE = 1024 * 1024

export type ApiMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export const API_METHODS: readonly ApiMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']

export interface ApiRequest {
  method: ApiMethod
  /** Normalised, always starting with `/`, never carrying `..` or a scheme. */
  path: string
  body?: string
  contentType?: string
}

export interface ApiResponse {
  status: number
  contentType: string
  body: string
}

export type AppTransport = (pkgId: string, request: ApiRequest) => Promise<ApiResponse>

let transport: AppTransport | null = null

export function setAppTransport(fn: AppTransport | null) {
  transport = fn
}

export function getAppTransport(): AppTransport | null {
  return transport
}

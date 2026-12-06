/**
 * The Pro edition's view of the organisation's app services, for Coffee Shop
 * (`lib/packages/orgApps.ts` is the seam; `pro/main.tsx` installs this).
 *
 * Reading the list is open to every signed-in user, because whether an app
 * can be installed yet depends on it. Deploying, rolling back and stopping
 * are admin routes, and the server refuses them to anyone else whatever this
 * page offers.
 */

import type { OrgAppService, OrgApps, ServiceStatus } from '@/lib/packages/orgApps'
import { BASE_URL } from './api'

const STATUSES: readonly ServiceStatus[] = ['pending', 'running', 'failed', 'stopped']

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const optStr = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

async function call(path: string, method = 'GET'): Promise<unknown> {
  let res: Response
  try {
    res = await fetch(`${BASE_URL}${path}`, { method, credentials: 'same-origin', headers: { 'X-BeanWeb': '1' } })
  } catch {
    throw new Error('The BeanWeb server could not be reached.')
  }
  const body: unknown = await res.json().catch(() => null)
  if (!res.ok) {
    throw new Error(isObj(body) && typeof body.error === 'string' ? body.error : `The BeanWeb server said ${res.status}.`)
  }
  return body
}

/** Untrusted like every other answer: a row that does not parse is left out. */
export function parseServices(body: unknown): Map<string, OrgAppService> {
  const out = new Map<string, OrgAppService>()
  const rows = isObj(body) && Array.isArray(body.apps) ? body.apps : []
  for (const r of rows) {
    if (!isObj(r) || typeof r.id !== 'string' || !STATUSES.includes(r.status as ServiceStatus)) continue
    out.set(r.id, {
      status: r.status as ServiceStatus,
      version: optStr(r.version),
      desiredVersion: optStr(r.desiredVersion),
      previousVersion: optStr(r.previousVersion),
      ...(typeof r.detail === 'string' && r.detail ? { detail: r.detail } : {}),
    })
  }
  return out
}

const id = (appId: string) => encodeURIComponent(appId)

export const orgApps: OrgApps = {
  list: async () => parseServices(await call('/apps')),
  deploy: async (appId) => void (await call(`/admin/apps/${id(appId)}`, 'PUT')),
  rollback: async (appId) => void (await call(`/admin/apps/${id(appId)}/rollback`, 'POST')),
  stop: async (appId) => void (await call(`/admin/apps/${id(appId)}`, 'DELETE')),
}

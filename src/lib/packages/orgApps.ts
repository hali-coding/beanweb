/**
 * The organisation's app services, as Coffee Shop sees them.
 *
 * A Pro app is two halves: a sandboxed frontend each user installs, and a
 * service the organisation runs once for everybody (`docs/pro-apps.md`).
 * This is the seam Coffee Shop reads the second half through -- whether it is
 * running, at which version, and, for an admin, the buttons that deploy,
 * update, roll back and stop it.
 *
 * The desktop edition installs nothing here and Coffee Shop shows no service
 * at all. The Pro edition installs `pro/orgApps.ts` from `pro/main.tsx`. Same
 * shape and same reason as `lib/session.ts` and `./transport.ts`: the shared
 * app carries no Pro code.
 */

export type ServiceStatus = 'pending' | 'running' | 'failed' | 'stopped'

export interface OrgAppService {
  /** The version the organisation runs, which a user's frontend must not overtake. */
  version: string | null
  status: ServiceStatus
  /** What went wrong, for `failed`; the last lines of the job's log. */
  detail?: string
  /** A version being deployed but not yet running. */
  desiredVersion?: string | null
  /** The version a rollback would return to, if there is one. */
  previousVersion?: string | null
}

export interface OrgApps {
  /** Every app service the organisation knows of, by app id. */
  list(): Promise<Map<string, OrgAppService>>
  /** Admin only: deploy, or update to, the version in the catalogue. */
  deploy(id: string): Promise<void>
  /** Admin only: go back to the previous version. */
  rollback(id: string): Promise<void>
  /** Admin only: stop the service. Its data stays. */
  stop(id: string): Promise<void>
}

let service: OrgApps | null = null

export function setOrgApps(next: OrgApps | null) {
  service = next
}

export function getOrgApps(): OrgApps | null {
  return service
}

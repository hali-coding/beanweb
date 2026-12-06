import { createHmac } from 'node:crypto'

/**
 * The deployer's pure half: what a container for an app looks like, and the
 * checks that hold whatever the database says. No Docker and no SQL here, so
 * every rule tests without either.
 *
 * **The container body is a fixed template.** A row contributes an image, a
 * port, a port to publish and the environment the app is owed -- never a
 * flag. So there is no route from a manifest, or from a database row an
 * attacker managed to write, to `Privileged`, a bind mount, host networking
 * or an added capability.
 */

/** Mirrors IMAGE_RE in src/lib/packages/manifest.ts and proserver/apps.mjs. */
export const IMAGE_RE = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/
const SLUG_RE = /^[a-z0-9_]{1,48}$/
const HEALTH_RE = /^\/[A-Za-z0-9._~\-/]*$/

/** The inner network every app container joins inside appsd. */
export const INNER_NETWORK = 'apps'
export const LABEL_APP = 'beanweb.pro.app'
export const LABEL_ROLE = 'beanweb.pro.role'

export const containerName = (slug) => `app-${slug}`
export const migrateName = (slug, generation) => `app-${slug}-migrate-${generation}`
export const schemaName = (slug) => `app_${slug}`
export const roleName = (slug) => `app_${slug}`

/**
 * Why this spec may not be deployed, or null. Checked here again although
 * proserver checked it before writing the row: the web-facing server is not
 * trusted to have done it, and this is the process holding the Docker API.
 */
export function refuse(spec, slug, { imagePrefixes }) {
  if (!spec || typeof spec !== 'object') return 'no spec'
  if (!SLUG_RE.test(slug ?? '')) return `"${slug}" is not a slug`
  if (typeof spec.image !== 'string' || !IMAGE_RE.test(spec.image)) return 'the image is not pinned by digest'
  if (!imagePrefixes.some((p) => p && spec.image.startsWith(p))) return 'the image is not from an allowed registry'
  if (!Number.isInteger(spec.port) || spec.port < 1 || spec.port > 65535) return 'the port is not valid'
  if (typeof spec.health !== 'string' || !HEALTH_RE.test(spec.health)) return 'the health path is not valid'
  return null
}

/** Whether two specs would run the same thing. */
export const sameSpec = (a, b) =>
  !!a && !!b && a.image === b.image && a.port === b.port && a.database === b.database && a.health === b.health

/**
 * An app's database password, derived rather than stored: HMAC of the slug
 * under the deployer's own secret. Stable across restarts and recreations, so
 * a running container's pool keeps working while a new version migrates, and
 * nothing anywhere holds it at rest. Changing DEPLOYER_SECRET rotates every
 * one on the next reconcile.
 */
export const passwordFor = (secret, slug) => createHmac('sha256', secret).update(`db:${slug}`).digest('base64url')

/**
 * The database URL app containers are given: the deployer's own, with the
 * host swapped for one they can resolve. They run inside appsd, so their DNS
 * is appsd's inner Docker resolver, which forwards only *dotted* names to the
 * compose network's resolver -- a single label like `db` comes back empty
 * (ENOTFOUND). The compose file gives db a dotted alias on the `apps`
 * network for this; without `host` the URL is used as it is.
 */
export function appDatabaseUrl(databaseUrl, host) {
  if (!host) return databaseUrl
  const url = new URL(databaseUrl)
  url.hostname = host
  return url.toString()
}

/** The environment an app is owed -- the contract in docs/pro-apps.md. */
export function appEnv({ appId, slug, spec, gatewaySecret, database }) {
  const env = [`BEANWEB_APP_ID=${appId}`, `BEANWEB_GATEWAY_SECRET=${gatewaySecret}`, `PORT=${spec.port}`]
  if (spec.database && database) {
    const url = new URL(database.url)
    url.username = roleName(slug)
    url.password = database.password
    env.push(`DATABASE_URL=${url.toString()}`, `DATABASE_SCHEMA=${schemaName(slug)}`)
  }
  return env
}

/**
 * The create body for an app's container: `serve` publishes its port on
 * appsd and restarts; `migrate` is a one-off job that publishes nothing.
 */
export function containerBody({ appId, slug, spec, hostPort, env, role, limits }) {
  const serve = role === 'serve'
  return {
    Image: spec.image,
    Cmd: [role],
    Env: env,
    Labels: { [LABEL_APP]: appId, [LABEL_ROLE]: role, 'beanweb.pro.slug': slug },
    ExposedPorts: serve ? { [`${spec.port}/tcp`]: {} } : {},
    HostConfig: {
      NetworkMode: INNER_NETWORK,
      PortBindings: serve ? { [`${spec.port}/tcp`]: [{ HostIp: '0.0.0.0', HostPort: String(hostPort) }] } : {},
      RestartPolicy: serve ? { Name: 'unless-stopped' } : { Name: 'no' },
      ReadonlyRootfs: true,
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=16m' },
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      Privileged: false,
      // Enforced under rootful appsd; rootless appsd has no cgroups of its
      // own to apply them with, and appsd's own limits are the budget then.
      Memory: limits.memory,
      NanoCpus: limits.nanoCpus,
      PidsLimit: limits.pids,
    },
  }
}

/** The last `max` characters of a log, for status_detail. */
export const tailText = (text, max = 2000) => {
  const t = String(text ?? '').trim()
  return t.length > max ? `…${t.slice(-max)}` : t
}

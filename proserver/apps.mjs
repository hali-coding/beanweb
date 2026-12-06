import { createHmac, randomBytes } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { unzipSync } from 'fflate'

/**
 * Pro apps: the pure half. Reading a package's service description out of the
 * catalogue, checking it, naming its slug, and signing the identity the
 * gateway hands the service. No HTTP and no SQL here -- `gateway.mjs` and
 * `store.mjs` hold those -- so the rules test without a database.
 *
 * **The descriptor comes from the catalogue, never from the browser.** An
 * admin's deploy request names an app id and nothing else; what image runs,
 * on which port, with a database or not, is read from the `.pkg` in
 * `CATALOGUE_DIR` -- the same folder coffeeshop/ scans, mounted read-only.
 * So a forged request can at worst deploy what the catalogue already offers,
 * and the image allowlist below still has to agree.
 */

/** Mirrors `IMAGE_RE` in src/lib/packages/manifest.ts. */
export const IMAGE_RE = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/
const HEALTH_RE = /^\/[A-Za-z0-9._~\-/]*$/
/** Mirrors `MAX_PACKAGE_BYTES` in src/lib/packages/types.ts. */
const MAX_PACKAGE_BYTES = 2 * 1024 * 1024
const decoder = new TextDecoder()

/**
 * The manifest of the catalogue's package with this id, or null. Reads every
 * `.pkg` in `dir` -- a catalogue is a handful of files, and a deploy is an
 * admin's click, not a hot path. The first file holding the id wins, which
 * is the rule coffeeshop/'s `buildIndex` keeps for duplicates too.
 */
export function readCatalogueManifest(dir, id) {
  let names
  try {
    names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.pkg')).sort()
  } catch {
    return null
  }
  for (const name of names) {
    const full = join(dir, name)
    try {
      if (!statSync(full).isFile() || statSync(full).size > MAX_PACKAGE_BYTES) continue
      const files = unzipSync(readFileSync(full), { filter: (f) => f.name === 'manifest.json' })
      const raw = files['manifest.json']
      if (!raw) continue
      const manifest = JSON.parse(decoder.decode(raw))
      if (manifest && manifest.id === id) return manifest
    } catch {
      /* one unreadable file does not hide the rest */
    }
  }
  return null
}

/**
 * The spec to deploy from a manifest, or a sentence saying why not. Checked
 * again, independently, by the deployer -- this server is not trusted to have
 * done it.
 */
export function specFromManifest(manifest, { imagePrefixes }) {
  if (!manifest) return { error: 'That app is not in the catalogue.' }
  const b = manifest.backend
  if (!b || typeof b !== 'object') return { error: 'That app has no service to deploy.' }
  if (!Array.isArray(manifest.editions) || !manifest.editions.includes('pro')) {
    return { error: 'That app is not marked for BeanWeb Pro.' }
  }
  if (typeof manifest.version !== 'string' || !manifest.version) return { error: 'That app has no version.' }
  if (typeof b.image !== 'string' || !IMAGE_RE.test(b.image)) {
    return { error: 'Its image is not pinned by digest.' }
  }
  // The committed manifest carries an all-zero digest until CI writes the
  // pushed one in (pkgs/build.mjs --set); a package built without it names an
  // image that does not exist, and saying so beats a failed pull.
  if (/@sha256:0{64}$/.test(b.image)) {
    return { error: 'Its image is a placeholder: this package was built without the image CI pushed.' }
  }
  if (!imageAllowed(b.image, imagePrefixes)) {
    return { error: 'Its image is not from a registry this server is allowed to deploy from.' }
  }
  if (!Number.isInteger(b.port) || b.port < 1 || b.port > 65535) return { error: 'Its port is not valid.' }
  const health = b.health ?? '/health'
  if (typeof health !== 'string' || !HEALTH_RE.test(health)) return { error: 'Its health path is not valid.' }
  return {
    spec: {
      image: b.image,
      version: manifest.version,
      port: b.port,
      database: b.database === true,
      health,
      ...(Number.isInteger(b.schemaVersion) ? { schemaVersion: b.schemaVersion } : {}),
    },
  }
}

/** Whether an image starts with one of the allowed prefixes. No prefixes allows nothing. */
export function imageAllowed(image, prefixes) {
  return prefixes.some((p) => p && image.startsWith(p))
}

/**
 * The slug an app's database role, schema and container are named by:
 * `com.halicode.crm` -> `crm`, with a longer tail kept when the last segment
 * alone would be ambiguous. Lower-case letters, digits and underscores only,
 * because it goes into SQL identifiers (always quoted there anyway).
 */
export function slugFor(appId) {
  const parts = appId.toLowerCase().split('.').filter(Boolean)
  const last = parts.at(-1) ?? 'app'
  const base = (/^\d/.test(last) ? `a${last}` : last).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return (base || 'app').slice(0, 40)
}

export const newGatewaySecret = () => randomBytes(32).toString('base64url')

/**
 * The identity the gateway hands a service, as one header value:
 * `base64url(json).base64url(hmac-sha256)`. The service checks the MAC with
 * its own secret, that `app` is itself, and that `iat` is recent --
 * proapps/crm/identity.mjs is the reference verifier a company copies.
 */
export function signIdentity(secret, identity) {
  const data = Buffer.from(JSON.stringify(identity)).toString('base64url')
  const mac = createHmac('sha256', secret).update(data).digest('base64url')
  return `${data}.${mac}`
}

